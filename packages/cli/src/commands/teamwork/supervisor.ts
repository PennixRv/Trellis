/**
 * Supervisor process: owns one teammate process (Claude Code or Codex) and
 * bridges teammate messages with the TeamworkSession event log.
 *
 * Run as: `trellis teamwork __supervisor <sessionId> <teammate> <config-path>`
 *
 * Three concurrent loops:
 *   1. stdout reader  — parse teammate output → adapter → append events
 *   2. inbox watcher  — read events.jsonl for `to=<teammate>` messages,
 *                       translate via adapter.encodeUserMessage → process stdin
 *   3. signal handler — SIGTERM → close process stdin → 3s → SIGTERM → 3s → SIGKILL
 *                       → write `killed` event → exit
 */

import { spawn, type ChildProcessByStdio } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { Readable, Writable } from "node:stream";

import {
  DEFAULT_INBOX_POLICY,
  redactDiagnostic,
  type InboxPolicy,
} from "@pennixrv/trellis-core/teamwork";

import { shouldUseSystemPromptFile } from "./adapters/claude.js";
import type { CodexSandboxMode } from "./adapters/codex.js";
import { getAdapter, type Provider } from "./adapters/index.js";
import type { ReasoningEffort } from "./profiles.js";
import { appendEvent } from "./store/events.js";
import { readProcessIdentity } from "./process-identity.js";
import {
  supervisorIdentitySuffix,
  writeSupervisorIdentity,
} from "./supervisor-identity.js";
import {
  providerScopeForHost,
  providerScopeState,
  scopedProviderCommand,
  stopProviderScope,
  unknownProviderExitSuffix,
  workerScopeSuffix,
} from "./process-scope.js";
import { workerFile } from "./store/paths.js";
import { scheduleSupervisorIdleTimer } from "./supervisor/idle.js";
import { runInboxWatcher, type InboxWatcherArgs } from "./supervisor/inbox.js";
import {
  createShutdown,
  type ShutdownReason,
  type ShutdownController,
} from "./supervisor/shutdown.js";
import {
  createStdoutDrainControl,
  applyParseResult,
  startStdoutPump,
} from "./supervisor/stdout.js";
import { TurnTracker } from "./supervisor/turns.js";
import { scheduleSupervisorTimeoutWarning } from "./supervisor/warning.js";
import {
  acquireProviderSessionGuard,
  assertProviderSessionGuard,
  releaseProviderSessionGuard,
  type ProviderSessionGuard,
} from "./provider-session-guard.js";

export interface SupervisorConfig {
  provider: Provider;
  cwd: string;
  /** Combined teammate system prompt: Teamwork protocol prefix + agent body.
   *  Injected via Claude `--append-system-prompt(-file)` or Codex
   *  `developerInstructions`. The supervisor also persists it to
   *  `<teammate>.system-prompt.md` and exposes the path as
   *  `view.systemPromptFile` so adapters can avoid OS argv-length limits.
   *  No "initial user prompt" — the teammate stays idle until its first
   *  inbox message arrives. */
  systemPrompt: string;
  /** Frozen reference data, delivered with the first task rather than instructions. */
  context?: string;
  /** Extra env vars (TRELLIS_HOOKS=0 etc. are added automatically). */
  env?: Record<string, string>;
  /** Optional model override. */
  model?: string;
  reasoningEffort?: ReasoningEffort;
  options?: Record<string, string | number | boolean>;
  /** Resume an existing session/thread if id is provided. */
  resume?: string;
  /** Codex-only: overrides the `thread/start` sandbox mode (default `danger-full-access`). */
  sandbox?: CodexSandboxMode;
  /** Auto-kill the teammate process after this many ms (anti-zombie). */
  timeoutMs?: number;
  /** Emit supervisor_warning this many ms before timeout. `<=0` disables it. */
  warnBeforeMs?: number;
  /**
   * Teammate-guard idle-cleanup TTL in ms. When a running teammate stays idle
   * for this long (no active turn), the supervisor self-terminates with
   * `killed{reason:"idle-timeout"}`. `<=0` or undefined disables.
   */
  idleTimeoutMs?: number;
  /** Caller identity recorded on the `spawned` event (default "main"). */
  spawnedBy?: string;
  /** Agent definition loaded for this teammate, if any (recorded on `spawned`). */
  agent?: string;
  /** Relative paths injected via --file / --jsonl (recorded on `spawned`). */
  contextFiles?: string[];
  /** Relative paths of every `--jsonl` manifest processed, even if empty
   *  (recorded on `spawned` for observability — "I passed --jsonl X but
   *  X contained no real entries"). */
  contextManifests?: string[];
  /** Teammate inbox delivery policy (recorded on `spawned`; default
   *  `explicitOnly`). */
  inboxPolicy?: InboxPolicy;
}

