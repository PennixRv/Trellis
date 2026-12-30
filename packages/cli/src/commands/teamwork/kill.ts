import fs from "node:fs";
import { isSupervisorProcess } from "./guard.js";
import { readProcessIdentity } from "./process-identity.js";
import {
  readSupervisorIdentity,
  supervisorIdentitySuffix,
} from "./supervisor-identity.js";
import { readContextBytes } from "./context-loader.js";
import path from "node:path";
import {
  providerScopeState,
  readProviderScope,
  stopProviderScope,
  unknownProviderExitSuffix,
  workerScopeSuffix,
} from "./process-scope.js";

import { appendEvent, readTeamworkEvents } from "./store/events.js";
import {
  readProviderSessionGuard,
  retireProviderSessionGuard,
} from "./provider-session-guard.js";
import { withLock } from "./store/lock.js";
import {
  resolveExistingTeamworkSession,
  workerFile,
  workerLockPath,
} from "./store/paths.js";
import { parseTeamworkSessionScope } from "./store/schema.js";

export interface KillOptions {
  as: string;
  force?: boolean;
  scope?: string;
  /** Internal project bucket for session removal across projects. */
  project?: string;
  confirmUnknownProcessExit?: string;
}

const POLL_INTERVAL_MS = 100;
const KILL_GRACE_MS = 8000; // generous: supervisor's own grace is ~6s

export async function teamworkSessionKill(
  sessionId: string,
  opts: KillOptions,
): Promise<void> {
  const project =
    opts.project ??
    resolveExistingTeamworkSession(sessionId, {
      scope: parseTeamworkSessionScope(opts.scope),
    }).project;
  // Take the teammate lock so kill ↔ spawn can't race: spawn won't claim a
  // stale pid file while we're tearing it down; we won't try to kill a
  // teammate whose pid file is mid-creation.
  return withLock(
    workerLockPath(sessionId, opts.as, project),
    () => killLocked(sessionId, opts, project),
    { maxWaitMs: KILL_GRACE_MS + 2000 },
  );
}

