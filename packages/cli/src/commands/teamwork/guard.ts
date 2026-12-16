/**
 * Teamwork teammate process guard policy.
 *
 * Resolves idle-cleanup TTL and live-teammate budget from CLI flag /
 * environment / project config / built-in defaults (in that precedence
 * order), then scans the live teammate registry inside a project bucket
 * to enforce both constraints at spawn time.
 *
 * Boundary: this module lives in the CLI runtime layer. Core owns
 * worker activity / `idleSince` projection; the supervisor owns process
 * launch + signals. The guard only consumes that durable state and
 * sends OS signals through pid files.
 */

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  reduceWorkerRegistry,
  type TeamworkEvent,
  type WorkerState,
} from "@pennixrv/trellis-core/teamwork";

import { DIR_NAMES } from "../../constants/paths.js";

import {
  sessionDir,
  teamworkRoot,
  currentProjectKey,
  isSafeName,
  projectDir,
  workerFile,
} from "./store/paths.js";
import { parseDuration } from "./wait.js";
import { readBatchReservations } from "./batch-reservation.js";
import { processBirthGone, readProcessIdentity } from "./process-identity.js";
import {
  unknownProviderExitSuffix,
  workerScopeSuffix,
} from "./process-scope.js";
import { readCoordinationConfig } from "./coordination.js";

/** Built-in default idle-cleanup TTL for spawned teammates (5 minutes). */
export const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000;

/** Built-in default live-teammate budget per project/scope. */
export const DEFAULT_MAX_LIVE_TEAMMATES = 8;

/** Env var override for the idle-cleanup TTL. */
export const ENV_IDLE_TIMEOUT = "TRELLIS_TEAMWORK_IDLE_TIMEOUT";

/** Env var override for the live-teammate budget. */
export const ENV_MAX_LIVE_TEAMMATES = "TRELLIS_TEAMWORK_MAX_LIVE_TEAMMATES";

export interface TeammateGuardConfig {
  /** Idle-cleanup TTL in ms. `0` disables idle cleanup for new spawns. */
  idleTimeoutMs: number;
  /** Live-teammate budget. `0` disables the spawn-time budget check. */
  maxLiveWorkers: number;
}

export interface ResolveGuardOptions {
  /** CLI `--idle-timeout` value (already millisecond-parsed). */
  flagIdleTimeoutMs?: number;
  /** CLI `--max-live-teammates` value. */
  flagMaxLiveWorkers?: number;
  /** Override cwd for config lookup (default `process.cwd()`). */
  cwd?: string;
  /** Override env source (default `process.env`). */
  env?: NodeJS.ProcessEnv;
}

/**
 * Resolve the effective guard policy. Precedence:
 *   1. CLI flag (`flag*Ms` / `flagMaxLiveWorkers`)
 *   2. environment variable
 *   3. `.trellis/teamwork.json` resources (legacy YAML before migration)
 *   4. built-in default constant
 */
export function resolveTeammateGuardConfig(
  opts: ResolveGuardOptions = {},
): TeammateGuardConfig {
  const cwd = opts.cwd ?? process.cwd();
  const env = opts.env ?? process.env;
  const fromConfig = loadTeammateGuardConfig(cwd);
  const coordination = readCoordinationConfig(cwd);

  const idleTimeoutMs = pickNonNegativeMs(
    opts.flagIdleTimeoutMs,
    parseEnvDuration(env[ENV_IDLE_TIMEOUT], ENV_IDLE_TIMEOUT),
    fromConfig?.idleTimeoutMs,
    DEFAULT_IDLE_TTL_MS,
  );
  const maxLiveWorkers = pickNonNegativeInt(
    opts.flagMaxLiveWorkers,
    parseEnvInt(env[ENV_MAX_LIVE_TEAMMATES], ENV_MAX_LIVE_TEAMMATES),
    coordination.legacy
      ? fromConfig?.maxLiveWorkers
      : coordination.config.resources.max_live_teammates,
    DEFAULT_MAX_LIVE_TEAMMATES,
  );
  const projectCap = coordination.config.resources.max_live_teammates;
  if (
    !coordination.legacy &&
    projectCap > 0 &&
    (maxLiveWorkers === 0 || maxLiveWorkers > projectCap)
  )
    throw new Error(
      `Runtime override expands the owning project's live teammate budget (${projectCap})`,
    );

  return { idleTimeoutMs, maxLiveWorkers };
}

function pickNonNegativeMs(...candidates: (number | undefined)[]): number {
  for (const c of candidates) {
    if (c === undefined) continue;
    if (!Number.isFinite(c) || c < 0) {
      throw new Error(
        `Idle timeout must be a non-negative duration (got ${c})`,
      );
    }
    return c;
  }
  return DEFAULT_IDLE_TTL_MS;
}