type Child = ChildProcessByStdio<Writable, Readable, Readable>;

const SHUTDOWN_GRACE_MS = 3000;

interface ResolvedProviderPath {
  command: string;
  prefixArgs: string[];
}

/** Publication failure must stop the child before its owning supervisor returns. */
export async function publishSupervisorStartup(args: {
  child: Child;
  shutdown: ShutdownController;
  discardStdout: () => void;
  publish: () => Promise<number>;
}): Promise<number> {
  try {
    return await args.publish();
  } catch (error) {
    args.discardStdout();
    const exited =
      args.child.exitCode !== null || args.child.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            args.child.once("exit", () => resolve());
          });
    await args.shutdown.request("SIGTERM", "crash");
    await exited;
    throw error;
  }
}

/**
 * Drain teammate output before synthesising terminal state and removing the
 * supervisor's runtime files.
 */
export async function finalizeSupervisorExit(args: {
  stdoutDrained: Promise<void>;
  drainTimeoutMs: number;
  abortStdoutDrain: () => void;
  onDrainTimeout?: () => void;
  finalizeOnExit: () => Promise<void>;
  cleanup: () => Promise<void>;
  exit: () => void;
}): Promise<void> {
  const timer = setTimeout(() => {
    try {
      args.onDrainTimeout?.();
    } catch {
      // Logging must not prevent supervisor teardown.
    }
    try {
      args.abortStdoutDrain();
    } catch {
      // Continue teardown even if the drain abort hook fails.
    }
  }, args.drainTimeoutMs);
  await args.stdoutDrained.catch(() => undefined);
  clearTimeout(timer);
  try {
    await args.finalizeOnExit();
  } catch {
    args.exit();
    return;
  }
  await args.cleanup().catch(() => undefined);
  args.exit();
}

export async function runSupervisorInbox(
  args: InboxWatcherArgs,
  shutdown: ShutdownController,
  log: { write: (data: string) => void },
): Promise<void> {
  try {
    await runInboxWatcher(args);
    if (
      !args.signal.aborted &&
      !shutdown.isShuttingDown() &&
      args.child.exitCode === null &&
      args.child.signalCode === null
    )
      throw new Error("inbox watcher stopped before provider shutdown");
  } catch (error) {
    if (
      args.signal.aborted ||
      shutdown.isShuttingDown() ||
      args.child.exitCode !== null ||
      args.child.signalCode !== null
    )
      return;
    shutdown.claim("crash");
    const warn = (message: string): void => {
      try {
        log.write(redactDiagnostic(`[supervisor] ${message}\n`));
      } catch {
        /* Preserve shutdown when diagnostics fail. */
      }
    };
    const message = `inbox watcher failed: ${error instanceof Error ? error.message : String(error)}`;
    warn(message);
    try {
      await appendEvent(args.sessionId, {
        kind: "error",
        by: `supervisor:${args.workerName}`,
        worker: args.workerName,
        processExit: false,
        ...(args.workerSpawnSeq === undefined
          ? {}
          : { spawnSeq: args.workerSpawnSeq }),
        message,
        detail: { source: "inbox" },
      });
    } catch {
      /* The original stream may itself be unavailable or damaged. */
    }
    try {
      await shutdown.request("SIGTERM", "crash");
    } catch (failure) {
      warn(
        `shutdown evidence unavailable; preserve provider recovery files: ${failure instanceof Error ? failure.message : String(failure)}`,
      );
    }
  }
}

/**
 * Resolve the real launch target for npm `.cmd` shims on Windows.
 *
 * @param provider CLI basename for the provider, such as `codex` or `claude`.
 * @param cwd Teammate launch directory, used to check local `node_modules/.bin` first.
 * @returns Command and prefix arguments that can be passed directly to `spawn()`.
 */
