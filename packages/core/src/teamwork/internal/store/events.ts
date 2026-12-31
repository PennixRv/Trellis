import fs from "node:fs";
import fsp from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";

import { readJsonlForward } from "./jsonl.js";
import { createCoordinationIdentityGuard } from "./coordination-identity.js";
import { withLock } from "./lock.js";
import { recordSessionBinding } from "./session-relations.js";
import { redactDiagnostic } from "./diagnostics.js";
import { recordTeamworkLifecycle } from "./lifecycle.js";
import { sessionDir, eventsPath, lockPath, seqSidecarPath } from "./paths.js";
import { writeSidecar } from "./seq.js";
import type {
  TeamworkSessionType,
  ContextEntry,
  ContextMutationAction,
  ContextTarget,
  EventOrigin,
  InboxPolicy,
  ThreadAction,
} from "./schema.js";
import { parseEventOrigin } from "./schema.js";

export type TeamworkEventKind =
  | "create"
  | "join"
  | "leave"
  | "message"
  | "thread"
  | "context"
  | "teamwork"
  | "spawned"
  | "killed"
  | "respawned"
  | "session_bound"
  | "progress"
  | "done"
  | "error"
  | "waiting"
  | "awake"
  | "undeliverable"
  | "interrupt_requested"
  | "turn_started"
  | "turn_finished"
  | "interrupted"
  | "supervisor_warning"
  | "coordination";

export const TEAMWORK_EVENT_KINDS: ReadonlySet<TeamworkEventKind> = new Set([
  "create",
  "join",
  "leave",
  "message",
  "thread",
  "context",
  "teamwork",
  "spawned",
  "killed",
  "respawned",
  "session_bound",
  "progress",
  "done",
  "error",
  "waiting",
  "awake",
  "undeliverable",
  "interrupt_requested",
  "turn_started",
  "turn_finished",
  "interrupted",
  "supervisor_warning",
  "coordination",
]);

export function parseTeamworkEventKind(
  v: string | undefined,
): TeamworkEventKind | undefined {
  if (v === undefined) return undefined;
  if (!TEAMWORK_EVENT_KINDS.has(v as TeamworkEventKind)) {
    throw new Error(
      `Invalid --kind '${v}'. Must be one of: ${[...TEAMWORK_EVENT_KINDS].join(", ")}`,
    );
  }
  return v as TeamworkEventKind;
}

/**
 * Parse a CSV of event kinds into a typed list. Each member is validated
 * through {@link parseTeamworkEventKind} so the single-value error message and
 * whitelist remain the SOT. Returns `undefined` when input is undefined
 * or contains no non-empty members.
 */
export function parseTeamworkEventKinds(
  v: string | undefined,
): TeamworkEventKind[] | undefined {
  if (v === undefined) return undefined;
  const parts = v
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (parts.length === 0) return undefined;
  const out: TeamworkEventKind[] = [];
  const seen = new Set<TeamworkEventKind>();
  for (const part of parts) {
    const parsed = parseTeamworkEventKind(part);
    if (parsed === undefined) continue;
    if (seen.has(parsed)) continue;
    seen.add(parsed);
    out.push(parsed);
  }
  return out;
}

export interface BaseTeamworkEvent<
  K extends TeamworkEventKind = TeamworkEventKind,
> {
  seq: number;
  ts: string;
  kind: K;
  by: string;
  idempotencyKey?: string;
  to?: string | string[];
  origin?: EventOrigin;
  meta?: Record<string, unknown>;
  /** Exact spawned event for this worker process generation. */
  spawnSeq?: number;
  /** False for diagnostics/shutdown intent; true only after child exit. */
  processExit?: boolean;
  /** Positive evidence that process creation failed before a child existed. */
  notStarted?: boolean;
  [extra: string]: unknown;
}

export interface CreateTeamworkEvent extends BaseTeamworkEvent<"create"> {
  ownerSessionId?: string;
  cwd?: string;
  task?: string;
  type?: TeamworkSessionType;
  description?: string;
  context?: ContextEntry[];
  labels?: string[];
  ephemeral?: boolean;
}

export interface MessageTeamworkEvent extends BaseTeamworkEvent<"message"> {
  text?: string;
  /** Strict send targets the exact `spawned` event, never a later same-named worker. */
  workerGenerations?: { workerId: string; spawnSeq: number }[];
}

export interface ThreadTeamworkEvent extends BaseTeamworkEvent<"thread"> {
  action?: ThreadAction;
  thread: string;
  title?: string;
  text?: string;
  description?: string;
  status?: string;
  labels?: string[];
  assignees?: string[];
  summary?: string;
  context?: ContextEntry[];
  /** Rename target (action === "rename"). */
  newThread?: string;
}

