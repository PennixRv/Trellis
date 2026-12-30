/**
 * ShutdownController — the single funnel for every "this worker is going
 * away" trigger (explicit kill, timeout, post-spawn crash, signal, child
 * exit). It owns:
 *
 *   - the `shutdownReason` flag (idempotent — first call wins)
 *   - the SIGTERM → grace → SIGKILL ladder
 *   - a `killed` intent before stopping, separate from confirmed child exit
 *   - current-turn terminal tracking for timeout warnings
 *   - `finalizeOnExit` — records child exit independently of prior turns
 *   - `awaitFinalize` — lets `child.on("exit")` block process.exit until
 *     any in-progress killed-append from a concurrent shutdown completes
 *
 * Step 2 of the supervisor refactor: this absorbs the 5 reviewer issues
 * (codex #1 crashed-without-done, #2 fire-and-forget shutdown, #3 spawn
 * after shutdown requested, #4 handshake error detail; claude M2 post-
 * spawn error ordering, L1 pre-spawn double-fire guard) into a single
 * state machine. The supervisor.ts orchestrator stays mostly mechanical.
 */

import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";

import { appendEvent } from "../store/events.js";

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

export type ShutdownReason =
  | "explicit-kill"
  | "timeout"
  | "crash"
  | "idle-timeout";

export interface ShutdownController {
  /** Idempotent stop request. Failed intent publication is diagnosed without
   *  cancelling the kill ladder; actual exit still needs its own durable fact. */
  request(signal: NodeJS.Signals, reason: ShutdownReason): Promise<void>;
  /** Synchronously mark shutdown intent without starting the kill
   *  ladder or appending `killed`. Use when other code must see
   *  `isShuttingDown=true` BEFORE the caller proceeds to any await
   *  (e.g. post-spawn error handler that needs to `await appendEvent`
   *  first, but doesn't want the main flow to keep writing `spawned`).
   *  Returns true if this call claimed the flag, false if already set. */
  claim(reason: ShutdownReason): boolean;
  isShuttingDown(): boolean;
  reason(): ShutdownReason | null;

  /** Track the current turn for timeout warnings, independently of process exit. */
  markTerminalEmitted(emitted?: boolean): void;
  hasTerminalEvent(): boolean;

  /** Record the actual child exit once, after any pending shutdown intent. */
  finalizeOnExit(
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void>;

  /** Wait for the current shutdown intent publication attempt; no-op if absent. */
  awaitFinalize(): Promise<void>;
}

export interface CreateShutdownArgs {
  sessionId: string;
  workerName: string;
  log: { write: (data: string) => void };
  /** Lazy child getter — the controller is created before `spawn()`
   *  returns, so we read the child handle at shutdown time. */
  getChild: () => Child;
  getSpawnSeq?: () => number | undefined;
  onClosing?: () => void;
  graceMs: number;
  /** Recorded on the `killed` event for the timeout reason. */
  timeoutMs?: number;
  /** Recorded on the `killed` event when reason is `"idle-timeout"`. */
  idleTimeoutMs?: number;
}

export function createShutdown(args: CreateShutdownArgs): ShutdownController {
  const {
    sessionId,
    workerName,
    log,
    getChild,
    graceMs,
    timeoutMs,
    idleTimeoutMs,
  } = args;

  let shutdownReason: ShutdownReason | null = null;
  let requestSignal: NodeJS.Signals | null = null;
  let terminalEmitted = false;
  let killedPromise: Promise<void> | null = null;
  let exitPromise: Promise<void> | null = null;

  const writeDiagnostic = (message: string): void => {
    try {
      log.write(message);
    } catch {
      // Diagnostic storage must not disable shutdown or escalation.
    }
  };

  const childStillRunning = (child: Child): boolean =>
    child.exitCode === null && child.signalCode === null;

  const startKillLadder = (child: Child): void => {
    try {
      child.stdin.end();
    } catch {
      // already closed
    }
    setTimeout(() => {
      if (childStillRunning(child)) {
        writeDiagnostic(`[supervisor] grace expired, SIGTERM worker\n`);
        try {
          child.kill("SIGTERM");
        } catch {
          // already dead
        }
        setTimeout(() => {
          if (childStillRunning(child)) {
            writeDiagnostic(`[supervisor] still alive, SIGKILL worker\n`);
            try {
              child.kill("SIGKILL");
            } catch {
              // already dead
            }
          }
        }, graceMs);
      }
    }, graceMs);
  };

  const writeKilled = async (
    reason: ShutdownReason,
    signal: NodeJS.Signals,
  ): Promise<void> => {
    const spawnSeq = args.getSpawnSeq?.();
    await appendEvent(sessionId, {
      kind: "killed",
      by: `supervisor:${workerName}`,
      worker: workerName,
      processExit: false,
      ...(spawnSeq === undefined ? {} : { spawnSeq }),
      reason,
      signal,
      ...(reason === "timeout" && timeoutMs ? { timeout_ms: timeoutMs } : {}),
      ...(reason === "idle-timeout" && idleTimeoutMs
        ? { idle_timeout_ms: idleTimeoutMs }
        : {}),
    });
  };

  const claim = (reason: ShutdownReason): boolean => {
    if (shutdownReason) return false;
    shutdownReason = reason;
    args.onClosing?.();
    return true;
  };

  const request = async (
    signal: NodeJS.Signals,
    reason: ShutdownReason,
  ): Promise<void> => {
    if (exitPromise) {
      await exitPromise.catch(() => undefined);
      return;
    }
    // The kill ladder + killed-append are one-shot; whether we got here
    // via `claim()` + `request()` (post-spawn error) or a single
    // `request()` (signal / timeout), only run them once.
    if (killedPromise) {
      await killedPromise.catch(() => undefined);
      return;
    }
    claim(reason);
    requestSignal ??= signal;
    writeDiagnostic(
      `[supervisor] shutting down worker (reason=${shutdownReason}, signal=${requestSignal})\n`,
    );
    startKillLadder(getChild());
    killedPromise = writeKilled(shutdownReason ?? reason, requestSignal);
    try {
      await killedPromise;
    } catch (error) {
      writeDiagnostic(
        `[supervisor] shutdown intent publication failed; preserve recovery evidence: ${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  };

  const finalizeOnExit = async (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> => {
    writeDiagnostic(
      `[supervisor] worker exit code=${code ?? "null"} signal=${signal ?? "null"}\n`,
    );
    if (killedPromise) await killedPromise.catch(() => undefined);
    const spawnSeq = args.getSpawnSeq?.();
    exitPromise ??= appendEvent(sessionId, {
      kind: shutdownReason ? "killed" : code === 0 ? "done" : "error",
      by: shutdownReason ? `supervisor:${workerName}` : workerName,
      worker: workerName,
      processExit: true,
      synthesized: true,
      ...(spawnSeq === undefined ? {} : { spawnSeq }),
      exit_code: code,
      exit_signal: signal,
      ...(shutdownReason
        ? { reason: shutdownReason, signal: signal ?? requestSignal }
        : {}),
      ...(!shutdownReason && code !== 0
        ? {
            message: `teammate process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
          }
        : {}),
    }).then(() => undefined);
    await exitPromise;
  };

  return {
    request,
    claim,
    isShuttingDown: () => shutdownReason !== null,
    reason: () => shutdownReason,
    markTerminalEmitted: (emitted = true) => {
      terminalEmitted = emitted;
    },
    hasTerminalEvent: () => terminalEmitted,
    finalizeOnExit,
    awaitFinalize: () =>
      killedPromise?.catch(() => undefined) ?? Promise.resolve(),
  };
}