export function resolveProviderPath(
  provider: string,
  cwd?: string,
): ResolvedProviderPath {
  const fallback = { command: provider, prefixArgs: [] };
  if (process.platform !== "win32") return fallback;
  try {
    const cmdName = `${provider}.cmd`;
    const dirs = [
      ...(cwd ? [path.join(cwd, "node_modules", ".bin")] : []),
      ...(process.env.PATH ?? "").split(path.delimiter),
    ].filter(Boolean);
    for (const dir of dirs) {
      const cmdFile = path.join(dir, cmdName);
      if (!fs.existsSync(cmdFile)) continue;
      const content = fs.readFileSync(cmdFile, "utf8");
      // npm-generated executable shim format: "%dp0%\node_modules\pkg\bin\name.exe" %*
      const m = content.match(/"%dp0%\\([^"]+?\.exe)"/i);
      if (m) {
        const exePath = path.join(dir, m[1]);
        if (
          path.basename(exePath).toLowerCase() !== "node.exe" &&
          fs.existsSync(exePath)
        ) {
          return { command: exePath, prefixArgs: [] };
        }
      }
      // npm-generated Node script shim format:
      // "%_prog%"  "%dp0%\node_modules\pkg\bin\name.js" %*
      const js = content.match(/"%dp0%\\([^"]+?\.(?:js|cjs|mjs))"/i);
      if (js) {
        const jsPath = path.join(dir, js[1]);
        if (fs.existsSync(jsPath)) {
          return { command: process.execPath, prefixArgs: [jsPath] };
        }
      }
    }
  } catch {
    // Resolution failures are non-fatal; fall back to the raw provider name.
  }
  return fallback;
}

/**
 * Entry point invoked by `trellis teamwork __supervisor <sessionId> <teammate> <config>`.
 */