export interface ContextTeamworkEvent extends BaseTeamworkEvent<"context"> {
  target: ContextTarget;
  action: ContextMutationAction;
  context: ContextEntry[];
  thread?: string;
}

export interface TeamworkMetadataEvent extends BaseTeamworkEvent<"teamwork"> {
  action: "title";
  title?: string | null;
}

export interface SpawnedTeamworkEvent extends BaseTeamworkEvent<"spawned"> {
  as?: string;
  provider?: string;
  pid?: number;
  agent?: string;
  files?: string[];
  manifests?: string[];
  /**
   * Inbox delivery policy selected at spawn. Durable worker state — the
   * worker registry projects `spawned` events without this field as
   * `explicitOnly`.
   */
  inboxPolicy?: InboxPolicy;
}

export interface SessionBoundTeamworkEvent extends BaseTeamworkEvent<"session_bound"> {
  worker: string;
  sessionId: string;
  batchId?: string;
  attemptId?: string;
}

export interface KilledTeamworkEvent extends BaseTeamworkEvent<"killed"> {
  /**
   * Why the worker was killed. Well-known supervisor / CLI reasons:
   * `"explicit-kill"` (CLI `teamwork kill` or signal),
   * `"timeout"` (explicit `--timeout`), `"crash"` (post-spawn worker
   * error — projected to the `crashed` lifecycle), and
   * `"idle-timeout"` (OOM-guard idle TTL). Additional string values may
   * appear from custom runtimes; consumers should treat unknown reasons
   * as opaque.
   */
  reason?: string;
  signal?: string;
  /** Worker the kill targeted (when written by the CLI kill path). */
  worker?: string;
  timeout_ms?: number;
  /** Idle TTL in ms that the worker exceeded, when `reason="idle-timeout"`. */
  idle_timeout_ms?: number;
}

export interface DoneTeamworkEvent extends BaseTeamworkEvent<"done"> {
  duration_ms?: number;
  exit_code?: number;
  synthesized?: boolean;
}

export interface ErrorTeamworkEvent extends BaseTeamworkEvent<"error"> {
  message?: string;
  provider?: string;
  synthesized?: boolean;
  exit_code?: number;
  exit_signal?: string;
}

export interface ProgressTeamworkEvent extends BaseTeamworkEvent<"progress"> {
  detail?: Record<string, unknown>;
}

/** Why a worker interrupt was requested. */
export type InterruptReason = "user" | "system" | "timeout" | "superseded";

/** How an interrupt was attempted by the worker runtime. */
export type InterruptMethod = "provider" | "stdin" | "signal" | "none";

/** Result of an interrupt attempt as reported by the worker runtime. */
export type InterruptOutcome =
  | "interrupted"
  | "queued"
  | "unsupported"
  | "no-active-turn"
  | "failed";

/** Why a message could not be delivered to a targeted worker. */
export type UndeliverableReason = "worker-terminal" | "worker-unknown" | "self-target";

export interface UndeliverableTeamworkEvent extends BaseTeamworkEvent<"undeliverable"> {
  targetWorker: string;
  messageSeq: number;
  reason: UndeliverableReason;
}

export interface InterruptRequestedTeamworkEvent extends BaseTeamworkEvent<"interrupt_requested"> {
  worker: string;
  executor?: "supervisor" | "runtime";
  turnId?: string | null;
  reason?: InterruptReason;
  message?: string;
}

export interface TurnStartedTeamworkEvent extends BaseTeamworkEvent<"turn_started"> {
  worker: string;
  /**
   * Durable link to the Teamwork Session `message` event seq that initiated this
   * turn. The worker registry uses this as the "consumed" marker for
   * pending-message projection.
   */
  inputSeq: number;
  turnId?: string;
}

export interface TurnFinishedTeamworkEvent extends BaseTeamworkEvent<"turn_finished"> {
  worker: string;
  inputSeq?: number;
  turnId?: string;
  outcome?: "done" | "error" | "aborted";
}

export interface InterruptedTeamworkEvent extends BaseTeamworkEvent<"interrupted"> {
  worker: string;
  turnId?: string;
  reason?: InterruptReason;
  method: InterruptMethod;
  outcome: InterruptOutcome;
  message?: string;
}

/** Reason for a supervisor pre-terminal warning event. */
export type SupervisorWarningReason = "approaching_timeout";

/**
 * Pre-timeout observability event. Emitted at most once per worker run.
 * Not part of {@link MEANINGFUL_EVENT_KINDS} so plain `wait` does not
 * wake on it; explicit `--kind supervisor_warning` does match.
 */
export interface SupervisorWarningTeamworkEvent extends BaseTeamworkEvent<"supervisor_warning"> {
  worker: string;
  reason: SupervisorWarningReason;
  timeout_ms: number;
  remaining_ms: number;
}

