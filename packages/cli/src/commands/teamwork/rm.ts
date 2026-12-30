/**
 * `trellis teamwork rm <name>` previews a settled, unreferenced session;
 * its exact digest confirms removal under `~/.trellis/teamwork/`.
 *
 * `trellis teamwork prune [--all | --idle <duration> | --empty]` — bulk
 * cleanup matching criteria.
 */

import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import {
  parseTeamworkEvents,
  reduceCoordinationState,
} from "@pennixrv/trellis-core/teamwork";
import { safePath } from "./artifact.js";
import {
  evidenceDigest,
  evidenceReferenceIdentity,
  inspectEvidenceReferences,
} from "./evidence-references.js";
import { acquireLock, releaseLock, withLock } from "./store/lock.js";
import { readBatchReservations } from "./batch-reservation.js";
import { isCleanupEligibleState } from "./cleanup-policy.js";
import { withEvidenceWindow } from "./evidence-window.js";
import { providerSessionLeasesFor } from "./provider-session-guard.js";
import {
  evidenceFileFingerprint,
  readEvidenceContinuation,
  type EvidenceScanCheckpoint,
  type EvidenceScanState,
} from "./evidence-scan.js";

import {
  sessionDir,
  teamworkRoot,
  currentProjectBuckets,
  isTeamworkSessionInProject,
  eventsPath,
  lockPath,
  listProjects,
  projectDir,
  resolveExistingTeamworkSession,
  assertSafeName,
  projectKey,
} from "./store/paths.js";
import {
  GLOBAL_PROJECT_KEY,
  parseTeamworkSessionScope,
} from "./store/schema.js";

export interface RmOptions {
  /** Quiet output for the native one-shot caller; never deletion permission. */
  force?: boolean;
  /** Project bucket override. Defaults to current cwd's project. */
  project?: string;
  scope?: string;
  confirm?: string;
  continue?: string;
  exclusiveWindow?: string;
}

interface SessionPreview {
  status: "preview" | "removed" | "partial";
  name: string;
  project: string;
  cwd: string;
  eligible: boolean;
  blockers: string[];
  files: { path: string; fingerprint: unknown[] }[];
  directoryIdentity: number[];
  references: Awaited<ReturnType<typeof inspectEvidenceReferences>>;
  digest: string;
  scan?: Awaited<ReturnType<typeof inspectEvidenceReferences>>["scan"];
  cleanupWindow: { required: true; agreement: string | null };
  continuation?: { cwd: string; argv: string[] };
  removed: string[];
  failed: { path: string; reason: string }[];
}

const sessionContinuation = z
  .object({
    name: z.string().min(1),
    project: z.string().min(1),
    blockers: z.array(z.string()),
    directoryIdentity: z.array(z.number().finite()).length(2),
  })
  .passthrough();

