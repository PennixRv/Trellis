import { spawn } from "node:child_process";
import path from "node:path";
import fs from "node:fs";
import { createHash, randomUUID } from "node:crypto";

import { getAdapter, type WorkerChild } from "./adapters/index.js";
import {
  CLI_PROVIDER_OPTIONS,
  type TeammateHostCapabilities,
} from "./teammate-adapters.js";
import {
  TeamworkPolicyChangedError,
  type AttemptWaitResult,
  type CoordinatorRuntime,
} from "./coordinator.js";
import { pumpStdout } from "./supervisor/stdout.js";
import { resolveProviderPath } from "./supervisor.js";
import { assertTeammateContextCurrent } from "./teammate-launch.js";
import { appendEvent } from "./store/events.js";
import {
  recordCoordinationEvent,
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
  writeTeammateLaunchIntent,
} from "./artifact.js";
import {
  acquireProviderSessionGuard,
  assertProviderSessionGuard,
  releaseProviderSessionGuard,
  type ProviderSessionGuard,
} from "./provider-session-guard.js";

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
      const adapter = getAdapter(context.profile.provider);
      resolveProviderPath(adapter.provider, cwd);
    },
    async shutdown(reason): Promise<void> {
      aborted = true;
      await Promise.all(
        [...active.values()].map((process) => process.cancel(reason)),
      );
    },
    async dispatch(context, signal): Promise<undefined> {
      if (active.has(context.attemptId)) {
        throw new Error(
          "This attempt already entered dispatch; use its existing wait or continuation",
        );
      }
      const failBeforeStart = (error: unknown): void => {
        active.set(context.attemptId, {
          result: Promise.resolve({
            kind: "failed",
            terminal: true,
            reason: `provider not started: ${error instanceof Error ? error.message : String(error)}`,
          }),
          cancel: async () => undefined,
        });
      };
      try {
        signal?.throwIfAborted();
        if (aborted) throw new Error("batch runtime has been cancelled");
        runtime.prepare?.(context);
      } catch (error) {
        failBeforeStart(error);
        return;
      }
      let adapter: ReturnType<typeof getAdapter>;
      let ctx: ReturnType<typeof adapter.createCtx>;
      let child: WorkerChild;
      let physicalCwd: string | undefined;
      let sessionGuard: ProviderSessionGuard | undefined;
      const providerGuardToken =
        context.profile.provider === "codex" ? randomUUID() : undefined;
      const connectionId =
        context.plan.schemaVersion === 4 && context.profile.provider === "codex"
          ? randomUUID()
          : undefined;
      let inputSha256: string | undefined;
      let nativeTurnRecorded = false;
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
          payload: { ...native, connectionId, inputSha256, providerGuardToken },
          idempotencyKey: `${context.plan.batchId}:${action}:${context.attemptId}`,
        });
      };
      let invocation: ReturnType<typeof scopedProviderCommand>;
      let scope: ReturnType<NonNullable<typeof scopeForHost>> | undefined;
      const view = {
        cwd,
        resume: context.plan.resumeOf?.codexSessionId,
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
        if (scopeForHost === null) scopeForHost = providerScopeForHost();
        scope = scopeForHost?.();
        const args = [...executable.prefixArgs, ...adapter.buildArgs(view)];
        signal?.throwIfAborted();
        if (batchDeadline(context.plan) <= Date.now())
          throw new Error("deadline elapsed before provider start");
        invocation = scopedProviderCommand(executable.command, args, scope);
      } catch (error) {
        failBeforeStart(error);
        return;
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
        failBeforeStart(error);
        return;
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
      let startedAt: number | undefined;
      let starting: Promise<unknown> | undefined;
      let finishing: Promise<void> | undefined;
      const budget = context.assignment.executionBudgetSeconds;
      const used = consumed.get(context.assignment.assignmentId) ?? 0;
      const remaining = budget === undefined ? undefined : budget * 1000 - used;
      const result = new Promise<AttemptWaitResult>((resolve) => {
        settle = (outcome): void => {
          if (!settled) {
            settled = true;
            resolve(outcome);
          }
        };
      });
      const finish = (outcome: AttemptWaitResult): Promise<void> =>
        (finishing ??= finishOnce(outcome));
      async function finishOnce(outcome: AttemptWaitResult): Promise<void> {
        clearTimeout(startLimit);
        clearTimeout(executionLimit);
        if (startedAt !== undefined && remaining !== undefined) {
          const elapsed = performance.now() - startedAt;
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
        const stoppedAt = Date.now();
        const confirmed = await stop();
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
        if (
          confirmed &&
          outcome.kind === "report" &&
          stoppedAt <= batchDeadline(context.plan)
        ) {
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
            if (
              context.launch.reportVersion !== 2 ||
              report.schemaVersion === 2
            )
              reportSha256 = report.artifact.sha256;
          } catch {
            // Normal collection still reports the exact validation failure to the owner.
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
                ...(reportSha256
                  ? { reportSha256, observedAt: stoppedAt }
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
      function confirmExecution(): void {
        if (remaining === undefined || starting || finishing) return;
        clearTimeout(startLimit);
        startedAt = performance.now();
        const confirmedAt = Date.now();
        starting = recordCoordinationEvent({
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
        void starting.catch(() =>
          finish({
            kind: "reconciliation",
            reason: "provider execution start could not be recorded",
          }),
        );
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
      child.stderr.on("data", (chunk: Buffer) => {
        stderrTail = Buffer.concat([stderrTail, Buffer.from(chunk)]).subarray(
          -64 * 1024,
        );
      });
      const drained = pumpStdout(
        adapter.output?.(child, ctx) ?? child.stdout,
        async (line) => {
          const parsed = adapter.parseLine(line, ctx);
          if (connectionId) {
            const native = adapter.turnIdentity?.(ctx);
            if (native && !nativeTurnRecorded) {
              const { status: _status, ...identity } = native;
              await recordTurn("provider_turn_started", identity);
              nativeTurnRecorded = true;
            }
          }
          if (parsed.side?.persistSessionId)
            await bindSession(parsed.side.persistSessionId);
          for (const reply of parsed.side?.reply ?? [])
            child.stdin.write(reply);
          for (const event of parsed.events) {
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
                kind: "failed",
                terminal: true,
                reason: event.failure
                  ? `provider failure: ${event.failure.category}`
                  : String(event.payload?.message ?? "provider failed"),
                ...(event.failure ? { failure: event.failure } : {}),
              });
          }
        },
        async (error) => {
          await finish({
            kind: "failed",
            terminal: true,
            reason: error.message,
          });
        },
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
        if (closed) return;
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
                ...(view.resume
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
        if (remaining !== undefined) {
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
        inputSent = true;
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
                    if (!connectionId) return;
                    inputSha256 = createHash("sha256")
                      .update(request.wire)
                      .digest("hex");
                    await recordTurn("provider_turn_intent", {
                      threadId: request.threadId,
                      requestId: request.requestId,
                    });
                  },
                }
              : undefined,
          );
          if (adapter.provider === "codex") confirmExecution();
        } else child.stdin.write(adapter.encodeUserMessage(input, ctx));
      } catch (error) {
        await finish({
          kind: "failed",
          terminal: true,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      return undefined;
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
