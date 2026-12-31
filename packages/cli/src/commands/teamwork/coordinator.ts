import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  isTaskPhaseId,
  parseTaskWorkflowState,
} from "@pennixrv/trellis-core/task";
import {
  assertCoordinationTransition,
  readTeamworkEvents,
  readCoordinationState,
  reduceCoordinationState,
  recordCoordinationEvent,
  resolveTeamworkBatchSession,
  type TeamworkEvent,
  type CoordinationState,
  type CoordinationTeamworkEvent,
} from "@pennixrv/trellis-core/teamwork";

import {
  assertAdmissionBudget,
  attemptArtifactPath,
  assertNoUnobservedAttempts,
  batchDeadline,
  type TeamworkPlan,
  TeammateReportReadError,
  readTeammateReport,
  readTeammateLaunchIntent,
  writeTeammateQueueFact,
  writeTeammateClaim,
  writeTeammateDisposition,
  validateTeamworkPlan,
  validateTeammateQueueFact,
  safePath,
  type TeammateArtifactBinding,
  type TeammateReuseReference,
} from "./artifact.js";
import type { AdapterEvent } from "./adapters/types.js";
import {
  assertTeammateAdapterContract,
  assertTeammateHostCapability,
  type TeammateHostCapabilities,
} from "./teammate-adapters.js";
import {
  effectiveTeammateCapacity,
  resolveTeammateRuntimeConfig,
  type TeammateRuntimeConfig,
} from "./teammate-config.js";
import type { resolveTeammateProfile } from "./profiles.js";
import {
  assertTeammateContextCurrent,
  type TeammateLaunchSpec,
} from "./teammate-launch.js";
import { processBirthGone, readProcessIdentity } from "./process-identity.js";
import { providerScopeState } from "./process-scope.js";
import { withLock } from "./store/lock.js";
import {
  releaseTaskRelocation,
  teamworkOwnerGeneration,
  terminalTaskDirectory,
  teamworkTaskProject,
  verifyTeamworkTaskBasis,
  publishTeamworkReview,
} from "./task-relocation.js";
import { isCleanupEligibleState } from "./cleanup-policy.js";
import {
  assertTeamworkPlanLineage,
  assertTeamworkRecoverySharedHistory,
  readAutomaticResumeAdmission,
} from "./lineage.js";
import {
  readProviderSessionGuard,
  retireProviderSessionGuard,
} from "./provider-session-guard.js";

export type AttemptWaitResult =
  | {
      kind: "report";
      terminal: true;
      providerSessionId?: string;
      observedAt?: number;
    }
  | { kind: "timeout"; reason?: string; providerSessionId?: string }
  | {
      kind: "failed";
      reason: string;
      terminal: true;
      providerSessionId?: string;
      failure?: NonNullable<AdapterEvent["failure"]>;
      termination?: "execution_budget_elapsed";
    }
  | {
      kind: "cancelled";
      reason?: string;
      terminal: true;
      providerSessionId?: string;
    }
  | { kind: "reconciliation"; reason: string; providerSessionId?: string };

export interface TeammateDispatchContext {
  plan: TeamworkPlan;
  assignment: TeamworkPlan["assignments"][number];
  attemptId: string;
  teammateId: string;
  retryCount: number;
  providerSessionId?: string;
  claim?: TeammateArtifactBinding;
  automaticResumeFrom?: string;
  automaticResumeThread?: string;
  /** Cross-pack reuse is not an approved retry/resume of this assignment. */
  reuse?: TeammateReuseReference;
  profile: ReturnType<typeof resolveTeammateProfile>;
  launch: TeammateLaunchSpec;
}

export function compatibleTeammateReuse(
  previous: TeamworkPlan["assignments"][number],
  next: TeamworkPlan["assignments"][number],
): boolean {
  if (
    !previous.reuseGroup ||
    previous.reuseGroup !== next.reuseGroup ||
    previous.provider !== "codex" ||
    next.provider !== "codex" ||
    !isDeepStrictEqual(previous.evaluationGroup, next.evaluationGroup)
  )
    return false;
  const identity = (launch: TeammateLaunchSpec): unknown => ({
    roleId: launch.roleId,
    roleDigest: launch.roleDigest,
    provider: launch.provider,
    profile: launch.profile,
    configuration: launch.configuration,
    profileDigest: launch.profileDigest,
    model: launch.model,
    reasoningEffort: launch.reasoningEffort,
    options: launch.options,
    instructions: launch.instructions,
    capability: launch.capability,
  });
  return isDeepStrictEqual(
    identity(previous.execution.launch),
    identity(next.execution.launch),
  );
}

export interface TeammateGuard {
  acquire(input: {
    batchId: string;
    planHash: string;
    capacity: number;
  }): Promise<void>;
  release(input: {
    batchId: string;
    planHash: string;
    capacity: number;
    retainTaskHold: boolean;
  }): Promise<void>;
  shrink?(remaining: number): Promise<void>;
  resize?(remaining: number): Promise<boolean>;
}

export interface CoordinatorRuntime {
  prepare?(context: TeammateDispatchContext): void;
  dispatch(
    context: TeammateDispatchContext,
    signal?: AbortSignal,
    onStarted?: () => Promise<void>,
  ): Promise<
    undefined | { providerSessionId?: string } | { result: AttemptWaitResult }
  >;
  wait(context: TeammateDispatchContext): Promise<AttemptWaitResult>;
  continue(context: TeammateDispatchContext): Promise<AttemptWaitResult>;
  cancel?(context: TeammateDispatchContext): Promise<AttemptWaitResult>;
}

export interface TeamworkCoordinatorInput {
  plan: unknown;
  taskRoot: string;
  cwd?: string;
  by?: string;
  host: TeammateHostCapabilities;
  runtime: CoordinatorRuntime;
  guard: TeammateGuard;
  signal?: AbortSignal;
  config?: TeammateRuntimeConfig;
}

export class TeamworkPolicyChangedError extends Error {}

export interface TeamworkReceipt {
  schemaVersion: 1;
  batchId: string;
  status:
    | "AWAITING_REVIEW"
    | "ALL_ACCEPTED"
    | "SETTLED_WITH_FAILURE"
    | "HISTORICAL_SETTLED"
    | "RECONCILIATION_REQUIRED";
  assignments: {
    assignmentId: string;
    status:
      | "AWAITING_REVIEW"
      | "ACCEPTED"
      | "FINAL_FAILED"
      | "HISTORICAL_SETTLED"
      | "UNKNOWN";
  }[];
  capacity: number;
  retryCounts: Record<string, number>;
  evaluationGroups?: {
    id: string;
    status: "COMPLETE" | "INCOMPLETE";
  }[];
}

export function assertTeamworkPlanCurrent(
  plan: Pick<
    TeamworkPlan,
    | "taskId"
    | "phaseId"
    | "taskRouteRevision"
    | "inputRevision"
    | "ownerGeneration"
    | "taskLocation"
  >,
  taskRoot: string,
): void {
  if (plan.taskLocation && fs.realpathSync(taskRoot) !== plan.taskLocation)
    throw new Error(
      "Teamwork plan belongs to a different physical task directory",
    );
  const taskFile = path.join(taskRoot, "task.json");
  const stat = fs.lstatSync(taskFile);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024) {
    throw new Error("task.json must be a regular file under 2097152 bytes");
  }
  const task = JSON.parse(fs.readFileSync(taskFile, "utf8")) as unknown;
  if (!task || typeof task !== "object" || Array.isArray(task)) {
    throw new Error("task.json must be an object");
  }
  const record = task as Record<string, unknown>;
  if (
    record.id !== plan.taskId ||
    !record.meta ||
    typeof record.meta !== "object" ||
    Array.isArray(record.meta)
  ) {
    throw new Error("Teamwork plan task_id does not match task.json");
  }
  const meta = record.meta as Record<string, unknown>;
  if (
    teamworkOwnerGeneration(taskRoot, plan.taskId) !==
    (plan.ownerGeneration ?? 0)
  )
    throw new Error(
      "Teamwork plan belongs to another native task owner generation",
    );
  const workflow = parseTaskWorkflowState(meta.task_workflow);
  if (!isTaskPhaseId(plan.phaseId)) {
    throw new Error("Teamwork plan phase_id is not a declared task phase");
  }
  const phase = workflow.phases[plan.phaseId];
  if (
    workflow.current_phase_id !== plan.phaseId ||
    workflow.task_route_revision !== plan.taskRouteRevision ||
    phase?.status !== "active" ||
    phase.input_revision !== plan.inputRevision
  ) {
    throw new Error(
      "Teamwork plan does not match the current active task phase and revisions",
    );
  }
  if (
    Object.values(workflow.phases).some(
      (entry) => entry?.status === "accepted" && entry.artifact_refs.length > 0,
    ) ||
    workflow.implementation_authorization !== null ||
    Object.keys(workflow.skip_records).length > 0
  )
    verifyTeamworkTaskBasis(taskRoot, plan);
}

export function terminalReceiptFromProjection(
  plan: TeamworkPlan,
  projection: Awaited<ReturnType<typeof readCoordinationState>>,
  settleHistorical = false,
): TeamworkReceipt {
  const mismatch = (reason: string): never => {
    throw new Error(`batch '${plan.batchId}' ${reason}`);
  };
  if (
    projection.invalidHistory.length > 0 ||
    projection.unresolvedBatchIds.includes(plan.batchId)
  )
    mismatch("has coordination projection issues");
  const batch = projection.batches.find(
    (entry) => entry.batchId === plan.batchId,
  );
  if (!batch) return mismatch("does not match the frozen plan");
  if (batch.planHash !== plan.planHash)
    return mismatch("does not match the frozen plan");
  if (
    ![
      "AWAITING_REVIEW",
      "ALL_ACCEPTED",
      "SETTLED_WITH_FAILURE",
      "HISTORICAL_SETTLED",
    ].includes(batch.state)
  )
    mismatch("is not terminal");
  const effectiveCapacity = batch.effectiveCapacity;
  if (
    typeof effectiveCapacity !== "number" ||
    !Number.isSafeInteger(effectiveCapacity) ||
    effectiveCapacity < 1
  )
    return mismatch("has no valid effective capacity");
  if (projection.leases.some((lease) => lease.batchId === plan.batchId))
    mismatch("still owns capacity leases");

  const projectedAssignments = projection.assignments.filter(
    (assignment) => assignment.batchId === plan.batchId,
  );
  if (
    projectedAssignments.length !== plan.assignments.length ||
    new Set(projectedAssignments.map((assignment) => assignment.assignmentId))
      .size !== plan.assignments.length
  )
    mismatch("does not contain the exact frozen assignment set");
  const assignmentById = new Map(
    projectedAssignments.map((assignment) => [
      assignment.assignmentId,
      assignment,
    ]),
  );
  const planAssignmentIds = new Set(
    plan.assignments.map((assignment) => assignment.assignmentId),
  );
  const attempts = projection.attempts.filter(
    (attempt) => attempt.batchId === plan.batchId,
  );
  const teammates = projection.teammates.filter(
    (teammate) => teammate.batchId === plan.batchId,
  );
  if (attempts.length !== teammates.length)
    mismatch("has unmatched provider attempts and teammates");
  for (const attempt of attempts) {
    if (
      !attempt.assignmentId ||
      !planAssignmentIds.has(attempt.assignmentId) ||
      !attempt.teammateId ||
      attempt.terminal !== true ||
      !["REPORT_SUBMITTED", "FAILED", "FINAL_FAILED"].includes(attempt.state)
    )
      mismatch("has an unresolved provider attempt");
    const teammate = teammates.find(
      (entry) =>
        entry.attemptId === attempt.attemptId &&
        entry.teammateId === attempt.teammateId,
    );
    if (
      teammate?.terminal !== true ||
      (teammate?.state !== "REPORT_SUBMITTED" && teammate?.state !== "FAILED")
    )
      mismatch("has an unresolved teammate terminal fact");
  }

  const assignments = plan.assignments.map((assignment) => {
    const projected = assignmentById.get(assignment.assignmentId);
    if (
      !projected ||
      ![
        "AWAITING_REVIEW",
        "ACCEPTED",
        "FINAL_FAILED",
        "HISTORICAL_SETTLED",
      ].includes(projected.state)
    )
      return mismatch(`assignment '${assignment.assignmentId}' is not settled`);
    if (
      projected.state === "ACCEPTED" ||
      projected.state === "AWAITING_REVIEW" ||
      projected.state === "HISTORICAL_SETTLED"
    ) {
      const acceptedAttempt = attempts.find(
        (attempt) =>
          attempt.attemptId === projected.attemptId &&
          attempt.assignmentId === assignment.assignmentId,
      );
      if (acceptedAttempt?.state !== "REPORT_SUBMITTED")
        return mismatch(
          `assignment '${assignment.assignmentId}' has no accepted attempt`,
        );
    }
    return {
      assignmentId: assignment.assignmentId,
      status: (settleHistorical && projected.state === "AWAITING_REVIEW"
        ? "HISTORICAL_SETTLED"
        : projected.state) as TeamworkReceipt["assignments"][number]["status"],
    };
  });
  const status =
    settleHistorical || batch.state === "HISTORICAL_SETTLED"
      ? "HISTORICAL_SETTLED"
      : assignments.some((item) => item.status === "AWAITING_REVIEW")
        ? "AWAITING_REVIEW"
        : assignments.every((item) => item.status === "ACCEPTED")
          ? "ALL_ACCEPTED"
          : "SETTLED_WITH_FAILURE";
  if (
    batch.state !== status &&
    !(settleHistorical && batch.state === "AWAITING_REVIEW")
  )
    mismatch("terminal state disagrees with its assignment dispositions");
  if (
    !settleHistorical &&
    status === "HISTORICAL_SETTLED" &&
    assignments.some((item) => item.status === "AWAITING_REVIEW")
  )
    mismatch("historical settlement has unreviewed assignments");
  const retryCounts = Object.fromEntries(
    plan.assignments.flatMap((assignment) => {
      const count = assignmentById.get(assignment.assignmentId)?.retryCount;
      if (count === undefined)
        return mismatch(`assignment '${assignment.assignmentId}' is missing`);
      const started = attempts.some(
        (attempt) => attempt.assignmentId === assignment.assignmentId,
      );
      return started || count > 0 ? [[assignment.assignmentId, count]] : [];
    }),
  );
  const evaluationGroups = [
    ...new Set(
      plan.assignments
        .map((assignment) => assignment.evaluationGroup?.id)
        .filter((id): id is string => id !== undefined),
    ),
  ].map((id) => ({
    id,
    status: plan.assignments
      .filter((assignment) => assignment.evaluationGroup?.id === id)
      .every(
        (assignment) =>
          assignmentById.get(assignment.assignmentId)?.state === "ACCEPTED",
      )
      ? ("COMPLETE" as const)
      : ("INCOMPLETE" as const),
  }));
  return {
    schemaVersion: 1,
    batchId: plan.batchId,
    status,
    assignments,
    capacity: effectiveCapacity,
    retryCounts,
    evaluationGroups,
  };
}

function receiptAtRecordedSequence(
  plan: TeamworkPlan,
  event: CoordinationTeamworkEvent,
  events: TeamworkEvent[],
): boolean {
  const prefix = reduceCoordinationState(
    events.filter(
      (prior) =>
        prior.kind === "coordination" &&
        prior.batchId === plan.batchId &&
        prior.seq <= event.seq,
    ),
  );
  try {
    return isDeepStrictEqual(
      event.payload,
      terminalReceiptFromProjection(plan, prefix),
    );
  } catch {
    return false;
  }
}

