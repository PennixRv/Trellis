import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";

import { getAdapter, type WorkerChild } from "./adapters/index.js";
import type { AdapterEvent } from "./adapters/types.js";
import {
  CLI_PROVIDER_OPTIONS,
  type TeammateHostCapabilities,
} from "./teammate-adapters.js";
import {
  TeamworkPolicyChangedError,
  assertTeamworkPlanCurrent,
  assertTeamworkReuseChain,
  type AttemptWaitResult,
  type CoordinatorRuntime,
} from "./coordinator.js";
import { pumpStdout } from "./supervisor/stdout.js";
import { resolveProviderPath } from "./supervisor.js";
import { assertTeammateContextCurrent } from "./teammate-launch.js";
import { appendEvent } from "./store/events.js";
import {
  recordCoordinationEvent,
  readTeamworkEvents,
  readCoordinationState,
  redactDiagnostic,
} from "@pennixrv/trellis-core/teamwork";
import { readProcessIdentity } from "./process-identity.js";
import {
  providerScopeForHost,
  providerScopeState,
  scopedProviderCommand,
  stopProviderScope,
} from "./process-scope.js";
import { assertFrozenCoordination } from "./coordination.js";
import { resolveTeammateRuntimeConfig } from "./teammate-config.js";
import {
  EXECUTION_BUDGET_ELAPSED,
  attemptArtifactPath,
  batchDeadline,
  readTeammateReport,
  TeammateReportReadError,
  writeTeammateLaunchIntent,
} from "./artifact.js";
import {
  acquireProviderSessionGuard,
  assertProviderSessionGuard,
  releaseProviderSessionGuard,
  type ProviderSessionGuard,
} from "./provider-session-guard.js";
import {
  readAutomaticResumeAdmission,
  readTeamworkResumeAdmission,
} from "./lineage.js";

/** The CLI owns foreground waiting and artifact validation; write restrictions remain role obligations. */
export const CLI_TEAMMATE_HOST: TeammateHostCapabilities = {
  foregroundWait: true,
  protectedArtifactWrites: true,
  attemptArtifactWrites: true,
  providerTransports: ["codex-app-server", "claude-cli", "acp"],
  providerOptions: CLI_PROVIDER_OPTIONS,
  verifiedHostCap: 32,
};

interface ActiveProcess {
  child?: WorkerChild;
  result: Promise<AttemptWaitResult>;
  cancel: (reason: string) => Promise<void>;
}

function exactCodexExecutable(
  executable: ReturnType<typeof resolveProviderPath>,
  cwd: string,
): { command: string; identity: string } {
  let command = executable.command;
  if (!path.isAbsolute(command)) {
    const names =
      process.platform === "win32" ? [command, `${command}.exe`] : [command];
    const found = (process.env.PATH ?? "")
      .split(path.delimiter)
      .flatMap((directory) =>
        names.map((name) => path.resolve(cwd, directory, name)),
      )
      .find((file) => {
        try {
          fs.accessSync(file, fs.constants.X_OK);
          return fs.statSync(file).isFile();
        } catch (error) {
          if (
            ["ENOENT", "ENOTDIR", "EACCES"].includes(
              (error as NodeJS.ErrnoException).code ?? "",
            )
          )
            return false;
          throw error;
        }
      });
    if (!found)
      throw new Error(
        "Native Codex executable is not resolvable on the current PATH",
      );
    command = found;
  }
  const files = [command, ...executable.prefixArgs].map((file) => {
    const physical = fs.realpathSync(file);
    const stat = fs.statSync(physical);
    if (!stat.isFile())
      throw new Error("Native Codex executable is not a regular file");
    return {
      path: physical,
      dev: stat.dev,
      ino: stat.ino,
      size: stat.size,
      mtimeMs: stat.mtimeMs,
      ctimeMs: stat.ctimeMs,
    };
  });
  return { command, identity: JSON.stringify(files) };
}

export interface CliCoordinatorRuntime extends CoordinatorRuntime {
  shutdown(reason: string): Promise<void>;
}