export type CoordinationEntity =
  | "batch"
  | "assignment"
  | "attempt"
  | "teammate";

export type CoordinationBatchState =
  | "PREPARED"
  | "VALIDATING_PLAN"
  | "RUNNING"
  | "SETTLING"
  | "AWAITING_REVIEW"
  | "ALL_ACCEPTED"
  | "SETTLED_WITH_FAILURE"
  | "HISTORICAL_SETTLED"
  | "SUSPENDED"
  | "CANCEL_PENDING"
  | "RECONCILIATION_REQUIRED";

export type CoordinationAssignmentState =
  | "QUEUED"
  | "ASSIGNED"
  | "EXECUTING"
  | "REPORT_PENDING"
  | "VALIDATING"
  | "AWAITING_REVIEW"
  | "ACCEPTED"
  | "FINAL_FAILED"
  | "HISTORICAL_SETTLED"
  | "WAITING_FOR_MAIN_COMMAND";

export type CoordinationAttemptState =
  | "ASSIGNED"
  | "RUNNING"
  | "REPORT_SUBMITTED"
  | "FAILED"
  | "TIMEOUT_YIELDED"
  | "WAITING_FOR_MAIN_COMMAND"
  | "FINAL_FAILED";

export type CoordinationTeammateState =
  | "ASSIGNED"
  | "RUNNING"
  | "REPORT_SUBMITTED"
  | "FAILED"
  | "TIMEOUT_YIELDED"
  | "WAITING_FOR_MAIN_COMMAND";

export type CoordinationState =
  | CoordinationBatchState
  | CoordinationAssignmentState
  | CoordinationAttemptState
  | CoordinationTeammateState;

const COORDINATION_ACTIONS = [
  "state_transition",
  "terminal_observed",
  "claim_created",
  "command_issued",
  "receipt_recorded",
  "historical_settled",
  "historical_capacity_retired",
  "lease_acquired",
  "lease_released",
  "reconciliation_required",
  "reconciliation_resolved",
  "process_started",
  "execution_started",
  "process_exited",
  "provider_turn_intent",
  "provider_turn_started",
  "provider_turn_completed",
] as const;
export type CoordinationAction = (typeof COORDINATION_ACTIONS)[number];

export function isCoordinationAction(
  value: unknown,
): value is CoordinationAction {
  return COORDINATION_ACTIONS.some((action) => action === value);
}

export interface CoordinationTeamworkEvent extends BaseTeamworkEvent<"coordination"> {
  action: CoordinationAction;
  entity: CoordinationEntity;
  batchId: string;
  assignmentId?: string;
  attemptId?: string;
  teammateId?: string;
  slot?: number;
  retryCount?: number;
  state?: CoordinationState;
  planHash?: string;
  commandId?: string;
  claimId?: string;
  receiptId?: string;
  leaseId?: string;
  protected?: boolean;
  /** Provider session associated with this attempt, when the host exposes one. */
  providerSessionId?: string;
  /** True only when the external process has reported a terminal fact. */
  terminal?: boolean;
  reason?: string;
  outcome?: string;
  payload?: Record<string, unknown>;
}

export type GenericTeamworkEvent = BaseTeamworkEvent<
  Exclude<
    TeamworkEventKind,
    | "create"
    | "message"
    | "thread"
    | "context"
    | "teamwork"
    | "spawned"
    | "session_bound"
    | "killed"
    | "done"
    | "error"
    | "progress"
    | "undeliverable"
    | "interrupt_requested"
    | "turn_started"
    | "turn_finished"
    | "interrupted"
    | "supervisor_warning"
    | "coordination"
  >
>;

export type TeamworkEvent =
  | CreateTeamworkEvent
  | MessageTeamworkEvent
  | ThreadTeamworkEvent
  | ContextTeamworkEvent
  | TeamworkMetadataEvent
  | SpawnedTeamworkEvent
  | SessionBoundTeamworkEvent
  | KilledTeamworkEvent
  | DoneTeamworkEvent
  | ErrorTeamworkEvent
  | ProgressTeamworkEvent
  | UndeliverableTeamworkEvent
  | InterruptRequestedTeamworkEvent
  | TurnStartedTeamworkEvent
  | TurnFinishedTeamworkEvent
  | InterruptedTeamworkEvent
  | SupervisorWarningTeamworkEvent
  | CoordinationTeamworkEvent
  | GenericTeamworkEvent;

export function isCoordinationEvent(
  ev: TeamworkEvent,
): ev is CoordinationTeamworkEvent {
  return ev.kind === "coordination" && typeof ev.batchId === "string";
}

export function isCreateEvent(ev: TeamworkEvent): ev is CreateTeamworkEvent {
  return ev.kind === "create";
}