export function assertTerminalReceiptHistory(
  plan: TeamworkPlan,
  events: TeamworkEvent[],
): void {
  for (const event of events) {
    if (
      event.kind !== "coordination" ||
      event.batchId !== plan.batchId ||
      event.action !== "receipt_recorded" ||
      event.payload?.status === "RECONCILIATION_REQUIRED"
    )
      continue;
    const prefix = reduceCoordinationState(
      events.filter(
        (prior) =>
          prior.seq <= event.seq &&
          prior.kind === "coordination" &&
          prior.batchId === plan.batchId,
      ),
    );
    let expected: TeamworkReceipt;
    try {
      expected = terminalReceiptFromProjection(plan, prefix);
    } catch {
      throw new Error(
        `batch '${plan.batchId}' saved terminal receipt has no matching sequence prefix`,
      );
    }
    if (!isDeepStrictEqual(event.payload, expected))
      throw new Error(
        `batch '${plan.batchId}' saved terminal receipt disagrees with durable coordination facts`,
      );
  }
}

export function reconciliationReceipt(
  plan: TeamworkPlan,
  projection: Awaited<ReturnType<typeof readCoordinationState>>,
  capacity: number,
): TeamworkReceipt {
  return {
    schemaVersion: 1,
    batchId: plan.batchId,
    status: "RECONCILIATION_REQUIRED",
    assignments: plan.assignments.map((item) => {
      const current = projection.assignments.find(
        (entry) =>
          entry.batchId === plan.batchId &&
          entry.assignmentId === item.assignmentId,
      );
      return {
        assignmentId: item.assignmentId,
        status:
          current?.state === "ACCEPTED" ||
          current?.state === "FINAL_FAILED" ||
          current?.state === "AWAITING_REVIEW"
            ? current.state
            : "UNKNOWN",
      };
    }),
    capacity:
      projection.batches.find((entry) => entry.batchId === plan.batchId)
        ?.effectiveCapacity ?? capacity,
    retryCounts: Object.fromEntries(
      projection.assignments
        .filter((entry) => entry.batchId === plan.batchId)
        .map((entry) => [entry.assignmentId, entry.retryCount]),
    ),
  };
}

async function recordRecoveryReconciliation(input: {
  plan: TeamworkPlan;
  cwd: string;
  by: string;
  existingState: CoordinationState;
  projection: Awaited<ReturnType<typeof readCoordinationState>>;
  capacity: number;
  reason: string;
  events: TeamworkEvent[];
}): Promise<TeamworkReceipt> {
  const { plan, cwd, by, existingState, projection, capacity, events } = input;
  const receipt = reconciliationReceipt(plan, projection, capacity);
  const priorAction = events
    .filter(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.action === "reconciliation_required",
    )
    .at(-1);
  if (existingState === "RECONCILIATION_REQUIRED") {
    const recorded = events.filter(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.action === "receipt_recorded" &&
        event.receiptId === `${plan.batchId}:RECONCILIATION_REQUIRED`,
    );
    for (const event of recorded) {
      if (event.kind !== "coordination" || !event.payload) {
        throw new Error(
          "saved reconciliation receipt is missing its durable payload",
        );
      }
      const { reason: _reason, ...saved } = event.payload;
      if (!isDeepStrictEqual(saved, receipt)) {
        throw new Error(
          "saved reconciliation receipt disagrees with durable coordination facts",
        );
      }
    }
    if (recorded.length) return receipt;
  }
  const reason =
    priorAction?.kind === "coordination" && priorAction.reason
      ? priorAction.reason
      : input.reason;
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  if (
    existingState !== "RECONCILIATION_REQUIRED" &&
    existingState !== "AWAITING_REVIEW" &&
    existingState !== "ALL_ACCEPTED" &&
    existingState !== "SETTLED_WITH_FAILURE"
  ) {
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      cwd,
      by,
      batchId: plan.batchId,
      entity: "batch",
      id: plan.batchId,
      state: "RECONCILIATION_REQUIRED",
      states: new Map([[plan.batchId, existingState]]),
      planHash: plan.planHash,
      payload: { recoveredAfterRestart: true },
    });
  }
  if (!priorAction)
    await appendAction({
      sessionId: plan.sessionId,
      projectKey,
      cwd,
      by,
      batchId: plan.batchId,
      entity: "batch",
      action: "reconciliation_required",
      reason,
    });
  await appendAction({
    sessionId: plan.sessionId,
    projectKey,
    cwd,
    by,
    batchId: plan.batchId,
    entity: "batch",
    action: "receipt_recorded",
    id: `${plan.batchId}:RECONCILIATION_REQUIRED`,
    payload: { ...receipt, reason },
  });
  return receipt;
}

export function assertObservedBatchPrefix(
  plan: TeamworkPlan,
  taskRoot: string,
  projection: Awaited<ReturnType<typeof readCoordinationState>>,
  events: TeamworkEvent[],
): Set<string> {
  const beforeClaim = new Set<string>();
  const attempts = projection.attempts.filter(
    (entry) => entry.batchId === plan.batchId,
  );
  // A valid JSONL prefix can still have lost the dispatch records.
  assertNoUnobservedAttempts(plan, taskRoot, attempts);
  for (const [index, assignment] of plan.assignments.entries()) {
    const members = attempts.filter(
      (entry) => entry.assignmentId === assignment.assignmentId,
    );
    const unsubmitted = members.filter(
      (attempt) =>
        attempt.state === "ASSIGNED" &&
        !events.some(
          (event) =>
            event.kind === "coordination" &&
            event.batchId === plan.batchId &&
            event.attemptId === attempt.attemptId &&
            (event.action === "command_issued" ||
              event.action === "process_started"),
        ),
    );
    for (const attempt of unsubmitted) {
      const directory = path.dirname(
        attemptArtifactPath(
          taskRoot,
          assignment.briefPath,
          attempt.attemptId,
          "claim.json",
        ),
      );
      if (fs.lstatSync(directory, { throwIfNoEntry: false }))
        throw new Error(
          `Attempt ${attempt.attemptId} has independent attempt evidence beyond its observed dispatch prefix; preserve its lease and restore the original history before reconciliation`,
        );
    }
    if (members.length && !unsubmitted.length) continue;
    const queueFile = safePath(
      taskRoot,
      path.join(path.dirname(assignment.briefPath), "queue.json"),
    );
    const stat = fs.lstatSync(queueFile);
    if (!stat.isFile())
      throw new Error(`Cannot verify original queue at ${queueFile}`);
    const queue = validateTeammateQueueFact(
      JSON.parse(fs.readFileSync(queueFile, "utf8")),
      {
        taskId: plan.taskId,
        batchId: plan.batchId,
        assignmentId: assignment.assignmentId,
      },
      plan.planHash,
      assignment.briefDigest,
      assignment.sourceDigest,
    );
    if (queue.queueIndex !== index || queue.briefPath !== assignment.briefPath)
      throw new Error(
        `Original queue does not match frozen assignment ${assignment.assignmentId}`,
      );
    for (const attempt of unsubmitted) beforeClaim.add(attempt.attemptId);
  }
  return beforeClaim;
}

function assertSingleTeamworkReportDelivery(input: {
  plan: TeamworkPlan;
  taskRoot: string;
  assignment: TeamworkPlan["assignments"][number];
  attemptId: string;
  teammateId: string;
  events: TeamworkEvent[];
  reportSha256?: string;
}): string {
  const { plan, assignment } = input;
  const facts = input.events.filter(
    (event): event is CoordinationTeamworkEvent =>
      event.kind === "coordination" &&
      event.entity === "attempt" &&
      event.batchId === plan.batchId &&
      event.attemptId === input.attemptId &&
      event.teammateId === input.teammateId,
  );
  const one = (
    action: CoordinationTeamworkEvent["action"],
  ): CoordinationTeamworkEvent => {
    const matches = facts.filter((event) => event.action === action);
    if (matches.length !== 1)
      throw new Error(`Report delivery requires one original ${action} fact`);
    return matches[0] as CoordinationTeamworkEvent;
  };
  const command = one("command_issued");
  const start = one("process_started");
  const exit = one("process_exited");
  const claimSha256 = command.payload?.claimSha256;
  const claimBytes = command.payload?.claimBytes;
  const intentSha256 = start.payload?.launchIntentSha256;
  const reportSha256 = exit.payload?.reportSha256;
  if (
    !(command.seq < start.seq && start.seq < exit.seq) ||
    start.planHash !== plan.planHash ||
    exit.planHash !== plan.planHash ||
    typeof start.payload?.pid !== "number" ||
    !Number.isSafeInteger(start.payload.pid) ||
    start.payload.pid <= 0 ||
    start.payload.pid !== exit.payload?.pid ||
    typeof claimSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(claimSha256) ||
    typeof claimBytes !== "number" ||
    !Number.isSafeInteger(claimBytes) ||
    claimBytes <= 0 ||
    start.payload.claimSha256 !== claimSha256 ||
    exit.payload.claimSha256 !== claimSha256 ||
    typeof intentSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(intentSha256) ||
    exit.payload.launchIntentSha256 !== intentSha256 ||
    typeof reportSha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(reportSha256) ||
    (input.reportSha256 !== undefined && input.reportSha256 !== reportSha256) ||
    typeof exit.payload.observedAt !== "number" ||
    !Number.isSafeInteger(exit.payload.observedAt) ||
    exit.payload.observedAt < 0 ||
    exit.payload.observedAt > batchDeadline(plan)
  )
    throw new Error(
      "Report lacks its matching launch and process-exit digest chain",
    );
  const intent = readTeammateLaunchIntent({
    taskRoot: input.taskRoot,
    briefPath: assignment.briefPath,
    identity: {
      taskId: plan.taskId,
      batchId: plan.batchId,
      assignmentId: assignment.assignmentId,
      attemptId: input.attemptId,
      teammateId: input.teammateId,
    },
    planHash: plan.planHash,
    sourceDigest: assignment.sourceDigest,
    briefDigest: assignment.briefDigest,
    claim: { sha256: claimSha256, bytes: claimBytes },
    sha256: intentSha256,
  });
  if (
    !intent.scope ||
    start.payload.processScope !== intent.scope.unit ||
    exit.payload.processScope !== intent.scope.unit ||
    start.payload.processScopeBoot !== intent.scope.boot ||
    exit.payload.processScopeBoot !== intent.scope.boot
  )
    throw new Error("Report exit does not match the independent launch scope");
  if (plan.schemaVersion === 4 && assignment.provider === "codex") {
    const sending = one("provider_turn_intent");
    const running = one("provider_turn_started");
    const completed = one("provider_turn_completed");
    const identity = running.payload;
    if (
      !identity ||
      !intent.providerGuardToken ||
      (intent.providerThreadId !== undefined &&
        intent.providerThreadId !== identity.threadId) ||
      !isDeepStrictEqual(
        intent.providerReuse,
        previousTeammateTurn(sending.payload),
      ) ||
      !(
        start.seq < sending.seq &&
        sending.seq < running.seq &&
        running.seq < completed.seq &&
        completed.seq < exit.seq
      ) ||
      !input.events.some(
        (event) =>
          event.kind === "session_bound" &&
          event.batchId === plan.batchId &&
          event.attemptId === input.attemptId &&
          event.worker === input.teammateId &&
          event.sessionId === identity.threadId &&
          start.seq < event.seq &&
          event.seq < sending.seq,
      ) ||
      [sending, running, completed].some(
        (event) =>
          event.planHash !== plan.planHash ||
          event.assignmentId !== assignment.assignmentId ||
          event.payload?.connectionId !== identity.connectionId ||
          event.payload?.threadId !== identity.threadId ||
          event.payload?.requestId !== identity.requestId ||
          event.payload?.inputSha256 !== identity.inputSha256 ||
          event.payload?.providerGuardToken !== intent.providerGuardToken ||
          [
            "configurationSha256",
            "executableIdentity",
            "previousAssignmentId",
            "previousAttemptId",
            "previousTeammateId",
            "previousTurnId",
          ].some((field) => event.payload?.[field] !== identity[field]),
      ) ||
      completed.payload?.turnId !== identity.turnId ||
      completed.payload?.status !== "completed"
    )
      throw new Error(
        "Report lacks its original provider request, native turn and completion chain",
      );
  }
  const submitted = facts.filter(
    (event) =>
      event.action === "state_transition" && event.state === "REPORT_SUBMITTED",
  );
  const submission = submitted[0];
  if (
    submitted.length &&
    (submitted.length !== 1 ||
      submission?.terminal !== true ||
      submission.payload?.reportSha256 !== reportSha256 ||
      !facts.some(
        (event) =>
          event.action === "terminal_observed" &&
          event.terminal === true &&
          exit.seq < event.seq &&
          event.seq < submission.seq,
      ))
  )
    throw new Error("Submitted report does not match its original exit digest");
  return reportSha256;
}

function previousTeammateTurn(
  payload: Record<string, unknown> | undefined,
): TeammateReuseReference | undefined {
  const fields = [
    "previousAssignmentId",
    "previousAttemptId",
    "previousTeammateId",
    "previousTurnId",
  ] as const;
  if (!fields.some((field) => payload?.[field] !== undefined)) return undefined;
  if (
    fields.some(
      (field) => typeof payload?.[field] !== "string" || !payload[field].trim(),
    ) ||
    typeof payload?.threadId !== "string"
  )
    throw new Error(
      "Provider reuse lacks its complete original predecessor identity",
    );
  return {
    assignmentId: payload.previousAssignmentId as string,
    attemptId: payload.previousAttemptId as string,
    teammateId: payload.previousTeammateId as string,
    turnId: payload.previousTurnId as string,
    threadId: payload.threadId,
  };
}

