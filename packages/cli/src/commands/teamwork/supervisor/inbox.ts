/**
 * Inbox watcher: tails events.jsonl for worker-addressed messages and
 * interrupt requests, then forwards accepted input into the worker's stdin.
 * A persisted cursor file keeps respawns from replaying events the previous
 * supervisor already delivered.
 *
 * Step 3 of the supervisor refactor: pulled out of supervisor.ts so the
 * orchestrator only needs to call `runInboxWatcher(...)`. Cursor
 * read/write helpers stay private to this module.
 */

import type { ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import type { Readable, Writable } from "node:stream";

import {
  DEFAULT_INBOX_POLICY,
  findUnacknowledgedWorkerTurn,
  matchesInboxPolicy,
  rejectedInboxSequences,
  type InboxPolicy,
} from "@pennixrv/trellis-core/teamwork";

import type { WorkerAdapter } from "../adapters/index.js";
import { appendEvent, readTeamworkEvents } from "../store/events.js";
import { currentProjectKey, workerFile } from "../store/paths.js";
import { watchEvents } from "../store/watch.js";
import type { TurnTracker } from "./turns.js";
import { buildTaskInput } from "../prompt.js";
import { writeFileAtomic } from "../../../utils/atomic-write.js";

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

export interface InboxWatcherArgs {
  sessionId: string;
  workerName: string;
  adapter: WorkerAdapter;
  ctx: unknown;
  child: Child;
  signal: AbortSignal;
  /** Inbox delivery policy. Defaults to `explicitOnly` (legacy behavior). */
  inboxPolicy?: InboxPolicy;
  workerSpawnSeq?: number;
  turnTracker?: TurnTracker;
  context?: string;
  isAdmissionReady?: () => boolean;
  beforeDeliver?: () => void;
}

export async function runInboxWatcher(args: InboxWatcherArgs): Promise<void> {
  const { sessionId, workerName } = args;
  const generation =
    args.workerSpawnSeq === undefined ? {} : { spawnSeq: args.workerSpawnSeq };
  const ordinary = readInboxCursor(sessionId, workerName, "inbox-cursor");
  const control = readInboxCursor(sessionId, workerName, "interrupt-cursor");
  const unresolved = await findUnacknowledgedWorkerTurn({
    sessionId,
    projectKey: currentProjectKey(),
    workerId: workerName,
    afterSeq: ordinary,
    controlAfterSeq: control,
  });
  if (unresolved) {
    await appendEvent(sessionId, {
      kind: "error",
      by: `supervisor:${workerName}`,
      worker: workerName,
      processExit: false,
      ...generation,
      inputSeq: unresolved.inputSeq,
      message: `inbox delivery outcome is unknown for input ${unresolved.inputSeq}; reconcile before replay`,
    });
    throw new Error(
      `inbox delivery outcome is unknown for input ${unresolved.inputSeq}; reconcile before replay`,
    );
  }
  const shared: { delivery?: Promise<void>; contextSent: boolean } = {
    contextSent: false,
  };
  const lanes = new AbortController();
  const scoped = {
    ...args,
    signal: AbortSignal.any([args.signal, lanes.signal]),
  };
  const run = (isControl: boolean): Promise<void> =>
    runInboxLane(
      scoped,
      isControl,
      isControl ? control : ordinary,
      shared,
    ).finally(() => lanes.abort());
  await Promise.all([run(false), run(true)]);
}

async function runInboxLane(
  args: InboxWatcherArgs,
  control: boolean,
  cursor: number,
  shared: { delivery?: Promise<void>; contextSent: boolean },
): Promise<void> {
  const { sessionId, workerName, adapter, ctx, child, signal } = args;
  const generation =
    args.workerSpawnSeq === undefined ? {} : { spawnSeq: args.workerSpawnSeq };
  const inboxPolicy = args.inboxPolicy ?? DEFAULT_INBOX_POLICY;
  const ready = (): boolean =>
    adapter.isReady(ctx) && (args.isAdmissionReady?.() ?? true);
  // Resume from persisted cursor: first-time spawn → 0 (read full backlog);
  // respawn after kill → last forwarded seq (no replay).
  const cursorName = control ? "interrupt-cursor" : "inbox-cursor";
  const rejected = control
    ? undefined
    : rejectedInboxSequences(await readTeamworkEvents(sessionId), workerName);

  for await (const ev of watchEvents(
    sessionId,
    {
      self: workerName, // ignore our own events
      kind: [control ? "interrupt_requested" : "message"],
    },
    // First run with cursor=0 reads backlog from start; subsequent runs
    // use sinceSeq to skip already-processed events. Both cases tail
    // future events normally.
    { signal, sinceSeq: cursor, fromStart: cursor === 0 ? true : undefined },
  )) {
    if (signal.aborted) return;
    if (ev.kind === "message") {
      // Core decides delivery from the worker's inbox policy: explicitOnly
      // (default) consumes only targeted messages; broadcastAndExplicit
      // also consumes broadcasts.
      if (
        !matchesInboxPolicy(
          ev,
          workerName,
          inboxPolicy,
          args.workerSpawnSeq,
          rejected,
        )
      )
        continue;
    } else if ((ev as { worker?: string }).worker !== workerName) {
      continue;
    }
    if (
      ev.kind === "interrupt_requested" &&
      ev.executor !== undefined &&
      ev.executor !== "supervisor"
    ) {
      if (ev.executor !== "runtime")
        throw new Error(
          "Unknown interrupt executor; reconcile the original control request",
        );
      writeInboxCursor(sessionId, workerName, cursorName, ev.seq);
      continue;
    }

    const text = ((ev as { text?: string }).text ?? "").trim();
    const interruptText = ((ev as { message?: string }).message ?? "").trim();
    const isInterrupt = ev.kind === "interrupt_requested";
    if (!isInterrupt && !text) continue;
    if (
      isInterrupt &&
      args.workerSpawnSeq !== undefined &&
      ev.spawnSeq !== undefined &&
      ev.spawnSeq !== args.workerSpawnSeq
    ) {
      await appendEvent(sessionId, {
        kind: "interrupted",
        by: workerName,
        worker: workerName,
        spawnSeq: ev.spawnSeq,
        inputSeq: ev.seq,
        ...(ev.turnId ? { turnId: ev.turnId } : {}),
        outcome: "no-active-turn",
        method: "none",
        reason: "user",
      });
      writeInboxCursor(sessionId, workerName, cursorName, ev.seq);
      continue;
    }
    const targetTurn = isInterrupt ? ev.turnId : undefined;
    if (
      isInterrupt &&
      (!targetTurn || args.turnTracker?.current()?.turnId !== targetTurn)
    ) {
      await appendEvent(sessionId, {
        kind: "interrupted",
        ...generation,
        by: workerName,
        worker: workerName,
        inputSeq: ev.seq,
        ...(targetTurn ? { turnId: targetTurn } : {}),
        outcome: "no-active-turn",
        method: "none",
        reason: "user",
      });
      writeInboxCursor(sessionId, workerName, cursorName, ev.seq);
      continue;
    }

    // Block until the adapter says it can accept input (e.g. codex
    // thread/start has produced a threadId). Drop the message if we
    // never get ready before being aborted.
    if (!ready()) {
      const deadline = Date.now() + 60_000;
      while (!ready() && Date.now() < deadline && !signal.aborted) {
        await sleep(25);
      }
      if (!ready()) {
        if (signal.aborted) return;
        await appendEvent(sessionId, {
          kind: "error",
          processExit: false,
          ...generation,
          by: `supervisor:${workerName}`,
          worker: workerName,
          inputSeq: ev.seq,
          message:
            "task delivery failed: provider did not become ready before the delivery deadline",
        });
        throw new Error(
          "provider did not become ready before the delivery deadline",
        );
      }
    }

    let releaseDelivery: (() => void) | undefined;
    for (;;) {
      if (!isInterrupt)
        await waitForActiveTurnToFinish(args.turnTracker, signal);
      while (shared.delivery) await shared.delivery;
      if (signal.aborted) return;
      if (!isInterrupt && args.turnTracker?.current()) continue;
      shared.delivery = new Promise<void>((resolve) => {
        releaseDelivery = resolve;
      });
      break;
    }

    let turn: ReturnType<TurnTracker["begin"]> | undefined;
    try {
      if (isInterrupt) {
        if (args.turnTracker?.current()?.turnId !== targetTurn) {
          await appendEvent(sessionId, {
            kind: "interrupted",
            ...generation,
            by: workerName,
            worker: workerName,
            inputSeq: ev.seq,
            ...(targetTurn ? { turnId: targetTurn } : {}),
            outcome: "no-active-turn",
            method: "none",
            reason: "user",
          });
          writeInboxCursor(sessionId, workerName, cursorName, ev.seq);
          continue;
        }
        const outcome = adapter.interrupt
          ? await adapter.interrupt(ctx)
          : args.turnTracker?.current()
            ? "queued"
            : "no-active-turn";
        if (outcome === "failed" || outcome === "unsupported")
          throw new Error(`provider interrupt ${outcome}`);
        const finished =
          outcome === "interrupted" &&
          args.turnTracker?.current()?.turnId === targetTurn
            ? args.turnTracker?.abortCurrent()
            : undefined;
        if (finished) {
          await appendEvent(sessionId, {
            kind: "turn_finished",
            ...generation,
            by: workerName,
            worker: workerName,
            inputSeq: finished.inputSeq,
            turnId: finished.turnId,
            outcome: "aborted",
          });
        }
        await appendEvent(sessionId, {
          kind: "interrupted",
          ...generation,
          by: workerName,
          worker: workerName,
          inputSeq: ev.seq,
          ...(targetTurn ? { turnId: targetTurn } : {}),
          reason: "user",
          method: adapter.interrupt ? "provider" : "stdin",
          outcome,
        });
        if (!interruptText || outcome === "no-active-turn") {
          writeInboxCursor(sessionId, workerName, cursorName, ev.seq);
          continue;
        }
        if (outcome === "queued") {
          if (!adapter.interrupt)
            child.stdin.write(adapter.encodeInterruptMessage("", ctx));
          await waitForActiveTurnToFinish(args.turnTracker, signal);
          if (signal.aborted) return;
        }
      }
      signal.throwIfAborted();
      turn = args.turnTracker?.begin(ev.seq);
      if (turn) {
        await appendEvent(sessionId, {
          kind: "turn_started",
          ...generation,
          by: workerName,
          worker: workerName,
          inputSeq: ev.seq,
          turnId: turn.turnId,
        });
      }
      const input =
        args.context && !shared.contextSent
          ? buildTaskInput(isInterrupt ? interruptText : text, args.context)
          : isInterrupt
            ? interruptText
            : text;
      signal.throwIfAborted();
      args.beforeDeliver?.();
      if (adapter.deliverMessage)
        await adapter.deliverMessage(input, ctx, false);
      else child.stdin.write(adapter.encodeUserMessage(input, ctx));
      shared.contextSent = true;
      cursor = ev.seq;
    } catch (error) {
      await appendEvent(sessionId, {
        kind: "error",
        processExit: false,
        ...generation,
        by: `supervisor:${workerName}`,
        worker: workerName,
        inputSeq: ev.seq,
        message: `task delivery failed: ${error instanceof Error ? error.message : String(error)}`,
      }).catch(() => undefined);
      throw error;
    } finally {
      if (releaseDelivery) {
        shared.delivery = undefined;
        releaseDelivery();
      }
    }
    try {
      writeInboxCursor(sessionId, workerName, cursorName, cursor);
    } catch (error) {
      await appendEvent(sessionId, {
        kind: "error",
        processExit: false,
        ...generation,
        by: `supervisor:${workerName}`,
        worker: workerName,
        inputSeq: ev.seq,
        message: `inbox cursor persistence failed after delivery; preserve the input for reconciliation: ${error instanceof Error ? error.message : String(error)}`,
      });
      throw new Error(
        `inbox cursor persistence failed after delivery; preserve the input for reconciliation: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
  }
}

/**
 * Per-worker inbox consumption cursor. Persisted to
 * `<worker>.inbox-cursor` so a respawn (same worker name) doesn't replay
 * messages that the previous supervisor already forwarded into the worker
 * process. The cursor is the highest seq we've already turned into a
 * worker stdin write.
 */
function readInboxCursor(
  sessionId: string,
  workerName: string,
  cursorName: string,
): number {
  try {
    const raw = fs.readFileSync(
      workerFile(sessionId, workerName, cursorName),
      "utf-8",
    );
    const value = raw.trim();
    const n = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(n) || n < 0)
      throw new Error(
        `Invalid ${cursorName}; preserve the original cursor and reconcile before replay`,
      );
    return n;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return 0;
    throw error;
  }
}

function writeInboxCursor(
  sessionId: string,
  workerName: string,
  cursorName: string,
  seq: number,
): void {
  writeFileAtomic(workerFile(sessionId, workerName, cursorName), String(seq));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitForActiveTurnToFinish(
  turnTracker: TurnTracker | undefined,
  signal: AbortSignal,
): Promise<void> {
  while (turnTracker?.current() && !signal.aborted) {
    await sleep(25);
  }
}
