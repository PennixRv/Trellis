import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  readCoordinationState,
  readTeamworkEvents,
  resolveTeamworkBatchSession,
  type CoordinationProjection,
  type TeamworkEvent,
} from "@pennixrv/trellis-core/teamwork";

import {
  DEFAULT_EXECUTION_BUDGET_SECONDS,
  safePath,
  readTeammateReport,
  TeammateReportReadError,
  validateTeamworkPlan,
  type TeamworkPlan,
} from "./artifact.js";
import { findBatchReservation } from "./batch-reservation.js";
import {
  assertTeamworkPlanCurrent,
  readPlanFile,
  readSettledTeamworkReceipt,
} from "./coordinator.js";
import { hasForegroundWait } from "./foreground-wait.js";
import { projectDir } from "./store/paths.js";
import { assertTeammateContextCurrent } from "./teammate-launch.js";

/** A settled execution is not permission to overlap its retained cleanup. */
export async function assertTeamworkParentReleased(
  parent: TeamworkPlan,
  cwd: string,
): Promise<void> {
  const ref = await resolveTeamworkBatchSession({
    sessionId: parent.sessionId,
    batchId: parent.batchId,
    planHash: parent.planHash,
    cwd,
  });
  if (
    findBatchReservation(
      projectDir(ref.project),
      parent.sessionId,
      parent.batchId,
    )
  )
    throw new Error(
      "Original batch still holds a reservation; reconcile it before recovery",
    );
  if (hasForegroundWait(cwd, parent))
    throw new Error(
      "Original batch still has a foreground wait; reconcile it before recovery",
    );
}

function readParentPlan(plan: TeamworkPlan, taskRoot: string): TeamworkPlan {
  const lineage = plan.retryOf ?? plan.resumeOf;
  if (!lineage) throw new Error("Derived plan has no original lineage");
  const parse = (file: string): TeamworkPlan => {
    const parent = validateTeamworkPlan(
      readPlanFile(file),
      taskRoot,
      undefined,
      {
        allowExpired: true,
      },
    );
    if (
      parent.batchId !== lineage.batchId ||
      parent.planHash !== lineage.planHash
    )
      throw new Error("Derived plan does not inherit its original frozen plan");
    return parent;
  };
  if (lineage.planPath) return parse(safePath(taskRoot, lineage.planPath));

  // Historical plans froze an identity but no locator; resolve only that exact identity.
  let count = 0;
  let bytes = 0;
  let found: TeamworkPlan | undefined;
  const walk = (directory: string, depth: number): void => {
    if (depth > 16)
      throw new Error("Original plan lookup exceeds the task depth limit");
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (++count > 10000)
        throw new Error("Original plan lookup exceeds the task file limit");
      const file = safePath(taskRoot, path.join(directory, entry.name));
      if (entry.isDirectory()) {
        if (entry.name !== "attempts") walk(file, depth + 1);
      } else if (entry.isFile() && entry.name.endsWith(".json")) {
        const size = fs.lstatSync(file).size;
        if (size > 2 * 1024 * 1024) continue;
        bytes += size;
        if (bytes > 128 * 1024 * 1024)
          throw new Error("Original plan lookup exceeds the task byte limit");
        let candidate: Record<string, unknown>;
        try {
          candidate = readPlanFile(file) as Record<string, unknown>;
        } catch (error) {
          if (error instanceof SyntaxError) continue;
          throw error;
        }
        if (
          candidate &&
          typeof candidate === "object" &&
          Object.hasOwn(candidate, "assignments") &&
          candidate?.batch_id === lineage.batchId &&
          candidate.plan_hash === lineage.planHash
        )
          found = parse(file);
      }
    }
  };
  walk(taskRoot, 0);
  if (!found)
    throw new Error("Cannot resolve the original frozen plan for inheritance");
  return found;
}