export function isThreadEvent(ev: TeamworkEvent): ev is ThreadTeamworkEvent {
  return ev.kind === "thread" && typeof ev.thread === "string";
}

export function isContextEvent(ev: TeamworkEvent): ev is ContextTeamworkEvent {
  return ev.kind === "context";
}

export function isTeamworkMetadataEvent(
  ev: TeamworkEvent,
): ev is TeamworkMetadataEvent {
  return ev.kind === "teamwork";
}

export async function ensureSessionDir(
  name: string,
  project?: string,
): Promise<string> {
  const dir = sessionDir(name, project);
  const prior = fs.lstatSync(dir, { throwIfNoEntry: false });
  await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
  if (prior) assertSessionDirectory(dir, prior);
  return dir;
}

function assertSessionDirectory(dir: string, expected: fs.Stats): void {
  const current = fs.lstatSync(dir);
  if (
    !current.isDirectory() ||
    current.isSymbolicLink() ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino
  )
    throw new Error(
      `Teamwork session directory changed its physical identity: ${dir}`,
    );
}

/**
 * Read the validated log snapshot, never an unverified sidecar.
 */
export async function readLastSeq(
  name: string,
  project?: string,
): Promise<number> {
  const page = await readTeamworkEvents(name, project, { limit: 1 });
  return page.at(-1)?.seq ?? 0;
}

export interface AppendablePartial {
  kind: TeamworkEventKind;
  by: string;
  ts?: string;
  idempotencyKey?: string;
  [extra: string]: unknown;
}

/**
 * Append a Teamwork Session event atomically under its lock.
 *
 * Validate the complete original under the session lock before any write.
 * A complete EOF event may gain its delimiter; damaged evidence is retained.
 * assertCurrent performs a typed mutation's read-only precondition in that lock.
 *
 * @internal Trellis CLI-internal write primitive — downstream consumers
 *   must go through the typed mutation APIs (`createTeamworkSession`,
 *   `sendMessage`, etc.).
 */