function pickNonNegativeInt(...candidates: (number | undefined)[]): number {
  for (const c of candidates) {
    if (c === undefined) continue;
    if (!Number.isInteger(c) || c < 0) {
      throw new Error(
        `Max live teammates must be a non-negative integer (got ${c})`,
      );
    }
    return c;
  }
  return DEFAULT_MAX_LIVE_TEAMMATES;
}

function parseEnvDuration(
  raw: string | undefined,
  envName: string,
): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  try {
    return parseDuration(raw);
  } catch (err) {
    throw new Error(
      `${envName}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

function parseEnvInt(
  raw: string | undefined,
  envName: string,
): number | undefined {
  if (raw === undefined || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0) {
    throw new Error(`${envName} must be a non-negative integer (got '${raw}')`);
  }
  return n;
}

interface ProjectGuardConfig {
  idleTimeoutMs?: number;
  maxLiveWorkers?: number;
}

/**
 * Parse the `teamwork.teammate_guard` section out of `.trellis/config.yaml`.
 * Mirrors the lightweight line-scanner used elsewhere in update.ts so we
 * don't pull in a YAML dependency just for this two-field section.
 */
export function loadTeammateGuardConfig(
  cwd: string,
): ProjectGuardConfig | undefined {
  const configPath = path.join(cwd, DIR_NAMES.WORKFLOW, "config.yaml");
  if (!fs.existsSync(configPath)) return undefined;
  let content: string;
  try {
    content = fs.readFileSync(configPath, "utf-8");
  } catch {
    return undefined;
  }
  return parseTeammateGuardSection(content);
}

/** Exposed for unit tests. */
export function parseTeammateGuardSection(
  content: string,
): ProjectGuardConfig | undefined {
  const lines = content.split("\n");
  let inTeamwork = false;
  let inGuard = false;
  const found: ProjectGuardConfig = {};
  let any = false;

  for (const raw of lines) {
    const line = raw.replace(/\r$/, "");
    const trimmed = line.trimEnd();
    if (trimmed === "" || trimmed.trimStart().startsWith("#")) continue;

    if (/^teamwork:\s*$/.test(trimmed)) {
      inTeamwork = true;
      inGuard = false;
      continue;
    }
    if (inTeamwork && /^ {2}teammate_guard:\s*$/.test(trimmed)) {
      inGuard = true;
      continue;
    }
    if (inGuard) {
      const idle = trimmed.match(/^ {4}idle_timeout:\s*(.+)$/);
      if (idle) {
        const val = stripValue(idle[1]);
        found.idleTimeoutMs = parseGuardDuration(val, "idle_timeout");
        any = true;
        continue;
      }
      const max = trimmed.match(/^ {4}max_live_teammates:\s*(.+)$/);
      if (max) {
        const val = stripValue(max[1]);
        const n = Number(val);
        if (!Number.isInteger(n) || n < 0) {
          throw new Error(
            `teamwork.teammate_guard.max_live_teammates must be a non-negative integer (got '${val}')`,
          );
        }
        found.maxLiveWorkers = n;
        any = true;
        continue;
      }
      // Anything else at the same indent (or shallower) ends the section.
      if (!/^ {4}\S/.test(line)) {
        inGuard = false;
      }
    }
    if (inTeamwork && /^\S/.test(line) && !/^teamwork:\s*$/.test(trimmed)) {
      inTeamwork = false;
      inGuard = false;
    }
  }

  return any ? found : undefined;
}

function stripValue(s: string): string {
  return s
    .trim()
    .replace(/\s*#.*$/, "")
    .trim()
    .replace(/^['"]|['"]$/g, "");
}

function parseGuardDuration(raw: string, key: string): number {
  // Allow bare integer = milliseconds (so `0` disables cleanly).
  const asInt = Number(raw);
  if (Number.isFinite(asInt) && /^\d+$/.test(raw)) {
    if (asInt < 0) {
      throw new Error(
        `teamwork.teammate_guard.${key} must be non-negative (got '${raw}')`,
      );
    }
    // Bare integer 0 = disabled; >0 with no unit = milliseconds.
    return asInt;
  }
  try {
    return parseDuration(raw) ?? 0;
  } catch (err) {
    throw new Error(
      `teamwork.teammate_guard.${key}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Live worker observed inside the spawn-time guard scan.
 */
export interface LiveWorker {
  sessionId: string;
  workerId: string;
  state: WorkerState;
  /** Supervisor pid that owns this worker, when readable + alive. */
  supervisorPid?: number;
  /** True when the OS command line still looks like this worker's supervisor. */
  supervisorVerified?: boolean;
  /** Worker child pid, when readable. */
  workerPid?: number;
  batchReservation?: true;
}

export interface ScanLiveWorkersOptions {
  /** Project bucket key (default current). */
  projectKey?: string;
  /** Override the Teamwork root scan (default uses real teamworkRoot()). */
  root?: string;
  /** Override supervisor process verification (used by tests). */
  isSupervisorProcess?: (
    pid: number,
    sessionId: string,
    worker: string,
  ) => boolean;
}

const firstAdmissionPrefix = ".first-admission-";

/** Publish waiting first work before it competes for the shared budget lock. */
export async function withFirstAdmission<T>(
  bucket: string,
  admit: () => Promise<T>,
): Promise<T> {
  if (process.platform !== "linux") return admit();
  const identity = readProcessIdentity(process.pid);
  if (!identity)
    throw new Error("Cannot verify first-admission process identity");
  const ticket = path.join(
    bucket,
    `${firstAdmissionPrefix}${identity}.${randomUUID()}`,
  );
  fs.closeSync(fs.openSync(ticket, "wx", 0o600));
  try {
    return await admit();
  } finally {
    fs.unlinkSync(ticket);
  }
}

export function hasWaitingFirstAdmission(bucket: string): boolean {
  for (const entry of fs.readdirSync(bucket, { withFileTypes: true })) {
    if (!entry.name.startsWith(firstAdmissionPrefix)) continue;
    const ticket = /^((\d+):[a-f0-9-]+:\d+)\.[a-f0-9-]{36}$/.exec(
      entry.name.slice(firstAdmissionPrefix.length),
    );
    if (
      !entry.isFile() ||
      !ticket ||
      !processBirthGone(Number(ticket[2]), ticket[1])
    )
      return true;
  }
  return false;
}

/**
 * Enumerate workers whose supervisor or child still occupies capacity across
 * every Teamwork Session in the given project bucket.
 */
export function scanLiveWorkers(
  opts: ScanLiveWorkersOptions = {},
): LiveWorker[] {
  const project = opts.projectKey ?? currentProjectKey();
  const bucket = opts.root
    ? path.join(opts.root, project)
    : projectDir(project);
  if (!fs.existsSync(bucket)) return [];

  const entries = fs.readdirSync(bucket);

  const out: LiveWorker[] = readBatchReservations(bucket).flatMap(
    (reservation) =>
      Array.from(
        { length: reservation.remaining ?? reservation.capacity },
        (_, slot) => ({
          sessionId: reservation.sessionId,
          workerId: `batch:${reservation.batchId}:${slot}`,
          batchReservation: true as const,
          state: {
            workerId: `batch:${reservation.batchId}:${slot}`,
            lifecycle: "starting" as const,
            terminal: false,
            activity: "idle" as const,
            pendingMessageCount: 0,
            inboxPolicy: "explicitOnly" as const,
            updatedAt: new Date(0).toISOString(),
            lastSeq: 0,
          },
        }),
      ),
  );
  for (const entry of entries) {
    if (entry.startsWith(".")) continue;
    // Stores created before name validation may hold directories with
    // now-invalid names (spaces, CJK, ...). They can never host workers —
    // skip them instead of letting workerFile/sessionDir throw mid-scan.
    if (!isSafeName(entry)) continue;
    const dir = path.join(bucket, entry);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const events = path.join(dir, "events.jsonl");
    if (!fs.existsSync(events)) continue;
    const workers = reduceWorkerRegistry(readFileEventsSync(events)).workers;
    for (const state of workers) {
      const supervisorPid = readPid(
        workerFile(entry, state.workerId, "pid", project),
      );
      const workerPid = readPid(
        workerFile(entry, state.workerId, "worker-pid", project),
      );
      const supervisorAlive =
        supervisorPid !== undefined && pidAlive(supervisorPid);
      const workerAlive = workerPid !== undefined && pidAlive(workerPid);
      if (!supervisorAlive && !workerAlive) continue;
      const supervisorVerified =
        supervisorAlive &&
        (opts.isSupervisorProcess
          ? opts.isSupervisorProcess(supervisorPid, entry, state.workerId)
          : isSupervisorProcess(supervisorPid, entry, state.workerId));
      out.push({
        sessionId: entry,
        workerId: state.workerId,
        state,
        ...(supervisorAlive ? { supervisorPid } : {}),
        supervisorVerified,
        ...(workerPid !== undefined ? { workerPid } : {}),
      });
    }
    for (const state of readReservationWorkers(entry, project)) {
      if (
        out.some((w) => w.sessionId === entry && w.workerId === state.workerId)
      ) {
        continue;
      }
      const supervisorPid = readPid(
        workerFile(entry, state.workerId, "pid", project),
      );
      const alive = supervisorPid !== undefined && pidAlive(supervisorPid);
      const scopeFile = workerFile(
        entry,
        state.workerId,
        workerScopeSuffix,
        project,
      );
      const unknownExit = workerFile(
        entry,
        state.workerId,
        unknownProviderExitSuffix,
        project,
      );
      if (
        !alive &&
        !fs.lstatSync(scopeFile, { throwIfNoEntry: false }) &&
        !fs.lstatSync(unknownExit, { throwIfNoEntry: false })
      )
        continue;
      const supervisorVerified =
        alive &&
        (opts.isSupervisorProcess
          ? opts.isSupervisorProcess(supervisorPid, entry, state.workerId)
          : isSupervisorProcess(supervisorPid, entry, state.workerId));
      out.push({
        sessionId: entry,
        workerId: state.workerId,
        state,
        ...(alive ? { supervisorPid } : {}),
        supervisorVerified,
      });
    }
  }
  return out;
}

function readReservationWorkers(
  sessionId: string,
  project: string,
): WorkerState[] {
  const dir = sessionDir(sessionId, project);
  let files: string[];
  try {
    files = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const held = new Set<string>();
  for (const file of files) {
    const suffix = [
      ".reservation",
      `.${workerScopeSuffix}`,
      `.${unknownProviderExitSuffix}`,
    ].find((value) => file.endsWith(value));
    if (!suffix) continue;
    const worker = file.slice(0, -suffix.length);
    if (isSafeName(worker)) held.add(worker);
  }
  return [...held].map((worker) => ({
    workerId: worker,
    lifecycle: "starting",
    terminal: false,
    activity: "idle",
    pendingMessageCount: 0,
    inboxPolicy: "explicitOnly",
    updatedAt: new Date(0).toISOString(),
    lastSeq: 0,
  }));
}

function readFileEventsSync(file: string): TeamworkEvent[] {
  const text = fs.readFileSync(file, "utf-8");
  const events: TeamworkEvent[] = [];
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    try {
      events.push(JSON.parse(line) as TeamworkEvent);
    } catch {
      continue;
    }
  }
  return events;
}

function readPid(p: string): number | undefined {
  try {
    const n = Number(fs.readFileSync(p, "utf-8").trim());
    return Number.isFinite(n) && n > 0 ? n : undefined;
  } catch {
    return undefined;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

export function isSupervisorProcess(
  pid: number,
  sessionId: string,
  worker: string,
): boolean {
  if (process.platform === "win32") return false;
  try {
    const command = execFileSync("ps", ["-p", String(pid), "-o", "command="], {
      encoding: "utf-8",
      timeout: 1000,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const pattern = new RegExp(
      [
        "(?:^|\\s)teamwork\\s+__supervisor\\s+",
        escapeRegExp(sessionId),
        "\\s+",
        escapeRegExp(worker),
        "(?:\\s|$)",
      ].join(""),
    );
    return pattern.test(command);
  } catch {
    return false;
  }
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Pure predicate: is this live worker eligible for idle-cleanup right
 * now? Mid-turn workers and workers without `idleSince` (e.g. they
 * never spawned cleanly) are never killed by the guard.
 */
export function isIdleCleanupEligible(
  live: LiveWorker,
  idleTimeoutMs: number,
  now: number,
): boolean {
  if (idleTimeoutMs <= 0) return false;
  const { state } = live;
  if (state.activity !== "idle") return false;
  if (!state.idleSince) return false;
  if (state.terminal) return false;
  const idleSinceMs = Date.parse(state.idleSince);
  if (!Number.isFinite(idleSinceMs)) return false;
  return now - idleSinceMs >= idleTimeoutMs;
}

export interface CleanupResult {
  killed: LiveWorker[];
  failed: { worker: LiveWorker; error: string }[];
}

/**
 * Kill workers whose idle TTL has expired. Writes a one-shot shutdown
 * reason sidecar before signalling the supervisor so the supervisor's
 * existing shutdown funnel emits the single terminal `killed` event.
 *
 * Returns the workers that were signalled. Failures are collected — a
 * dead pid or read race is not fatal; the next scan re-evaluates.
 */
export async function cleanupExpiredIdleWorkers(
  candidates: LiveWorker[],
  idleTimeoutMs: number,
  opts: { project?: string; now?: number } = {},
): Promise<CleanupResult> {
  const result: CleanupResult = { killed: [], failed: [] };
  if (idleTimeoutMs <= 0) return result;
  const now = opts.now ?? Date.now();

  for (const live of candidates) {
    if (!isIdleCleanupEligible(live, idleTimeoutMs, now)) continue;
    try {
      const project = opts.project ?? currentProjectKey();
      if (
        live.supervisorPid === undefined ||
        live.supervisorVerified !== true ||
        !pidAlive(live.supervisorPid)
      ) {
        continue;
      }
      const reasonFile = workerFile(
        live.sessionId,
        live.workerId,
        "shutdown-reason",
        project,
      );
      fs.writeFileSync(reasonFile, "idle-timeout\n", "utf-8");
      try {
        process.kill(live.supervisorPid, "SIGTERM");
      } catch (err) {
        try {
          fs.unlinkSync(reasonFile);
        } catch {
          // already gone
        }
        throw err;
      }
      result.killed.push(live);
    } catch (err) {
      result.failed.push({
        worker: live,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return result;
}

export interface EnforceBudgetInput {
  /** Project bucket key (default current). */
  projectKey?: string;
  /** Override the Teamwork root scan path (used by tests). */
  root?: string;
  /** Effective guard policy. */
  policy: TeammateGuardConfig;
  /** Override `now` for deterministic tests. */
  now?: number;
  /** Override supervisor process verification (used by tests). */
  isSupervisorProcess?: ScanLiveWorkersOptions["isSupervisorProcess"];
}

export interface EnforceBudgetResult {
  /** Workers killed by expired-idle cleanup during this enforcement. */
  cleaned: LiveWorker[];
  /** Live workers remaining after cleanup. */
  remaining: LiveWorker[];
  /** True when a new spawn is allowed; false when budget is exceeded. */
  allowed: boolean;
}

/**
 * Run the spawn-time guard for a project bucket. Cleans expired idle
 * workers, re-scans, then decides whether the live worker budget has
 * room for one more spawn.
 */
export async function enforceSpawnBudget(
  input: EnforceBudgetInput,
): Promise<EnforceBudgetResult> {
  const project = input.projectKey ?? currentProjectKey();
  const scanOpts: ScanLiveWorkersOptions = {
    projectKey: project,
    ...(input.root !== undefined ? { root: input.root } : {}),
    ...(input.isSupervisorProcess !== undefined
      ? { isSupervisorProcess: input.isSupervisorProcess }
      : {}),
  };

  const initial = scanLiveWorkers(scanOpts);

  const cleanup = await cleanupExpiredIdleWorkers(
    initial,
    input.policy.idleTimeoutMs,
    { project, ...(input.now !== undefined ? { now: input.now } : {}) },
  );

  // Sending SIGTERM does not release capacity; only a native exit does.
  const remaining = cleanup.killed.length ? scanLiveWorkers(scanOpts) : initial;

  const allowed =
    input.policy.maxLiveWorkers <= 0 ||
    remaining.length < input.policy.maxLiveWorkers;

  return { cleaned: cleanup.killed, remaining, allowed };
}

/** Build a multi-line, actionable overflow error string. */
export function formatBudgetOverflowError(args: {
  projectKey: string;
  live: LiveWorker[];
  limit: number;
}): string {
  const { projectKey, live, limit } = args;
  const header = `Live teammate budget exhausted for project '${projectKey}': ${live.length}/${limit} live teammate(s).`;
  const rows = live
    .map((w) => {
      const provider = w.state.provider ?? "?";
      const lifecycle = w.state.lifecycle;
      const activity = w.state.activity;
      const pid = w.supervisorPid ?? "?";
      const verified =
        w.supervisorVerified === false ? " supervisor=unverified" : "";
      return `  • session='${w.sessionId}' teammate='${w.workerId}' provider=${provider} lifecycle=${lifecycle} activity=${activity} pid=${pid}${verified}`;
    })
    .join("\n");
  const hint = [
    "Free a slot before spawning, e.g.:",
    `  trellis teamwork kill <sessionId> --as <teammate>`,
    "Or override per spawn:",
    `  trellis teamwork spawn ... --max-live-teammates ${live.length + 1}`,
    "Or raise resources.max_live_teammates in .trellis/teamwork.json (schema 2).",
  ].join("\n");
  return [header, rows, hint].join("\n");
}

/**
 * Convenience helper: ensure `teamworkRoot()` is initialised before scan
 * (otherwise the project dir may not yet exist on first spawn).
 */
export function ensureRootExists(): void {
  fs.mkdirSync(teamworkRoot(), { recursive: true });
}