async function previewSession(
  name: string,
  project: string,
  options: Pick<RmOptions, "confirm" | "continue" | "exclusiveWindow"> = {},
  continued?: EvidenceScanState,
  consume?: (
    preview: SessionPreview,
    checkpoint: EvidenceScanCheckpoint,
  ) => Promise<void>,
): Promise<SessionPreview> {
  assertSafeName(project, "project bucket");
  const dir = safePath(teamworkRoot(), path.join(project, name));
  const previous = continued
    ? sessionContinuation.parse(continued.input)
    : undefined;
  if (previous && (previous.name !== name || previous.project !== project))
    throw new Error("Session continuation names another original session");
  const directory = fs.lstatSync(dir, { throwIfNoEntry: false });
  if (
    (!directory && !continued?.removedDirectory) ||
    (directory && (!directory.isDirectory() || directory.isSymbolicLink()))
  )
    throw new Error(
      "Session directory is unavailable or redirected; preserve the evidence",
    );
  const directoryIdentity = directory
    ? [directory.dev, directory.ino]
    : previous?.directoryIdentity;
  if (!directoryIdentity)
    throw new Error(
      "Session continuation lost its original directory identity",
    );
  const blockers: string[] = [];
  if (
    readBatchReservations(projectDir(project)).some(
      (item) => item.sessionId === name,
    )
  )
    blockers.push(
      "Batch capacity reservation is unresolved; reconcile it first",
    );
  if (directory && hasLiveWorker(dir))
    blockers.push(
      "Live, pending or unverified teammate; use native kill/reconcile independently",
    );
  const entries = directory ? fs.readdirSync(dir).sort() : [];
  if (entries.length > 2048)
    throw new Error("Session member inspection limit exceeded");
  let bytes = 0;
  const files: SessionPreview["files"] = [];
  for (const entry of entries) {
    if (entry === `${name}.lock`) continue;
    const file = safePath(dir, entry);
    const info = fs.lstatSync(file);
    if (
      !info.isFile() ||
      !/^(events\.jsonl(?:\.lifecycle(?:\.cursor)?)?|\.seq|[A-Za-z0-9._-]+\.(log|pid|worker-pid|worker-identity|inbox-cursor|interrupt-cursor|session-id|thread-id|shutdown-reason|system-prompt\.md))$/.test(
        entry,
      )
    ) {
      blockers.push(`Unknown or nonregular session member: ${entry}`);
      continue;
    }
    bytes += info.size;
    if (bytes > 128 * 1024 * 1024)
      throw new Error("Session byte inspection limit exceeded");
    files.push({
      path: entry,
      fingerprint: evidenceFileFingerprint(file),
    });
  }
  for (const removed of continued?.removed ?? []) {
    if (
      path.dirname(removed.path) !== dir ||
      files.some((file) => path.join(dir, file.path) === removed.path)
    )
      throw new Error(
        "A removed session member reappeared or changed its owning directory",
      );
    bytes += removed.fingerprint[2];
    files.push({
      path: path.basename(removed.path),
      fingerprint: removed.fingerprint,
    });
  }
  if (bytes > 128 * 1024 * 1024)
    throw new Error("Session byte inspection limit exceeded");
  files.sort((left, right) =>
    left.path < right.path ? -1 : left.path > right.path ? 1 : 0,
  );
  const log = eventsPath(name, project);
  let cwd: string;
  if (continued?.removed.some((item) => item.path === log)) {
    if (
      !previous ||
      !continued.targets.every((file) =>
        continued.removed.some((item) => item.path === file),
      )
    )
      throw new Error(
        "Session creation log was removed before all of its original members",
      );
    cwd = continued.project;
    blockers.push(...previous.blockers);
  } else {
    const events = parseTeamworkEvents(fs.readFileSync(log), log);
    const created = events[0];
    if (created?.kind !== "create" || typeof created.cwd !== "string")
      throw new Error(
        "Session creation identity is missing or invalid; preserve evidence",
      );
    cwd = path.resolve(created.cwd);
    const projection = reduceCoordinationState(events);
    if (
      projection.issues.length ||
      projection.leases.length ||
      projection.batches.some(
        (batch) => !isCleanupEligibleState(batch.state),
      ) ||
      projection.attempts.some((attempt) => !attempt.terminal) ||
      projection.teammates.some((teammate) => !teammate.terminal)
    )
      blockers.push(
        "Coordination evidence still supports review, execution or recovery",
      );
  }
  if (project !== GLOBAL_PROJECT_KEY && projectKey(cwd) !== project)
    blockers.push("Creation cwd does not match the session project bucket");
  try {
    blockers.push(
      ...providerSessionLeasesFor(cwd, name).map(
        (thread) =>
          `Native provider lease still owns this session's original evidence: ${thread}`,
      ),
    );
  } catch (error) {
    blockers.push(
      `Cannot verify native provider leases: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const makePreview = (
    references: Awaited<ReturnType<typeof inspectEvidenceReferences>>,
  ): SessionPreview => {
    const protectedReasons = [...blockers];
    if (!references.complete) protectedReasons.push(...references.issues);
    protectedReasons.push(
      ...references.protected.map(
        (reference) => `${reference.role}: ${reference.source}`,
      ),
    );
    const value = {
      status: !references.complete
        ? ("partial" as const)
        : ("preview" as const),
      name,
      project,
      cwd,
      eligible: !protectedReasons.length,
      blockers: protectedReasons,
      files,
      directoryIdentity,
      references,
    };
    return {
      ...value,
      cleanupWindow: { required: true, agreement: null },
      removed: [],
      failed: [],
      digest: evidenceDigest({
        ...value,
        references: evidenceReferenceIdentity(references),
      }),
    };
  };
  let outcome: SessionPreview | undefined;
  let references: Awaited<ReturnType<typeof inspectEvidenceReferences>>;
  if (
    !fs.existsSync(cwd) ||
    !fs.lstatSync(cwd).isDirectory() ||
    fs.realpathSync(cwd) !== cwd
  ) {
    references = {
      scope: [cwd],
      complete: false,
      protected: [],
      mentions: [],
      issues: ["Owning project is unavailable or redirected"],
    };
  } else {
    references = await inspectEvidenceReferences(
      cwd,
      files.map((item) => path.join(dir, item.path)),
      name,
      {
        continue: options.continue,
        operation: "session",
        stage: options.confirm === undefined ? "preview" : "confirm",
        input: {
          name,
          project,
          files,
          directoryIdentity,
          blockers,
          confirmation: options.confirm ?? null,
          exclusiveWindow: options.exclusiveWindow ?? null,
        },
        consume: async (references, checkpoint) => {
          outcome = makePreview(references);
          await consume?.(outcome, checkpoint);
        },
      },
    );
  }
  const value = outcome ?? makePreview(references);
  return {
    ...value,
    references,
    scan: references.scan,
    ...(references.scan?.next_cursor
      ? {
          continuation: {
            cwd,
            argv: [
              "trellis",
              "teamwork",
              "rm",
              name,
              "--project",
              project,
              "--continue",
              references.scan.next_cursor,
              ...(options.confirm ? ["--confirm", options.confirm] : []),
              ...(options.exclusiveWindow
                ? ["--exclusive-window", options.exclusiveWindow]
                : []),
            ],
          },
        }
      : {}),
  };
}

export async function teamworkSessionRm(
  name: string,
  opts: RmOptions = {},
): Promise<SessionPreview> {
  const continued = opts.continue
    ? readEvidenceContinuation(process.cwd(), opts.continue, "session")
    : undefined;
  const previous = continued
    ? sessionContinuation.parse(continued.input)
    : undefined;
  if (previous && previous.name !== name)
    throw new Error("Session continuation names another original session");
  const project =
    opts.project ??
    previous?.project ??
    resolveExistingTeamworkSession(name, {
      scope: parseTeamworkSessionScope(opts.scope),
    }).project;
  const dir = sessionDir(name, project);
  if (!fs.existsSync(dir) && !continued?.removedDirectory) {
    throw new Error(`Teamwork session '${name}' not found at ${dir}`);
  }
  let windowProject = continued?.project;
  const execute = async (
    assertWindowHeld: () => void,
  ): Promise<SessionPreview> =>
    withLock(path.join(projectDir(project), ".worker-guard.lock"), async () => {
      const sessionLock = lockPath(name, project);
      const handle = continued?.removedDirectory
        ? undefined
        : await acquireLock(sessionLock);
      try {
        return await previewSession(
          name,
          project,
          opts,
          continued,
          async (preview, checkpoint) => {
            if (windowProject && preview.cwd !== windowProject)
              throw new Error(
                "Session owning project changed before exclusive cleanup",
              );
            if (opts.confirm !== undefined) {
              if (opts.confirm !== preview.digest)
                throw new Error(
                  "Session cleanup preview changed; inspect a fresh digest",
                );
              if (!preview.eligible)
                throw new Error(
                  `Session evidence protected: ${preview.blockers.join("; ")}`,
                );
              if (opts.exclusiveWindow) {
                assertWindowHeld();
                preview.cleanupWindow.agreement = opts.exclusiveWindow;
                preview.removed = checkpoint.removed.map((item) =>
                  path.basename(item.path),
                );
                const ordered = preview.files
                  .slice()
                  .sort((left, right) =>
                    left.path === "events.jsonl"
                      ? 1
                      : right.path === "events.jsonl"
                        ? -1
                        : left.path < right.path
                          ? -1
                          : left.path > right.path
                            ? 1
                            : 0,
                  );
                for (const item of ordered) {
                  const file = safePath(dir, item.path);
                  if (
                    checkpoint.removed.some((removed) => removed.path === file)
                  )
                    continue;
                  try {
                    assertWindowHeld();
                    checkpoint.remove(file, item.fingerprint);
                    preview.removed.push(item.path);
                  } catch (error) {
                    preview.status = "partial";
                    preview.failed.push({
                      path: item.path,
                      reason:
                        error instanceof Error ? error.message : String(error),
                    });
                    return;
                  }
                }
                try {
                  assertWindowHeld();
                  if (!checkpoint.removedDirectory) {
                    if (handle) releaseLock(sessionLock, handle);
                    checkpoint.removeDirectory(dir, preview.directoryIdentity);
                  }
                  checkpoint.finish();
                  preview.status = "removed";
                } catch (error) {
                  preview.status = "partial";
                  preview.failed.push({
                    path: ".",
                    reason:
                      error instanceof Error ? error.message : String(error),
                  });
                }
              }
            }
          },
        );
      } finally {
        if (handle) releaseLock(sessionLock, handle);
      }
    });
  let result: SessionPreview;
  if (opts.confirm !== undefined && opts.exclusiveWindow) {
    if (!windowProject) {
      const log = eventsPath(name, project);
      if (fs.lstatSync(log).size > 128 * 1024 * 1024)
        throw new Error("Session byte inspection limit exceeded");
      const created = parseTeamworkEvents(fs.readFileSync(log), log)[0];
      if (created?.kind !== "create" || typeof created.cwd !== "string")
        throw new Error(
          "Session creation identity is missing or invalid; preserve evidence",
        );
      windowProject = path.resolve(created.cwd);
    }
    result = await withEvidenceWindow(
      windowProject,
      opts.exclusiveWindow,
      execute,
    );
  } else {
    result = await execute(() => undefined);
  }
  if (!opts.force) {
    console.log(JSON.stringify(result));
  }
  return result;
}

export interface PruneOptions {
  all?: boolean;
  empty?: boolean;
  idleMs?: number;
  /** Remove only Teamwork Sessions marked `ephemeral: true` in their create event. */
  ephemeral?: boolean;
  dryRun?: boolean;
  yes?: boolean;
  confirm?: string;
  exclusiveWindow?: string;
  keep?: string[];
  scope?: string;
}

interface PruneResult {
  digest: string;
  removed: number;
  candidates: SessionPreview[];
  results?: {
    name: string;
    project: string;
    result?: SessionPreview;
    error?: string;
  }[];
}

export async function teamworkSessionPrune(
  opts: PruneOptions,
): Promise<PruneResult | undefined> {
  // The filter flags are mutually exclusive — combining them gives a
  // silently-ignored second filter under the else-if chain below. Catch
  // that up front so the user knows which one would have applied.
  const modes = [
    opts.ephemeral && "--ephemeral",
    opts.all && "--all",
    opts.empty && "--empty",
    opts.idleMs !== undefined && "--idle",
  ].filter(Boolean);
  if (modes.length > 1) {
    throw new Error(
      `prune flags are mutually exclusive: ${modes.join(" / ")}. Pick one.`,
    );
  }

  const scope = parseTeamworkSessionScope(opts.scope);
  const cwd =
    scope === "project" && !process.env.TRELLIS_TEAMWORK_PROJECT
      ? process.cwd()
      : undefined;
  const root = teamworkRoot();
  if (!fs.existsSync(root)) {
    console.log("(no Teamwork sessions)");
    return;
  }

  const keep = new Set(opts.keep ?? []);
  const candidates: {
    name: string;
    project: string;
    reason: string;
    lastTs?: string;
    eventsDigest: string;
    preview: SessionPreview;
  }[] = [];

  const projects =
    scope === "global"
      ? [GLOBAL_PROJECT_KEY]
      : scope === "project"
        ? currentProjectBuckets()
        : listProjects();
  // Unscoped prune stays repo-wide by design; users want to clean across
  // projects with one command.
  for (const project of projects) {
    const dir = projectDir(project);
    let entries: string[];
    try {
      entries = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.startsWith(".")) continue; // skip .bucket marker
      if (keep.has(name)) continue;
      if (
        scope === "project" &&
        cwd !== undefined &&
        !isTeamworkSessionInProject(name, project, cwd)
      )
        continue;
      const chDir = sessionDir(name, project);
      try {
        if (!fs.statSync(chDir).isDirectory()) continue;
      } catch {
        continue;
      }
      // Preserve live, pending, or unreadable runtime evidence.

      const eventsFile = eventsPath(name, project);
      let totalEvents = 0;
      let lastTs: string | undefined;
      let ephemeralFlag = false;
      let eventsDigest: string;
      try {
        const bytes = fs.readFileSync(eventsFile);
        eventsDigest = createHash("sha256").update(bytes).digest("hex");
        const events = parseTeamworkEvents(bytes, eventsFile);
        totalEvents = events.length;
        ephemeralFlag = events[0]?.ephemeral === true;
        lastTs = events.at(-1)?.ts;
        if (typeof lastTs !== "string" || Number.isNaN(Date.parse(lastTs)))
          continue;
      } catch {
        continue;
      }

      let reason: string | null = null;
      if (opts.ephemeral) {
        if (ephemeralFlag) reason = "ephemeral";
      } else if (opts.all) {
        reason = "all";
      } else if (opts.empty && totalEvents <= 1) {
        reason = "empty";
      } else if (opts.idleMs !== undefined && lastTs) {
        const age = Date.now() - Date.parse(lastTs);
        if (age >= opts.idleMs) reason = `idle ${Math.round(age / 60_000)}m`;
      }
      if (reason) {
        try {
          const preview = await teamworkSessionRm(name, {
            project,
            force: true,
          });
          candidates.push({
            name,
            project,
            reason,
            lastTs,
            eventsDigest,
            preview,
          });
        } catch (error) {
          console.error(
            `Preserved ${project}/${name}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
  }

  if (candidates.length === 0) {
    console.log("(nothing to prune)");
    return;
  }
  const deletable = candidates.filter((item) => item.preview.eligible);

  // Show what we're about to do
  for (const c of candidates) {
    const last = c.lastTs ? c.lastTs.slice(0, 19).replace("T", " ") : "-";
    console.log(`  ${c.name.padEnd(24)}  ${last}  (${c.reason})`);
  }

  const digest = evidenceDigest(
    candidates.map((item) => ({
      name: item.name,
      project: item.project,
      digest: item.preview.digest,
    })),
  );
  console.log(
    JSON.stringify({
      status: "preview",
      digest,
      candidates: candidates.map((item) => item.preview),
    }),
  );
  if (opts.dryRun || !opts.yes) {
    console.log(
      `\n(dry-run) would remove ${deletable.length} Teamwork session(s)`,
    );
    return {
      digest,
      removed: 0,
      candidates: candidates.map((item) => item.preview),
    };
  }
  if (opts.confirm !== digest)
    throw new Error(
      "Prune requires --yes and the exact current --confirm digest",
    );

  let removed = 0;
  const results: NonNullable<PruneResult["results"]> = [];
  for (const c of candidates) {
    if (!c.preview.eligible) {
      results.push({ name: c.name, project: c.project, result: c.preview });
      continue;
    }
    try {
      const result = await teamworkSessionRm(c.name, {
        project: c.project,
        force: true,
        confirm: c.preview.digest,
        exclusiveWindow: opts.exclusiveWindow,
      });
      results.push({ name: c.name, project: c.project, result });
      if (result.status === "removed") removed++;
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      results.push({ name: c.name, project: c.project, error });
      console.error(`  failed to remove ${c.name}: ${error}`);
    }
  }
  const result: PruneResult = {
    digest,
    removed,
    candidates: candidates.map((item) => item.preview),
    results,
  };
  console.log(JSON.stringify(result));
  console.log(`\nRemoved ${removed}/${deletable.length} Teamwork session(s)`);
  return result;
}

function hasLiveWorker(dir: string): boolean {
  try {
    for (const f of fs.readdirSync(dir)) {
      if (
        f.endsWith(".spawnlock") ||
        f.endsWith(".reservation") ||
        f.endsWith(".config")
      )
        return true;
      if (!f.endsWith(".pid") && !f.endsWith(".worker-pid")) continue;
      const pid = Number(fs.readFileSync(path.join(dir, f), "utf-8").trim());
      if (!Number.isSafeInteger(pid) || pid <= 0 || pidAlive(pid)) return true;
    }
  } catch {
    return true;
  }
  return false;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}