/** Validate the whole shared history from original reports, claims, turns and exits. */
export function assertTeamworkReuseChain(input: {
  plan: TeamworkPlan;
  taskRoot: string;
  assignment: TeamworkPlan["assignments"][number];
  reuse: TeammateReuseReference;
  events: TeamworkEvent[];
  beforeSeq?: number;
}): { configurationSha256: string; executableIdentity: string } {
  const { plan, events } = input;
  if (plan.schemaVersion !== 4 || plan.retryOf || plan.resumeOf)
    throw new Error("Cross-pack reuse requires this original schema-4 plan");
  const cwd = teamworkTaskProject(input.taskRoot);
  if (!cwd) throw new Error("Provider reuse has no exact owning project");
  let relocation: { from: string; to: string } | undefined;
  if (terminalTaskDirectory(input.taskRoot) && plan.taskLocation) {
    const task = readPlanFile(path.join(input.taskRoot, "task.json")) as {
      id?: unknown;
      status?: unknown;
    };
    const taskBase = fs.realpathSync(path.join(cwd, ".trellis", "tasks"));
    const original = path.relative(taskBase, plan.taskLocation);
    if (
      task.id !== plan.taskId ||
      (task.status !== "completed" && task.status !== "cancelled") ||
      path.basename(plan.taskLocation) !== path.basename(input.taskRoot) ||
      original === ".." ||
      original.startsWith(`..${path.sep}`) ||
      path.isAbsolute(original)
    )
      throw new Error(
        "Historical context relocation does not identify the original task",
      );
    relocation = { from: plan.taskLocation, to: input.taskRoot };
  }
  const seen = new Set<string>();
  let current: TeammateReuseReference | undefined = input.reuse;
  let before = input.beforeSeq ?? Infinity;
  let proof:
    | { configurationSha256: string; executableIdentity: string }
    | undefined;
  while (current) {
    const reference = current;
    if (
      seen.has(reference.attemptId) ||
      reference.assignmentId === input.assignment.assignmentId
    )
      throw new Error(
        "Provider reuse has a cyclic or same-assignment predecessor",
      );
    seen.add(reference.attemptId);
    const assignment = plan.assignments.find(
      (item) => item.assignmentId === reference.assignmentId,
    );
    if (!assignment || !compatibleTeammateReuse(assignment, input.assignment))
      throw new Error(
        "Provider reuse crosses a frozen sharing or execution boundary",
      );
    assertTeammateContextCurrent(assignment.execution.launch, cwd, relocation);
    const facts = events.filter(
      (event): event is CoordinationTeamworkEvent =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.attemptId === reference.attemptId,
    );
    const completed = facts.find(
      (event) => event.action === "provider_turn_completed",
    );
    const sending = facts.find(
      (event) => event.action === "provider_turn_intent",
    );
    const submitted = facts.find(
      (event) =>
        event.entity === "attempt" &&
        event.state === "REPORT_SUBMITTED" &&
        event.terminal === true,
    );
    const released = facts.find((event) => event.action === "lease_released");
    const configurationSha256 = completed?.payload?.configurationSha256;
    const executableIdentity = completed?.payload?.executableIdentity;
    if (
      !completed ||
      !sending ||
      !submitted ||
      !released ||
      submitted.retryCount !== 0 ||
      released.seq <= submitted.seq ||
      released.seq >= before ||
      submitted.seq >= before ||
      completed.payload?.threadId !== reference.threadId ||
      completed.payload?.turnId !== reference.turnId ||
      completed.teammateId !== reference.teammateId ||
      typeof configurationSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(configurationSha256) ||
      typeof executableIdentity !== "string" ||
      !executableIdentity
    )
      throw new Error(
        "Provider reuse lacks its settled original native turn and configuration proof",
      );
    const original = { configurationSha256, executableIdentity };
    if (proof && !isDeepStrictEqual(proof, original))
      throw new Error(
        "Provider reuse history changed its actual execution configuration",
      );
    proof ??= original;
    const reportSha256 = assertSingleTeamworkReportDelivery({
      plan,
      taskRoot: input.taskRoot,
      assignment,
      attemptId: reference.attemptId,
      teammateId: reference.teammateId,
      events,
    });
    const report = readTeammateReport({
      taskRoot: input.taskRoot,
      briefPath: assignment.briefPath,
      attemptId: reference.attemptId,
      identity: {
        taskId: plan.taskId,
        batchId: plan.batchId,
        assignmentId: assignment.assignmentId,
        teammateId: reference.teammateId,
        planHash: plan.planHash,
        phaseId: plan.phaseId,
        taskRouteRevision: plan.taskRouteRevision,
        inputRevision: plan.inputRevision,
      },
      sourceDigest: assignment.sourceDigest,
      reportSha256,
    });
    if (report.status !== "complete")
      throw new Error(
        "Only a normally delivered complete report permits thread reuse",
      );
    before = sending.seq;
    current = previousTeammateTurn(sending.payload);
    if (current && current.threadId !== reference.threadId)
      throw new Error("Provider reuse history changed its exact native thread");
  }
  if (!proof) throw new Error("Provider reuse has no original execution proof");
  return proof;
}

export function assertTeamworkReportDelivery(
  input: Parameters<typeof assertSingleTeamworkReportDelivery>[0],
): string {
  if (input.plan.schemaVersion === 4)
    assertTeamworkRecoverySharedHistory(
      input.plan,
      input.taskRoot,
      input.events,
    );
  const digest = assertSingleTeamworkReportDelivery(input);
  const sending = input.events.find(
    (event) =>
      event.kind === "coordination" &&
      event.batchId === input.plan.batchId &&
      event.attemptId === input.attemptId &&
      event.action === "provider_turn_intent",
  );
  if (sending?.kind === "coordination") {
    const reuse = previousTeammateTurn(sending.payload);
    if (reuse) {
      const original = assertTeamworkReuseChain({
        ...input,
        reuse,
        beforeSeq: sending.seq,
      });
      if (
        sending.payload?.configurationSha256 !== original.configurationSha256 ||
        sending.payload.executableIdentity !== original.executableIdentity
      )
        throw new Error(
          "Reused report does not match its original native execution configuration",
        );
    }
  }
  return digest;
}

async function recoverExistingBatch(input: {
  plan: TeamworkPlan;
  cwd: string;
  by: string;
  capacity: number;
  taskRoot?: string;
}): Promise<TeamworkReceipt | undefined> {
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: input.plan.sessionId,
    batchId: input.plan.batchId,
    planHash: input.plan.planHash,
    cwd: input.cwd,
  });
  const projection = await readCoordinationState({
    sessionId: input.plan.sessionId,
    batchId: input.plan.batchId,
    projectKey,
    cwd: input.cwd,
  });
  const existing = projection.batches.find(
    (batch) => batch.batchId === input.plan.batchId,
  );
  if (!existing) return undefined;
  if (existing.capacityRetired)
    throw new Error(
      "Historical capacity was retired; the original batch cannot resume",
    );
  if (existing.planHash !== input.plan.planHash) {
    throw new Error("batch id already exists with a different plan hash");
  }
  const events = await readTeamworkEvents({
    sessionId: input.plan.sessionId,
    projectKey,
    cwd: input.cwd,
  });
  const taskRoot = input.taskRoot ?? input.plan.taskLocation;
  if (taskRoot)
    assertObservedBatchPrefix(input.plan, taskRoot, projection, events);
  if (["RUNNING", "CANCEL_PENDING", "SETTLING"].includes(existing.state)) {
    const assignments = projection.assignments.filter(
      (entry) => entry.batchId === input.plan.batchId,
    );
    const status = assignments.some(
      (entry) => entry.state === "AWAITING_REVIEW",
    )
      ? "AWAITING_REVIEW"
      : assignments.every((entry) => entry.state === "ACCEPTED")
        ? "ALL_ACCEPTED"
        : "SETTLED_WITH_FAILURE";
    let settled = false;
    try {
      terminalReceiptFromProjection(input.plan, {
        ...projection,
        batches: projection.batches.map((entry) =>
          entry === existing ? { ...entry, state: status } : entry,
        ),
      });
      settled = true;
    } catch {
      // Incomplete work and protected leases still require explicit recovery.
    }
    if (settled) {
      const states = new Map<string, CoordinationState>([
        [input.plan.batchId, existing.state],
      ]);
      const steps: CoordinationState[] =
        existing.state === "SETTLING" ? [status] : ["SETTLING", status];
      for (const state of steps) {
        await appendTransition({
          sessionId: input.plan.sessionId,
          projectKey,
          cwd: input.cwd,
          by: input.by,
          batchId: input.plan.batchId,
          entity: "batch",
          id: input.plan.batchId,
          state,
          states,
        });
      }
      return recoverExistingBatch(input);
    }
  }
  if (
    existing.state === "AWAITING_REVIEW" ||
    existing.state === "ALL_ACCEPTED" ||
    existing.state === "SETTLED_WITH_FAILURE"
  ) {
    if (existing.state === "AWAITING_REVIEW") {
      const members = projection.assignments.filter(
        (item) => item.batchId === input.plan.batchId,
      );
      if (
        !members.some((item) => item.state === "AWAITING_REVIEW") &&
        members.some(
          (item) => item.state === "ACCEPTED" || item.state === "FINAL_FAILED",
        )
      ) {
        const next = members.every((item) => item.state === "ACCEPTED")
          ? "ALL_ACCEPTED"
          : "SETTLED_WITH_FAILURE";
        // Validate terminal facts before replaying the batch-only suffix.
        terminalReceiptFromProjection(input.plan, {
          ...projection,
          batches: projection.batches.map((item) =>
            item === existing ? { ...item, state: next } : item,
          ),
        });
        await appendTransition({
          sessionId: input.plan.sessionId,
          projectKey,
          by: input.by,
          batchId: input.plan.batchId,
          entity: "batch",
          id: input.plan.batchId,
          state: next,
          states: new Map([[input.plan.batchId, existing.state]]),
        });
        return recoverExistingBatch(input);
      }
    }
    let receipt: TeamworkReceipt;
    try {
      assertTerminalReceiptHistory(input.plan, events);
      receipt = terminalReceiptFromProjection(input.plan, projection);
    } catch (error) {
      return recordRecoveryReconciliation({
        ...input,
        events,
        existingState: existing.state,
        projection,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
    const receipts = events.filter(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === input.plan.batchId &&
        event.action === "receipt_recorded" &&
        event.payload?.status === receipt.status &&
        event.payload?.status !== "RECONCILIATION_REQUIRED",
    );
    const latest = receipts.at(-1);
    const current =
      latest?.kind === "coordination" &&
      isDeepStrictEqual(latest.payload, receipt);
    if (
      latest?.kind === "coordination" &&
      !current &&
      !receiptAtRecordedSequence(input.plan, latest, events)
    ) {
      return recordRecoveryReconciliation({
        ...input,
        events,
        existingState: existing.state,
        projection,
        reason:
          "saved terminal receipt disagrees with durable coordination facts",
      });
    }
    if (!current) {
      await appendAction({
        sessionId: input.plan.sessionId,
        projectKey,
        cwd: input.cwd,
        by: input.by,
        batchId: input.plan.batchId,
        entity: "batch",
        action: "receipt_recorded",
        id: latest
          ? `${input.plan.batchId}:review:${crypto.createHash("sha256").update(JSON.stringify(receipt)).digest("hex")}`
          : `${input.plan.batchId}:${receipt.status}`,
        payload: { ...receipt },
      });
    }
    await assertTeamworkReceiptDurable(input.plan, receipt, input.cwd);
    return receipt;
  }
  return recordRecoveryReconciliation({
    ...input,
    events,
    existingState: existing.state,
    projection,
    reason: "recovered nonterminal batch requires reconciliation",
  });
}

interface ActiveAssignment {
  slot: number;
  assignment: TeamworkPlan["assignments"][number];
  retryCount: number;
  continuations: number;
  leaseReleased?: boolean;
  launch?: AbortController;
  providerSessionId?: string;
  context: TeammateDispatchContext;
}

type SlotEvent =
  | { slot: number; result: AttemptWaitResult }
  | { slot: number; launched: undefined | { providerSessionId?: string } };

async function appendTransition(input: {
  sessionId: string;
  cwd?: string;
  projectKey?: string;
  by: string;
  batchId: string;
  entity: "batch" | "assignment" | "attempt" | "teammate";
  id: string;
  state: CoordinationState;
  states: Map<string, CoordinationState>;
  assignmentId?: string;
  attemptId?: string;
  teammateId?: string;
  slot?: number;
  retryCount?: number;
  transitionKey?: string;
  providerSessionId?: string;
  terminal?: boolean;
  planHash?: string;
  payload?: Record<string, unknown>;
}): Promise<void> {
  assertCoordinationTransition(
    input.entity,
    input.states.get(input.id),
    input.state,
  );
  await recordCoordinationEvent({
    sessionId: input.sessionId,
    projectKey: input.projectKey,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    by: input.by,
    batchId: input.batchId,
    entity: input.entity,
    action: "state_transition",
    state: input.state,
    ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.teammateId ? { teammateId: input.teammateId } : {}),
    ...(input.slot !== undefined ? { slot: input.slot } : {}),
    ...(input.retryCount !== undefined ? { retryCount: input.retryCount } : {}),
    ...(input.providerSessionId
      ? { providerSessionId: input.providerSessionId }
      : {}),
    ...(input.terminal !== undefined ? { terminal: input.terminal } : {}),
    ...(input.planHash ? { planHash: input.planHash } : {}),
    ...(input.payload ? { payload: input.payload } : {}),
    idempotencyKey: `${input.batchId}:${input.entity}:${input.id}:${input.state}:${input.transitionKey ?? "initial"}`,
  });
  input.states.set(input.id, input.state);
}

async function appendAction(input: {
  sessionId: string;
  cwd?: string;
  projectKey?: string;
  by: string;
  batchId: string;
  entity: "batch" | "assignment" | "attempt" | "teammate";
  action:
    | "claim_created"
    | "command_issued"
    | "receipt_recorded"
    | "lease_acquired"
    | "lease_released"
    | "reconciliation_required";
  id?: string;
  assignmentId?: string;
  attemptId?: string;
  teammateId?: string;
  leaseId?: string;
  protected?: boolean;
  reason?: string;
  payload?: Record<string, unknown>;
}): Promise<void> {
  await recordCoordinationEvent({
    sessionId: input.sessionId,
    projectKey: input.projectKey,
    ...(input.cwd ? { cwd: input.cwd } : {}),
    by: input.by,
    batchId: input.batchId,
    entity: input.entity,
    action: input.action,
    ...(input.id && input.action === "claim_created"
      ? { claimId: input.id }
      : {}),
    ...(input.id && input.action === "command_issued"
      ? { commandId: input.id }
      : {}),
    ...(input.id && input.action === "receipt_recorded"
      ? { receiptId: input.id }
      : {}),
    ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.teammateId ? { teammateId: input.teammateId } : {}),
    ...(input.leaseId ? { leaseId: input.leaseId } : {}),
    ...(input.protected !== undefined ? { protected: input.protected } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.payload ? { payload: input.payload } : {}),
    idempotencyKey: `${input.batchId}:${input.action}:${input.id ?? input.leaseId ?? input.attemptId ?? "event"}`,
  });
}

export function readPlanFile(planPath: string): unknown {
  const stat = fs.lstatSync(planPath);
  if (!stat.isFile() || stat.isSymbolicLink() || stat.size > 2 * 1024 * 1024)
    throw new Error("Teamwork plan must be a regular file under 2097152 bytes");
  const raw = fs.readFileSync(planPath, "utf8");
  return JSON.parse(raw) as unknown;
}

export function loadTeamworkPlan(
  planPath: string,
  taskRoot: string,
): TeamworkPlan {
  const plan = validateTeamworkPlan(
    readPlanFile(planPath),
    taskRoot,
    undefined,
    { allowExpired: true },
  );
  assertTeamworkPlanCurrent(plan, taskRoot);
  return plan;
}

