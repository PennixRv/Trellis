import {
  appendEvent,
  readTeamworkEvents,
  type TeamworkEvent,
  type InterruptReason,
  type InterruptRequestedTeamworkEvent,
} from "../internal/store/events.js";
import { reduceWorkerRegistry } from "../internal/store/worker-state.js";
import { resolveTeamworkSession } from "./resolve.js";
import type { WorkerInterruptResult, WorkerRuntime } from "./runtime.js";
import type { TeamworkSessionAddressOptions, MutationCommonOptions } from "./types.js";

export interface InterruptWorkerInput
  extends TeamworkSessionAddressOptions,
    MutationCommonOptions {
  workerId: string;
  idempotencyKey?: string;
  message?: string;
  reason?: InterruptReason;
}

export type InterruptDelivery =
  | "interrupted-current-turn"
  | "no-active-turn"
  | "worker-terminal"
  | "worker-unknown"
  | "queued"
  | "unsupported"
  | "failed";

export interface InterruptWorkerResult {
  /** Last durable event appended (`interrupted` if attempted, else `interrupt_requested`). */
  event: TeamworkEvent;
  interrupted: boolean;
  delivery: InterruptDelivery;
}

/**
 * Durable-event-only interrupt. Appends an `interrupt_requested` event
 * recording intent. Does not touch any worker runtime.
 */
export async function requestInterrupt(
  input: InterruptWorkerInput,
): Promise<InterruptRequestedTeamworkEvent> {
  const ref = resolveTeamworkSession({
    sessionId: input.sessionId,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.projectKey !== undefined
      ? { projectKey: input.projectKey }
      : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  });
  return (await appendInterruptRequest(input, ref.project, "supervisor")).event;
}

async function appendInterruptRequest(
  input: InterruptWorkerInput,
  project: string,
  executor: "supervisor" | "runtime",
): Promise<{ event: InterruptRequestedTeamworkEvent; replayed: boolean }> {
  let replayed = false;
  const event = (await appendEvent(
    input.sessionId,
    (events) => {
      const original = input.idempotencyKey === undefined
        ? undefined
        : events.find(item => item.idempotencyKey === input.idempotencyKey);
      replayed = original !== undefined;
      const worker = reduceWorkerRegistry(
        original ? events.filter(item => item.seq < original.seq) : events,
      )
        .workers.find(item => item.workerId === input.workerId);
      return {
        kind: "interrupt_requested",
        by: input.by,
        worker: input.workerId,
        executor,
        ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
        turnId: worker?.activeTurnId ?? null,
        ...(worker?.spawnSeq === undefined ? {} : { spawnSeq: worker.spawnSeq }),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
        ...(input.origin !== undefined ? { origin: input.origin } : {}),
        ...(input.meta !== undefined ? { meta: input.meta } : {}),
      };
    },
    project,
  )) as InterruptRequestedTeamworkEvent;
  return { event, replayed };
}

/**
 * Orchestration interrupt. Appends `interrupt_requested`, asks the
 * injected runtime to interrupt the worker, then appends `interrupted`
 * with the runtime-reported `method` / `outcome`. Core never imports CLI
 * provider adapters — the runtime is injected.
 *
 * Skips the runtime call (and the `interrupted` event) when the worker
 * is unknown or terminal in the durable registry.
 */
export async function interruptWorker(
  input: InterruptWorkerInput,
  runtime: WorkerRuntime,
): Promise<InterruptWorkerResult> {
  const ref = resolveTeamworkSession({
    sessionId: input.sessionId,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.projectKey !== undefined
      ? { projectKey: input.projectKey }
      : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  });

  const { event: requestEvent, replayed } = await appendInterruptRequest(input, ref.project, "runtime");
  const events = await readTeamworkEvents(input.sessionId, ref.project);
  const registry = reduceWorkerRegistry(events.filter(event => event.seq <= requestEvent.seq));
  const worker = registry.workers.find((w) => w.workerId === input.workerId);
  const turnId = requestEvent.turnId ?? undefined;

  if (!worker) {
    return {
      event: requestEvent,
      interrupted: false,
      delivery: "worker-unknown",
    };
  }
  if (worker.terminal) {
    return {
      event: requestEvent,
      interrupted: false,
      delivery: "worker-terminal",
    };
  }
  if (worker.activity !== "mid-turn" || !turnId) {
    return { event: requestEvent, interrupted: false, delivery: "no-active-turn" };
  }
  if (replayed) {
    const prior = events.find(event =>
      event.kind === "interrupted" &&
      event.idempotencyKey === `${input.idempotencyKey}:interrupted` &&
      event.by === input.by &&
      event.inputSeq === requestEvent.seq &&
      event.worker === input.workerId &&
      event.spawnSeq === worker.spawnSeq &&
      event.turnId === turnId);
    if (prior?.kind !== "interrupted")
      throw new Error(`Interrupt outcome for request ${requestEvent.seq} is unknown; reconcile before another runtime action`);
    return {
      event: prior,
      interrupted: prior.outcome === "interrupted",
      delivery: prior.outcome === "interrupted" ? "interrupted-current-turn" : prior.outcome,
    };
  }

  const result: WorkerInterruptResult = runtime.interrupt
    ? await runtime.interrupt({
        workerId: input.workerId,
        ...(turnId !== undefined ? { turnId } : {}),
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
        ...(input.message !== undefined ? { message: input.message } : {}),
      })
    : { method: "none", outcome: "unsupported" };

  const interruptedEvent = await appendEvent(
    input.sessionId,
    {
      kind: "interrupted",
      by: input.by,
      worker: input.workerId,
      inputSeq: requestEvent.seq,
      ...(input.idempotencyKey !== undefined
        ? { idempotencyKey: `${input.idempotencyKey}:interrupted` }
        : {}),
      method: result.method,
      ...(worker.spawnSeq === undefined ? {} : { spawnSeq: worker.spawnSeq }),
      outcome: result.outcome,
      ...(turnId !== undefined ? { turnId } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
      ...(result.message !== undefined ? { message: result.message } : {}),
      ...(input.origin !== undefined ? { origin: input.origin } : {}),
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
    },
    ref.project,
  );

  const delivery: InterruptDelivery =
    result.outcome === "interrupted"
      ? "interrupted-current-turn"
      : result.outcome;

  return {
    event: interruptedEvent,
    interrupted: result.outcome === "interrupted",
    delivery,
  };
}
