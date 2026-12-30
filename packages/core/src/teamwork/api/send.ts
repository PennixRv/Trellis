import {
  appendEvent,
  type AppendablePartial,
  type MessageTeamworkEvent,
} from "../internal/store/events.js";
import { classifyDelivery } from "../internal/store/delivery.js";
import { reduceWorkerRegistry, type WorkerRegistry } from "../internal/store/worker-state.js";
import { resolveTeamworkSession } from "./resolve.js";
import type { SendMessageOptions } from "./types.js";

export async function sendMessage(
  opts: SendMessageOptions,
): Promise<MessageTeamworkEvent> {
  const ref = resolveTeamworkSession({
    sessionId: opts.sessionId,
    ...(opts.scope !== undefined ? { scope: opts.scope } : {}),
    ...(opts.projectKey !== undefined ? { projectKey: opts.projectKey } : {}),
    ...(opts.cwd !== undefined ? { cwd: opts.cwd } : {}),
  });
  const targets = opts.to === undefined ? [] : Array.isArray(opts.to) ? opts.to : [opts.to];
  if (opts.to !== undefined && (!targets.length || targets.some(target => !target.trim())))
    throw new Error("Explicit message targets must not be empty; omit to for a broadcast");
  const mode = opts.deliveryMode ?? "appendOnly";
  let registryAtCommit: WorkerRegistry | undefined;
  const partial: AppendablePartial = {
    kind: "message",
    by: opts.by,
    ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
    text: opts.text,
    ...(opts.to !== undefined ? { to: opts.to } : {}),
    ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
    ...(opts.meta !== undefined ? { meta: opts.meta } : {}),
  };
  const event = (await appendEvent(
    opts.sessionId,
    mode !== "appendOnly" && targets.length
      ? (events) => {
          const original = opts.idempotencyKey === undefined
            ? undefined
            : events.find(entry => entry.idempotencyKey === opts.idempotencyKey);
          registryAtCommit = reduceWorkerRegistry(
            original ? events.filter(entry => entry.seq < original.seq) : events,
          );
          const workerGenerations = registryAtCommit.workers.flatMap(worker =>
            targets.includes(worker.workerId) &&
            worker.workerId !== opts.by &&
            worker.spawnSeq !== undefined &&
            !worker.terminal
              ? [{ workerId: worker.workerId, spawnSeq: worker.spawnSeq }]
              : [],
          );
          return { ...partial, workerGenerations };
        }
      : partial,
    ref.project,
  )) as MessageTeamworkEvent;
  const registry = registryAtCommit;

  // Strict delivery modes: classify targets against the durable worker
  // registry and append `undeliverable` for failures. The message event
  // is already durable above, so user intent is never lost. Replays use
  // the persisted event target, not the caller's retry payload.
  if (registry && event.to !== undefined && event.workerGenerations !== undefined) {
    const persistedTargets = Array.isArray(event.to) ? event.to : [event.to];
    const stamped = event.workerGenerations ?? [];
    const failures = persistedTargets.filter(targetWorker => !stamped.some(item => item.workerId === targetWorker))
      .map(targetWorker => targetWorker === event.by
        ? { targetWorker, reason: "self-target" as const }
        : classifyDelivery(registry, [targetWorker], mode)[0] ??
          { targetWorker, reason: "worker-terminal" as const });
    for (const failure of failures) {
      await appendEvent(
        opts.sessionId,
        {
          kind: "undeliverable",
          by: opts.by,
          ...(opts.idempotencyKey !== undefined
            ? {
                idempotencyKey: `${opts.idempotencyKey}:undeliverable:${failure.targetWorker}`,
              }
            : {}),
          targetWorker: failure.targetWorker,
          messageSeq: event.seq,
          reason: failure.reason,
          ...(opts.origin !== undefined ? { origin: opts.origin } : {}),
          ...(opts.meta !== undefined ? { meta: opts.meta } : {}),
        },
        ref.project,
      );
    }
  }

  return event;
}