export async function runTeamworkCoordinator(
  input: TeamworkCoordinatorInput,
): Promise<TeamworkReceipt> {
  const plan = validateTeamworkPlan(input.plan, input.taskRoot, undefined, {
    allowExpired: true,
  });
  assertTeamworkPlanCurrent(plan, input.taskRoot);
  const cwd =
    teamworkTaskProject(input.taskRoot) ?? input.cwd ?? input.taskRoot;
  await assertTeamworkPlanLineage(plan, input.taskRoot, cwd);
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  const frozenLaunches = new Map<
    string,
    {
      profile: ReturnType<typeof resolveTeammateProfile>;
      launch: TeammateLaunchSpec;
    }
  >();
  for (const assignment of plan.assignments) {
    assertTeammateAdapterContract(assignment.provider);
    assertTeammateHostCapability(
      assignment.provider,
      input.host,
      assignment.execution.profile.options,
    );
    frozenLaunches.set(assignment.assignmentId, assignment.execution);
  }
  const config =
    input.config ??
    resolveTeammateRuntimeConfig(cwd, process.env, plan.coordinationMode);
  const capacity = effectiveTeammateCapacity({
    requested: plan.requestedCapacity,
    assignmentCount: plan.assignments.length,
    config,
    verifiedHostCap: input.host.verifiedHostCap,
  });
  const by = input.by ?? "main";
  const existing = await readCoordinationState({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    projectKey,
    cwd,
  });
  const settled = existing.batches.find(
    (batch) => batch.batchId === plan.batchId,
  );
  if (!settled) {
    assertAdmissionBudget(plan);
    assertNoUnobservedAttempts(plan, input.taskRoot);
  }
  if (
    settled &&
    ["AWAITING_REVIEW", "ALL_ACCEPTED", "SETTLED_WITH_FAILURE"].includes(
      settled.state,
    )
  ) {
    let terminal = false;
    try {
      terminalReceiptFromProjection(plan, existing);
      terminal = true;
    } catch {
      // Inconsistent terminal facts still require the protected recovery path.
    }
    if (terminal) {
      const recovered = await recoverExistingBatch({
        plan,
        cwd,
        by,
        capacity,
        taskRoot: input.taskRoot,
      });
      if (recovered) return recovered;
    }
  }
  const batchStates = new Map<string, CoordinationState>();
  const assignmentStates = new Map<string, CoordinationState>();
  const attemptStates = new Map<string, CoordinationState>();
  const teammateStates = new Map<string, CoordinationState>();
  await input.guard.acquire({
    batchId: plan.batchId,
    planHash: plan.planHash,
    capacity,
  });
  let guardHeld = true;
  if (!settled) assertNoUnobservedAttempts(plan, input.taskRoot);
  // Failed recovery cannot prove that an older provider process exited.
  const recovered = await recoverExistingBatch({
    plan,
    cwd,
    by,
    capacity,
    taskRoot: input.taskRoot,
  });
  if (recovered) {
    if (recovered.status !== "RECONCILIATION_REQUIRED") {
      await releaseGuard(recovered.status === "AWAITING_REVIEW");
    }
    return recovered;
  }
  if (batchDeadline(plan) <= Date.now()) {
    await releaseGuard(false);
    throw new Error("deadline elapsed before batch dispatch");
  }
  try {
    for (const [queueIndex, assignment] of plan.assignments.entries()) {
      writeTeammateQueueFact({
        taskRoot: input.taskRoot,
        briefPath: assignment.briefPath,
        taskId: plan.taskId,
        batchId: plan.batchId,
        assignmentId: assignment.assignmentId,
        planHash: plan.planHash,
        briefDigest: assignment.briefDigest,
        sourceDigest: assignment.sourceDigest,
        queueIndex,
      });
    }
  } catch (error) {
    await releaseGuard(false);
    throw error;
  }
  await appendTransition({
    sessionId: plan.sessionId,
    projectKey,
    by,
    batchId: plan.batchId,
    entity: "batch",
    id: plan.batchId,
    state: "PREPARED",
    states: batchStates,
    planHash: plan.planHash,
    payload: {
      requestedCapacity: plan.requestedCapacity,
      effectiveCapacity: capacity,
      teammateMaxConcurrency: config.teammate.maxConcurrency,
      maxLiveTeammates: config.guard.maxLiveTeammates,
      nonBatchReserved: config.guard.nonBatchReserved,
      verifiedHostCap: input.host.verifiedHostCap,
      ...(config.sourceDigest ? { configDigest: config.sourceDigest } : {}),
      ...(plan.resumeOf
        ? {
            resumedBatch: plan.resumeOf.batchId,
            resumedAttempt: plan.resumeOf.attemptId,
          }
        : {}),
    },
  });
  await appendTransition({
    sessionId: plan.sessionId,
    projectKey,
    by,
    batchId: plan.batchId,
    entity: "batch",
    id: plan.batchId,
    state: "VALIDATING_PLAN",
    states: batchStates,
    planHash: plan.planHash,
  });
  for (const assignment of plan.assignments) {
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "assignment",
      id: assignment.assignmentId,
      state: "QUEUED",
      states: assignmentStates,
      assignmentId: assignment.assignmentId,
      retryCount: 0,
    });
    await appendAction({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "assignment",
      action: "claim_created",
      id: `${plan.batchId}:assignment:${assignment.assignmentId}`,
      assignmentId: assignment.assignmentId,
    });
  }
  await appendTransition({
    sessionId: plan.sessionId,
    projectKey,
    by,
    batchId: plan.batchId,
    entity: "batch",
    id: plan.batchId,
    state: "RUNNING",
    states: batchStates,
    planHash: plan.planHash,
  });

  const pending = [...plan.assignments];
  const active = new Map<number, ActiveAssignment>();
  const waits = new Map<number, Promise<SlotEvent>>();
  const unresolvedSlots = new Map<number, string>();
  const final = new Map<string, "AWAITING_REVIEW" | "FINAL_FAILED">();
  const retryCounts: Record<string, number> = {};
  const retryAt = new Map<string, number>();
  const automaticResumes = new Map<
    string,
    { attemptId: string; threadId: string }
  >();
  const idleThreads: TeammateReuseReference[] = [];
  let admissionClosed = false;
  let reservedCapacity = capacity;
  let retryBudgetCheckAt = 0;

  async function releaseIdleCapacity(): Promise<void> {
    const demand =
      active.size + pending.length - (input.guard.resize ? retryAt.size : 0);
    const required = Math.min(reservedCapacity, demand);
    if (required >= reservedCapacity) return;
    if (input.guard.resize) {
      if (await input.guard.resize(required)) reservedCapacity = required;
    } else if (input.guard.shrink) {
      await input.guard.shrink(required);
      reservedCapacity = required;
    }
  }

  async function reconcile(reason: string): Promise<TeamworkReceipt> {
    for (const work of active.values()) work.launch?.abort();
    await appendAction({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "batch",
      action: "reconciliation_required",
      reason,
    });
    if (batchStates.get(plan.batchId) !== "RECONCILIATION_REQUIRED") {
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        by,
        batchId: plan.batchId,
        entity: "batch",
        id: plan.batchId,
        state: "RECONCILIATION_REQUIRED",
        states: batchStates,
      });
    }
    const receipt = reconciliationReceipt(
      plan,
      await readCoordinationState({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        projectKey,
        cwd,
      }),
      capacity,
    );
    await appendAction({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "batch",
      action: "receipt_recorded",
      id: `${plan.batchId}:RECONCILIATION_REQUIRED`,
      payload: { ...receipt, reason },
    });
    return receipt;
  }

  async function failPending(reason: string): Promise<void> {
    admissionClosed = true;
    while (pending.length > 0) {
      const assignment = pending.shift();
      if (!assignment) continue;
      retryAt.delete(assignment.assignmentId);
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        by,
        batchId: plan.batchId,
        entity: "assignment",
        id: assignment.assignmentId,
        state: "FINAL_FAILED",
        states: assignmentStates,
        assignmentId: assignment.assignmentId,
        retryCount: retryCounts[assignment.assignmentId] ?? 0,
        payload: { reason, dispatched: false },
      });
      final.set(assignment.assignmentId, "FINAL_FAILED");
    }
  }

  async function dispatch(
    slot: number,
    assignment: TeamworkPlan["assignments"][number],
    retryCount: number,
  ): Promise<void> {
    const boundedId = (kind: string): string => {
      if (plan.resumeOf) return `${kind}.${plan.batchId}`;
      const candidate = `${assignment.assignmentId}.${kind}.${retryCount}`;
      return candidate.length <= 64
        ? candidate
        : crypto
            .createHash("sha256")
            .update(`${assignment.assignmentId}:${kind}:${retryCount}`)
            .digest("hex");
    };
    const attemptId = boundedId("attempt");
    const teammateId = boundedId("teammate");
    const frozen = frozenLaunches.get(assignment.assignmentId);
    if (!frozen)
      throw new Error(`missing frozen launch for '${assignment.assignmentId}'`);
    const { profile, launch } = frozen;
    const context: TeammateDispatchContext = {
      plan,
      assignment,
      attemptId,
      teammateId,
      retryCount,
      profile,
      launch,
    };
    const automatic = automaticResumes.get(assignment.assignmentId);
    if (automatic) {
      context.automaticResumeFrom = automatic.attemptId;
      context.automaticResumeThread = automatic.threadId;
    }
    if (
      plan.schemaVersion === 4 &&
      assignment.historyVisibility === "reuse_group" &&
      !plan.retryOf &&
      !plan.resumeOf &&
      retryCount === 0
    ) {
      const index = idleThreads.findIndex((reference) => {
        const previous = plan.assignments.find(
          (item) => item.assignmentId === reference.assignmentId,
        );
        return (
          previous !== undefined &&
          compatibleTeammateReuse(previous, assignment)
        );
      });
      if (index !== -1) {
        context.reuse = idleThreads.splice(index, 1)[0];
        try {
          assertTeamworkReuseChain({
            plan,
            taskRoot: input.taskRoot,
            assignment,
            reuse: context.reuse,
            events: await readTeamworkEvents({
              sessionId: plan.sessionId,
              projectKey,
              cwd,
            }),
          });
        } catch (error) {
          throw new TeamworkPolicyChangedError(
            `Shared history no longer permits dispatch: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
    }
    input.runtime.prepare?.(context);
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "assignment",
      id: assignment.assignmentId,
      state: "ASSIGNED",
      states: assignmentStates,
      assignmentId: assignment.assignmentId,
      attemptId,
      teammateId,
      slot,
      retryCount,
      transitionKey: `assignment:${retryCount}`,
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      id: attemptId,
      state: "ASSIGNED",
      states: attemptStates,
      assignmentId: assignment.assignmentId,
      attemptId,
      teammateId,
      retryCount,
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "teammate",
      id: teammateId,
      state: "ASSIGNED",
      states: teammateStates,
      attemptId,
      teammateId,
      payload: { provider: launch.provider },
    });
    context.claim = writeTeammateClaim({
      taskRoot: input.taskRoot,
      briefPath: assignment.briefPath,
      identity: {
        taskId: plan.taskId,
        batchId: plan.batchId,
        assignmentId: assignment.assignmentId,
        attemptId,
        teammateId,
      },
      planHash: plan.planHash,
      briefDigest: assignment.briefDigest,
      sourceDigest: assignment.sourceDigest,
      slot,
      launch,
    });
    await appendAction({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      action: "lease_acquired",
      attemptId,
      leaseId: `${plan.batchId}:${attemptId}`,
      protected: true,
      payload: { slot },
    });
    await appendAction({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      action: "command_issued",
      id: `${plan.batchId}:dispatch:${attemptId}`,
      assignmentId: assignment.assignmentId,
      attemptId,
      teammateId,
      payload: {
        claimSha256: context.claim.sha256,
        claimBytes: context.claim.bytes,
        ...(context.automaticResumeFrom
          ? { automaticResumeFrom: context.automaticResumeFrom }
          : {}),
      },
    });
    const launchAbort = new AbortController();
    const activeWork: ActiveAssignment = {
      slot,
      assignment,
      retryCount,
      continuations: 0,
      context,
      launch: launchAbort,
    };
    active.set(slot, activeWork);
    retryCounts[assignment.assignmentId] = retryCount;
    waits.set(
      slot,
      Promise.resolve()
        .then(async () => {
          await assertTeamworkPlanLineage(plan, input.taskRoot, cwd);
          return input.runtime.dispatch(
            context,
            input.signal
              ? AbortSignal.any([input.signal, launchAbort.signal])
              : launchAbort.signal,
            () => confirmLaunch(activeWork, undefined),
          );
        })
        .then((launched) =>
          launched && "result" in launched
            ? { slot, result: launched.result }
            : { slot, launched },
        )
        .catch((error: unknown) => ({
          slot,
          result: {
            kind: "reconciliation" as const,
            reason: error instanceof Error ? error.message : String(error),
          },
        })),
    );
  }

  async function confirmLaunch(
    activeWork: ActiveAssignment,
    launchReceipt: undefined | { providerSessionId?: string },
  ): Promise<void> {
    const { slot, assignment, context, retryCount } = activeWork;
    if (!activeWork.launch) return;
    const { attemptId, teammateId } = context;
    activeWork.launch = undefined;
    if (launchReceipt?.providerSessionId)
      activeWork.providerSessionId = context.providerSessionId =
        launchReceipt.providerSessionId;
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      id: attemptId,
      state: "RUNNING",
      states: attemptStates,
      assignmentId: assignment.assignmentId,
      attemptId,
      teammateId,
      retryCount,
      ...(context.providerSessionId
        ? { providerSessionId: context.providerSessionId }
        : {}),
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "teammate",
      id: teammateId,
      state: "RUNNING",
      states: teammateStates,
      attemptId,
      teammateId,
      ...(context.providerSessionId
        ? { providerSessionId: context.providerSessionId }
        : {}),
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "assignment",
      id: assignment.assignmentId,
      state: "EXECUTING",
      states: assignmentStates,
      assignmentId: assignment.assignmentId,
      attemptId,
      teammateId,
      slot,
      retryCount,
      transitionKey: `attempt:${attemptId}`,
      ...(context.providerSessionId
        ? { providerSessionId: context.providerSessionId }
        : {}),
    });
  }

  function waitForLaunchResult(
    slot: number,
    context: TeammateDispatchContext,
  ): void {
    waits.set(
      slot,
      Promise.resolve()
        .then(() => input.runtime.wait(context))
        .then((result) => ({ slot, result }))
        .catch((error: unknown) => ({
          slot,
          result: {
            kind: "reconciliation" as const,
            reason: error instanceof Error ? error.message : String(error),
          },
        })),
    );
  }

  async function release(activeWork: ActiveAssignment): Promise<void> {
    if (activeWork.leaseReleased) return;
    await appendAction({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      action: "lease_released",
      attemptId: activeWork.context.attemptId,
      leaseId: `${plan.batchId}:${activeWork.context.attemptId}`,
      protected: false,
    });
    activeWork.leaseReleased = true;
  }

  async function releaseGuard(retainTaskHold: boolean): Promise<void> {
    if (!guardHeld) return;
    await input.guard.release({
      batchId: plan.batchId,
      planHash: plan.planHash,
      capacity,
      retainTaskHold,
    });
    guardHeld = false;
  }

  async function resumeFromWait(current: ActiveAssignment): Promise<void> {
    if (
      assignmentStates.get(current.assignment.assignmentId) !==
      "WAITING_FOR_MAIN_COMMAND"
    )
      return;
    const transitionKey = `continuation:${current.continuations}`;
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      id: current.context.attemptId,
      state: "RUNNING",
      states: attemptStates,
      assignmentId: current.assignment.assignmentId,
      attemptId: current.context.attemptId,
      teammateId: current.context.teammateId,
      retryCount: current.retryCount,
      ...(current.providerSessionId
        ? { providerSessionId: current.providerSessionId }
        : {}),
      transitionKey,
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "teammate",
      id: current.context.teammateId,
      state: "RUNNING",
      states: teammateStates,
      attemptId: current.context.attemptId,
      teammateId: current.context.teammateId,
      ...(current.providerSessionId
        ? { providerSessionId: current.providerSessionId }
        : {}),
      transitionKey,
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "assignment",
      id: current.assignment.assignmentId,
      state: "EXECUTING",
      states: assignmentStates,
      assignmentId: current.assignment.assignmentId,
      attemptId: current.context.attemptId,
      teammateId: current.context.teammateId,
      retryCount: current.retryCount,
      ...(current.providerSessionId
        ? { providerSessionId: current.providerSessionId }
        : {}),
      transitionKey,
    });
  }

  async function cancelAndDrain(
    reason: string,
    terminal?: { current: ActiveAssignment; result: AttemptWaitResult },
  ): Promise<TeamworkReceipt> {
    await failPending(reason);
    if (batchStates.get(plan.batchId) === "RUNNING") {
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        by,
        batchId: plan.batchId,
        entity: "batch",
        id: plan.batchId,
        state: "CANCEL_PENDING",
        states: batchStates,
        payload: { reason },
      });
    }
    const cancel = input.runtime.cancel;
    for (const work of active.values()) work.launch?.abort();
    const outcomes = new Map(
      [...active.values()]
        .filter((current) => !unresolvedSlots.has(current.slot))
        .map((current) => [
          current.slot,
          Promise.resolve().then(async () => {
            try {
              if (terminal?.current === current)
                return { current, result: terminal.result };
              if (!cancel)
                throw new Error(`host cannot cancel active attempt: ${reason}`);
              return { current, result: await cancel(current.context) };
            } catch (error) {
              return { current, error };
            }
          }),
        ]),
    );
    let cancellationFailure: string | undefined;
    while (outcomes.size) {
      const outcome = await Promise.race(outcomes.values());
      const { current } = outcome;
      outcomes.delete(current.slot);
      if ("error" in outcome) {
        cancellationFailure ??=
          outcome.error instanceof Error
            ? outcome.error.message
            : String(outcome.error);
        continue;
      }
      const { result } = outcome;
      if (
        result.kind === "reconciliation" ||
        result.kind === "timeout" ||
        result.terminal !== true
      ) {
        cancellationFailure ??= `attempt cancellation is not terminal: ${reason}`;
        continue;
      }
      if (
        result.providerSessionId &&
        current.providerSessionId &&
        result.providerSessionId !== current.providerSessionId
      ) {
        cancellationFailure ??=
          "cancellation returned a different host session";
        continue;
      }
      if (result.providerSessionId) {
        current.providerSessionId = result.providerSessionId;
        current.context.providerSessionId = result.providerSessionId;
      }
      try {
        if (current.launch && result.kind === "report") {
          cancellationFailure ??= "a report arrived without a confirmed launch";
          continue;
        }
        await resumeFromWait(current);
        if (result.kind === "report") {
          await complete(current, result.observedAt);
        } else await fail(current, result.reason ?? "cancelled by coordinator");
      } catch (error) {
        cancellationFailure ??=
          error instanceof Error ? error.message : String(error);
        continue;
      }
      active.delete(current.slot);
      waits.delete(current.slot);
      await releaseIdleCapacity();
    }
    const unresolved =
      cancellationFailure ?? unresolvedSlots.values().next().value;
    if (unresolved) return reconcile(unresolved);
    return settle();
  }

  async function fail(
    activeWork: ActiveAssignment,
    reason: string,
    failure?: NonNullable<AdapterEvent["failure"]>,
    report?: "missing" | "invalid" | "unknown",
    termination?: "execution_budget_elapsed",
  ): Promise<void> {
    const { assignment, context, retryCount } = activeWork;
    let reportState = report ?? "unknown";
    if (report === undefined) {
      try {
        fs.lstatSync(
          attemptArtifactPath(
            input.taskRoot,
            assignment.briefPath,
            context.attemptId,
            "report.json",
          ),
        );
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          reportState = "missing";
      }
    }
    const failureFacts: Record<string, unknown> = {
      reason,
      reportState,
      ...(context.automaticResumeFrom
        ? { automaticResumeFrom: context.automaticResumeFrom }
        : {}),
      ...(failure ? { failureCategory: failure.category } : {}),
      ...(termination ? { termination } : {}),
    };
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      id: context.attemptId,
      state: "FAILED",
      states: attemptStates,
      assignmentId: assignment.assignmentId,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      retryCount,
      ...(activeWork.providerSessionId
        ? { providerSessionId: activeWork.providerSessionId }
        : {}),
      terminal: true,
      payload: failureFacts,
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "teammate",
      id: context.teammateId,
      state: "FAILED",
      states: teammateStates,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      ...(activeWork.providerSessionId
        ? { providerSessionId: activeWork.providerSessionId }
        : {}),
      terminal: true,
    });
    const delay =
      failure?.category === "unavailable" || failure?.category === "rate_limit"
        ? failure.retryAfterMs
        : undefined;
    const retryTime = Date.now() + Math.max(delay ?? 0, 1_000);
    if (
      assignment.autoResume === true &&
      !context.automaticResumeFrom &&
      !admissionClosed &&
      !input.signal?.aborted &&
      reportState === "missing" &&
      failure &&
      ["transport", "unavailable", "rate_limit"].includes(failure.category)
    ) {
      const events = await readTeamworkEvents({
        sessionId: plan.sessionId,
        projectKey,
        cwd,
      });
      const projection = await readCoordinationState({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        projectKey,
        cwd,
      });
      let recovery: ReturnType<typeof readAutomaticResumeAdmission> | undefined;
      try {
        recovery = readAutomaticResumeAdmission(
          plan,
          input.taskRoot,
          assignment.assignmentId,
          context.attemptId,
          projection,
          events,
        );
      } catch (error) {
        failureFacts.automaticResumeBlocked =
          error instanceof Error ? error.message : String(error);
      }
      if (recovery) {
        await release(activeWork);
        automaticResumes.set(assignment.assignmentId, {
          attemptId: context.attemptId,
          threadId: recovery.threadId,
        });
        retryAt.set(assignment.assignmentId, Date.now());
        pending.push(assignment);
        return;
      }
    }
    if (
      !context.automaticResumeFrom &&
      !failure?.nativeRetryExhausted &&
      !failureFacts.automaticResumeBlocked &&
      delay !== undefined &&
      Number.isFinite(delay) &&
      delay >= 0 &&
      !admissionClosed &&
      retryTime < batchDeadline(plan) &&
      retryCount < Math.min(1, assignment.maxRetries) &&
      reportState === "missing"
    ) {
      await release(activeWork);
      retryAt.set(assignment.assignmentId, retryTime);
      pending.push(assignment);
      return;
    }
    writeTeammateDisposition({
      taskRoot: input.taskRoot,
      briefPath: assignment.briefPath,
      identity: {
        taskId: plan.taskId,
        batchId: plan.batchId,
        assignmentId: assignment.assignmentId,
        attemptId: context.attemptId,
        teammateId: context.teammateId,
      },
      sourceDigest: assignment.sourceDigest,
      status: "final_failed",
      reason: failureFacts.automaticResumeBlocked
        ? `${reason}; automatic resume withheld: ${String(failureFacts.automaticResumeBlocked)}`
        : reason,
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      id: context.attemptId,
      state: "FINAL_FAILED",
      states: attemptStates,
      assignmentId: assignment.assignmentId,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      retryCount,
      payload: failureFacts,
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "assignment",
      id: assignment.assignmentId,
      state: "FINAL_FAILED",
      states: assignmentStates,
      assignmentId: assignment.assignmentId,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      retryCount,
      payload: failureFacts,
    });
    await release(activeWork);
    final.set(assignment.assignmentId, "FINAL_FAILED");
  }

  async function submit(activeWork: ActiveAssignment): Promise<void> {
    const { assignment, context, retryCount } = activeWork;
    try {
      assertTeamworkPlanCurrent(plan, input.taskRoot);
    } catch (error) {
      if (plan.schemaVersion >= 3) throw error;
      await fail(
        activeWork,
        `task phase changed before report acceptance: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "assignment",
      id: assignment.assignmentId,
      state: "AWAITING_REVIEW",
      states: assignmentStates,
      assignmentId: assignment.assignmentId,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      retryCount,
    });
    await release(activeWork);
    final.set(assignment.assignmentId, "AWAITING_REVIEW");
  }

  async function complete(
    activeWork: ActiveAssignment,
    observedAt?: number,
  ): Promise<void> {
    const { assignment, context, retryCount } = activeWork;
    await recordCoordinationEvent({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      action: "terminal_observed",
      assignmentId: assignment.assignmentId,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      ...(activeWork.providerSessionId
        ? { providerSessionId: activeWork.providerSessionId }
        : {}),
      terminal: true,
      ...(observedAt === undefined ? {} : { payload: { observedAt } }),
      idempotencyKey: `${plan.batchId}:terminal:${context.attemptId}`,
    });
    const reportSha256 =
      plan.schemaVersion >= 3
        ? assertTeamworkReportDelivery({
            plan,
            taskRoot: input.taskRoot,
            assignment,
            attemptId: context.attemptId,
            teammateId: context.teammateId,
            events: await readTeamworkEvents({
              sessionId: plan.sessionId,
              projectKey,
              cwd,
            }),
          })
        : undefined;
    let report: ReturnType<typeof readTeammateReport>;
    try {
      report = readTeammateReport({
        taskRoot: input.taskRoot,
        briefPath: assignment.briefPath,
        attemptId: context.attemptId,
        identity: {
          taskId: plan.taskId,
          batchId: plan.batchId,
          assignmentId: assignment.assignmentId,
          teammateId: context.teammateId,
          planHash: plan.planHash,
          phaseId: plan.phaseId,
          taskRouteRevision: plan.taskRouteRevision,
          inputRevision: plan.inputRevision,
        },
        sourceDigest: assignment.sourceDigest,
        reportSha256,
      });
    } catch (error) {
      if (plan.schemaVersion >= 3) {
        if (
          !(error instanceof TeammateReportReadError) ||
          !["incomplete", "invalid", "credential"].includes(error.kind) ||
          error.reportSha256 !== reportSha256
        )
          throw error;
        assertTeamworkPlanCurrent(plan, input.taskRoot);
        assertTeammateContextCurrent(context.launch, cwd);
      }
      await fail(
        activeWork,
        error instanceof Error ? error.message : String(error),
        undefined,
        error instanceof TeammateReportReadError && error.kind === "missing"
          ? "missing"
          : "invalid",
      );
      return;
    }
    if (context.launch.reportVersion === 2 && report.schemaVersion !== 2) {
      await fail(
        activeWork,
        "report schema_version must match the frozen result contract (2)",
        undefined,
        "invalid",
      );
      return;
    }
    try {
      assertTeamworkPlanCurrent(plan, input.taskRoot);
    } catch (error) {
      await fail(
        activeWork,
        `task phase changed before report acceptance: ${error instanceof Error ? error.message : String(error)}`,
      );
      return;
    }
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "teammate",
      id: context.teammateId,
      state: "REPORT_SUBMITTED",
      states: teammateStates,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      ...(activeWork.providerSessionId
        ? { providerSessionId: activeWork.providerSessionId }
        : {}),
      terminal: true,
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      id: context.attemptId,
      state: "REPORT_SUBMITTED",
      states: attemptStates,
      assignmentId: assignment.assignmentId,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      retryCount,
      ...(activeWork.providerSessionId
        ? { providerSessionId: activeWork.providerSessionId }
        : {}),
      terminal: true,
      payload: { reportSha256: report.artifact.sha256 },
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "assignment",
      id: assignment.assignmentId,
      state: "REPORT_PENDING",
      states: assignmentStates,
      assignmentId: assignment.assignmentId,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      retryCount,
    });
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "assignment",
      id: assignment.assignmentId,
      state: "VALIDATING",
      states: assignmentStates,
      assignmentId: assignment.assignmentId,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      retryCount,
    });

    await submit(activeWork);
    if (
      report.status === "complete" &&
      assignment.reuseGroup &&
      assignment.historyVisibility === "reuse_group" &&
      plan.schemaVersion === 4 &&
      assignment.provider === "codex" &&
      !plan.retryOf &&
      !plan.resumeOf &&
      retryCount === 0
    ) {
      const events = await readTeamworkEvents({
        sessionId: plan.sessionId,
        projectKey,
        cwd,
      });
      const completed = events.find(
        (event): event is CoordinationTeamworkEvent =>
          event.kind === "coordination" &&
          event.batchId === plan.batchId &&
          event.attemptId === context.attemptId &&
          event.action === "provider_turn_completed",
      );
      const threadId =
        completed?.kind === "coordination"
          ? completed.payload?.threadId
          : undefined;
      const turnId =
        completed?.kind === "coordination"
          ? completed.payload?.turnId
          : undefined;
      if (
        typeof threadId === "string" &&
        typeof turnId === "string" &&
        typeof completed?.payload?.configurationSha256 === "string" &&
        typeof completed.payload.executableIdentity === "string"
      )
        idleThreads.push({
          assignmentId: assignment.assignmentId,
          attemptId: context.attemptId,
          teammateId: context.teammateId,
          threadId,
          turnId,
        });
    }
  }

  async function settle(): Promise<TeamworkReceipt> {
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "batch",
      id: plan.batchId,
      state: "SETTLING",
      states: batchStates,
    });
    const pendingReview = plan.assignments.some(
      (assignment) => final.get(assignment.assignmentId) === "AWAITING_REVIEW",
    );
    const status = pendingReview ? "AWAITING_REVIEW" : "SETTLED_WITH_FAILURE";
    const settling = await readCoordinationState({
      sessionId: plan.sessionId,
      batchId: plan.batchId,
      projectKey,
      cwd,
    });
    try {
      terminalReceiptFromProjection(plan, {
        ...settling,
        batches: settling.batches.map((batch) =>
          batch.batchId === plan.batchId ? { ...batch, state: status } : batch,
        ),
      });
    } catch (error) {
      return reconcile(
        `Cannot prove the batch is ready to settle: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "batch",
      id: plan.batchId,
      state: status,
      states: batchStates,
    });
    const receipt = terminalReceiptFromProjection(
      plan,
      await readCoordinationState({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        projectKey,
        cwd,
      }),
    );
    await appendAction({
      sessionId: plan.sessionId,
      projectKey,
      by,
      batchId: plan.batchId,
      entity: "batch",
      action: "receipt_recorded",
      id: `${plan.batchId}:${status}`,
      payload: { ...receipt },
    });
    await assertTeamworkReceiptDurable(plan, receipt, cwd);
    await releaseGuard(pendingReview);
    return receipt;
  }

  async function fill(): Promise<void> {
    if (admissionClosed || input.signal?.aborted) return;
    while (active.size < capacity && pending.length > 0) {
      if (input.signal?.aborted) return;
      if (batchDeadline(plan) <= Date.now()) {
        await failPending("batch deadline elapsed before dispatch");
        return;
      }
      try {
        assertTeamworkPlanCurrent(plan, input.taskRoot);
      } catch (error) {
        await failPending(
          `task phase changed before dispatch: ${error instanceof Error ? error.message : String(error)}`,
        );
        return;
      }
      const index = pending.findIndex(
        (entry) => (retryAt.get(entry.assignmentId) ?? 0) <= Date.now(),
      );
      if (index === -1) return;
      const assignment = pending[index];
      const previousRetries = retryCounts[assignment.assignmentId] ?? 0;
      const retryCount =
        previousRetries + Number(retryAt.has(assignment.assignmentId));
      if (active.size >= reservedCapacity) {
        if (!retryAt.has(assignment.assignmentId) || !input.guard.resize)
          return;
        if (Date.now() < retryBudgetCheckAt) return;
        if (!(await input.guard.resize(reservedCapacity + 1))) {
          retryBudgetCheckAt = Date.now() + 1_000;
          return;
        }
        reservedCapacity += 1;
        retryBudgetCheckAt = 0;
      }
      let slot = 0;
      while (active.has(slot)) slot += 1;
      try {
        await dispatch(slot, assignment, retryCount);
        pending.splice(index, 1);
        retryAt.delete(assignment.assignmentId);
      } catch (error) {
        if (
          !assignmentStates.has(assignment.assignmentId) ||
          assignmentStates.get(assignment.assignmentId) === "QUEUED"
        ) {
          const reason = `launch preflight failed before dispatch: ${error instanceof Error ? error.message : String(error)}`;
          if (error instanceof TeamworkPolicyChangedError) {
            await failPending(reason);
            return;
          }
          pending.splice(index, 1);
          retryAt.delete(assignment.assignmentId);
          await appendTransition({
            sessionId: plan.sessionId,
            projectKey,
            by,
            batchId: plan.batchId,
            entity: "assignment",
            id: assignment.assignmentId,
            assignmentId: assignment.assignmentId,
            state: "FINAL_FAILED",
            states: assignmentStates,
            retryCount: previousRetries,
            payload: { reason, dispatched: false },
          });
          final.set(assignment.assignmentId, "FINAL_FAILED");
          await releaseIdleCapacity();
          continue;
        }
        throw error;
      }
    }
  }

  try {
    await fill();
  } catch (error) {
    return reconcile(error instanceof Error ? error.message : String(error));
  }
  while (waits.size > 0 || (!admissionClosed && pending.length > 0)) {
    if (input.signal?.aborted)
      return cancelAndDrain("batch coordinator interrupted");
    let next: SlotEvent | { wake: true };
    let timer: ReturnType<typeof setTimeout> | undefined;
    let wakeOnAbort: (() => void) | undefined;
    try {
      const retry =
        active.size < (input.guard.resize ? capacity : reservedCapacity) &&
        retryAt.size > 0
          ? Math.max(retryBudgetCheckAt, Math.min(...retryAt.values()))
          : Infinity;
      const remaining = Math.max(
        0,
        Math.min(batchDeadline(plan), retry) - Date.now(),
      );
      next = await Promise.race([
        ...waits.values(),
        new Promise<{ wake: true }>((resolve) => {
          wakeOnAbort = (): void => resolve({ wake: true });
          input.signal?.addEventListener("abort", wakeOnAbort, { once: true });
          if (Number.isFinite(remaining))
            timer = setTimeout(wakeOnAbort, Math.min(remaining, 2_147_483_647));
        }),
      ]);
    } catch (error) {
      return reconcile(error instanceof Error ? error.message : String(error));
    } finally {
      if (timer) clearTimeout(timer);
      if (wakeOnAbort) input.signal?.removeEventListener("abort", wakeOnAbort);
    }
    if (input.signal?.aborted)
      return cancelAndDrain("batch coordinator interrupted");
    if ("wake" in next) {
      if (Date.now() >= batchDeadline(plan))
        return cancelAndDrain("batch deadline elapsed");
      try {
        await fill();
      } catch (error) {
        return reconcile(
          error instanceof Error ? error.message : String(error),
        );
      }
      continue;
    }
    const current = active.get(next.slot);
    if (!current) continue;
    waits.delete(next.slot);
    if ("launched" in next) {
      if (Date.now() >= batchDeadline(plan))
        return cancelAndDrain("batch deadline elapsed");
      try {
        await confirmLaunch(current, next.launched);
        waitForLaunchResult(next.slot, current.context);
      } catch (error) {
        return reconcile(
          error instanceof Error ? error.message : String(error),
        );
      }
      continue;
    }
    if (
      (next.result.kind === "report" ||
        next.result.kind === "failed" ||
        next.result.kind === "cancelled") &&
      next.result.terminal !== true
    ) {
      return reconcile("host outcome lacks terminal confirmation");
    }
    if (next.result.providerSessionId) {
      if (
        current.providerSessionId &&
        current.providerSessionId !== next.result.providerSessionId
      ) {
        return reconcile("host session identity changed during one attempt");
      }
      current.providerSessionId = next.result.providerSessionId;
      current.context.providerSessionId = next.result.providerSessionId;
    }
    if (next.result.kind === "reconciliation") {
      unresolvedSlots.set(next.slot, next.result.reason);
      try {
        await failPending(
          "batch stopped admitting work after an unverified provider exit",
        );
        await releaseIdleCapacity();
      } catch (error) {
        return reconcile(
          error instanceof Error ? error.message : String(error),
        );
      }
      continue;
    }
    if (next.result.kind === "cancelled") {
      return cancelAndDrain(next.result.reason ?? "runtime cancellation", {
        current,
        result: next.result,
      });
    }
    try {
      await resumeFromWait(current);
    } catch (error) {
      return reconcile(error instanceof Error ? error.message : String(error));
    }
    let releaseSlot = true;
    if (next.result.kind === "timeout") {
      current.continuations += 1;
      if (Date.now() >= batchDeadline(plan))
        return cancelAndDrain("batch deadline elapsed");
      const transitionKey = `continuation:${current.continuations}`;
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        by,
        batchId: plan.batchId,
        entity: "attempt",
        id: current.context.attemptId,
        state: "TIMEOUT_YIELDED",
        states: attemptStates,
        assignmentId: current.assignment.assignmentId,
        attemptId: current.context.attemptId,
        teammateId: current.context.teammateId,
        retryCount: current.retryCount,
        ...(current.providerSessionId
          ? { providerSessionId: current.providerSessionId }
          : {}),
        transitionKey,
      });
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        by,
        batchId: plan.batchId,
        entity: "teammate",
        id: current.context.teammateId,
        state: "TIMEOUT_YIELDED",
        states: teammateStates,
        attemptId: current.context.attemptId,
        teammateId: current.context.teammateId,
        ...(current.providerSessionId
          ? { providerSessionId: current.providerSessionId }
          : {}),
        transitionKey,
      });
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        by,
        batchId: plan.batchId,
        entity: "assignment",
        id: current.assignment.assignmentId,
        state: "WAITING_FOR_MAIN_COMMAND",
        states: assignmentStates,
        assignmentId: current.assignment.assignmentId,
        attemptId: current.context.attemptId,
        teammateId: current.context.teammateId,
        retryCount: current.retryCount,
        ...(current.providerSessionId
          ? { providerSessionId: current.providerSessionId }
          : {}),
        transitionKey,
      });
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        by,
        batchId: plan.batchId,
        entity: "attempt",
        id: current.context.attemptId,
        state: "WAITING_FOR_MAIN_COMMAND",
        states: attemptStates,
        assignmentId: current.assignment.assignmentId,
        attemptId: current.context.attemptId,
        teammateId: current.context.teammateId,
        retryCount: current.retryCount,
        ...(current.providerSessionId
          ? { providerSessionId: current.providerSessionId }
          : {}),
        transitionKey,
      });
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        by,
        batchId: plan.batchId,
        entity: "teammate",
        id: current.context.teammateId,
        state: "WAITING_FOR_MAIN_COMMAND",
        states: teammateStates,
        attemptId: current.context.attemptId,
        teammateId: current.context.teammateId,
        ...(current.providerSessionId
          ? { providerSessionId: current.providerSessionId }
          : {}),
        transitionKey,
      });
      let continued: Promise<AttemptWaitResult>;
      try {
        continued = input.runtime.continue(current.context);
      } catch (error) {
        return reconcile(
          error instanceof Error ? error.message : String(error),
        );
      }
      waits.set(
        next.slot,
        Promise.resolve(continued)
          .then((result) => ({ slot: next.slot, result }))
          .catch((error: unknown) => ({
            slot: next.slot,
            result: {
              kind: "reconciliation" as const,
              reason: error instanceof Error ? error.message : String(error),
            },
          })),
      );
      releaseSlot = false;
    } else if (next.result.kind === "report") {
      try {
        await complete(current, next.result.observedAt);
      } catch (error) {
        return reconcile(
          error instanceof Error ? error.message : String(error),
        );
      }
    } else {
      try {
        await fail(
          current,
          next.result.reason,
          next.result.failure,
          undefined,
          next.result.termination,
        );
      } catch (error) {
        return reconcile(
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (releaseSlot) {
      active.delete(next.slot);
      waits.delete(next.slot);
      try {
        await releaseIdleCapacity();
        await fill();
      } catch (error) {
        return reconcile(
          error instanceof Error ? error.message : String(error),
        );
      }
    }
  }

  const unresolved = unresolvedSlots.values().next().value;
  return unresolved ? reconcile(unresolved) : settle();
}

export async function assertTeamworkReceiptDurable(
  plan: TeamworkPlan,
  receipt: TeamworkReceipt,
  cwd?: string,
): Promise<void> {
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  const events = await readTeamworkEvents({
    sessionId: plan.sessionId,
    projectKey,
    ...(cwd ? { cwd } : {}),
  });
  const state = reduceCoordinationState(
    events.filter(
      (event) =>
        event.kind === "coordination" && event.batchId === plan.batchId,
    ),
  );
  const expected = terminalReceiptFromProjection(plan, state);
  assertTerminalReceiptHistory(plan, events);
  if (!isDeepStrictEqual(receipt, expected))
    throw new Error(
      `batch '${plan.batchId}' receipt disagrees with durable facts`,
    );
  const receipts = events.filter(
    (event): event is CoordinationTeamworkEvent =>
      event.kind === "coordination" &&
      event.batchId === plan.batchId &&
      (receipt.status === "HISTORICAL_SETTLED"
        ? event.action === "historical_settled"
        : event.action === "receipt_recorded" &&
          event.payload?.status === receipt.status),
  );
  if (
    receipts.length === 0 ||
    !isDeepStrictEqual(
      receipt.status === "HISTORICAL_SETTLED"
        ? receipts.at(-1)?.payload?.receipt
        : receipts.at(-1)?.payload,
      expected,
    )
  )
    throw new Error(
      `batch '${plan.batchId}' has no matching durable receipt event`,
    );
}

/** Retire uncertain work only from associated terminal or process-birth evidence. */
async function reconcileProviderGuards(input: {
  plan: TeamworkPlan;
  taskRoot?: string;
  cwd: string;
  events: TeamworkEvent[];
  execute?: boolean;
}): Promise<void> {
  const { plan, events } = input;
  const starts = events.filter(
    (event): event is CoordinationTeamworkEvent =>
      event.kind === "coordination" &&
      event.batchId === plan.batchId &&
      event.action === "process_started" &&
      event.planHash === plan.planHash,
  );
  for (const start of starts) {
    const assignment = plan.assignments.find(
      (item) => item.assignmentId === start.assignmentId,
    );
    if (
      assignment?.provider !== "codex" ||
      !start.attemptId ||
      !start.teammateId
    )
      continue;
    const bindings = events.filter(
      (event) =>
        event.kind === "session_bound" &&
        event.batchId === plan.batchId &&
        event.worker === start.teammateId &&
        event.attemptId === start.attemptId,
    );
    let threadId =
      bindings[0]?.kind === "session_bound"
        ? bindings[0].sessionId
        : plan.resumeOf?.codexSessionId;
    if (bindings.length > 1)
      throw new Error("Provider guard has an ambiguous original native thread");
    let guard = threadId ? readProviderSessionGuard(threadId) : undefined;
    if (
      threadId &&
      (guard?.owner.kind !== "managed" ||
        guard.owner.sessionId !== plan.sessionId ||
        guard.owner.batchId !== plan.batchId ||
        guard.owner.attemptId !== start.attemptId)
    )
      continue;
    const command = events.find(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.attemptId === start.attemptId &&
        event.teammateId === start.teammateId &&
        event.action === "command_issued" &&
        event.commandId === `${plan.batchId}:dispatch:${start.attemptId}`,
    );
    const claimSha256 =
      command?.kind === "coordination"
        ? command.payload?.claimSha256
        : undefined;
    const claimBytes =
      command?.kind === "coordination"
        ? command.payload?.claimBytes
        : undefined;
    const intentSha256 = start.payload?.launchIntentSha256;
    if (
      !input.taskRoot ||
      typeof claimSha256 !== "string" ||
      typeof claimBytes !== "number" ||
      typeof intentSha256 !== "string"
    ) {
      if (!threadId) continue;
      throw new Error(
        "Provider guard lacks its original launch intent and claim proof",
      );
    }
    const intent = readTeammateLaunchIntent({
      taskRoot: input.taskRoot,
      briefPath: assignment.briefPath,
      identity: {
        taskId: plan.taskId,
        batchId: plan.batchId,
        assignmentId: assignment.assignmentId,
        attemptId: start.attemptId,
        teammateId: start.teammateId,
      },
      planHash: plan.planHash,
      sourceDigest: assignment.sourceDigest,
      briefDigest: assignment.briefDigest,
      claim: { sha256: claimSha256, bytes: claimBytes },
      sha256: intentSha256,
    });
    threadId ??= intent.providerThreadId;
    if (!threadId) continue;
    guard ??= readProviderSessionGuard(threadId);
    if (
      guard?.owner.kind !== "managed" ||
      guard.owner.sessionId !== plan.sessionId ||
      guard.owner.batchId !== plan.batchId ||
      guard.owner.attemptId !== start.attemptId
    )
      continue;
    if (intent.providerThreadId && intent.providerThreadId !== threadId)
      throw new Error(
        "Provider guard changed its original expected native thread",
      );
    if (!intent.providerGuardToken || guard.token !== intent.providerGuardToken)
      throw new Error(
        "Provider guard token does not match its original launch intent",
      );
    const exited =
      intent.scope &&
      events.some(
        (event) =>
          event.kind === "coordination" &&
          event.batchId === plan.batchId &&
          event.planHash === plan.planHash &&
          event.attemptId === start.attemptId &&
          event.teammateId === start.teammateId &&
          event.action === "process_exited" &&
          event.payload?.pid === start.payload?.pid &&
          event.payload?.processScope === intent.scope?.unit &&
          event.payload?.processScopeBoot === intent.scope?.boot,
      );
    const confirmed = events.some(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.entity === "attempt" &&
        event.attemptId === start.attemptId &&
        event.teammateId === start.teammateId &&
        event.action === "reconciliation_resolved" &&
        event.payload?.confirmedUnknownProcessExit === true &&
        event.payload.processStartSeq === start.seq,
    );
    if (!exited && !confirmed)
      throw new Error(
        "Provider guard requires the original confirmed process scope exit",
      );
    await retireProviderSessionGuard({
      threadId,
      token: intent.providerGuardToken,
      execute: input.execute,
      owner: {
        kind: "managed",
        project: fs.realpathSync(input.cwd),
        sessionId: plan.sessionId,
        workerId: start.teammateId,
        batchId: plan.batchId,
        attemptId: start.attemptId,
        planHash: plan.planHash,
        claimSha256,
      },
    });
  }
}

export async function reconcileTeamworkBatch(input: {
  plan: TeamworkPlan;
  cwd: string;
  taskRoot?: string;
  execute?: boolean;
  reason?: string;
  confirmUnknownProcessExit?: boolean;
  /** CLI verified the original reservation owner is absent under its lock. */
  coordinatorExited?: boolean;
  retainCapacity?: (unverified: number) => void;
}): Promise<
  | TeamworkReceipt
  | {
      status: "ready" | "blocked";
      blockers: string[];
      coordinatorRecoveryRequired?: true;
    }
> {
  const { plan, cwd } = input;
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  const projection = await readCoordinationState({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    projectKey,
    cwd,
  });
  const batch = projection.batches.find(
    (entry) => entry.batchId === plan.batchId,
  );
  if (batch?.planHash !== plan.planHash)
    throw new Error("Batch does not match the frozen plan");
  if (batch.capacityRetired)
    throw new Error(
      "Historical capacity was retired; the original batch cannot resume",
    );
  const events = await readTeamworkEvents({
    sessionId: plan.sessionId,
    projectKey,
    cwd,
  });
  const taskRoot = input.taskRoot ?? plan.taskLocation;
  let beforeClaim = new Set<string>();
  try {
    if (taskRoot)
      beforeClaim = assertObservedBatchPrefix(
        plan,
        taskRoot,
        projection,
        events,
      );
    else if (
      !["AWAITING_REVIEW", "ALL_ACCEPTED", "SETTLED_WITH_FAILURE"].includes(
        batch.state,
      )
    )
      throw new Error(
        "Reconciliation requires the original task artifacts; supply taskRoot for this legacy plan",
      );
  } catch (error) {
    if (input.execute) throw error;
    return {
      status: "blocked",
      blockers: [error instanceof Error ? error.message : String(error)],
    };
  }
  const resolving = events.some(
    (event) =>
      event.kind === "coordination" &&
      event.batchId === plan.batchId &&
      event.entity === "batch" &&
      event.action === "reconciliation_resolved",
  );
  if (
    ["AWAITING_REVIEW", "ALL_ACCEPTED", "SETTLED_WITH_FAILURE"].includes(
      batch.state,
    )
  ) {
    try {
      await reconcileProviderGuards({
        plan,
        cwd,
        taskRoot,
        events,
        execute: input.execute,
      });
    } catch (error) {
      if (input.execute) throw error;
      return {
        status: "blocked",
        blockers: [error instanceof Error ? error.message : String(error)],
      };
    }
    if (input.execute) {
      const recovered = await recoverExistingBatch({
        plan,
        cwd,
        by: "main",
        capacity: batch.effectiveCapacity ?? 1,
        taskRoot,
      });
      if (!recovered)
        throw new Error("Settled batch disappeared during reconciliation");
      return recovered;
    }
    const members = projection.assignments.filter(
      (item) => item.batchId === plan.batchId,
    );
    if (
      batch.state === "AWAITING_REVIEW" &&
      members.length &&
      !members.some((item) => item.state === "AWAITING_REVIEW")
    ) {
      const state = members.every((item) => item.state === "ACCEPTED")
        ? "ALL_ACCEPTED"
        : "SETTLED_WITH_FAILURE";
      terminalReceiptFromProjection(plan, {
        ...projection,
        batches: projection.batches.map((item) =>
          item === batch ? { ...item, state } : item,
        ),
      });
      return { status: "ready", blockers: [] };
    }
    return terminalReceiptFromProjection(plan, projection);
  }
  const needsRecovery =
    batch.state !== "RECONCILIATION_REQUIRED" &&
    !(resolving && batch.state === "SETTLING");
  if (needsRecovery && !input.coordinatorExited)
    throw new Error(
      "Recover the original batch into RECONCILIATION_REQUIRED first",
    );
  const attempts = projection.attempts.filter(
    (entry) => entry.batchId === plan.batchId,
  );
  const blockers = [...projection.invalidHistory];
  const unverifiedAttempts = new Set<string>();
  const independentlyExited = new Map<string, Record<string, unknown>>();
  const confirmations = new Map<
    string,
    {
      assignmentId?: string;
      teammateId?: string;
      processStartSeq: number | null;
    }
  >();
  const unsubmittedWithoutTeammate = new Set<string>();
  for (const attempt of attempts) {
    const facts = events.filter(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.attemptId === attempt.attemptId &&
        event.planHash === plan.planHash,
    );
    const notSubmitted = beforeClaim.has(attempt.attemptId);
    const hasTeammate = projection.teammates.some(
      (entry) =>
        entry.batchId === plan.batchId &&
        entry.teammateId === attempt.teammateId,
    );
    if (!hasTeammate) {
      if (
        notSubmitted &&
        attempt.teammateId &&
        plan.assignments.some(
          (assignment) => assignment.assignmentId === attempt.assignmentId,
        )
      )
        unsubmittedWithoutTeammate.add(attempt.attemptId);
      else {
        unverifiedAttempts.add(attempt.attemptId);
        blockers.push(
          `Attempt ${attempt.attemptId} lacks its confirmed teammate identity`,
        );
      }
    }
    if (notSubmitted) continue;
    const started = facts
      .filter(
        (event) =>
          event.kind === "coordination" && event.action === "process_started",
      )
      .pop();
    const pid =
      started?.kind === "coordination" ? started.payload?.pid : undefined;
    const birth =
      started?.kind === "coordination"
        ? started.payload?.processIdentity
        : undefined;
    const scope =
      started?.kind === "coordination"
        ? started.payload?.processScope
        : undefined;
    const boot =
      started?.kind === "coordination"
        ? started.payload?.processScopeBoot
        : undefined;
    if (
      attempt.terminal &&
      !started &&
      !facts.some(
        (event) =>
          event.kind === "coordination" && event.action === "process_exited",
      )
    )
      continue;
    if (
      typeof pid === "number" &&
      typeof scope === "string" &&
      typeof boot === "string" &&
      facts.some(
        (event) =>
          event.kind === "coordination" &&
          event.action === "process_exited" &&
          event.payload?.pid === pid &&
          event.payload.processScope === scope &&
          event.payload.processScopeBoot === boot,
      )
    )
      continue;
    let exited = false;
    let identityUnknown = true;
    const launcherKnown =
      typeof pid === "number" &&
      Number.isSafeInteger(pid) &&
      pid > 0 &&
      typeof birth === "string" &&
      birth.startsWith(`${pid}:`);
    const launcherAlive = launcherKnown && readProcessIdentity(pid) === birth;
    if (typeof scope === "string" && typeof boot === "string") {
      // A still-running systemd-run child may not have registered the scope yet.
      const launcherGone = launcherKnown && processBirthGone(pid, birth);
      const state = await providerScopeState(scope, boot);
      exited = state === "exited" && launcherGone;
      if (exited)
        independentlyExited.set(attempt.attemptId, {
          pid,
          processScope: scope,
          processScopeBoot: boot,
        });
      identityUnknown = state === "unknown" && !launcherAlive;
    } else if (launcherAlive) {
      identityUnknown = false;
    }
    const processStartSeq = started?.seq ?? null;
    const confirmed = facts.some(
      (event) =>
        event.kind === "coordination" &&
        event.entity === "attempt" &&
        event.action === "reconciliation_resolved" &&
        event.assignmentId === attempt.assignmentId &&
        event.teammateId === attempt.teammateId &&
        event.payload?.confirmedUnknownProcessExit === true &&
        event.payload.processStartSeq === processStartSeq &&
        typeof event.reason === "string" &&
        event.reason.trim().length > 0,
    );
    if (
      !exited &&
      identityUnknown &&
      (confirmed ||
        (input.execute &&
          input.confirmUnknownProcessExit &&
          input.reason?.trim()))
    ) {
      exited = true;
      if (!confirmed)
        confirmations.set(attempt.attemptId, {
          assignmentId: attempt.assignmentId,
          teammateId: attempt.teammateId,
          processStartSeq,
        });
    }
    if (!exited) {
      unverifiedAttempts.add(attempt.attemptId);
      blockers.push(
        `Attempt ${attempt.attemptId} lacks confirmed process exit; preserve its lease`,
      );
    }
  }
  if (!input.execute)
    return {
      status: blockers.length ? "blocked" : "ready",
      blockers,
      ...(needsRecovery ? { coordinatorRecoveryRequired: true as const } : {}),
    };
  if (!input.reason?.trim())
    throw new Error("Reconciliation requires an explicit disposition reason");
  if (blockers.length) {
    if (input.coordinatorExited && !projection.invalidHistory.length)
      input.retainCapacity?.(unverifiedAttempts.size);
    throw new Error(blockers.join("; "));
  }
  for (const [attemptId, confirmation] of confirmations)
    await recordCoordinationEvent({
      sessionId: plan.sessionId,
      projectKey,
      cwd,
      by: "main",
      batchId: plan.batchId,
      planHash: plan.planHash,
      entity: "attempt",
      action: "reconciliation_resolved",
      attemptId,
      assignmentId: confirmation.assignmentId,
      teammateId: confirmation.teammateId,
      reason: input.reason,
      payload: {
        confirmedUnknownProcessExit: true,
        processStartSeq: confirmation.processStartSeq,
      },
      idempotencyKey: `${plan.batchId}:confirmed-exit:${attemptId}`,
    });
  if (needsRecovery) {
    if (
      typeof batch.effectiveCapacity !== "number" ||
      !Number.isSafeInteger(batch.effectiveCapacity) ||
      batch.effectiveCapacity < 1
    )
      throw new Error("Recovered batch lacks its frozen effective capacity");
    await recoverExistingBatch({
      plan,
      cwd,
      by: "main",
      capacity: batch.effectiveCapacity,
      taskRoot,
    });
    return reconcileTeamworkBatch({ ...input, coordinatorExited: false });
  }
  const by = "main";
  const recoveredReports = new Set<string>();
  for (const attempt of attempts) {
    const observedExit = independentlyExited.get(attempt.attemptId);
    if (observedExit) {
      await recordCoordinationEvent({
        sessionId: plan.sessionId,
        projectKey,
        cwd,
        by,
        batchId: plan.batchId,
        entity: "attempt",
        action: "process_exited",
        attemptId: attempt.attemptId,
        assignmentId: attempt.assignmentId,
        teammateId: attempt.teammateId,
        planHash: plan.planHash,
        payload: observedExit,
        idempotencyKey: `${plan.batchId}:exit:${attempt.attemptId}`,
      });
    }
    let teammate = projection.teammates.find(
      (entry) =>
        entry.batchId === plan.batchId &&
        entry.teammateId === attempt.teammateId,
    );
    if (unsubmittedWithoutTeammate.has(attempt.attemptId)) {
      const assignment = plan.assignments.find(
        (item) => item.assignmentId === attempt.assignmentId,
      );
      const teammateId = attempt.teammateId;
      if (!assignment || !teammateId)
        throw new Error(`Missing frozen identity for ${attempt.attemptId}`);
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        cwd,
        by,
        batchId: plan.batchId,
        entity: "teammate",
        id: teammateId,
        teammateId,
        attemptId: attempt.attemptId,
        state: "ASSIGNED",
        states: new Map(),
        payload: { provider: assignment.execution.launch.provider },
      });
      teammate = (
        await readCoordinationState({
          sessionId: plan.sessionId,
          batchId: plan.batchId,
          projectKey,
          cwd,
        })
      ).teammates.find(
        (entry) =>
          entry.batchId === plan.batchId &&
          entry.teammateId === attempt.teammateId,
      );
      if (!teammate)
        throw new Error(
          `Could not restore the unsubmitted teammate for ${attempt.attemptId}`,
        );
    }
    const work = projection.assignments.find(
      (item) => item.attemptId === attempt.attemptId,
    );
    const planned = plan.assignments.find(
      (item) => item.assignmentId === work?.assignmentId,
    );
    const delivery = events.find(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.attemptId === attempt.attemptId &&
        event.teammateId === attempt.teammateId &&
        event.action === "process_exited" &&
        event.planHash === plan.planHash &&
        typeof event.payload?.reportSha256 === "string" &&
        typeof event.payload?.observedAt === "number" &&
        event.payload.observedAt <= batchDeadline(plan),
    );
    if (
      taskRoot &&
      delivery?.kind === "coordination" &&
      planned &&
      work &&
      teammate &&
      ["ASSIGNED", "EXECUTING", "REPORT_PENDING", "VALIDATING"].includes(
        work.state,
      ) &&
      ["ASSIGNED", "RUNNING", "REPORT_SUBMITTED"].includes(attempt.state) &&
      ["ASSIGNED", "RUNNING", "REPORT_SUBMITTED"].includes(teammate.state)
    ) {
      let report: ReturnType<typeof readTeammateReport> | undefined;
      try {
        assertTeamworkPlanCurrent(plan, taskRoot);
        if (plan.schemaVersion >= 3)
          assertTeamworkReportDelivery({
            plan,
            taskRoot,
            assignment: planned,
            attemptId: attempt.attemptId,
            teammateId: teammate.teammateId,
            events,
            reportSha256: delivery.payload?.reportSha256 as string,
          });
        report = readTeammateReport({
          taskRoot,
          briefPath: planned.briefPath,
          attemptId: attempt.attemptId,
          identity: {
            taskId: plan.taskId,
            batchId: plan.batchId,
            assignmentId: planned.assignmentId,
            teammateId: teammate.teammateId,
            planHash: plan.planHash,
            phaseId: plan.phaseId,
            taskRouteRevision: plan.taskRouteRevision,
            inputRevision: plan.inputRevision,
          },
          sourceDigest: planned.sourceDigest,
          reportSha256: delivery.payload?.reportSha256 as string,
        });
      } catch {
        // Stale or invalid data cannot establish recoverable report delivery.
      }
      if (
        report &&
        (planned.execution.launch.reportVersion !== 2 ||
          report.schemaVersion === 2)
      ) {
        const identity = {
          sessionId: plan.sessionId,
          projectKey,
          cwd,
          by,
          batchId: plan.batchId,
          assignmentId: planned.assignmentId,
          attemptId: attempt.attemptId,
          teammateId: teammate.teammateId,
          ...(teammate.providerSessionId
            ? { providerSessionId: teammate.providerSessionId }
            : {}),
          terminal: true,
        };
        const terminalKey = `${plan.batchId}:terminal:${attempt.attemptId}`;
        const originalTerminal = events.find(
          (event) => event.idempotencyKey === terminalKey,
        );
        if (originalTerminal) {
          if (
            originalTerminal.kind !== "coordination" ||
            originalTerminal.action !== "terminal_observed" ||
            originalTerminal.batchId !== plan.batchId ||
            originalTerminal.assignmentId !== planned.assignmentId ||
            originalTerminal.attemptId !== attempt.attemptId ||
            originalTerminal.teammateId !== teammate.teammateId ||
            originalTerminal.terminal !== true ||
            (originalTerminal.providerSessionId !== undefined &&
              originalTerminal.providerSessionId !==
                teammate.providerSessionId) ||
            (originalTerminal.payload?.observedAt !== undefined &&
              originalTerminal.payload.observedAt !==
                delivery.payload?.observedAt)
          )
            throw new Error(
              "Original terminal observation conflicts with its recovered delivery",
            );
        } else {
          await recordCoordinationEvent({
            ...identity,
            entity: "attempt",
            action: "terminal_observed",
            payload: { observedAt: delivery.payload?.observedAt },
            idempotencyKey: terminalKey,
          });
        }
        for (const [entity, id, state] of [
          ["teammate", teammate.teammateId, teammate.state],
          ["attempt", attempt.attemptId, attempt.state],
        ] as const) {
          if (state === "REPORT_SUBMITTED") continue;
          await appendTransition({
            ...identity,
            entity,
            id,
            state: "REPORT_SUBMITTED",
            states: new Map([[id, state]]),
            retryCount: attempt.retryCount,
            payload: { reportSha256: report.artifact.sha256 },
          });
        }
        recoveredReports.add(attempt.attemptId);
        continue;
      }
    }
    await recordCoordinationEvent({
      sessionId: plan.sessionId,
      projectKey,
      cwd,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      action: "terminal_observed",
      attemptId: attempt.attemptId,
      teammateId: attempt.teammateId,
      terminal: true,
      reason: input.reason,
      idempotencyKey: `${plan.batchId}:reconciled-terminal:${attempt.attemptId}`,
    });
    if (!["FINAL_FAILED", "REPORT_SUBMITTED"].includes(attempt.state))
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        cwd,
        by,
        batchId: plan.batchId,
        entity: "attempt",
        id: attempt.attemptId,
        attemptId: attempt.attemptId,
        assignmentId: attempt.assignmentId,
        teammateId: attempt.teammateId,
        retryCount: attempt.retryCount,
        state: "FINAL_FAILED",
        terminal: true,
        states: new Map([[attempt.attemptId, attempt.state]]),
        transitionKey: "reconcile",
        ...(observedExit ? { payload: { reconciledProcessExit: true } } : {}),
      });
    if (teammate && !["FAILED", "REPORT_SUBMITTED"].includes(teammate.state))
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        cwd,
        by,
        batchId: plan.batchId,
        entity: "teammate",
        id: teammate.teammateId,
        teammateId: teammate.teammateId,
        attemptId: attempt.attemptId,
        state: "FAILED",
        terminal: true,
        states: new Map([[teammate.teammateId, teammate.state]]),
        transitionKey: "reconcile",
      });
  }
  for (const planned of plan.assignments) {
    const assignment = projection.assignments.find(
      (entry) =>
        entry.batchId === plan.batchId &&
        entry.assignmentId === planned.assignmentId,
    );
    const states = new Map<string, CoordinationState>();
    if (assignment) states.set(assignment.assignmentId, assignment.state);
    const attempt = attempts.find(
      (entry) => entry.attemptId === assignment?.attemptId,
    );
    const teammate = projection.teammates.find(
      (entry) =>
        entry.batchId === plan.batchId &&
        entry.teammateId === attempt?.teammateId,
    );
    const submitted =
      (attempt !== undefined && recoveredReports.has(attempt.attemptId)) ||
      (attempt?.state === "REPORT_SUBMITTED" &&
        attempt.terminal === true &&
        teammate?.state === "REPORT_SUBMITTED" &&
        teammate.terminal === true);
    const steps: CoordinationState[] = !assignment
      ? ["QUEUED", "FINAL_FAILED"]
      : ["ACCEPTED", "AWAITING_REVIEW", "FINAL_FAILED"].includes(
            assignment.state,
          )
        ? []
        : submitted &&
            ["ASSIGNED", "EXECUTING", "REPORT_PENDING", "VALIDATING"].includes(
              assignment.state,
            )
          ? [
              ...(assignment.state === "ASSIGNED" ||
              assignment.state === "EXECUTING"
                ? ["REPORT_PENDING" as const]
                : []),
              ...(assignment.state !== "VALIDATING"
                ? ["VALIDATING" as const]
                : []),
              "AWAITING_REVIEW",
            ]
          : ["FINAL_FAILED"];
    for (const state of steps)
      await appendTransition({
        sessionId: plan.sessionId,
        projectKey,
        cwd,
        by,
        batchId: plan.batchId,
        entity: "assignment",
        id: planned.assignmentId,
        assignmentId: planned.assignmentId,
        attemptId: assignment?.attemptId,
        teammateId: assignment?.teammateId,
        retryCount: assignment?.retryCount ?? 0,
        state,
        states,
        transitionKey: "reconcile",
        payload: { reason: input.reason },
      });
  }
  await reconcileProviderGuards({
    plan,
    cwd,
    taskRoot,
    execute: true,
    events: await readTeamworkEvents({
      sessionId: plan.sessionId,
      projectKey,
      cwd,
    }),
  });
  for (const lease of projection.leases.filter(
    (entry) => entry.batchId === plan.batchId,
  ))
    await recordCoordinationEvent({
      sessionId: plan.sessionId,
      projectKey,
      cwd,
      by,
      batchId: plan.batchId,
      entity: "attempt",
      action: "lease_released",
      leaseId: lease.leaseId,
      protected: false,
      reason: input.reason,
      idempotencyKey: `${plan.batchId}:reconciled-release:${lease.leaseId}`,
    });
  const settledProjection = await readCoordinationState({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    projectKey,
    cwd,
  });
  const settledAssignments = settledProjection.assignments.filter(
    (entry) => entry.batchId === plan.batchId,
  );
  const accepted = settledAssignments.every(
    (entry) => entry.state === "ACCEPTED",
  );
  const pendingReview = settledAssignments.some(
    (entry) => entry.state === "AWAITING_REVIEW",
  );
  const states = new Map<string, CoordinationState>([
    [plan.batchId, batch.state],
  ]);
  await recordCoordinationEvent({
    sessionId: plan.sessionId,
    projectKey,
    cwd,
    by,
    batchId: plan.batchId,
    entity: "batch",
    action: "reconciliation_resolved",
    reason: input.reason,
    ...(input.confirmUnknownProcessExit
      ? { payload: { confirmedUnknownProcessExit: true } }
      : {}),
    idempotencyKey: `${plan.batchId}:reconciled:${crypto
      .createHash("sha256")
      .update(input.reason ?? "")
      .digest("hex")}`,
  });
  if (batch.state !== "SETTLING")
    await appendTransition({
      sessionId: plan.sessionId,
      projectKey,
      cwd,
      by,
      batchId: plan.batchId,
      entity: "batch",
      id: plan.batchId,
      state: "SETTLING",
      states,
      transitionKey: "reconcile",
    });
  await appendTransition({
    sessionId: plan.sessionId,
    projectKey,
    cwd,
    by,
    batchId: plan.batchId,
    entity: "batch",
    id: plan.batchId,
    state: pendingReview
      ? "AWAITING_REVIEW"
      : accepted
        ? "ALL_ACCEPTED"
        : "SETTLED_WITH_FAILURE",
    states,
    transitionKey: "reconcile",
  });
  const receipt = terminalReceiptFromProjection(
    plan,
    await readCoordinationState({
      sessionId: plan.sessionId,
      batchId: plan.batchId,
      projectKey,
      cwd,
    }),
  );
  await appendAction({
    sessionId: plan.sessionId,
    projectKey,
    cwd,
    by,
    batchId: plan.batchId,
    entity: "batch",
    action: "receipt_recorded",
    id: `${plan.batchId}:${receipt.status}`,
    payload: { ...receipt },
  });
  await assertTeamworkReceiptDurable(plan, receipt, cwd);
  return receipt;
}

/** Read settled facts without admitting work or consulting current resource policy. */
export async function readSettledTeamworkReceipt(
  plan: TeamworkPlan,
  cwd: string,
): Promise<TeamworkReceipt | undefined> {
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  const events = await readTeamworkEvents({
    sessionId: plan.sessionId,
    projectKey,
    cwd,
  });
  const state = reduceCoordinationState(
    events.filter(
      (event) =>
        event.kind === "coordination" && event.batchId === plan.batchId,
    ),
  );
  const batch = state.batches.find((entry) => entry.batchId === plan.batchId);
  if (
    !batch ||
    ![
      "AWAITING_REVIEW",
      "ALL_ACCEPTED",
      "SETTLED_WITH_FAILURE",
      "HISTORICAL_SETTLED",
    ].includes(batch.state)
  )
    return undefined;
  if (
    batch.state === "AWAITING_REVIEW" &&
    !state.assignments.some(
      (item) =>
        item.batchId === plan.batchId && item.state === "AWAITING_REVIEW",
    )
  )
    return undefined;
  const receipt = terminalReceiptFromProjection(plan, state);
  if (receipt.status === "HISTORICAL_SETTLED") {
    await assertTeamworkReceiptDurable(plan, receipt, cwd);
    return receipt;
  }
  assertTerminalReceiptHistory(plan, events);
  const latest = events
    .filter(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.action === "receipt_recorded" &&
        event.payload?.status === receipt.status,
    )
    .at(-1);
  if (latest?.kind !== "coordination") return undefined;
  if (isDeepStrictEqual(latest.payload, receipt)) return receipt;
  if (receiptAtRecordedSequence(plan, latest, events)) return undefined;
  throw new Error(
    `batch '${plan.batchId}' has a saved receipt inconsistent with its coordination facts`,
  );
}

/** Main-agent review starts only after the CLI has drained the entire batch. */
export async function reviewTeamworkReport(input: {
  plan: TeamworkPlan;
  taskRoot: string;
  cwd: string;
  assignmentId: string;
  reportSha256: string;
  decision: "accepted" | "final_failed";
  reason: string;
  by?: string;
}): Promise<TeamworkReceipt> {
  const { plan, taskRoot } = input;
  if (terminalTaskDirectory(taskRoot))
    throw new Error(
      "Use reconcile for historical settlement of a terminal task",
    );
  const cwd = teamworkTaskProject(taskRoot) ?? input.cwd;
  if (plan.taskLocation && fs.realpathSync(taskRoot) !== plan.taskLocation)
    throw new Error(
      "Teamwork review belongs to a different physical task directory",
    );
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  if (!input.reason.trim())
    throw new Error("Review requires an explicit reason");
  const assignment = plan.assignments.find(
    (item) => item.assignmentId === input.assignmentId,
  );
  if (!assignment)
    throw new Error("Review assignment is not in the frozen plan");
  return withLock(
    path.join(taskRoot, "teammates", `${plan.batchId}.review.lock`),
    async () => {
      if (
        teamworkOwnerGeneration(taskRoot, plan.taskId) !==
        (plan.ownerGeneration ?? 0)
      )
        throw new Error(
          "Teamwork review belongs to another native task owner generation",
        );
      const projection = await readCoordinationState({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        projectKey,
        cwd,
      });
      const batch = projection.batches.find(
        (item) => item.batchId === plan.batchId,
      );
      if (
        !batch ||
        !["AWAITING_REVIEW", "ALL_ACCEPTED", "SETTLED_WITH_FAILURE"].includes(
          batch.state,
        )
      )
        throw new Error(
          "Review requires the entire batch to be collected first",
        );
      terminalReceiptFromProjection(plan, projection);
      const work = projection.assignments.find(
        (item) =>
          item.batchId === plan.batchId &&
          item.assignmentId === assignment.assignmentId,
      );
      if (!work?.attemptId || !work.teammateId)
        throw new Error("Review has no matching report attempt");
      if (work.state !== "AWAITING_REVIEW") {
        const events = await readTeamworkEvents({
          sessionId: plan.sessionId,
          projectKey,
        });
        const reviewed = events
          .filter(
            (event) =>
              event.kind === "coordination" &&
              event.entity === "assignment" &&
              event.action === "state_transition" &&
              event.batchId === plan.batchId &&
              event.assignmentId === assignment.assignmentId &&
              event.attemptId === work.attemptId &&
              event.teammateId === work.teammateId &&
              event.state === work.state,
          )
          .at(-1);
        if (
          reviewed?.kind !== "coordination" ||
          reviewed.payload?.reportSha256 !== input.reportSha256
        )
          throw new Error(
            "Review digest does not match the original disposition",
          );
      }
      const report = readTeammateReport({
        taskRoot,
        briefPath: assignment.briefPath,
        attemptId: work.attemptId,
        identity: {
          taskId: plan.taskId,
          batchId: plan.batchId,
          assignmentId: assignment.assignmentId,
          teammateId: work.teammateId,
          planHash: plan.planHash,
          phaseId: plan.phaseId,
          taskRouteRevision: plan.taskRouteRevision,
          inputRevision: plan.inputRevision,
        },
        sourceDigest: assignment.sourceDigest,
        reportSha256: input.reportSha256,
      });
      const reportSha256 = report.artifact.sha256;
      if (plan.schemaVersion >= 3)
        assertTeamworkReportDelivery({
          plan,
          taskRoot,
          assignment,
          attemptId: work.attemptId,
          teammateId: work.teammateId,
          reportSha256,
          events: await readTeamworkEvents({
            sessionId: plan.sessionId,
            projectKey,
            cwd,
          }),
        });
      if (
        assignment.execution.launch.reportVersion === 2 &&
        report.schemaVersion !== 2
      )
        throw new Error("Report does not match the frozen result contract");
      const state = input.decision === "accepted" ? "ACCEPTED" : "FINAL_FAILED";
      if (work.state !== "AWAITING_REVIEW" && work.state !== state)
        throw new Error("Report already has a different final disposition");
      const by = input.by ?? "main";
      const dispositionPath = attemptArtifactPath(
        taskRoot,
        assignment.briefPath,
        work.attemptId,
        "disposition.json",
      );
      {
        if (
          input.decision === "accepted" &&
          !fs.lstatSync(dispositionPath, { throwIfNoEntry: false })
        )
          assertTeamworkPlanCurrent(plan, taskRoot);
        const events = await readTeamworkEvents({
          sessionId: plan.sessionId,
          projectKey,
        });
        const attemptEvents = events.filter(
          (event) =>
            event.kind === "coordination" &&
            event.entity === "attempt" &&
            event.batchId === plan.batchId &&
            event.assignmentId === assignment.assignmentId &&
            event.attemptId === work.attemptId &&
            event.teammateId === work.teammateId,
        );
        const observed = attemptEvents.find(
          (event) =>
            event.kind === "coordination" &&
            event.action === "terminal_observed" &&
            event.terminal === true,
        );
        const submitted = attemptEvents.find(
          (event) =>
            event.kind === "coordination" &&
            event.action === "state_transition" &&
            event.state === "REPORT_SUBMITTED" &&
            event.terminal === true,
        );
        if (
          !observed ||
          submitted?.kind !== "coordination" ||
          observed.seq >= submitted.seq ||
          submitted.payload?.reportSha256 !== reportSha256
        )
          throw new Error(
            "Review lacks matching durable report delivery evidence",
          );
        const time =
          observed.kind === "coordination" &&
          typeof observed.payload?.observedAt === "number"
            ? observed.payload.observedAt
            : Date.parse(observed.ts);
        if (!(time <= batchDeadline(plan)))
          throw new Error(
            "The report has no confirmed delivery within the execution deadline",
          );
      }
      if (
        teamworkOwnerGeneration(taskRoot, plan.taskId) !==
        (plan.ownerGeneration ?? 0)
      )
        throw new Error("Native task ownership changed during Teamwork review");
      if (
        input.decision === "accepted" &&
        !fs.lstatSync(dispositionPath, { throwIfNoEntry: false })
      ) {
        assertTeamworkPlanCurrent(plan, taskRoot);
        assertTeammateContextCurrent(assignment.execution.launch, cwd);
      }
      writeTeammateDisposition({
        taskRoot,
        publish: (staged, target) =>
          publishTeamworkReview(taskRoot, plan, staged, target),
        briefPath: assignment.briefPath,
        identity: {
          taskId: plan.taskId,
          batchId: plan.batchId,
          assignmentId: assignment.assignmentId,
          attemptId: work.attemptId,
          teammateId: work.teammateId,
        },
        sourceDigest: assignment.sourceDigest,
        status: input.decision,
        reason: input.reason,
        review: {
          plan_hash: plan.planHash,
          phase_id: plan.phaseId,
          task_route_revision: plan.taskRouteRevision,
          input_revision: plan.inputRevision,
          report_sha256: reportSha256,
          acceptance: assignment.acceptance,
          by,
        },
      });
      if (work.state === "AWAITING_REVIEW")
        await appendTransition({
          sessionId: plan.sessionId,
          projectKey,
          cwd,
          by,
          batchId: plan.batchId,
          entity: "assignment",
          id: assignment.assignmentId,
          assignmentId: assignment.assignmentId,
          attemptId: work.attemptId,
          teammateId: work.teammateId,
          retryCount: work.retryCount,
          state,
          states: new Map([[assignment.assignmentId, work.state]]),
          payload: {
            reason: input.reason,
            reportSha256,
            planHash: plan.planHash,
            acceptance: assignment.acceptance,
          },
        });
      let updated = await readCoordinationState({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        projectKey,
        cwd,
      });
      const remaining = updated.assignments.filter(
        (item) => item.batchId === plan.batchId,
      );
      if (
        batch.state === "AWAITING_REVIEW" &&
        !remaining.some((item) => item.state === "AWAITING_REVIEW")
      ) {
        await appendTransition({
          sessionId: plan.sessionId,
          projectKey,
          cwd,
          by,
          batchId: plan.batchId,
          entity: "batch",
          id: plan.batchId,
          state: remaining.every((item) => item.state === "ACCEPTED")
            ? "ALL_ACCEPTED"
            : "SETTLED_WITH_FAILURE",
          states: new Map([[plan.batchId, batch.state]]),
        });
        updated = await readCoordinationState({
          sessionId: plan.sessionId,
          batchId: plan.batchId,
          projectKey,
          cwd,
        });
      }
      const receipt = terminalReceiptFromProjection(plan, updated);
      await appendAction({
        sessionId: plan.sessionId,
        projectKey,
        cwd,
        by,
        batchId: plan.batchId,
        entity: "batch",
        action: "receipt_recorded",
        id: `${plan.batchId}:review:${crypto.createHash("sha256").update(JSON.stringify(receipt)).digest("hex")}`,
        payload: { ...receipt },
      });
      await assertTeamworkReceiptDurable(plan, receipt, cwd);
      if (isCleanupEligibleState(receipt.status))
        releaseTaskRelocation(taskRoot, plan);
      return receipt;
    },
  );
}