function assertInheritance(child: TeamworkPlan, parent: TeamworkPlan): void {
  const shared = (plan: TeamworkPlan): Partial<TeamworkPlan> => {
    const {
      schemaVersion: _schema,
      batchId: _batch,
      planHash: _hash,
      coordinationMode: _mode,
      taskLocation: _location,
      retryOf: _retry,
      resumeOf: _resume,
      deadline: _deadline,
      requestedCapacity: _capacity,
      assignments: _assignments,
      ...fields
    } = plan;
    return fields;
  };
  const resumed = child.resumeOf !== undefined;
  if (
    !isDeepStrictEqual(shared(child), shared(parent)) ||
    child.coordinationMode !== "general" ||
    child.schemaVersion !==
      (resumed ? Math.max(3, parent.schemaVersion) : parent.schemaVersion) ||
    (!resumed && parent.resumeOf) ||
    child.requestedCapacity !==
      (resumed
        ? 1
        : Math.min(
            parent.requestedCapacity ?? child.assignments.length,
            child.assignments.length,
          ))
  )
    throw new Error(
      "Derived plan does not inherit the original task and coordination contract",
    );
  for (const assignment of child.assignments) {
    const original = parent.assignments.find(
      (entry) => entry.assignmentId === assignment.assignmentId,
    );
    if (!original)
      throw new Error(
        "Derived assignment is not inherited from its original plan",
      );
    const {
      briefPath: _path,
      briefDigest: _digest,
      executionBudgetSeconds: _budget,
      maxRetries: _retries,
      evaluationGroup: _group,
      ...fields
    } = original;
    const expected = {
      ...fields,
      briefPath: assignment.briefPath,
      briefDigest: assignment.briefDigest,
      maxRetries: resumed ? 0 : original.maxRetries,
      ...(parent.schemaVersion === 4 && original.evaluationGroup
        ? { evaluationGroup: original.evaluationGroup }
        : {}),
      ...(child.schemaVersion >= 3
        ? {
            executionBudgetSeconds: Math.max(
              original.executionBudgetSeconds ?? 0,
              DEFAULT_EXECUTION_BUDGET_SECONDS,
            ),
          }
        : {}),
    };
    if (!isDeepStrictEqual(assignment, expected))
      throw new Error(
        `Derived assignment '${assignment.assignmentId}' does not inherit its original input, execution, budget and independence`,
      );
  }
}

/** Both publication and dispatch consume the same original process/thread proof. */
export function verifiedTeamworkResumeThread(
  plan: TeamworkPlan,
  taskRoot: string,
  assignmentId: string,
  attemptId: string,
  state: CoordinationProjection,
  events: readonly TeamworkEvent[],
): string {
  const assignment = plan.assignments.find(
    (entry) => entry.assignmentId === assignmentId,
  );
  const work = state.assignments.find(
    (entry) => entry.assignmentId === assignmentId,
  );
  const attempt = state.attempts.find(
    (entry) =>
      entry.attemptId === attemptId && entry.assignmentId === assignmentId,
  );
  if (
    assignment?.provider !== "codex" ||
    work?.attemptId !== attemptId ||
    attempt?.state !== "FINAL_FAILED" ||
    !attempt.terminal ||
    !attempt.teammateId
  )
    throw new Error(
      "Original attempt is not the assignment's confirmed terminal failure",
    );
  const stopped = events.find(
    (event) =>
      event.kind === "coordination" &&
      event.entity === "batch" &&
      event.batchId === plan.batchId &&
      event.state === "CANCEL_PENDING",
  );
  if (
    stopped?.kind === "coordination" &&
    stopped.payload?.reason !== "batch deadline elapsed"
  )
    throw new Error("An explicitly stopped batch cannot be resumed");
  const facts = events.filter(
    (event) =>
      event.kind === "coordination" &&
      event.batchId === plan.batchId &&
      event.attemptId === attemptId &&
      event.teammateId === attempt.teammateId,
  );
  const started = facts.find(
    (event) =>
      event.kind === "coordination" && event.action === "process_started",
  );
  const exited = facts.find(
    (event) =>
      started?.kind === "coordination" &&
      event.kind === "coordination" &&
      event.action === "process_exited" &&
      event.seq > started.seq &&
      event.planHash === plan.planHash &&
      started.planHash === plan.planHash &&
      typeof started.payload?.processScope === "string" &&
      typeof started.payload?.processScopeBoot === "string" &&
      typeof started.payload?.pid === "number" &&
      event.payload?.pid === started.payload.pid &&
      event.payload.processScope === started.payload.processScope &&
      event.payload.processScopeBoot === started.payload.processScopeBoot,
  );
  const bindings = events.filter(
    (event) =>
      event.kind === "session_bound" &&
      event.batchId === plan.batchId &&
      event.worker === attempt.teammateId &&
      (event.attemptId === undefined || event.attemptId === attemptId),
  );
  const binding = bindings[0];
  const failure = facts.find(
    (event) =>
      event.kind === "coordination" &&
      event.action === "state_transition" &&
      event.state === "FAILED",
  );
  const independentlyReconciled = facts.some(
    (event) =>
      event.kind === "coordination" &&
      event.action === "state_transition" &&
      event.state === "FINAL_FAILED" &&
      event.payload?.reconciledProcessExit === true,
  );
  const reason =
    failure?.kind === "coordination" ? failure.payload?.reason : undefined;
  const category =
    failure?.kind === "coordination"
      ? failure.payload?.failureCategory
      : undefined;
  if (
    !exited ||
    !started ||
    bindings.length !== 1 ||
    binding?.kind !== "session_bound" ||
    binding.seq <= started.seq ||
    binding.seq >= exited.seq ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(binding.sessionId) ||
    (attempt.providerSessionId !== undefined &&
      attempt.providerSessionId !== binding.sessionId)
  )
    throw new Error(
      "Original process exit or exact Codex thread is not verified",
    );
  if (
    category === "policy" ||
    category === "permission" ||
    (!independentlyReconciled &&
      (typeof reason !== "string" ||
        (!/^(member execution budget elapsed|batch deadline elapsed|provider stream ended|provider input failed|provider failure:|Codex .+ connection closed)/.test(
          reason,
        ) &&
          !(
            stopped?.kind === "coordination" &&
            stopped.payload?.reason === "batch deadline elapsed" &&
            reason === "provider cancelled by coordinator"
          ))))
  )
    throw new Error(
      "Original attempt is not a verified resumable interruption or timeout",
    );
  try {
    readTeammateReport({
      taskRoot,
      briefPath: assignment.briefPath,
      attemptId,
      identity: {
        taskId: plan.taskId,
        batchId: plan.batchId,
        assignmentId,
        teammateId: attempt.teammateId,
        planHash: plan.planHash,
        phaseId: plan.phaseId,
        taskRouteRevision: plan.taskRouteRevision,
        inputRevision: plan.inputRevision,
      },
      sourceDigest: assignment.sourceDigest,
    });
    throw new Error(
      "Original attempt has a usable report; recover the report instead",
    );
  } catch (error) {
    if (!(error instanceof TeammateReportReadError) || error.kind !== "missing")
      throw error;
  }
  return binding.sessionId;
}