export async function runSupervisor(
  sessionId: string,
  workerName: string,
  configPath: string,
  launchId: string = randomUUID(),
): Promise<void> {
  const config = readConfig(configPath);

  // Self-pid file lets `trellis teamwork kill` find us.
  const project = process.env.TRELLIS_TEAMWORK_PROJECT;
  writeSupervisorIdentity(sessionId, workerName, {
    pid: process.pid,
    configPath,
    launchId,
    project,
  });
  fs.writeFileSync(
    workerFile(sessionId, workerName, "pid", project),
    String(process.pid),
  );

  // ── adapter selection ──
  const adapter = getAdapter(config.provider);
  const adapterCtx = adapter.createCtx();
  // Persist an oversized system prompt to the teammate dir and hand adapters a
  // file path. Inlining a large prompt (agent body + injected --file/--jsonl
  // context) on the teammate command line breaks spawn(): Windows CreateProcess
  // caps the command line at 32,767 chars and fails with a silent-to-the-user
  // ENAMETOOLONG. Prompts within the inline budget stay on the argv flag so
  // Claude Code installs older than v2.0.34 (no --append-system-prompt-file)
  // keep working exactly as before; adapters that do support a file-based
  // prompt flag (claude: --append-system-prompt-file) prefer it.
  let systemPromptFile: string | undefined;
  if (shouldUseSystemPromptFile(config.systemPrompt)) {
    systemPromptFile = workerFile(
      sessionId,
      workerName,
      "system-prompt.md",
      project,
    );
    fs.writeFileSync(systemPromptFile, config.systemPrompt);
  }
  const view = {
    resume: config.resume,
    model: config.model,
    reasoningEffort: config.reasoningEffort,
    options: config.options,
    systemPrompt: config.systemPrompt,
    ...(systemPromptFile ? { systemPromptFile } : {}),
    cwd: config.cwd,
    sandbox: config.sandbox,
  };
  const args = adapter.buildArgs(view);

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...config.env,
    TRELLIS_HOOKS: "0",
    TRELLIS_TEAMWORK_SESSION: sessionId,
    TRELLIS_TEAMWORK_AS: workerName,
  };

  const logPath = workerFile(sessionId, workerName, "log", project);
  const log = fs.createWriteStream(logPath, { mode: 0o600 });
  log.on("error", () => {
    try {
      process.stderr.write("[supervisor] diagnostic log unavailable\n");
    } catch {
      /* Do not orphan the child when diagnostics close. */
    }
  });
  const resolvedProvider = resolveProviderPath(adapter.provider, config.cwd);
  const scope = providerScopeForHost()?.();
  if (scope)
    fs.writeFileSync(
      workerFile(sessionId, workerName, workerScopeSuffix, project),
      JSON.stringify(scope),
      { mode: 0o600, flag: "wx" },
    );
  else
    fs.writeFileSync(
      workerFile(sessionId, workerName, unknownProviderExitSuffix, project),
      "provider scope unavailable\n",
      { mode: 0o600, flag: "wx" },
    );
  const invocation = scopedProviderCommand(
    resolvedProvider.command,
    [...resolvedProvider.prefixArgs, ...args],
    scope,
  );
  log.write(`[supervisor] starting ${adapter.provider}\n`);

  let sessionGuard: ProviderSessionGuard | undefined;
  const providerGuardToken =
    adapter.provider === "codex" ? randomUUID() : undefined;
  const sessionOwner = {
    kind: "interactive" as const,
    project: path.resolve(config.cwd),
    sessionId,
    workerId: workerName,
  };
  let nativeAdmissionReady = adapter.provider !== "codex";
  const abandonUnstarted = async (error: unknown): Promise<void> => {
    try {
      await appendEvent(
        sessionId,
        {
          kind: "error",
          by: `supervisor:${workerName}`,
          worker: workerName,
          notStarted: true,
          processExit: false,
          message: `teammate process start failed: ${error instanceof Error ? error.message : String(error)}`,
          provider: config.provider,
        },
        project,
      );
    } catch {
      /* No provider was started; preserve the existing startup failure contract. */
    }
    if (sessionGuard) {
      releaseProviderSessionGuard(sessionGuard);
      sessionGuard = undefined;
    }
    await cleanupSupervisorRuntime(sessionId, workerName);
  };
  let child: Child;
  try {
    if (adapter.provider === "codex")
      sessionOwner.project = fs.realpathSync(config.cwd);
    if (adapter.provider === "codex" && view.resume && providerGuardToken)
      sessionGuard = await acquireProviderSessionGuard(
        view.resume,
        sessionOwner,
        providerGuardToken,
      );
    child = spawn(invocation.command, invocation.args, {
      cwd: config.cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    }) as Child;
  } catch (error) {
    await abandonUnstarted(error);
    log.end();
    throw error;
  }

  // ── shutdown controller declared before listener attachment ──
  // Node fires `error` on next tick when spawn fails (ENOENT / EACCES);
  // create the controller and attach listeners synchronously, with no
  // await between spawn() and child.on("error").
  let workerSpawnSeq: number | undefined;
  const abort = new AbortController();
  const shutdown = createShutdown({
    sessionId,
    workerName,
    log,
    getChild: () => child,
    getSpawnSeq: () => workerSpawnSeq,
    onClosing: () => abort.abort(),
    graceMs: SHUTDOWN_GRACE_MS,
    timeoutMs: config.timeoutMs,
    ...(config.idleTimeoutMs !== undefined
      ? { idleTimeoutMs: config.idleTimeoutMs }
      : {}),
  });

  const stdoutDrain = createStdoutDrainControl();
  const idleTimerRef: {
    current?: ReturnType<typeof scheduleSupervisorIdleTimer>;
  } = {};
  const turnTracker = new TurnTracker({
    onIdleExit: () => {
      shutdown.markTerminalEmitted(false);
      idleTimerRef.current?.pause();
    },
    onIdleEnter: () => idleTimerRef.current?.reset(),
  });

  // Attach before any await. Node drains unread child stdio after `exit`, so
  // attaching only after the durable `spawned` append can silently discard a
  // fast teammate's final output. Line processing stays gated until `spawned`
  // is durable, preserving event-log order.
  const stdoutDrained = startStdoutPump({
    sessionId,
    workerName,
    child,
    adapter,
    adapterCtx,
    log,
    shutdown,
    turnTracker,
    getSpawnSeq: () => workerSpawnSeq,
    processLines: stdoutDrain.processLines,
    signal: stdoutDrain.signal,
  });

  // Gate the `spawned` event behind whichever child lifecycle event fires
  // first: `spawn` (success) or `error` (launch failure, e.g. ENOENT).
  // Without this gate the post-spawn path writes `spawned` even when the
  // process never actually started — and the racing error append makes
  // `spawned` vs `error` ordering non-deterministic. Both rounds of CR
  // converged on this.
  let spawnFailed = false;
  let settleSpawn: () => void = () => undefined;
  const spawnSettled = new Promise<void>((resolve) => {
    settleSpawn = resolve;
  });

  // Attach listeners SYNCHRONOUSLY — no awaits between spawn() and these
  // lines. Node fires `error` on next tick when spawn fails (ENOENT etc.),
  // and if no listener is attached by then the supervisor dies with an
  // unhandled error and leaves a stale .pid behind.
  child.stderr.on("data", (b: Buffer) =>
    log.write(
      `[supervisor] teammate stderr: ${b.length} bytes (content omitted)\n`,
    ),
  );
  child.once("spawn", () => {
    settleSpawn();
  });
  child.on("error", (err) => {
    // L1 fix: guard against double-fire of `error` (Node can re-emit it
    // during pipe teardown). The startup-failed path runs an IIFE that
    // owns process.exit; subsequent fires must be no-ops or we'd queue
    // duplicate error events.
    if (spawnFailed || shutdown.isShuttingDown()) return;
    log.write(
      redactDiagnostic(`[supervisor] teammate error: ${err.message}\n`),
    );
    if (!child.pid) {
      // Pre-spawn failure (ENOENT / EACCES): emit ONE `error` event,
      // skip the misleading `spawned{pid:undefined}`, clean up, and exit
      // so the supervisor doesn't linger as a zombie waiting for an
      // `exit` event that Node won't deliver.
      spawnFailed = true;
      settleSpawn();
      stdoutDrain.discard();
      void (async () => {
        await abandonUnstarted(err).catch(() => undefined);
        process.exit(1);
      })();
      return;
    }
    // Post-spawn error (teammate process already running). Claude M2 fix: await
    // the `error` append BEFORE requesting shutdown so `killed` can't
    // land first in events.jsonl.
    //
    // Sync-claim the shutdown reason FIRST so other code paths (e.g.
    // the `await spawnSettled` re-check, future inbox-handler probes)
    // observe `isShuttingDown=true` immediately, before the IIFE
    // suspends on its first await.
    shutdown.claim("crash");
    void (async () => {
      try {
        await appendEvent(
          sessionId,
          {
            kind: "error",
            by: `supervisor:${workerName}`,
            worker: workerName,
            processExit: false,
            ...(workerSpawnSeq === undefined
              ? {}
              : { spawnSeq: workerSpawnSeq }),
            message: `teammate process error: ${err.message}`,
            provider: config.provider,
          },
          project,
        );
      } catch {
        // ignore
      }
      await shutdown.request("SIGTERM", "crash");
    })();
  });
  child.on("exit", (code, sig) => {
    // Drain provider output, persist this generation's actual child exit,
    // then retire runtime files only after the scope exit is verified.
    void finalizeSupervisorExit({
      stdoutDrained,
      drainTimeoutMs: SHUTDOWN_GRACE_MS,
      abortStdoutDrain: stdoutDrain.abortReading,
      onDrainTimeout: () =>
        log.write(
          `[supervisor] stdout did not close within ${SHUTDOWN_GRACE_MS}ms; draining buffered lines and exiting\n`,
        ),
      finalizeOnExit: () => shutdown.finalizeOnExit(code, sig),
      cleanup: async () => {
        if (scope) {
          await stopProviderScope(scope.unit);
          if ((await providerScopeState(scope.unit, scope.boot)) !== "exited") {
            log.write(
              "[supervisor] teammate process scope exit unverified; retaining capacity\n",
            );
            return;
          }
        } else if (child.pid) {
          log.write(
            "[supervisor] provider group exit unverified; retaining capacity\n",
          );
          return;
        }
        if (sessionGuard) {
          releaseProviderSessionGuard(sessionGuard);
          sessionGuard = undefined;
        }
        await cleanupSupervisorRuntime(sessionId, workerName);
      },
      exit: () => process.exit(workerSpawnSeq === undefined ? 1 : 0),
    });
  });

  // Signal handlers MUST be registered before any await so a SIGTERM
  // arriving during the spawn-settle / spawned-append window funnels
  // into `shutdown.request` instead of using Node's default behaviour
  // (which would orphan the child and skip the `killed` event).
  process.on("SIGTERM", () => {
    void shutdown.request(
      "SIGTERM",
      readExternalShutdownReason(sessionId, workerName, project),
    );
  });
  process.on("SIGINT", () => void shutdown.request("SIGINT", "explicit-kill"));
  // SIGHUP arrives when the parent terminal closes — without this
  // handler Node's default behaviour exits the supervisor before the
  // killed-append lands.
  process.on("SIGHUP", () => void shutdown.request("SIGHUP", "explicit-kill"));

  // Wait until either `spawn` or pre-spawn `error` fires before writing
  // the `spawned` event. The error handler exits the process directly,
  // so reaching this point with `spawnFailed=true` means we already kicked
  // off cleanup and can bail cleanly.
  await spawnSettled;
  if (spawnFailed) {
    stdoutDrain.discard();
    return;
  }
  // Codex #3 fix: if a signal/timeout requested shutdown while we were
  // waiting for spawn-settled, don't write a misleading `spawned` event;
  // let the in-flight `killed` append complete and bail.
  if (shutdown.isShuttingDown()) {
    stdoutDrain.discard();
    await shutdown.awaitFinalize();
    return;
  }

  await publishSupervisorStartup({
    child,
    shutdown,
    discardStdout: stdoutDrain.discard,
    publish: async () => {
      fs.writeFileSync(
        workerFile(sessionId, workerName, "worker-pid", project),
        String(child.pid),
      );
      const childIdentity = child.pid
        ? readProcessIdentity(child.pid)
        : undefined;
      if (childIdentity)
        fs.writeFileSync(
          workerFile(sessionId, workerName, "worker-identity", project),
          childIdentity,
          { mode: 0o600 },
        );

      const spawned = await appendEvent(
        sessionId,
        {
          kind: "spawned",
          by: config.spawnedBy ?? "main",
          as: workerName,
          provider: config.provider,
          pid: child.pid,
          meta: {
            supervisorLaunchId: launchId,
            ...(providerGuardToken ? { providerGuardToken } : {}),
          },
          inboxPolicy: config.inboxPolicy ?? DEFAULT_INBOX_POLICY,
          ...(config.agent ? { agent: config.agent } : {}),
          ...(config.contextFiles && config.contextFiles.length > 0
            ? { files: config.contextFiles }
            : {}),
          ...(config.contextManifests && config.contextManifests.length > 0
            ? { manifests: config.contextManifests }
            : {}),
        },
        project,
      );
      workerSpawnSeq = spawned.seq;
      return spawned.seq;
    },
  });

  // OOM-guard idle timer: start only after `spawned` is durable. Hooks
  // wired through the TurnTracker pause it mid-turn and reset it on
  // turn finish / interrupted (the same transitions that drive durable
  // `idleSince`). `<=0` short-circuits the timer to a no-op.
  idleTimerRef.current = scheduleSupervisorIdleTimer({
    idleTimeoutMs: config.idleTimeoutMs ?? 0,
    shutdown,
    isChildExited: () => child.exitCode !== null || child.signalCode !== null,
    log,
  });
  process.on("exit", () => idleTimerRef.current?.cancel());
  stdoutDrain.allowProcessing();

  // ── timeout guard (anti-zombie) ──
  if (config.timeoutMs && config.timeoutMs > 0) {
    setTimeout(() => {
      log.write(
        `[supervisor] timeout ${config.timeoutMs}ms reached, stopping teammate\n`,
      );
      // Shutdown publishes intent; the exit handler records actual child exit.
      void shutdown.request("SIGTERM", "timeout");
    }, config.timeoutMs).unref();

    // Fire-and-forget pre-timeout observability warning. One-shot, guarded
    // by shutdown/terminal/exit state so it stays quiet once the teammate is
    // already on its way out.
    scheduleSupervisorTimeoutWarning({
      sessionId,
      workerName,
      timeoutMs: config.timeoutMs,
      warnBeforeMs: config.warnBeforeMs,
      shutdown,
      isChildExited: () => child.exitCode !== null || child.signalCode !== null,
      log,
      project,
    });
  }

  // ── 3. inbox watcher ──
  // Start BEFORE adapter.handshake() so messages arriving during the
  // handshake window are captured. The adapter's `isReady()` is checked
  // inside runInboxWatcher; codex blocks there until thread/start lands.
  process.on("exit", () => abort.abort());
  void runSupervisorInbox(
    {
      sessionId,
      workerName,
      adapter,
      ctx: adapterCtx,
      child,
      signal: abort.signal,
      inboxPolicy: config.inboxPolicy ?? DEFAULT_INBOX_POLICY,
      workerSpawnSeq,
      turnTracker,
      context: config.context,
      isAdmissionReady: () => nativeAdmissionReady,
      beforeDeliver: () => {
        if (shutdown.isShuttingDown())
          throw new Error(
            "Supervisor is closing; no new input may be delivered",
          );
        if (adapter.provider !== "codex") return;
        if (!sessionGuard)
          throw new Error("Native Codex thread has no admission guard");
        assertProviderSessionGuard(sessionGuard);
      },
    },
    shutdown,
    log,
  );

  // ── adapter handshake (no initial user prompt) ──
  if (adapter.handshake) {
    try {
      await adapter.handshake({ child, ctx: adapterCtx, view });
      if (adapter.provider === "codex" && !sessionGuard) {
        const identity = adapter.sessionIdentity?.(adapterCtx);
        if (!identity || !providerGuardToken)
          throw new Error("Provider did not confirm its native Codex thread");
        sessionGuard = await acquireProviderSessionGuard(
          identity,
          sessionOwner,
          providerGuardToken,
        );
      }
      if (adapter.provider === "codex" && view.resume) {
        const identity = adapter.sessionIdentity?.(adapterCtx);
        if (!identity || identity !== view.resume || !workerSpawnSeq)
          throw new Error(
            "Cannot bind the resumed Codex thread to this generation",
          );
        await applyParseResult(
          sessionId,
          workerName,
          {
            events: [],
            side: { persistSessionId: identity, persistThreadId: identity },
          },
          child,
          shutdown,
          turnTracker,
          workerSpawnSeq,
        );
      }
      nativeAdmissionReady = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      log.write(
        redactDiagnostic(`[supervisor] adapter handshake failed: ${msg}\n`),
      );
      // Codex #4 fix: emit an `error` event with the handshake message
      // BEFORE requesting shutdown — otherwise the Teamwork Session only sees a
      // `killed{reason:"crash"}` with no detail on what went wrong.
      void (async () => {
        try {
          await appendEvent(
            sessionId,
            {
              kind: "error",
              by: `supervisor:${workerName}`,
              worker: workerName,
              processExit: false,
              spawnSeq: workerSpawnSeq,
              message: `handshake failed: ${msg}`,
              provider: config.provider,
              detail: { source: "handshake" },
            },
            project,
          );
        } catch {
          // ignore
        }
        await shutdown.request("SIGTERM", "crash");
      })();
    }
  }
}