export async function appendEvent(
  name: string,
  source:
    | AppendablePartial
    | ((events: readonly TeamworkEvent[]) => AppendablePartial),
  project?: string,
  assertCurrent?: (events: readonly TeamworkEvent[]) => void,
): Promise<TeamworkEvent> {
  if (typeof source !== "function") validateEventBase(source);
  const priorDirectory = fs.lstatSync(sessionDir(name, project), {
    throwIfNoEntry: false,
  });
  const dir = await ensureSessionDir(name, project);
  const identity = priorDirectory ?? fs.lstatSync(dir);
  assertSessionDirectory(dir, identity);
  const jsonl = eventsPath(name, project);
  const sidecar = seqSidecarPath(name, project);
  return withLock(lockPath(name, project), async () => {
    assertSessionDirectory(dir, identity);
    const prior = fs.lstatSync(jsonl, { throwIfNoEntry: false });
    const frozen = typeof source === "function"
      ? source
      : JSON.parse(
          JSON.stringify(
            source.kind === "error" || source.kind === "progress"
              ? redactDiagnostic(source)
              : source,
          ),
        ) as AppendablePartial;
    const candidates: TeamworkEvent[] = [];
    let lastSeq = 0;
    const history =
      typeof source === "function" || source.kind === "session_bound" || assertCurrent
        ? ([] as TeamworkEvent[])
        : undefined;
    const observeIdentity = createCoordinationIdentityGuard();
    for await (const priorEvent of readValidatedEvents(jsonl, observeIdentity)) {
      lastSeq = priorEvent.seq;
      history?.push(priorEvent);
      if (
        typeof frozen !== "function" &&
        frozen.idempotencyKey !== undefined &&
        priorEvent.idempotencyKey === frozen.idempotencyKey
      ) {
        candidates.push(priorEvent);
      }
    }
    assertSessionDirectory(dir, identity);
    const current = fs.lstatSync(jsonl, { throwIfNoEntry: false });
    if (
      prior?.dev !== current?.dev ||
      prior?.ino !== current?.ino ||
      prior?.size !== current?.size ||
      prior?.mtimeMs !== current?.mtimeMs ||
      prior?.ctimeMs !== current?.ctimeMs
    )
      throw new Error(
        `Teamwork event log changed its physical identity or bytes: ${jsonl}`,
      );
    const partial = typeof frozen === "function" ? frozen(history ?? []) : frozen;
    validateEventBase(partial);
    const wire = JSON.parse(
      JSON.stringify(
        partial.kind === "error" || partial.kind === "progress"
          ? redactDiagnostic(partial)
          : partial,
      ),
    ) as AppendablePartial;
    if (typeof source === "function" && wire.idempotencyKey !== undefined)
      candidates.push(...(history ?? []).filter(
        event => event.idempotencyKey === wire.idempotencyKey,
      ));
    let existing: TeamworkEvent | undefined;
    for (const candidate of candidates) {
      if (!isDeepStrictEqual(businessPayload(candidate), businessPayload(wire)))
        throw new Error(
          `Idempotency key '${wire.idempotencyKey}' was already used for ${candidate.kind}; conflicting business payload for ${wire.kind}`,
        );
      existing ??= candidate;
    }
    if (existing !== undefined) {
      if (!prior) throw new Error("Teamwork event log changed before replay");
      if (
        existing.kind === "coordination" &&
        (existing.action === "historical_settled" ||
          existing.action === "historical_capacity_retired")
      )
        await syncHistoricalSettlement(jsonl);
      assertSessionDirectory(dir, identity);
      assertEventFile(jsonl, prior);
      if (existing.kind === "session_bound" && history)
        return recordSessionBinding(
          history.filter(event => event.seq < existing.seq),
          existing,
          async () => existing,
        );
      return existing;
    }

    if (history) assertCurrent?.(history);
    const event = {
      ...wire,
      seq: lastSeq + 1,
      ts: partial.ts ?? new Date().toISOString(),
    } as TeamworkEvent;
    validateEvent(event);
    const replay = observeIdentity(event);
    if (replay) {
      assertSessionDirectory(dir, identity);
      if (!prior) throw new Error("Teamwork event log changed before replay");
      assertEventFile(jsonl, prior);
      return replay;
    }
    const commit = async (): Promise<TeamworkEvent> => {
      const handle = await fsp.open(
        jsonl,
        fs.constants.O_RDWR |
          fs.constants.O_APPEND |
          fs.constants.O_NOFOLLOW |
          (prior ? 0 : fs.constants.O_CREAT | fs.constants.O_EXCL),
        0o600,
      );
      let written: fs.Stats;
      try {
        const opened = await handle.stat();
        assertSessionDirectory(dir, identity);
        assertEventFile(jsonl, opened);
        if (
          prior &&
          (opened.dev !== prior.dev ||
            opened.ino !== prior.ino ||
            opened.size !== prior.size ||
            opened.mtimeMs !== prior.mtimeMs ||
            opened.ctimeMs !== prior.ctimeMs)
        )
          throw new Error(`Teamwork event log changed before append: ${jsonl}`);
        let delimiter = "";
        if (opened.size) {
          const byte = Buffer.alloc(1);
          const { bytesRead } = await handle.read(byte, 0, 1, opened.size - 1);
          if (bytesRead !== 1)
            throw new Error("Teamwork event log changed before EOF delimiter");
          if (byte[0] !== 0x0a) delimiter = "\n";
        }
        assertSessionDirectory(dir, identity);
        assertEventFile(jsonl, opened);
        await handle.writeFile(
          delimiter + JSON.stringify(event) + "\n",
          "utf8",
        );
        written = await handle.stat();
        assertEventFile(jsonl, written);
        if (
          event.kind === "coordination" &&
          (event.action === "historical_settled" ||
            event.action === "historical_capacity_retired")
        )
          await handle.sync();
      } finally {
        await handle.close();
      }
      assertSessionDirectory(dir, identity);
      await writeSidecar(sidecar, event.seq);
      assertSessionDirectory(dir, identity);
      assertEventFile(jsonl, written);
      try {
        recordTeamworkLifecycle(jsonl, prior);
      } catch {
        // Readers fall back to the canonical log if the optional cache lags.
      }
      return event;
    };
    return partial.kind === "session_bound" && history
      ? recordSessionBinding(history, partial, commit)
      : commit();
  });
}

function assertEventFile(file: string, expected: fs.Stats): void {
  const current = fs.lstatSync(file);
  if (
    !current.isFile() ||
    current.nlink !== 1 ||
    current.dev !== expected.dev ||
    current.ino !== expected.ino ||
    current.size !== expected.size ||
    current.mtimeMs !== expected.mtimeMs ||
    current.ctimeMs !== expected.ctimeMs
  )
    throw new Error(
      `Teamwork event log changed its physical identity or bytes: ${file}`,
    );
}

