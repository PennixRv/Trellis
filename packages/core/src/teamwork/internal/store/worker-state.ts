import type { TeamworkEvent } from "./events.js";
import { matchesInboxPolicy, rejectedInboxSequences, DEFAULT_INBOX_POLICY } from "./inbox.js";
import type { TeamworkSessionRef, InboxPolicy } from "./schema.js";

/**
 * Process lifecycle of a worker, projected purely from durable Teamwork Session
 * events. Distinct from {@link WorkerActivity}, which tracks whether the
 * worker is mid-turn.
 */
export type WorkerLifecycle =
  | "starting"
  | "running"
  | "done"
  | "error"
  | "killed"
  | "crashed";

/** Turn activity of a worker — is it currently running a turn? */
export type WorkerActivity = "idle" | "mid-turn";

const TERMINAL_LIFECYCLES: ReadonlySet<WorkerLifecycle> = new Set([
  "done",
  "error",
  "killed",
  "crashed",
]);

export interface WorkerState {
  workerId: string;
  /** TeamworkSession the worker belongs to. Stamped by the API layer. */
  sessionId?: TeamworkSessionRef;
  agent?: string;
  provider?: string;
  lifecycle: WorkerLifecycle;
  terminal: boolean;
  activity: WorkerActivity;
  activeTurnId?: string;
  activeTurnStartedAt?: string;
  /**
   * Count of deliverable `message` events (matching the worker inbox
   * policy) whose exact seq has not appeared in `turn_started.inputSeq`.
   * Derived only from durable events — never from host-local cursors.
   * Always 0 for terminal workers.
   */
  pendingMessageCount: number;
  inboxPolicy: InboxPolicy;
  spawnedAt?: string;
  spawnSeq?: number;
  updatedAt: string;
  startedBy?: string;
  exitCode?: number;
  signal?: string;
  reason?: string;
  error?: string;
  /**
   * ISO timestamp of the latest durable event that put this worker into
   * the `idle` activity (spawn, turn finish, or interrupt). Cleared while
   * the worker is `mid-turn`, and on terminal lifecycles. Derived purely
   * from the event log — never from pid files or host clocks.
   */
  idleSince?: string;
  /** Seq of the last event applied to this worker. */
  lastSeq: number;
}

export interface WorkerRegistry {
  workers: WorkerState[];
}

interface WorkerAcc extends WorkerState {
  consumedInputs: Set<number>;
}

function strField(ev: TeamworkEvent, key: string): string | undefined {
  const v = (ev as Record<string, unknown>)[key];
  return typeof v === "string" ? v : undefined;
}

function numField(ev: TeamworkEvent, key: string): number | undefined {
  const v = (ev as Record<string, unknown>)[key];
  return typeof v === "number" ? v : undefined;
}

/**
 * Resolve the worker id an event refers to, and whether the event kind
 * is allowed to *create* a worker entry (only `spawned` and clearly
 * worker-identified terminal events can — this avoids phantom workers
 * from plain `by` aliases).
 */
function identifyWorker(
  ev: TeamworkEvent,
): { id: string; canCreate: boolean } | null {
  switch (ev.kind) {
    case "spawned": {
      const id = strField(ev, "as");
      return id ? { id, canCreate: true } : null;
    }
    case "turn_started":
    case "turn_finished":
    case "interrupt_requested":
    case "interrupted": {
      const id = strField(ev, "worker");
      return id ? { id, canCreate: false } : null;
    }
    case "killed": {
      const explicit = strField(ev, "worker") ?? strField(ev, "as");
      if (explicit) return { id: explicit, canCreate: true };
      const by = ev.by;
      if (by.startsWith("supervisor:")) {
        return { id: by.slice("supervisor:".length), canCreate: true };
      }
      return { id: by, canCreate: false };
    }
    case "done":
    case "error": {
      const explicit = strField(ev, "worker") ?? strField(ev, "as");
      if (explicit) return { id: explicit, canCreate: true };
      const by = ev.by;
      if (by.startsWith("supervisor:")) {
        return { id: by.slice("supervisor:".length), canCreate: true };
      }
      return { id: by, canCreate: false };
    }
    default:
      return null;
  }
}

function blankWorker(id: string, ev: TeamworkEvent): WorkerAcc {
  return {
    workerId: id,
    lifecycle: "running",
    terminal: false,
    activity: "idle",
    pendingMessageCount: 0,
    inboxPolicy: DEFAULT_INBOX_POLICY,
    updatedAt: ev.ts,
    lastSeq: ev.seq,
    consumedInputs: new Set(),
  };
}

export function isWorkerProcessExit(
  event: TeamworkEvent,
  workerId: string,
  spawnSeq?: number,
): boolean {
  if (
    identifyWorker(event)?.id !== workerId ||
    (event.spawnSeq !== undefined && event.spawnSeq !== spawnSeq)
  )
    return false;
  if (event.kind === "killed") return event.processExit !== false;
  if (event.kind !== "done" && event.kind !== "error") return false;
  if (event.processExit === true || event.notStarted === true) return true;
  return event.processExit !== false &&
    (event.synthesized === true ||
      (event.kind === "error" && event.by.startsWith("supervisor:")));
}

/**
 * Project durable Teamwork Session events into the worker registry. Pure — only
 * the event log feeds the projection (no pid files, no inbox cursors).
 */