export async function cleanupSupervisorRuntime(
  sessionId: string,
  workerName: string,
): Promise<void> {
  // Remove ephemeral runtime files. Keep `log` (forensic), `session-id` /
  // `thread-id` (future resume). The spawn lock belongs to the CLI holder.
  // Keep `log` (forensic), `session-id` / `thread-id` (future resume).
  // `inbox-cursor` is kept so a respawn (same teammate name without
  // killing the Teamwork Session) doesn't replay messages.
  // `system-prompt.md` may carry a large injected context; a respawn rewrites
  // it from config when needed, so it is removed unconditionally (also when
  // the current run inlined the prompt and would otherwise leave a stale one).
  for (const suffix of [
    "pid",
    supervisorIdentitySuffix,
    "worker-pid",
    "worker-identity",
    "config",
    "system-prompt.md",
    "shutdown-reason",
    "reservation",
    unknownProviderExitSuffix,
    workerScopeSuffix,
  ]) {
    try {
      fs.unlinkSync(
        workerFile(
          sessionId,
          workerName,
          suffix,
          process.env.TRELLIS_TEAMWORK_PROJECT,
        ),
      );
    } catch {
      // already gone
    }
  }
}

function readExternalShutdownReason(
  sessionId: string,
  workerName: string,
  project?: string,
): ShutdownReason {
  const file = workerFile(sessionId, workerName, "shutdown-reason", project);
  try {
    const reason = fs.readFileSync(file, "utf-8").trim();
    fs.unlinkSync(file);
    if (reason === "idle-timeout") return "idle-timeout";
  } catch {
    // No sidecar: ordinary external SIGTERM remains an explicit kill.
  }
  return "explicit-kill";
}

function readConfig(p: string): SupervisorConfig {
  return JSON.parse(fs.readFileSync(p, "utf-8")) as SupervisorConfig;
}

// Helper to write a fresh config file before forking the supervisor.
export function writeSupervisorConfig(
  sessionId: string,
  workerName: string,
  config: SupervisorConfig,
  project?: string,
): string {
  const p = workerFile(sessionId, workerName, "config", project);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, JSON.stringify(config, null, 2), {
    encoding: "utf-8",
    mode: 0o600,
  });
  return p;
}