async function killLocked(
  sessionId: string,
  opts: KillOptions,
  project: string,
): Promise<void> {
  const pidPath = workerFile(sessionId, opts.as, "pid", project);
  const workerPidPath = workerFile(sessionId, opts.as, "worker-pid", project);
  const scopeFile = workerFile(sessionId, opts.as, workerScopeSuffix, project);
  const unknownExitFile = workerFile(
    sessionId,
    opts.as,
    unknownProviderExitSuffix,
    project,
  );
  if (
    !fs.existsSync(pidPath) &&
    !fs.existsSync(workerPidPath) &&
    !fs.lstatSync(scopeFile, { throwIfNoEntry: false }) &&
    !fs.lstatSync(unknownExitFile, { throwIfNoEntry: false })
  ) {
    throw new Error(
      `Teammate '${opts.as}' not running in Teamwork Session '${sessionId}'`,
    );
  }
  const supervisorPid = fs.existsSync(pidPath)
    ? Number(fs.readFileSync(pidPath, "utf-8").trim())
    : 0;
  if (
    fs.existsSync(pidPath) &&
    (!Number.isSafeInteger(supervisorPid) || supervisorPid <= 0)
  ) {
    throw new Error("Cannot verify supervisor PID; recovery files preserved");
  }
  if (
    supervisorPid &&
    alive(supervisorPid) &&
    !isSupervisorProcess(supervisorPid, sessionId, opts.as, project)
  ) {
    throw new Error(
      "Cannot verify supervisor process identity; recovery files preserved",
    );
  }
  const lost = !supervisorPid || !alive(supervisorPid);
  const original = readSupervisorIdentity(sessionId, opts.as, project);
  const originalScope = readProviderScope(scopeFile);
  if (originalScope && fs.lstatSync(unknownExitFile, { throwIfNoEntry: false }))
    throw new Error(
      "Conflicting provider scope evidence; recovery files preserved",
    );
  const originalWorkerPid = fs.existsSync(workerPidPath)
    ? Number(fs.readFileSync(workerPidPath, "utf8").trim())
    : undefined;
  const reservationFile = workerFile(
    sessionId,
    opts.as,
    "reservation",
    project,
  );
  const reservation = fs.lstatSync(reservationFile, { throwIfNoEntry: false });
  if (original && original.pid !== supervisorPid)
    throw new Error(
      "Missing matching supervisor launch; recovery files preserved",
    );
  if (reservation) {
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        readContextBytes(
          reservationFile,
          path.dirname(reservationFile),
          [],
          4096,
        ),
      ),
    );
    if (
      !value ||
      typeof value !== "object" ||
      Array.isArray(value) ||
      !original?.launchId ||
      (value as Record<string, unknown>).sessionId !== sessionId ||
      (value as Record<string, unknown>).worker !== opts.as ||
      (value as Record<string, unknown>).launchId !== original.launchId
    )
      throw new Error(
        "Missing matching worker generation; recovery files preserved",
      );
  }
  let forced = false;
  if (!lost && opts.force) {
    // Also kill the teammate process so it doesn't become an orphan.
    await terminateRecordedChild(sessionId, opts.as, project);
    signalSupervisor(supervisorPid, "SIGKILL", sessionId, opts.as, project);
    forced = true;
  } else if (!lost) {
    signalSupervisor(supervisorPid, "SIGTERM", sessionId, opts.as, project);
  }

  // Wait for supervisor to actually exit
  const deadline = Date.now() + KILL_GRACE_MS;
  while (!lost && alive(supervisorPid) && Date.now() < deadline) {
    await sleep(POLL_INTERVAL_MS);
  }

  if (!lost && alive(supervisorPid)) {
    await terminateRecordedChild(sessionId, opts.as, project);
    signalSupervisor(supervisorPid, "SIGKILL", sessionId, opts.as, project);
    const forcedDeadline = Date.now() + KILL_GRACE_MS;
    while (alive(supervisorPid) && Date.now() < forcedDeadline)
      await sleep(POLL_INTERVAL_MS);
    if (alive(supervisorPid))
      throw new Error("Supervisor did not exit; recovery files preserved");
    forced = true;
  }

  await terminateRecordedChild(sessionId, opts.as, project);
  const events = await readTeamworkEvents(sessionId, project);
  const spawned = events
    .filter((event) => event.kind === "spawned" && event.as === opts.as)
    .at(-1);
  const spawnSeq = spawned?.seq;
  if (
    spawnSeq === undefined ||
    (original?.launchId
      ? spawned?.meta?.supervisorLaunchId !== original.launchId
      : reservation !== undefined ||
        originalWorkerPid === undefined ||
        spawned?.pid !== originalWorkerPid)
  )
    throw new Error(
      "Missing matching worker generation; recovery files preserved",
    );
  if (originalScope) await finishRecordedScope(originalScope);
  const unknown = !originalScope;
  if (unknown && (!lost || !opts.confirmUnknownProcessExit?.trim()))
    throw new Error(
      "Provider group exit unverified; confirm the process exit after the supervisor is stopped",
    );
  const exited = events.some(
    (event) =>
      event.worker === opts.as &&
      event.spawnSeq === spawnSeq &&
      event.processExit === true,
  );
  if (!exited) {
    const exit = {
      by: "cli:kill",
      worker: opts.as,
      spawnSeq,
      processExit: true,
    };
    await appendEvent(
      sessionId,
      lost && !unknown
        ? {
            ...exit,
            kind: "error",
            message: `supervisor lost (pid ${supervisorPid})`,
          }
        : {
            ...exit,
            kind: "killed",
            reason: "explicit-kill",
            detail: unknown
              ? `Provider group exit explicitly confirmed: ${opts.confirmUnknownProcessExit}`
              : opts.force
                ? "forced by CLI"
                : forced
                  ? "grace expired, supervisor SIGKILL'd by CLI"
                  : "supervisor stopped; original provider scope exit verified",
            ...(forced ? { signal: "SIGKILL" } : {}),
          },
      project,
    );
  }
  if (spawned?.kind === "spawned" && spawned.provider === "codex") {
    const binding = events
      .filter(
        (event) =>
          event.kind === "session_bound" &&
          event.worker === opts.as &&
          event.spawnSeq === spawnSeq,
      )
      .at(-1);
    const create = events.find((event) => event.kind === "create");
    const token = spawned.meta?.providerGuardToken;
    if (
      binding?.kind === "session_bound" &&
      readProviderSessionGuard(binding.sessionId)
    ) {
      if (typeof token !== "string" || !create?.cwd)
        throw new Error(
          "Missing original Codex exit or identity evidence; recovery files preserved",
        );
      await retireProviderSessionGuard({
        threadId: binding.sessionId,
        token,
        owner: {
          kind: "interactive",
          project: fs.realpathSync(create.cwd),
          sessionId,
          workerId: opts.as,
        },
        execute: true,
      });
    }
  }
  cleanupFiles(sessionId, opts.as, project);
}