/** Recheck lineage at admission and before each actual dispatch, not only publication. */
export async function assertTeamworkPlanLineage(
  plan: TeamworkPlan,
  taskRoot: string,
  cwd: string,
): Promise<void> {
  const seen = new Set<string>([plan.planHash]);
  let child = plan;
  while (child.retryOf || child.resumeOf) {
    if (child.taskLocation !== fs.realpathSync(taskRoot))
      throw new Error(
        "Derived plan does not inherit its physical task directory",
      );
    const parent = readParentPlan(child, taskRoot);
    if (seen.has(parent.planHash))
      throw new Error("Derived plan lineage contains a cycle");
    seen.add(parent.planHash);
    assertInheritance(child, parent);
    assertTeamworkPlanCurrent(parent, taskRoot);
    await assertTeamworkParentReleased(parent, cwd);
    const receipt = await readSettledTeamworkReceipt(parent, cwd);
    if (
      receipt?.status !== "SETTLED_WITH_FAILURE" ||
      child.assignments.some(
        (entry) =>
          receipt.assignments.find(
            (work) => work.assignmentId === entry.assignmentId,
          )?.status !== "FINAL_FAILED",
      )
    )
      throw new Error(
        "Derived plan requires its original durable failed disposition",
      );
    const ref = await resolveTeamworkBatchSession({
      sessionId: parent.sessionId,
      batchId: parent.batchId,
      planHash: parent.planHash,
      cwd,
    });
    const reader = {
      sessionId: parent.sessionId,
      projectKey: ref.project,
      cwd,
    };
    const events = await readTeamworkEvents(reader);
    if (
      events.some(
        (event) =>
          event.kind === "coordination" &&
          event.batchId === parent.batchId &&
          event.entity === "assignment" &&
          event.state === "FINAL_FAILED" &&
          child.assignments.some(
            (entry) => entry.assignmentId === event.assignmentId,
          ) &&
          event.payload?.failureCategory === "policy",
      )
    )
      throw new Error(
        "Provider policy refusal cannot be inherited by recovery",
      );
    if (child.resumeOf) {
      const origin = child.resumeOf;
      const state = await readCoordinationState({
        ...reader,
        batchId: parent.batchId,
      });
      if (
        verifiedTeamworkResumeThread(
          parent,
          taskRoot,
          origin.assignmentId,
          origin.attemptId,
          state,
          events,
        ) !== origin.codexSessionId
      )
        throw new Error(
          "Managed resume does not inherit its verified Codex thread",
        );
    }
    for (const assignment of child.assignments)
      assertTeammateContextCurrent(assignment.execution.launch, cwd);
    child = parent;
  }
}