async function syncHistoricalSettlement(file: string): Promise<void> {
  // Task relocation may proceed as soon as this receipt is returned.
  const handle = await fsp.open(file, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function businessPayload(
  event: AppendablePartial | TeamworkEvent,
): Record<string, unknown> {
  const { seq: _seq, ts: _ts, ...payload } = event;
  return payload;
}

function validateEventBase(partial: AppendablePartial): void {
  if (
    !TEAMWORK_EVENT_KINDS.has(partial.kind) ||
    typeof partial.by !== "string" ||
    !partial.by.trim()
  ) {
    throw new Error("event kind and nonempty actor are required");
  }
  if (
    partial.ts !== undefined &&
    (typeof partial.ts !== "string" || !Number.isFinite(Date.parse(partial.ts)))
  ) {
    throw new Error("event timestamp is invalid");
  }
  const key = partial.idempotencyKey;
  if (key !== undefined && (typeof key !== "string" || !key.trim())) {
    throw new Error("idempotencyKey must be a non-empty string");
  }
  const origin = partial.origin;
  if (origin !== undefined) {
    if (typeof origin !== "string") throw new Error("origin must be a string");
    parseEventOrigin(origin);
  }
  const meta = partial.meta;
  if (
    meta !== undefined &&
    (meta === null || typeof meta !== "object" || Array.isArray(meta))
  ) {
    throw new Error("meta must be a plain JSON object");
  }
  if (partial.to !== undefined) {
    const targets = Array.isArray(partial.to) ? partial.to : [partial.to];
    if (
      targets.some((target) => typeof target !== "string" || !target.trim())
    ) {
      throw new Error("event recipients must be strings");
    }
  }
}

export function validateEvent(value: unknown): asserts value is TeamworkEvent {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("event must be an object");
  }
  const event = value as TeamworkEvent;
  validateEventBase(event);
  if (
    !Number.isSafeInteger(event.seq) ||
    event.seq < 1 ||
    typeof event.ts !== "string"
  ) {
    throw new Error("event sequence or timestamp is missing or invalid");
  }
  if (event.kind === "create" && event.seq !== 1) {
    throw new Error(
      "Teamwork session already exists; create must be its first event",
    );
  }
  if (
    event.spawnSeq !== undefined &&
    (!Number.isSafeInteger(event.spawnSeq) ||
      event.spawnSeq < 1 ||
      event.spawnSeq >= event.seq)
  )
    throw new Error("invalid worker spawn generation");
  for (const key of ["processExit", "notStarted"] as const)
    if (event[key] !== undefined && typeof event[key] !== "boolean")
      throw new Error(`invalid worker ${key}`);
  if (
    [
      "session_bound",
      "interrupt_requested",
      "turn_started",
      "turn_finished",
      "interrupted",
      "supervisor_warning",
    ].includes(event.kind) &&
    (typeof event.worker !== "string" || !event.worker.trim())
  ) {
    throw new Error("worker event is missing its worker identity");
  }
  if (
    event.kind === "turn_started" &&
    (!Number.isSafeInteger(event.inputSeq) || event.inputSeq < 0)
  ) {
    throw new Error("turn start is missing its input sequence");
  }
  if (event.kind === "session_bound") {
    if (typeof event.sessionId !== "string" || !event.sessionId.trim())
      throw new Error("session binding is missing its native session identity");
    for (const key of ["batchId", "attemptId"] as const)
      if (
        event[key] !== undefined &&
        (typeof event[key] !== "string" || !event[key]?.trim())
      )
        throw new Error(`invalid session binding ${key}`);
  }
  if (
    event.kind === "interrupt_requested" &&
    event.executor !== undefined &&
    event.executor !== "supervisor" &&
    event.executor !== "runtime"
  )
    throw new Error("invalid interrupt executor");
  if (event.kind === "coordination") {
    if (
      !isCoordinationAction(event.action) ||
      !["batch", "assignment", "attempt", "teammate"].includes(event.entity) ||
      typeof event.batchId !== "string" ||
      !event.batchId.trim()
    ) {
      throw new Error("invalid coordination event identity");
    }
    if (event.action === "state_transition") {
      const identityKey =
        event.entity === "batch" ? "batchId" : `${event.entity}Id`;
      const identity = event[identityKey];
      if (typeof identity !== "string" || !identity.trim()) {
        throw new Error(`coordination event is missing ${identityKey}`);
      }
      if (typeof event.state !== "string") {
        throw new Error("coordination transition is missing its state");
      }
    }
    for (const key of [
      "assignmentId",
      "attemptId",
      "teammateId",
      "planHash",
      "commandId",
      "claimId",
      "receiptId",
      "leaseId",
      "providerSessionId",
      "state",
    ] as const) {
      if (
        event[key] !== undefined &&
        (typeof event[key] !== "string" || !event[key]?.trim())
      ) {
        throw new Error(`invalid coordination ${key}`);
      }
    }
    for (const key of ["terminal", "protected"] as const) {
      if (event[key] !== undefined && typeof event[key] !== "boolean")
        throw new Error(`invalid coordination ${key}`);
    }
    for (const key of ["slot", "retryCount"] as const) {
      const value = event[key];
      if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
        throw new Error(`invalid coordination ${key}`);
    }
    if (
      event.payload !== undefined &&
      (!event.payload ||
        typeof event.payload !== "object" ||
        Array.isArray(event.payload))
    ) {
      throw new Error("invalid coordination payload");
    }
    if (
      event.action === "execution_started" &&
      (event.entity !== "attempt" ||
        !event.attemptId ||
        !event.teammateId ||
        !event.assignmentId ||
        !event.planHash ||
        typeof event.payload?.confirmedAt !== "number" ||
        !Number.isFinite(event.payload.confirmedAt) ||
        event.payload.confirmedAt < 0 ||
        typeof event.payload.remainingMs !== "number" ||
        !Number.isFinite(event.payload.remainingMs) ||
        event.payload.remainingMs <= 0)
    )
      throw new Error(
        "execution start requires its attempt identity, finite confirmation time and positive remaining milliseconds",
      );
    if (
      event.action === "provider_turn_intent" ||
      event.action === "provider_turn_started" ||
      event.action === "provider_turn_completed"
    ) {
      const payload = event.payload;
      if (
        event.entity !== "attempt" ||
        !event.attemptId ||
        !event.teammateId ||
        !event.assignmentId ||
        !event.planHash ||
        !payload ||
        typeof payload.connectionId !== "string" ||
        !payload.connectionId.trim() ||
        typeof payload.threadId !== "string" ||
        !payload.threadId.trim() ||
        typeof payload.requestId !== "number" ||
        !Number.isSafeInteger(payload.requestId) ||
        payload.requestId < 1 ||
        typeof payload.inputSha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(payload.inputSha256)
      )
        throw new Error(
          "provider turn fact is missing its original request identity",
        );
      if (
        event.action !== "provider_turn_intent" &&
        (typeof payload.turnId !== "string" || !payload.turnId.trim())
      )
        throw new Error(
          "provider turn fact is missing its native turn identity",
        );
      if (
        event.action === "provider_turn_completed" &&
        payload.status !== "completed"
      )
        throw new Error("provider completion fact does not confirm success");
      if (
        payload.providerGuardToken !== undefined &&
        (typeof payload.providerGuardToken !== "string" ||
          !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(
            payload.providerGuardToken,
          ))
      )
        throw new Error("provider turn has an invalid original guard token");
      if (
        payload.configurationSha256 !== undefined &&
        (typeof payload.configurationSha256 !== "string" ||
          !/^[a-f0-9]{64}$/.test(payload.configurationSha256))
      )
        throw new Error(
          "provider turn has an invalid native configuration digest",
        );
      if (
        payload.executableIdentity !== undefined &&
        (typeof payload.executableIdentity !== "string" ||
          !payload.executableIdentity.trim())
      )
        throw new Error(
          "provider turn has an invalid native executable identity",
        );
      const predecessor = [
        "previousAssignmentId",
        "previousAttemptId",
        "previousTeammateId",
        "previousTurnId",
      ] as const;
      if (predecessor.some((field) => payload[field] !== undefined)) {
        if (
          predecessor.some(
            (field) =>
              typeof payload[field] !== "string" || !payload[field].trim(),
          ) ||
          payload.previousAttemptId === event.attemptId ||
          payload.previousAssignmentId === event.assignmentId ||
          payload.previousTurnId === payload.turnId ||
          payload.configurationSha256 === undefined ||
          payload.executableIdentity === undefined
        )
          throw new Error(
            "provider reuse has an incomplete or conflicting original predecessor",
          );
      }
    }
  }
}

export class TeamworkEventLogError extends Error {
  readonly code = "TEAMWORK_EVENT_LOG_INVALID";
  constructor(
    readonly file: string,
    readonly line: number,
    detail: string,
  ) {
    super(
      `Teamwork event log ${file}${line > 0 ? `:${line}` : ""}: ${detail}; preserve the original and reconcile its execution evidence`,
    );
    this.name = "TeamworkEventLogError";
  }
}

function eventDecoder(
  file: string,
  observeIdentity = createCoordinationIdentityGuard(),
): (text: string, line: number) => TeamworkEvent | undefined {
  let expected = 1;
  const keyed = new Map<string, TeamworkEvent>();
  return (text, line) => {
    if (!text.trim()) return undefined;
    try {
      let event: unknown;
      try {
        event = JSON.parse(text) as unknown;
      } catch {
        throw new Error("invalid JSON record");
      }
      validateEvent(event);
      if (event.seq !== expected)
        throw new Error(`expected sequence ${expected}, found ${event.seq}`);
      expected += 1;
      if (event.idempotencyKey !== undefined) {
        const prior = keyed.get(event.idempotencyKey);
        if (
          prior &&
          !isDeepStrictEqual(businessPayload(prior), businessPayload(event))
        ) {
          throw new Error("conflicting idempotent history");
        }
        keyed.set(event.idempotencyKey, event);
      }
      observeIdentity(event);
      return event;
    } catch (error) {
      throw new TeamworkEventLogError(
        file,
        line,
        error instanceof Error ? error.message : "invalid event",
      );
    }
  };
}

/** Decode one complete unfiltered snapshot; unknown fields remain untouched. */
export function parseTeamworkEvents(
  source: string | Uint8Array,
  file = "<memory>",
): TeamworkEvent[] {
  let text: string;
  try {
    text =
      typeof source === "string"
        ? source
        : new TextDecoder("utf-8", { fatal: true }).decode(source);
  } catch {
    throw new TeamworkEventLogError(file, 0, "invalid UTF-8");
  }
  const decode = eventDecoder(file);
  return text.split("\n").flatMap((line, index) => {
    const event = decode(line, index + 1);
    return event ? [event] : [];
  });
}

async function* readValidatedEvents(
  file: string,
  observeIdentity = createCoordinationIdentityGuard(),
): AsyncGenerator<TeamworkEvent> {
  let line = 0;
  const decode = eventDecoder(file, observeIdentity);
  try {
    for await (const text of readJsonlForward(file)) {
      const event = decode(text, ++line);
      if (event) yield event;
    }
  } catch (error) {
    if (line === 0 && (error as NodeJS.ErrnoException).code === "ENOENT")
      return;
    if (error instanceof TeamworkEventLogError) throw error;
    throw new TeamworkEventLogError(
      file,
      line + 1,
      error instanceof Error ? error.message : "unreadable event stream",
    );
  }
}

/**
 * Cursor pagination options for {@link readTeamworkEvents}. When no field
 * is set the reader returns every event (compatibility default).
 */
export interface ReadTeamworkEventsPagination {
  /** Return events with `seq > afterSeq`, ascending. */
  afterSeq?: number;
  /** Return events with `seq < beforeSeq`, ascending. */
  beforeSeq?: number;
  /**
   * Cap the page size. With a cursor, caps the page. Without a cursor,
   * returns the latest N events in ascending seq order.
   */
  limit?: number;
}

/** Default page size applied when a cursor is present but `limit` is not. */
export const DEFAULT_CURSOR_PAGE_SIZE = 200;

/** Read an already captured/locked file, validating all rows before retaining selected kinds. */
export async function readTeamworkEventSnapshot(
  file: string,
  kinds?: readonly TeamworkEventKind[],
): Promise<TeamworkEvent[]> {
  const events: TeamworkEvent[] = [];
  for await (const event of readValidatedEvents(file))
    if (!kinds || kinds.includes(event.kind)) events.push(event);
  return events;
}

export async function readTeamworkEvents(
  name: string,
  project?: string,
  pagination?: ReadTeamworkEventsPagination,
): Promise<TeamworkEvent[]> {
  if (!fs.existsSync(sessionDir(name, project)))
    return readTeamworkEventsUnlocked(name, project, pagination);
  return withLock(lockPath(name, project), () =>
    readTeamworkEventsUnlocked(name, project, pagination),
  );
}

/** The caller must already hold this session's canonical lock. */
async function readTeamworkEventsUnlocked(
  name: string,
  project?: string,
  pagination?: ReadTeamworkEventsPagination,
): Promise<TeamworkEvent[]> {
  const file = eventsPath(name, project);

  if (
    !pagination ||
    (pagination.afterSeq === undefined &&
      pagination.beforeSeq === undefined &&
      pagination.limit === undefined)
  ) {
    return readTeamworkEventSnapshot(file);
  }

  const { afterSeq, beforeSeq, limit } = pagination;
  if (afterSeq !== undefined && beforeSeq !== undefined) {
    throw new Error(
      "readTeamworkEvents: pass only one of afterSeq / beforeSeq",
    );
  }
  for (const cursor of [afterSeq, beforeSeq]) {
    if (cursor !== undefined && (!Number.isSafeInteger(cursor) || cursor < 0)) {
      throw new Error(
        "readTeamworkEvents: cursor must be a non-negative safe integer",
      );
    }
  }
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
    throw new Error("readTeamworkEvents: limit must be a non-negative integer");
  }

  const cap = limit ?? DEFAULT_CURSOR_PAGE_SIZE;
  const page: TeamworkEvent[] = [];
  let matched = 0;
  for await (const event of readValidatedEvents(file)) {
    if (cap === 0 || (afterSeq !== undefined && event.seq <= afterSeq))
      continue;
    if (beforeSeq !== undefined && event.seq >= beforeSeq) continue;
    // Keep a bounded page while validating the complete unfiltered snapshot.
    if (afterSeq !== undefined) {
      if (page.length < cap) page.push(event);
    } else {
      page[matched % cap] = event;
      matched += 1;
    }
  }
  if (afterSeq !== undefined || matched <= cap) return page;
  const start = matched % cap;
  return [...page.slice(start), ...page.slice(0, start)];
}
