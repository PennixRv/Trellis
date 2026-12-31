import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  appendEvent,
  recordCoordinationEvent,
  resolveTeamworkSession,
} from "@pennixrv/trellis-core/teamwork";
import { writeTeammateLaunchIntent } from "../../src/commands/teamwork/artifact.js";
import type { TeammateDispatchContext } from "../../src/commands/teamwork/coordinator.js";
import { teamworkTaskProject } from "../../src/commands/teamwork/task-relocation.js";

export async function recordReportExit(
  taskRoot: string,
  context: TeammateDispatchContext,
  includeNative = true,
  providerGuardToken?: string,
  nativeConfiguration = false,
  expectedThreadId?: string,
  reportDelivered = true,
  consumedMs?: number,
): Promise<void> {
  if (!context.claim) throw new Error("missing native claim");
  if (
    context.plan.schemaVersion === 4 &&
    context.assignment.provider === "codex"
  )
    providerGuardToken ??= crypto.randomUUID();
  const scope = {
    unit: "trellis-provider-11111111-1111-1111-1111-111111111111.scope",
    boot: "22222222-2222-2222-2222-222222222222",
  };
  const identity = {
    taskId: context.plan.taskId,
    batchId: context.plan.batchId,
    assignmentId: context.assignment.assignmentId,
    attemptId: context.attemptId,
    teammateId: context.teammateId,
  };
  const intent = writeTeammateLaunchIntent({
    taskRoot,
    briefPath: context.assignment.briefPath,
    identity,
    planHash: context.plan.planHash,
    sourceDigest: context.assignment.sourceDigest,
    briefDigest: context.assignment.briefDigest,
    claim: context.claim,
    invocation: { command: "fixture-provider", args: [] },
    scope,
    providerGuardToken,
    providerReuse: context.reuse,
    ...((context.reuse?.threadId ?? expectedThreadId)
      ? { providerThreadId: context.reuse?.threadId ?? expectedThreadId }
      : {}),
  });
  const payload = {
    pid: 1234,
    processScope: scope.unit,
    processScopeBoot: scope.boot,
    claimSha256: context.claim.sha256,
    launchIntentSha256: intent.sha256,
  };
  const base = {
    sessionId: context.plan.sessionId,
    cwd: teamworkTaskProject(taskRoot),
    by: "main",
    batchId: identity.batchId,
    entity: "attempt" as const,
    attemptId: identity.attemptId,
    teammateId: identity.teammateId,
    assignmentId: identity.assignmentId,
    planHash: context.plan.planHash,
  };
  await recordCoordinationEvent({
    ...base,
    action: "process_started",
    payload,
  });
  if (
    includeNative &&
    context.plan.schemaVersion === 4 &&
    context.assignment.provider === "codex"
  ) {
    const threadId =
      context.reuse?.threadId ??
      expectedThreadId ??
      `fixture-thread-${context.attemptId.replaceAll(".", "-")}`;
    await appendEvent(
      context.plan.sessionId,
      {
        kind: "session_bound",
        by: context.teammateId,
        worker: context.teammateId,
        batchId: context.plan.batchId,
        attemptId: context.attemptId,
        sessionId: threadId,
      },
      resolveTeamworkSession({
        sessionId: context.plan.sessionId,
        cwd: base.cwd,
      }).project,
    );
    const native = {
      connectionId: `fixture-${context.attemptId}`,
      threadId,
      requestId: 1,
      inputSha256: "d".repeat(64),
      providerGuardToken,
      ...(nativeConfiguration
        ? {
            configurationSha256: "e".repeat(64),
            executableIdentity: "/fixture/native/codex",
          }
        : {}),
      ...(context.reuse
        ? {
            previousAssignmentId: context.reuse.assignmentId,
            previousAttemptId: context.reuse.attemptId,
            previousTeammateId: context.reuse.teammateId,
            previousTurnId: context.reuse.turnId,
          }
        : {}),
    };
    await recordCoordinationEvent({
      ...base,
      action: "provider_turn_intent",
      payload: native,
    });
    await recordCoordinationEvent({
      ...base,
      action: "provider_turn_started",
      payload: { ...native, turnId: `fixture-turn-${context.attemptId}` },
    });
    if (reportDelivered)
      await recordCoordinationEvent({
        ...base,
        action: "provider_turn_completed",
        payload: {
          ...native,
          turnId: `fixture-turn-${context.attemptId}`,
          status: "completed",
        },
      });
  }
  const raw = reportDelivered
    ? fs.readFileSync(
        path.join(
          taskRoot,
          path.dirname(context.assignment.briefPath),
          "attempts",
          context.attemptId,
          "report.json",
        ),
      )
    : undefined;
  await recordCoordinationEvent({
    ...base,
    action: "process_exited",
    payload: {
      ...payload,
      ...(consumedMs !== undefined ? { consumedMs, executionElapsedMs: consumedMs } : {}),
      ...(raw
        ? {
            observedAt: Date.now(),
            reportSha256: crypto.createHash("sha256").update(raw).digest("hex"),
          }
        : {}),
    },
  });
}