async function finishRecordedScope(
  scope: NonNullable<ReturnType<typeof readProviderScope>>,
): Promise<void> {
  const state = await providerScopeState(scope.unit, scope.boot);
  if (state === "active") {
    await stopProviderScope(scope.unit);
    if ((await providerScopeState(scope.unit, scope.boot)) === "exited") return;
  }
  if (state === "exited") return;
  throw new Error(
    "Cannot prove the teammate process scope exited; capacity and recovery files preserved",
  );
}

function signalSupervisor(
  pid: number,
  signal: NodeJS.Signals,
  sessionId: string,
  worker: string,
  project: string,
): void {
  if (!alive(pid)) return;
  if (!isSupervisorProcess(pid, sessionId, worker, project))
    throw new Error(
      "Cannot verify supervisor process identity; recovery files preserved",
    );
  try {
    process.kill(pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

function alive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function terminateRecordedChild(
  sessionId: string,
  worker: string,
  project: string,
): Promise<void> {
  const pidPath = workerFile(sessionId, worker, "worker-pid", project);
  if (!fs.existsSync(pidPath)) return;
  const pid = Number(fs.readFileSync(pidPath, "utf-8").trim());
  if (!Number.isSafeInteger(pid) || pid <= 0)
    throw new Error(
      "Cannot verify orphan teammate PID; recovery files preserved",
    );
  if (!alive(pid)) return;
  const identityPath = workerFile(
    sessionId,
    worker,
    "worker-identity",
    project,
  );
  const expected = fs.existsSync(identityPath)
    ? fs.readFileSync(identityPath, "utf-8").trim()
    : undefined;
  if (!expected || readProcessIdentity(pid) !== expected)
    throw new Error(
      "Cannot verify orphan teammate process identity; recovery files preserved",
    );
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  const deadline = Date.now() + KILL_GRACE_MS;
  while (alive(pid) && Date.now() < deadline) await sleep(POLL_INTERVAL_MS);
  if (alive(pid))
    throw new Error("Orphan teammate did not exit; recovery files preserved");
}

function cleanupFiles(
  sessionId: string,
  worker: string,
  project: string,
): void {
  // Keep `log` (forensic), `session-id` / `thread-id` (resume).
  // `system-prompt.md` may carry a large injected context; on Windows the
  // SIGKILL'd supervisor cannot run its own cleanup, so the CLI removes it
  // here too (unconditionally, so a prior oversized run leaves nothing).
  for (const suffix of [
    "pid",
    supervisorIdentitySuffix,
    "worker-pid",
    "worker-identity",
    "config",
    "system-prompt.md",
    "reservation",
    unknownProviderExitSuffix,
    workerScopeSuffix,
  ]) {
    try {
      fs.unlinkSync(workerFile(sessionId, worker, suffix, project));
    } catch {
      // already gone
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