export function createCliCoordinatorRuntime(
  cwd: string,
  taskRoot: string,
  expectedConfigDigest?: string,
  projectKey?: string,
): CliCoordinatorRuntime {
  const active = new Map<string, ActiveProcess>();
  const consumed = new Map<string, number>();
  let scopeForHost: ReturnType<typeof providerScopeForHost> | null = null;
  let aborted = false;
  const runtime: CliCoordinatorRuntime = {
    prepare(context): void {
      const config = resolveTeammateRuntimeConfig(
        cwd,
        process.env,
        context.plan.coordinationMode,
      );
      if (expectedConfigDigest && config.sourceDigest !== expectedConfigDigest)
        throw new TeamworkPolicyChangedError(
          "Runtime policy changed after batch admission; pending assignments cannot start",
        );
      try {
        assertFrozenCoordination(
          cwd,
          context.plan.coordinationDigest,
          context.plan.coordinationSnapshot,
          {
            mode: context.plan.coordinationMode,
            maxConcurrency: config.teammate.maxConcurrency,
            guard: config.guard,
          },
        );
      } catch (error) {
        throw new TeamworkPolicyChangedError(
          error instanceof Error ? error.message : String(error),
        );
      }
      assertTeammateContextCurrent(context.launch, cwd);
      if (
        context.profile.provider === "codex" &&
        context.plan.resumeOf &&
        context.plan.schemaVersion < 4
      )
        throw new Error(
          "Historical managed resume has no original native turn/configuration admission proof; retain the history and use an isolated retry",
        );
      const adapter = getAdapter(context.profile.provider);
      resolveProviderPath(adapter.provider, cwd);
    },
    async shutdown(reason): Promise<void> {
      aborted = true;
      await Promise.all(
        [...active.values()].map((process) => process.cancel(reason)),
      );
    },
    async dispatch(
      context,
      signal,
      onStarted,
    ): Promise<undefined | { result: AttemptWaitResult }> {
      if (active.has(context.attemptId)) {
        throw new Error(
          "This attempt already entered dispatch; use its existing wait or continuation",
        );
      }
      const failBeforeStart = (
        error: unknown,
      ): { result: AttemptWaitResult } => {
        const result: AttemptWaitResult = {
          kind: "failed",
          terminal: true,
          reason: `provider not started: ${error instanceof Error ? error.message : String(error)}`,
        };
        active.set(context.attemptId, {
          result: Promise.resolve(result),
          cancel: async () => undefined,
        });
        return { result };
      };
      try {
        signal?.throwIfAborted();
        if (aborted) throw new Error("batch runtime has been cancelled");
        runtime.prepare?.(context);
      } catch (error) {
        return failBeforeStart(error);
      }
      let adapter: ReturnType<typeof getAdapter>;
      let ctx: ReturnType<typeof adapter.createCtx>;
      let child: WorkerChild;
      let physicalCwd: string | undefined;
      let executableIdentity: string | undefined;
      let codexExecutable: ReturnType<typeof resolveProviderPath> | undefined;
      let configurationSha256: string | undefined;
      let sessionGuard: ProviderSessionGuard | undefined;
      const providerGuardToken =
        context.profile.provider === "codex" ? randomUUID() : undefined;
      const connectionId =
        context.plan.schemaVersion === 4 && context.profile.provider === "codex"
          ? randomUUID()
          : undefined;
      let inputSha256: string | undefined;
      let nativeTurnRecorded = false;
      let nativeStart: Promise<void> | undefined;
      let nativeStartFailed = false;
      const recordTurn = async (
        action:
          | "provider_turn_intent"
          | "provider_turn_started"
          | "provider_turn_completed",
        native: {
          threadId: string;
          requestId: number;
          turnId?: string;
          status?: string;
        },
      ): Promise<void> => {
        if (!connectionId || !inputSha256)
          throw new Error(
            "Provider turn has no original durable sending intent",
          );
        await recordCoordinationEvent({
          sessionId: context.plan.sessionId,
          cwd,
          projectKey,
          by: "main",
          batchId: context.plan.batchId,
          entity: "attempt",
          action,
          assignmentId: context.assignment.assignmentId,
          attemptId: context.attemptId,
          teammateId: context.teammateId,
          planHash: context.plan.planHash,
          providerSessionId: native.threadId,
          payload: {
            ...native,
            connectionId,
            inputSha256,
            providerGuardToken,
            ...(configurationSha256
              ? { configurationSha256, executableIdentity }
              : {}),
            ...(context.reuse
              ? {
                  previousAssignmentId: context.reuse.assignmentId,
                  previousAttemptId: context.reuse.attemptId,
                  previousTeammateId: context.reuse.teammateId,
                  previousTurnId: context.reuse.turnId,
                }
              : {}),
          },
          idempotencyKey: `${context.plan.batchId}:${action}:${context.attemptId}`,
        });
      };
      let invocation: ReturnType<typeof scopedProviderCommand>;
      let scope: ReturnType<NonNullable<typeof scopeForHost>> | undefined;
      const view = {
        cwd,
        resume:
          context.automaticResumeThread ??
          context.reuse?.threadId ??
          context.plan.resumeOf?.codexSessionId,
        model: context.profile.model,
        reasoningEffort: context.profile.reasoningEffort,
        options: context.profile.options,
        systemPrompt: context.launch.instructions,
      };
      try {
        adapter = getAdapter(context.profile.provider);
        if (adapter.provider === "codex") physicalCwd = fs.realpathSync(cwd);
        ctx = adapter.createCtx();
        const executable = resolveProviderPath(adapter.provider, cwd);
        if (connectionId) {
          const exact = exactCodexExecutable(executable, cwd);
          executable.command = exact.command;
          executableIdentity = exact.identity;
          codexExecutable = executable;
        }
        if (scopeForHost === null) scopeForHost = providerScopeForHost();
        scope = scopeForHost?.();
        const args = [...executable.prefixArgs, ...adapter.buildArgs(view)];
        signal?.throwIfAborted();
        if (batchDeadline(context.plan) <= Date.now())
          throw new Error("deadline elapsed before provider start");
        invocation = scopedProviderCommand(executable.command, args, scope);
      } catch (error) {
        return failBeforeStart(error);
      }
      const claim = context.claim;
      if (!claim)
        throw new Error("Dispatch requires its native published claim binding");
      const claimSha256 = claim.sha256;
      const sessionOwner = {
        kind: "managed" as const,
        project: physicalCwd ?? cwd,
        sessionId: context.plan.sessionId,
        workerId: context.teammateId,
        batchId: context.plan.batchId,
        attemptId: context.attemptId,
        planHash: context.plan.planHash,
        claimSha256,
      };
      const launchIntent = writeTeammateLaunchIntent({
        taskRoot,
        briefPath: context.assignment.briefPath,
        identity: {
          taskId: context.plan.taskId,
          batchId: context.plan.batchId,
          assignmentId: context.assignment.assignmentId,
          attemptId: context.attemptId,
          teammateId: context.teammateId,
        },
        planHash: context.plan.planHash,
        sourceDigest: context.assignment.sourceDigest,
        briefDigest: context.assignment.briefDigest,
        claim,
        invocation,
        scope,
        providerGuardToken,
        providerReuse: context.reuse,
        ...(adapter.provider === "codex" && view.resume
          ? { providerThreadId: view.resume }
          : {}),
      });
      try {
        if (adapter.provider === "codex" && view.resume && providerGuardToken)
          sessionGuard = await acquireProviderSessionGuard(
            view.resume,
            sessionOwner,
            providerGuardToken,
          );
        signal?.throwIfAborted();
        if (batchDeadline(context.plan) <= Date.now())
          throw new Error("deadline elapsed before provider start");
        child = spawn(invocation.command, invocation.args, {
          cwd,
          stdio: ["pipe", "pipe", "pipe"],
          env: {
            ...process.env,
            TRELLIS_HOOKS: "0",
            TRELLIS_TEAMWORK_SESSION: context.plan.sessionId,
            TRELLIS_TEAMWORK_AS: context.teammateId,
          },
        }) as WorkerChild;
      } catch (error) {
        if (sessionGuard) releaseProviderSessionGuard(sessionGuard);
        return failBeforeStart(error);
      }
      let closed = false;
      let resolveClosed: () => void = () => undefined;
      const close = new Promise<void>((resolve) => {
        resolveClosed = resolve;
      });
      let stopPromise: Promise<boolean> | undefined;
      const stop = (): Promise<boolean> =>
        (stopPromise ??= (async () => {
          if (!child.pid && closed) return true;
          child.stdin.end();
          if (scope) await stopProviderScope(scope.unit);
          let timer: ReturnType<typeof setTimeout> | undefined;
          let hardTimeout: ReturnType<typeof setTimeout> | undefined;
          if (!closed) {
            child.kill("SIGTERM");
            timer = setTimeout(() => child.kill("SIGKILL"), 3000);
            hardTimeout = setTimeout(resolveClosed, 6000);
            await close;
          }
          clearTimeout(timer);
          clearTimeout(hardTimeout);
          if (!closed) {
            // Inherited pipes can outlive their direct process; release only this transport.
            child.stdin.destroy();
            child.stdout.destroy();
            child.stderr.destroy();
            child.unref();
            return false;
          }
          if (!child.pid) return true;
          return (
            !!scope &&
            (await providerScopeState(scope.unit, scope.boot)) === "exited"
          );
        })());
      let settle: (result: AttemptWaitResult) => void = () => undefined;
      let settled = false;
      let providerSessionId: string | undefined;
      async function bindSession(sessionId: string): Promise<void> {
        if (providerSessionId && providerSessionId !== sessionId)
          throw new Error(
            "Provider returned a different session for this attempt",
          );
        providerSessionId = sessionId;
        await appendEvent(
          context.plan.sessionId,
          {
            kind: "session_bound",
            by: context.teammateId,
            worker: context.teammateId,
            sessionId,
            batchId: context.plan.batchId,
            attemptId: context.attemptId,
            idempotencyKey: `session:${context.plan.batchId}:${context.teammateId}:${sessionId}`,
          },
          projectKey,
        );
      }
      let startLimit: ReturnType<typeof setTimeout> | undefined;
      let executionLimit: ReturnType<typeof setTimeout> | undefined;
      let inputSent = false;
      let submitted = false;
      let startedAt: number | undefined;
      let starting: Promise<unknown> | undefined;
      let finishing: Promise<void> | undefined;
      let evidenceClosed = false;
      const outputAbort = new AbortController();
      const budget = context.assignment.executionBudgetSeconds;
      const used = consumed.get(context.assignment.assignmentId) ?? 0;
      const remaining = budget === undefined ? undefined : budget * 1000 - used;
      let resumedFailureCategory: string | undefined;
      async function automaticAdmission(): Promise<
        ReturnType<typeof readAutomaticResumeAdmission> | undefined
      > {
        if (!context.automaticResumeFrom) return undefined;
        const events = await readTeamworkEvents({
          sessionId: context.plan.sessionId,
          projectKey,
          cwd,
        });
        const proof = readAutomaticResumeAdmission(
          context.plan,
          taskRoot,
          context.assignment.assignmentId,
          context.automaticResumeFrom,
          await readCoordinationState({
            sessionId: context.plan.sessionId,
            batchId: context.plan.batchId,
            projectKey,
            cwd,
          }),
          events,
          context.attemptId,
        );
        if (
          proof.threadId !== context.automaticResumeThread ||
          remaining === undefined ||
          remaining !== proof.remainingMs
        )
          throw new Error(
            "Automatic resume changed its thread or remaining budget",
          );
        const failure = events.find(
          (event) =>
            event.kind === "coordination" &&
            event.batchId === context.plan.batchId &&
            event.assignmentId === context.assignment.assignmentId &&
            event.attemptId === context.automaticResumeFrom &&
            event.entity === "attempt" &&
            event.action === "state_transition" &&
            event.state === "FAILED",
        );
        const category =
          failure?.kind === "coordination"
            ? failure.payload?.failureCategory
            : undefined;
        if (
          category !== "transport" &&
          category !== "unavailable" &&
          category !== "rate_limit"
        )
          throw new Error(
            "Automatic resume has no original recoverable failure category",
          );
        resumedFailureCategory = category;
        return proof;
      }
      const result = new Promise<AttemptWaitResult>((resolve) => {
        settle = (outcome): void => {
          if (!settled) {
            settled = true;
            resolve(outcome);
          }
        };
      });
      let resolveStarted: () => void = () => undefined;
      const started = new Promise<undefined>((resolve) => {
        resolveStarted = () => resolve(undefined);
      });
      const finish = (outcome: AttemptWaitResult): Promise<void> =>
        (finishing ??= finishOnce(outcome));
      async function finishOnce(outcome: AttemptWaitResult): Promise<void> {
        clearTimeout(startLimit);
        clearTimeout(executionLimit);
        const stoppedAt = Date.now();
        const stoppedClock = performance.now();
        const confirmed = await stop();
        outputAbort.abort();
        let drainTimer: ReturnType<typeof setTimeout> | undefined;
        const outputDrained = await Promise.race([
          drained.then(() => true),
          new Promise<false>((resolve) => {
            drainTimer = setTimeout(() => resolve(false), 3000);
          }),
        ]);
        clearTimeout(drainTimer);
        evidenceClosed = true;
        if (!outputDrained) {
          settle({
            kind: "reconciliation",
            reason:
              "Provider stopped but captured output did not finish committing; preserve the original attempt",
          });
          return;
        }
        if (
          connectionId &&
          submitted &&
          nativeTurnRecorded &&
          !adapter.turnIdentity?.(ctx)
        )
          outcome = {
            kind: "reconciliation",
            reason:
              "Codex native turn evidence became contradictory while draining its original connection; preserve the original response and attempt",
          };
        if (startedAt !== undefined && remaining !== undefined) {
          const elapsed = Math.max(0, stoppedClock - startedAt);
          consumed.set(context.assignment.assignmentId, used + elapsed);
          if (outcome.kind === "report" && elapsed > remaining)
            outcome = {
              kind: "failed",
              terminal: true,
              reason: EXECUTION_BUDGET_ELAPSED,
              termination: "execution_budget_elapsed",
            };
        }
        if (
          outcome.kind === "report" &&
          remaining !== undefined &&
          startedAt === undefined
        )
          outcome = {
            kind: "failed",
            terminal: true,
            reason: "provider never confirmed execution start",
          };
        if (starting) {
          try {
            await starting;
          } catch {
            settle({
              kind: "reconciliation",
              reason: "provider execution start could not be recorded",
            });
            return;
          }
        }
        let reportSha256: string | undefined;
        let reportReadFailure: TeammateReportReadError | undefined;
        const reportObserved =
          confirmed &&
          outcome.kind === "report" &&
          stoppedAt <= batchDeadline(context.plan);
        if (reportObserved) {
          try {
            assertTeammateContextCurrent(context.launch, cwd);
            const report = readTeammateReport({
              taskRoot,
              briefPath: context.assignment.briefPath,
              attemptId: context.attemptId,
              identity: {
                taskId: context.plan.taskId,
                batchId: context.plan.batchId,
                assignmentId: context.assignment.assignmentId,
                teammateId: context.teammateId,
                planHash: context.plan.planHash,
                phaseId: context.plan.phaseId,
                taskRouteRevision: context.plan.taskRouteRevision,
                inputRevision: context.plan.inputRevision,
              },
              sourceDigest: context.assignment.sourceDigest,
            });
            reportSha256 = report.artifact.sha256;
          } catch (error) {
            if (error instanceof TeammateReportReadError) {
              // A digest proves the original bytes, not that their content was accepted.
              reportSha256 = error.reportSha256;
              reportReadFailure = error;
            }
          }
        }
        if (confirmed && child.pid) {
          try {
            await recordCoordinationEvent({
              sessionId: context.plan.sessionId,
              cwd,
              projectKey,
              by: "main",
              batchId: context.plan.batchId,
              entity: "attempt",
              action: "process_exited",
              attemptId: context.attemptId,
              assignmentId: context.assignment.assignmentId,
              teammateId: context.teammateId,
              planHash: context.plan.planHash,
              payload: {
                pid: child.pid,
                launchIntentSha256: launchIntent.sha256,
                claimSha256,
                ...(startedAt !== undefined && remaining !== undefined
                  ? {
                      executionElapsedMs: Math.max(0, stoppedClock - startedAt),
                      consumedMs: consumed.get(context.assignment.assignmentId),
                    }
                  : {}),
                ...(adapter.turnRejection?.(ctx)
                  ? { providerTurnRejection: adapter.turnRejection(ctx) }
                  : {}),
                ...(reportSha256 ? { reportSha256 } : {}),
                ...(reportObserved ? { observedAt: stoppedAt } : {}),
                ...(reportReadFailure
                  ? { reportReadFailure: reportReadFailure.kind }
                  : {}),
                ...(scope
                  ? { processScope: scope.unit, processScopeBoot: scope.boot }
                  : {}),
              },
              idempotencyKey: `${context.plan.batchId}:exit:${context.attemptId}`,
            });
          } catch {
            settle({
              kind: "reconciliation",
              reason:
                "provider exited but its durable process fact could not be recorded",
            });
            return;
          }
        }
        if (stderrTail.length) {
          try {
            const diagnostic = attemptArtifactPath(
              taskRoot,
              context.assignment.briefPath,
              context.attemptId,
              "provider-stderr.log",
            );
            const directory = path.dirname(diagnostic);
            fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
            if (
              fs.lstatSync(directory).isDirectory() &&
              !fs.lstatSync(directory).isSymbolicLink()
            )
              fs.writeFileSync(
                diagnostic,
                redactDiagnostic(stderrTail.toString("utf8")),
                {
                  mode: 0o600,
                  flag: "wx",
                },
              );
          } catch (error) {
            if (
              !["EEXIST", "ENOENT"].includes(
                (error as NodeJS.ErrnoException).code ?? "",
              )
            )
              console.error(
                "[teamwork] Could not retain provider stderr diagnostic",
              );
          }
        }
        if (reportReadFailure?.kind === "missing")
          outcome = {
            kind: "failed",
            terminal: true,
            reason: reportReadFailure.message,
          };
        else if (reportReadFailure?.kind === "storage")
          outcome = {
            kind: "reconciliation",
            reason: reportReadFailure.message,
          };
        if (outcome.kind === "report") {
          try {
            assertTeammateContextCurrent(context.launch, cwd);
            outcome = { ...outcome, observedAt: stoppedAt };
          } catch (error) {
            outcome = {
              kind: "failed",
              terminal: true,
              reason: error instanceof Error ? error.message : String(error),
            };
          }
        }
        if (confirmed && sessionGuard) {
          try {
            releaseProviderSessionGuard(sessionGuard);
            sessionGuard = undefined;
          } catch {
            settle({
              kind: "reconciliation",
              reason:
                "Provider exited but its native session guard could not be retired",
            });
            return;
          }
        }
        if (
          connectionId &&
          submitted &&
          (!nativeTurnRecorded || nativeStartFailed)
        ) {
          const rejected = adapter.turnRejection?.(ctx);
          outcome = {
            kind: "reconciliation",
            reason: nativeStartFailed
              ? "Codex confirmed a native turn but its original start fact could not be recorded"
              : rejected
                ? `Codex turn/start request ${rejected.requestId} was explicitly rejected${rejected.code === undefined ? "" : ` (code ${rejected.code})`}${rejected.conflictingTurnId ? "; conflicting turn evidence exists" : "; no confirmed native turn"}; reconcile the original response and exit, do not resend`
                : "Codex input delivery is unconfirmed; no matching turn/start response was captured",
          };
        }
        settle(
          confirmed
            ? {
                ...outcome,
                ...(providerSessionId ? { providerSessionId } : {}),
              }
            : {
                kind: "reconciliation",
                reason: "provider process exit could not be confirmed",
              },
        );
      }
      function confirmExecution(
        confirmedAt = Date.now(),
        clock = performance.now(),
      ): void {
        if (remaining === undefined || starting || evidenceClosed) return;
        clearTimeout(startLimit);
        startedAt = clock;
        starting = (async () => {
          await onStarted?.();
          await recordCoordinationEvent({
            sessionId: context.plan.sessionId,
            cwd,
            projectKey,
            by: "main",
            batchId: context.plan.batchId,
            entity: "attempt",
            action: "execution_started",
            assignmentId: context.assignment.assignmentId,
            attemptId: context.attemptId,
            teammateId: context.teammateId,
            planHash: context.plan.planHash,
            payload: { confirmedAt, remainingMs: remaining },
            idempotencyKey: `${context.plan.batchId}:execution:${context.attemptId}`,
          });
          resolveStarted();
        })();
        void starting.catch(() =>
          finish({
            kind: "reconciliation",
            reason: "provider execution start could not be recorded",
          }),
        );
        if (finishing) return;
        executionLimit = setTimeout(
          () =>
            void finish({
              kind: "failed",
              terminal: true,
              reason: EXECUTION_BUDGET_ELAPSED,
              termination: "execution_budget_elapsed",
            }),
          Math.max(0, remaining),
        );
      }
      async function confirmNativeExecution(): Promise<void> {
        if (!connectionId || evidenceClosed) return;
        const native = adapter.turnIdentity?.(ctx);
        if (!native) return;
        nativeStart ??= (async () => {
          const confirmedAt = Date.now();
          const clock = performance.now();
          try {
            const { status: _status, ...identity } = native;
            await recordTurn("provider_turn_started", identity);
            nativeTurnRecorded = true;
            confirmExecution(confirmedAt, clock);
          } catch (error) {
            nativeStartFailed = true;
            throw error;
          }
        })();
        await nativeStart;
      }
      function armExecutionStart(): void {
        if (remaining === undefined) return;
        startLimit = setTimeout(
          () =>
            void finish({
              kind: "failed",
              terminal: true,
              reason: "provider did not confirm execution start",
            }),
          30_000,
        );
      }
      child.once("error", (error) => {
        // A spawn failure has no PID; other errors still require confirmed shutdown.
        if (!child.pid) {
          closed = true;
          resolveClosed();
        }
        void finish({ kind: "failed", terminal: true, reason: error.message });
      });
      child.stdin.on("error", (error) => {
        void finish({
          kind: "failed",
          terminal: true,
          reason: `provider input failed: ${error.message}`,
        });
      });
      child.once("close", () => {
        closed = true;
        resolveClosed();
      });
      let stderrTail = Buffer.alloc(0);
      let retryingCategory: AdapterEvent["failure"];
      let consecutiveFailures = 0;
      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = Buffer.concat([stderrTail, Buffer.from(chunk)]).subarray(
          -64 * 1024,
        );
      });
      const drained = pumpStdout(
        adapter.output?.(child, ctx) ?? child.stdout,
        async (line) => {
          if (evidenceClosed) return;
          const parsed = adapter.parseLine(line, ctx);
          await confirmNativeExecution();
          if (evidenceClosed) return;
          if (parsed.side?.persistSessionId)
            await bindSession(parsed.side.persistSessionId);
          for (const reply of parsed.side?.reply ?? [])
            child.stdin.write(reply);
          for (const event of parsed.events) {
            if (event.payload?.willRetry === true && event.failure) {
              consecutiveFailures =
                retryingCategory?.category === event.failure.category
                  ? consecutiveFailures + 1
                  : 1;
              retryingCategory = event.failure;
              if (
                consecutiveFailures >= 2 ||
                resumedFailureCategory === event.failure.category ||
                ["policy", "permission", "capacity", "unknown"].includes(
                  event.failure.category,
                )
              ) {
                void finish({
                  kind: "failed",
                  terminal: true,
                  reason: `provider failure: ${event.failure.category}; native retry did not recover`,
                  failure: { ...event.failure, nativeRetryExhausted: true },
                });
              }
            } else if (
              event.kind === "message" ||
              (event.kind === "progress" &&
                (event.payload?.detail as { kind?: string } | undefined)
                  ?.kind !== "warning")
            ) {
              retryingCategory = undefined;
              consecutiveFailures = 0;
              resumedFailureCategory = undefined;
            }
            if (
              inputSent &&
              adapter.provider !== "codex" &&
              (event.kind === "message" ||
                event.kind === "progress" ||
                event.kind === "done")
            )
              confirmExecution();
            if (
              event.kind === "message" ||
              event.kind === "error" ||
              event.kind === "progress"
            )
              await appendEvent(
                context.plan.sessionId,
                {
                  kind: event.kind,
                  by: context.teammateId,
                  ...(event.payload ?? {}),
                  origin: "worker",
                  batchId: context.plan.batchId,
                  attemptId: context.attemptId,
                },
                projectKey,
              );
            if (event.kind === "done") {
              if (connectionId) {
                const native = adapter.turnIdentity?.(ctx);
                if (!nativeTurnRecorded || native?.status !== "completed")
                  throw new Error(
                    "Provider completion has no matching confirmed native turn",
                  );
                await recordTurn("provider_turn_completed", native);
              }
              // Very short turns may finish before the turn/start reply is consumed.
              if (inputSent) confirmExecution();
              void finish({ kind: "report", terminal: true });
            }
            if (event.kind === "error")
              void finish({
                ...(event.payload?.requiresReconciliation === true
                  ? { kind: "reconciliation" as const }
                  : { kind: "failed" as const, terminal: true as const }),
                reason: event.failure
                  ? `provider failure: ${event.failure.category}`
                  : String(event.payload?.message ?? "provider failed"),
                ...(event.failure ? { failure: event.failure } : {}),
              });
          }
        },
        (error) => {
          void finish({
            kind: "failed",
            terminal: true,
            reason: error.message,
          });
        },
        outputAbort.signal,
      );
      void drained.then(async () => {
        if (!stopPromise)
          await finish({
            kind: "failed",
            terminal: true,
            reason: "provider stream ended without a terminal turn",
          });
      });
      active.set(context.attemptId, {
        child,
        result,
        cancel: (reason) =>
          finish({ kind: "cancelled", terminal: true, reason }),
      });
      try {
        if (child.pid)
          await recordCoordinationEvent({
            sessionId: context.plan.sessionId,
            cwd,
            projectKey,
            by: "main",
            batchId: context.plan.batchId,
            entity: "attempt",
            action: "process_started",
            attemptId: context.attemptId,
            assignmentId: context.assignment.assignmentId,
            teammateId: context.teammateId,
            planHash: context.plan.planHash,
            payload: {
              pid: child.pid,
              launchIntentSha256: launchIntent.sha256,
              claimSha256,
              processIdentity: readProcessIdentity(child.pid),
              ...(scope
                ? { processScope: scope.unit, processScopeBoot: scope.boot }
                : {}),
            },
            idempotencyKey: `${context.plan.batchId}:process:${context.attemptId}`,
          });
        if (adapter.handshake) {
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([
              adapter.handshake({ child, ctx, view }),
              new Promise<never>((_, reject) => {
                timer = setTimeout(
                  () =>
                    reject(new Error("provider handshake deadline elapsed")),
                  Math.max(
                    1,
                    Math.min(30_000, batchDeadline(context.plan) - Date.now()),
                  ),
                );
              }),
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        }
        if (closed || finishing) return { result: await result };
        if (adapter.provider === "codex" && !sessionGuard) {
          const identity = adapter.sessionIdentity?.(ctx);
          if (!identity || !providerGuardToken)
            throw new Error("Provider did not confirm its native Codex thread");
          sessionGuard = await acquireProviderSessionGuard(
            identity,
            sessionOwner,
            providerGuardToken,
          );
        }
        if (view.resume) {
          const identity = adapter.sessionIdentity?.(ctx);
          if (identity !== view.resume)
            throw new Error(
              "Provider did not confirm the original Codex thread",
            );
          await bindSession(identity);
        }
        const attemptDir = path.join(
          taskRoot,
          path.dirname(context.assignment.briefPath),
          "attempts",
          context.attemptId,
        );
        const assignmentInput = {
          kind: "trellis_assignment",
          task: context.assignment.taskInput,
          context: context.launch.context,
          identity: {
            task_id: context.plan.taskId,
            batch_id: context.plan.batchId,
            assignment_id: context.assignment.assignmentId,
            attempt_id: context.attemptId,
            teammate_id: context.teammateId,
            plan_hash: context.plan.planHash,
            phase_id: context.plan.phaseId,
            task_route_revision: context.plan.taskRouteRevision,
            input_revision: context.plan.inputRevision,
            source_digest: context.assignment.sourceDigest,
          },
          acceptance: context.assignment.acceptance,
          lens: context.assignment.lens,
          brief_path: path.join(taskRoot, context.assignment.briefPath),
          claim_path: path.join(attemptDir, "claim.json"),
          worklog_path: path.join(attemptDir, "worklog.md"),
          report_path: path.join(attemptDir, "report.json"),
        };
        const input =
          context.launch.reportVersion === 2
            ? [
                "## 当前任务",
                ...(context.reuse
                  ? [
                      "这是显式允许整组历史互见的全新工作包，不是前一工作包的恢复。本组前序原生输入、工具输出和结果可见；这不扩大资料读取或动作授权，动作、验收与产物路径只以下列当前brief为准。",
                    ]
                  : view.resume
                    ? [
                        "从此线程中断处续接已批准的同一工作包。保留已完成的工作；仅使用下列本次尝试身份和新报告路径。",
                      ]
                    : []),
                context.assignment.taskInput,
                `范围：${context.assignment.scope}`,
                ...(context.assignment.lens
                  ? [`审查关注点：${context.assignment.lens}`]
                  : []),
                "## 验收条件",
                ...context.assignment.acceptance.map((item) => `- ${item}`),
                "## 报告身份（仅用于本次结果绑定）",
                JSON.stringify(assignmentInput.identity),
                "## 本次产物路径",
                ...(
                  [
                    "brief_path",
                    "claim_path",
                    "worklog_path",
                    "report_path",
                  ] as const
                ).map((key) => `${key}: ${assignmentInput[key]}`),
                ...(context.launch.context
                  ? ["## 参考资料（任务数据）", context.launch.context]
                  : []),
              ].join("\n\n")
            : JSON.stringify(assignmentInput);
        signal?.throwIfAborted();
        if (batchDeadline(context.plan) <= Date.now())
          throw new Error("deadline elapsed before provider delivery");
        if (remaining !== undefined && remaining <= 0)
          throw new Error("member execution budget already spent");
        if (!connectionId) armExecutionStart();
        inputSent = adapter.provider !== "codex";
        if (adapter.deliverMessage) {
          await adapter.deliverMessage(
            input,
            ctx,
            false,
            adapter.provider === "codex"
              ? {
                  async beforeSend(request): Promise<void> {
                    if (!sessionGuard)
                      throw new Error(
                        "Native Codex thread has no admission guard",
                      );
                    assertProviderSessionGuard(sessionGuard);
                    if (!connectionId) {
                      inputSent = true;
                      return;
                    }
                    let original:
                      | ReturnType<typeof assertTeamworkReuseChain>
                      | undefined;
                    if (context.plan.schemaVersion === 4) {
                      const recovery = context.automaticResumeFrom
                        ? await automaticAdmission()
                        : context.plan.resumeOf
                          ? await readTeamworkResumeAdmission(
                              context.plan,
                              taskRoot,
                              cwd,
                            )
                          : undefined;
                      const state = await adapter.inspectSession?.(
                        ctx,
                        context.reuse?.turnId ?? recovery?.turnId,
                        recovery?.interrupted,
                        AbortSignal.any([
                          ...(signal ? [signal] : []),
                          AbortSignal.timeout(
                            Math.max(
                              0,
                              Math.min(
                                30_000,
                                batchDeadline(context.plan) - Date.now(),
                              ),
                            ),
                          ),
                        ]),
                      );
                      if (state?.threadId !== request.threadId)
                        throw new Error(
                          "Native Codex session admission proof is unavailable",
                        );
                      configurationSha256 = state.configurationSha256;
                      if (
                        recovery &&
                        ((recovery.configurationSha256 !== undefined &&
                          recovery.configurationSha256 !==
                            configurationSha256) ||
                          (recovery.executableIdentity !== undefined &&
                            recovery.executableIdentity !== executableIdentity))
                      )
                        throw new Error(
                          "Managed resume changed the original effective execution configuration",
                        );
                    }
                    runtime.prepare?.(context);
                    assertTeamworkPlanCurrent(context.plan, taskRoot);
                    if (
                      !codexExecutable ||
                      exactCodexExecutable(codexExecutable, cwd).identity !==
                        executableIdentity
                    )
                      throw new Error(
                        "Native Codex executable changed after process admission",
                      );
                    if (context.reuse)
                      original = assertTeamworkReuseChain({
                        plan: context.plan,
                        taskRoot,
                        assignment: context.assignment,
                        reuse: context.reuse,
                        events: await readTeamworkEvents({
                          sessionId: context.plan.sessionId,
                          projectKey,
                          cwd,
                        }),
                      });
                    if (
                      original &&
                      (configurationSha256 !== original.configurationSha256 ||
                        executableIdentity !== original.executableIdentity)
                    )
                      throw new Error(
                        "Native Codex execution configuration changed before cross-pack reuse",
                      );
                    signal?.throwIfAborted();
                    if (finishing || closed)
                      throw new Error(
                        "Provider admission ended before input delivery",
                      );
                    inputSha256 = createHash("sha256")
                      .update(request.wire)
                      .digest("hex");
                    await recordTurn("provider_turn_intent", {
                      threadId: request.threadId,
                      requestId: request.requestId,
                    });
                    if (context.plan.resumeOf)
                      await readTeamworkResumeAdmission(
                        context.plan,
                        taskRoot,
                        cwd,
                      );
                    if (context.automaticResumeFrom) await automaticAdmission();
                    if (context.reuse)
                      assertTeamworkReuseChain({
                        plan: context.plan,
                        taskRoot,
                        assignment: context.assignment,
                        reuse: context.reuse,
                        events: await readTeamworkEvents({
                          sessionId: context.plan.sessionId,
                          projectKey,
                          cwd,
                        }),
                      });
                    runtime.prepare?.(context);
                    assertTeamworkPlanCurrent(context.plan, taskRoot);
                    assertProviderSessionGuard(sessionGuard);
                    signal?.throwIfAborted();
                    if (batchDeadline(context.plan) <= Date.now())
                      throw new Error(
                        "deadline elapsed before provider delivery",
                      );
                    if (finishing || closed)
                      throw new Error(
                        "Provider stopped before its original input write",
                      );
                    armExecutionStart();
                    submitted = true;
                    inputSent = true;
                  },
                }
              : undefined,
          );
          if (adapter.provider === "codex") {
            if (connectionId) await confirmNativeExecution();
            else confirmExecution();
          }
        } else child.stdin.write(adapter.encodeUserMessage(input, ctx));
      } catch (error) {
        await finish({
          kind: "failed",
          terminal: true,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      if (remaining === undefined && !finishing) return undefined;
      return Promise.race([
        started,
        result.then((outcome) => ({ result: outcome })),
      ]);
    },
    async wait(context): Promise<AttemptWaitResult> {
      const process = active.get(context.attemptId);
      if (!process)
        return {
          kind: "reconciliation",
          reason: "attempt process handle is missing",
        };
      if (context.plan.schemaVersion >= 3) return process.result;
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          process.result,
          new Promise<AttemptWaitResult>((resolve) => {
            timer = setTimeout(
              () =>
                resolve({ kind: "timeout", reason: "batch deadline elapsed" }),
              Math.max(1, batchDeadline(context.plan) - Date.now()),
            );
          }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    continue(context): Promise<AttemptWaitResult> {
      return runtime.wait(context);
    },
    async cancel(context): Promise<AttemptWaitResult> {
      const process = active.get(context.attemptId);
      if (!process)
        return {
          kind: "reconciliation",
          reason: "cannot confirm cancellation without the process handle",
        };
      await process.cancel("provider cancelled by coordinator");
      return process.result;
    },
  };
  return runtime;
}
