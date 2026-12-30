import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  appendEvent,
  readTeamworkEvents,
  type AppendablePartial,
} from "../internal/store/events.js";
import { DEFAULT_INBOX_POLICY } from "../internal/store/inbox.js";
import { withLock } from "../internal/store/lock.js";
import { workerFile, workerLockPath } from "../internal/store/paths.js";
import {
  reduceWorkerRegistry,
  type WorkerState,
} from "../internal/store/worker-state.js";
import { resolveTeamworkSession } from "./resolve.js";
import type {
  SpawnWorkerInput,
  WorkerRuntime,
  WorkerRuntimeHandle,
  WorkerStartInput,
} from "./runtime.js";

/**
 * Spawn a worker through a provider-injected runtime.
 *
 * Core resolves the Teamwork Session, asks the injected runtime to start the
 * worker process, appends the durable `spawned` event (with runtime
 * metadata and the selected inbox policy), and returns the projected
 * {@link WorkerState}. The runtime owns process launch details; core
 * owns event writes and state projection.
 */
export async function spawnWorker(
  input: SpawnWorkerInput,
  runtime: WorkerRuntime,
): Promise<WorkerState> {
  const ref = resolveTeamworkSession({
    sessionId: input.sessionId,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  });

  const startInput: WorkerStartInput = {
    sessionId: ref,
    workerId: input.workerId,
    cwd: input.cwd,
    systemPrompt: input.systemPrompt,
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.resume !== undefined ? { resume: input.resume } : {}),
  };
  return withLock(
    workerLockPath(input.sessionId, input.workerId, ref.project),
    async () => {
      const reservation = workerFile(
        input.sessionId,
        input.workerId,
        "reservation",
        ref.project,
      );
      const request = JSON.parse(
        JSON.stringify({
          ...input,
          systemPrompt: createHash("sha256")
            .update(input.systemPrompt)
            .digest("hex"),
          scope: ref.scope,
          projectKey: ref.project,
          inboxPolicy: input.inboxPolicy ?? DEFAULT_INBOX_POLICY,
        }),
      ) as Record<string, unknown>;
      const finish = async (
        spawned: AppendablePartial,
      ): Promise<WorkerState> => {
        const event = await appendEvent(input.sessionId, spawned, ref.project);
        const events = await readTeamworkEvents(input.sessionId, ref.project);
        const registry = reduceWorkerRegistry(
          events.filter((e) => e.seq <= event.seq),
          ref,
        );
        const state = registry.workers.find(
          (w) => w.workerId === input.workerId,
        );
        if (!state)
          throw new Error(
            "Committed worker generation is missing from its event prefix",
          );
        fs.unlinkSync(reservation);
        return state;
      };
      const retained = fs.lstatSync(reservation, { throwIfNoEntry: false });
      if (retained) {
        if (!retained.isFile() || retained.nlink !== 1)
          throw new Error(
            `Unverified worker launch reservation; preserve ${reservation}`,
          );
        const fd = fs.openSync(
          reservation,
          fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
        );
        let pending;
        try {
          const opened = fs.fstatSync(fd);
          if (opened.dev !== retained.dev || opened.ino !== retained.ino)
            throw new Error(
              "Worker launch reservation changed during recovery",
            );
          pending = JSON.parse(fs.readFileSync(fd, "utf8")) as {
            source?: unknown;
            request?: unknown;
            launchId?: unknown;
            handle?: WorkerRuntimeHandle;
            spawned?: AppendablePartial;
          };
        } finally {
          fs.closeSync(fd);
        }
        if (
          pending?.source !== "core" ||
          !isDeepStrictEqual(pending.request, request) ||
          typeof pending.launchId !== "string" ||
          pending.handle?.workerId !== input.workerId ||
          pending.spawned?.kind !== "spawned" ||
          pending.spawned.as !== input.workerId ||
          pending.spawned.pid !== pending.handle.pid ||
          pending.spawned.idempotencyKey !== `spawn:${pending.launchId}`
        )
          throw new Error(
            `Worker launch is unresolved or belongs to a different request; preserve and reconcile ${reservation} before another start`,
          );
        // Retry publishes only the retained fact; it never calls the runtime twice.
        return finish(pending.spawned);
      }
      const before = await readTeamworkEvents(input.sessionId, ref.project);
      const current = reduceWorkerRegistry(before).workers.find(
        (w) => w.workerId === input.workerId,
      );
      if (current && !current.terminal)
        throw new Error(
          `Worker '${input.workerId}' is already active in Teamwork Session '${input.sessionId}'`,
        );

      const intent = {
        source: "core",
        sessionId: input.sessionId,
        worker: input.workerId,
        launchId: randomUUID(),
        createdAt: new Date().toISOString(),
        request,
      };
      fs.writeFileSync(reservation, JSON.stringify(intent), {
        flag: "wx",
        mode: 0o600,
      });
      let handle: WorkerRuntimeHandle | undefined;
      let spawned: AppendablePartial | undefined;
      try {
        handle = await runtime.start(startInput);
        if (handle.workerId !== input.workerId)
          throw new Error("Runtime returned a different worker identity");
        spawned = {
          kind: "spawned",
          by: input.by,
          as: input.workerId,
          idempotencyKey: `spawn:${intent.launchId}`,
          inboxPolicy: input.inboxPolicy ?? DEFAULT_INBOX_POLICY,
          ...((input.provider ?? handle.provider)
            ? { provider: input.provider ?? handle.provider }
            : {}),
          ...(handle.pid !== undefined ? { pid: handle.pid } : {}),
          ...(input.agent !== undefined ? { agent: input.agent } : {}),
          ...(input.meta !== undefined ? { meta: input.meta } : {}),
        };
        fs.writeFileSync(
          reservation,
          JSON.stringify({ ...intent, handle, spawned }),
          { mode: 0o600 },
        );
        return await finish(spawned);
      } catch (cause) {
        throw new Error(
          `Worker launch publication is incomplete; an exact retry may publish a retained handle but never starts again. Preserve ${reservation}`,
          { cause: { error: cause, handle, spawned, reservation } },
        );
      }
    },
  );
}
