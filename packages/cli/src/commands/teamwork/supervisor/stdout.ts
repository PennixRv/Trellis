/**
 * stdout pipeline: line-buffered reader → adapter.parseLine → append
 * events into events.jsonl + persist session/thread IDs + write any
 * adapter `reply` back to the worker's stdin.
 *
 * Step 3 of the supervisor refactor: pulled out of supervisor.ts so the
 * orchestrator stays thin. The pump itself is pure (no fs / process), so
 * unit testing the line-splitting logic is straightforward once we want
 * to. `applyParseResult` still touches fs for session-id persistence —
 * that's intentional, it's the only place that needs to.
 */

import type { ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import type { Readable, Writable } from "node:stream";
import { StringDecoder } from "node:string_decoder";

import type { WorkerAdapter } from "../adapters/index.js";
import type { ParseResult } from "../adapters/types.js";
import { appendEvent } from "../store/events.js";
import { workerFile } from "../store/paths.js";
import type { ShutdownController } from "./shutdown.js";
import type { TurnOutcome, TurnTracker } from "./turns.js";

type Child = ChildProcessByStdio<Writable, Readable, Readable>;
export const MAX_STDOUT_RECORD_BYTES = 8 * 1024 * 1024;

/**
 * Coordinate early stdout capture with the durable `spawned` event.
 *
 * Startup failures discard captured lines because no `spawned` event exists.
 * Normal shutdown may stop waiting for inherited pipe owners, but must leave
 * the processing decision to the in-flight `spawned` append so stdout events
 * can never overtake it in events.jsonl.
 */
export function createStdoutDrainControl(): {
  processLines: Promise<boolean>;
  signal: AbortSignal;
  allowProcessing: () => void;
  discard: () => void;
  abortReading: () => void;
} {
  let resolveProcessLines!: (processLines: boolean) => void;
  const processLines = new Promise<boolean>((resolve) => {
    resolveProcessLines = resolve;
  });
  const controller = new AbortController();

  return {
    processLines,
    signal: controller.signal,
    allowProcessing: () => resolveProcessLines(true),
    discard: () => {
      resolveProcessLines(false);
      controller.abort();
    },
    abortReading: () => controller.abort(),
  };
}

/**
 * 按行读取 stdout，并把非空行串行交给 onLine
 *
 * @param stream 子进程 stdout 可读流
 * @param onLine stdout 单行处理器，按读取顺序串行执行
 * @param onError onLine 抛错时的错误处理器，也在同一队列中执行
 * @param signal 中止等待并排空已读取内容的可选信号
 * @returns stdout 结束且所有已排队行处理完成后 resolved 的 Promise
 */
export function pumpStdout(
  stream: Readable,
  onLine: (line: string) => Promise<void> | void,
  onError?: (err: Error) => Promise<void> | void,
  signal?: AbortSignal,
): Promise<void> {
  const decoder = new StringDecoder("utf8");
  const parts: string[] = [];
  let bytes = 0;
  let dropping = false;
  let queue: Promise<void> = Promise.resolve();
  let pending = 0;
  let paused = false;
  let finished = false;

  /**
   * 在有待处理行时暂停 stdout 读取
   *
   * @returns 无返回值
   */
  const pauseForBackpressure = (): void => {
    if (!paused) {
      stream.pause();
      paused = true;
    }
  };

  /**
   * 在待处理行全部完成后恢复 stdout 读取
   *
   * @returns 无返回值
   */
  const resumeIfDrained = (): void => {
    if (paused && pending === 0) {
      paused = false;
      stream.resume();
    }
  };

  /**
   * 将 stdout 单行追加到串行处理队列
   *
   * @param line 已切分出的 stdout 单行文本
   * @returns 无返回值
   */
  const enqueue = (line: string | Error): void => {
    pending += 1;
    pauseForBackpressure();
    queue = queue
      .then(async () => {
        try {
          if (line instanceof Error) throw line;
          await onLine(line);
        } catch (err) {
          if (onError) {
            try {
              await onError(
                err instanceof Error ? err : new Error(String(err)),
              );
            } catch {
              // 吞掉错误处理器自身的错误
            }
          }
        } finally {
          pending -= 1;
          resumeIfDrained();
        }
      })
      .catch(() => undefined);
  };

  const consume = (text: string): void => {
    let start = 0;
    while (start < text.length) {
      const newline = text.indexOf("\n", start);
      const part = text.slice(start, newline === -1 ? undefined : newline);
      if (!dropping) {
        bytes += Buffer.byteLength(part);
        if (bytes > MAX_STDOUT_RECORD_BYTES) {
          parts.length = 0;
          dropping = true;
          enqueue(
            new Error(`stdout record exceeds ${MAX_STDOUT_RECORD_BYTES} bytes`),
          );
        } else if (part) {
          parts.push(part);
        }
      }
      if (newline === -1) return;
      flush();
      start = newline + 1;
    }
  };
  const flush = (): void => {
    if (!dropping) {
      const line = parts.join("");
      if (line.trim()) enqueue(line);
    }
    parts.length = 0;
    bytes = 0;
    dropping = false;
  };
  const onData = (chunk: Buffer): void => consume(decoder.write(chunk));

  let resolveFinished!: () => void;
  const streamFinished = new Promise<void>((resolve) => {
    resolveFinished = resolve;
  });
  const finish = (): void => {
    if (finished) return;
    finished = true;
    stream.off("data", onData);
    stream.off("end", finish);
    stream.off("close", finish);
    signal?.removeEventListener("abort", finish);
    consume(decoder.end());
    flush();
    resolveFinished();
  };

  stream.on("data", onData);
  stream.once("end", finish);
  stream.once("close", finish);
  signal?.addEventListener("abort", finish, { once: true });

  if (
    signal?.aborted ||
    stream.readableEnded ||
    stream.closed ||
    stream.destroyed
  ) {
    queueMicrotask(finish);
  }

  return streamFinished.then(() => queue);
}

/**
 * Translate an adapter `ParseResult` into Teamwork Session events + adapter-level
 * side-effects (session-id persistence, stdin writes). Also tells the
 * shutdown controller when the adapter emits a `done`/`error` for timeout
 * warnings. Child process exit is recorded separately.
 */
export async function applyParseResult(
  sessionId: string,
  workerName: string,
  result: ParseResult,
  child: Child,
  shutdown: ShutdownController,
  turnTracker?: TurnTracker,
  spawnSeq?: number,
): Promise<void> {
  for (const ev of result.events) {
    const turn = turnTracker?.first();
    if (ev.kind === "done" || ev.kind === "error") {
      shutdown.markTerminalEmitted();
    }
    const reply =
      ev.kind === "message" || ev.kind === "error" || ev.kind === "done"
        ? turn
        : undefined;
    await appendEvent(sessionId, {
      kind: ev.kind,
      by: workerName,
      ...(ev.payload ?? {}),
      origin: "worker",
      ...(spawnSeq === undefined ? {} : { spawnSeq }),
      ...(ev.kind === "done" || ev.kind === "error"
        ? { processExit: false }
        : {}),
      ...(reply ? { turnId: reply.turnId, inputSeq: reply.inputSeq } : {}),
    });
    if (ev.kind === "done" || ev.kind === "error") {
      if (turn && turnTracker?.first() === turn) {
        const outcome: TurnOutcome = ev.kind === "done" ? "done" : "error";
        await appendEvent(sessionId, {
          kind: "turn_finished",
          by: workerName,
          worker: workerName,
          inputSeq: turn.inputSeq,
          turnId: turn.turnId,
          outcome,
          ...(spawnSeq === undefined ? {} : { spawnSeq }),
        });
        turnTracker?.finish(turn);
        if (turnTracker?.current()) shutdown.markTerminalEmitted(false);
      }
    }
  }
  if (result.side) {
    const { reply, persistSessionId, persistThreadId } = result.side;
    if (persistSessionId) {
      await appendEvent(sessionId, {
        kind: "session_bound",
        by: workerName,
        worker: workerName,
        sessionId: persistSessionId,
        ...(spawnSeq === undefined ? {} : { spawnSeq }),
        idempotencyKey: `session:${workerName}:${spawnSeq ?? "legacy"}:${persistSessionId}`,
      });
      fs.writeFileSync(
        workerFile(sessionId, workerName, "session-id"),
        persistSessionId,
      );
    }
    if (persistThreadId) {
      fs.writeFileSync(
        workerFile(sessionId, workerName, "thread-id"),
        persistThreadId,
      );
    }
    if (reply) {
      for (const r of reply) {
        try {
          child.stdin.write(r);
        } catch {
          // worker stdin closed — supervisor will exit soon
        }
      }
    }
  }
}

/**
 * Convenience wrapper: wire `pumpStdout` to `applyParseResult` with
 * standard error-event-on-failure handling. The orchestrator just calls
 * this and forgets about line buffering / parse plumbing.
 */
export function startStdoutPump(args: {
  sessionId: string;
  workerName: string;
  child: Child;
  adapter: WorkerAdapter;
  adapterCtx: unknown;
  log: { write: (data: string) => void };
  shutdown: ShutdownController;
  turnTracker?: TurnTracker;
  getSpawnSeq?: () => number | undefined;
  processLines?: Promise<boolean>;
  signal?: AbortSignal;
}): Promise<void> {
  const {
    sessionId,
    workerName,
    child,
    adapter,
    adapterCtx,
    log,
    shutdown,
    turnTracker,
    processLines,
    signal,
  } = args;
  const drained = pumpStdout(
    adapter.output?.(child, adapterCtx) ?? child.stdout,
    async (line: string) => {
      if (processLines && !(await processLines)) return;
      const result = adapter.parseLine(line, adapterCtx);
      await applyParseResult(
        sessionId,
        workerName,
        result,
        child,
        shutdown,
        turnTracker,
        args.getSpawnSeq?.(),
      );
    },
    async (err) => {
      log.write(
        "[supervisor] stdout line handler failed (detail in sanitized error event)\n",
      );
      await appendEvent(sessionId, {
        kind: "error",
        by: `supervisor:${workerName}`,
        worker: workerName,
        processExit: false,
        ...(args.getSpawnSeq?.() === undefined
          ? {}
          : { spawnSeq: args.getSpawnSeq?.() }),
        message: `stdout pipeline error: ${err.message}`,
      }).catch(() => undefined);
    },
    signal,
  );
  return processLines
    ? Promise.all([drained, processLines]).then(() => undefined)
    : drained;
}