export function reduceWorkerRegistry(
  events: readonly TeamworkEvent[],
  sessionId?: TeamworkSessionRef,
): WorkerRegistry {
  const acc = new Map<string, WorkerAcc>();

  for (const ev of events) {
    const ident = identifyWorker(ev);
    if (!ident) continue;
    let w = acc.get(ident.id);
    if (!w) {
      if (!ident.canCreate) continue;
      if (ev.kind !== "spawned" && numField(ev, "spawnSeq") !== undefined)
        continue;
      w = blankWorker(ident.id, ev);
      acc.set(ident.id, w);
    }
    const spawnSeq = numField(ev, "spawnSeq");
    if (
      ev.kind !== "spawned" &&
      spawnSeq !== undefined &&
      spawnSeq !== w.spawnSeq
    )
      continue;
    const turnId = strField(ev, "turnId");
    if (
      ["turn_finished", "done", "error", "interrupted"].includes(ev.kind) &&
      ev.processExit !== true &&
      turnId !== undefined &&
      w.activeTurnId !== undefined &&
      turnId !== w.activeTurnId
    )
      continue;
    w.updatedAt = ev.ts;
    w.lastSeq = ev.seq;

    switch (ev.kind) {
      case "spawned": {
        w.lifecycle = "running";
        w.terminal = false;
        w.activity = "idle";
        delete w.activeTurnId;
        delete w.activeTurnStartedAt;
        delete w.exitCode;
        delete w.signal;
        delete w.reason;
        delete w.error;
        w.spawnedAt = ev.ts;
        w.spawnSeq = ev.seq;
        w.idleSince = ev.ts;
        w.startedBy = ev.by;
        w.provider = strField(ev, "provider") ?? w.provider;
        w.agent = strField(ev, "agent") ?? w.agent;
        w.inboxPolicy =
          (strField(ev, "inboxPolicy") as InboxPolicy | undefined) ??
          w.inboxPolicy;
        break;
      }
      case "turn_started": {
        w.activity = "mid-turn";
        w.activeTurnId = strField(ev, "turnId");
        w.activeTurnStartedAt = ev.ts;
        delete w.idleSince;
        const inputSeq = numField(ev, "inputSeq");
        if (inputSeq !== undefined) w.consumedInputs.add(inputSeq);
        break;
      }
      case "turn_finished": {
        w.activity = "idle";
        delete w.activeTurnId;
        delete w.activeTurnStartedAt;
        w.idleSince = ev.ts;
        break;
      }
      case "interrupted": {
        if (ev.outcome !== "interrupted" || (ev.turnId && ev.turnId !== w.activeTurnId))
          break;
        w.activity = "idle";
        delete w.activeTurnId;
        delete w.activeTurnStartedAt;
        w.idleSince = ev.ts;
        break;
      }
      case "interrupt_requested":
        // Durable intent only — no lifecycle/activity change.
        break;
      case "done": {
        w.activity = "idle";
        delete w.activeTurnId;
        delete w.activeTurnStartedAt;
        if (
          isWorkerProcessExit(ev, w.workerId, w.spawnSeq)
        ) {
          w.lifecycle = "done";
          w.terminal = true;
          w.exitCode = numField(ev, "exit_code") ?? w.exitCode;
          delete w.idleSince;
        } else {
          w.idleSince = ev.ts;
        }
        break;
      }
      case "error": {
        w.error = strField(ev, "message") ?? w.error;
        if (
          ev.processExit === false &&
          ev.notStarted !== true &&
          ev.by.startsWith("supervisor:")
        )
          break;
        w.activity = "idle";
        delete w.activeTurnId;
        delete w.activeTurnStartedAt;
        if (
          isWorkerProcessExit(ev, w.workerId, w.spawnSeq)
        ) {
          w.lifecycle = "error";
          w.terminal = true;
          w.exitCode = numField(ev, "exit_code") ?? w.exitCode;
          w.signal = strField(ev, "exit_signal") ?? w.signal;
          delete w.idleSince;
        } else {
          w.idleSince = ev.ts;
        }
        break;
      }
      case "killed": {
        const reason = strField(ev, "reason");
        w.reason = reason ?? w.reason;
        w.signal = strField(ev, "signal") ?? w.signal;
        if (ev.processExit === false) break;
        w.lifecycle = reason === "crash" ? "crashed" : "killed";
        w.terminal = true;
        w.activity = "idle";
        delete w.activeTurnId;
        delete w.activeTurnStartedAt;
        delete w.idleSince;
        break;
      }
      default:
        break;
    }
  }

  // Second pass: pending message count from durable events only.
  for (const w of acc.values()) {
    if (w.terminal) {
      w.pendingMessageCount = 0;
      continue;
    }
    let pending = 0;
    const rejected = rejectedInboxSequences(events, w.workerId);
    for (const ev of events) {
      if (w.consumedInputs.has(ev.seq)) continue;
      if (matchesInboxPolicy(ev, w.workerId, w.inboxPolicy, w.spawnSeq, rejected)) pending++;
    }
    w.pendingMessageCount = pending;
  }

  const workers: WorkerState[] = [];
  for (const w of acc.values()) {
    const { consumedInputs: _drop, ...state } = w;
    void _drop;
    if (sessionId) state.sessionId = sessionId;
    workers.push(state);
  }
  workers.sort((a, b) => a.workerId.localeCompare(b.workerId));
  return { workers };
}

export function isTerminalLifecycle(lifecycle: WorkerLifecycle): boolean {
  return TERMINAL_LIFECYCLES.has(lifecycle);
}
