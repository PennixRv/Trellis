import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  readCoordinationState,
  reduceCoordinationState,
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
  readTeammateLaunchIntent,
  validateTeamworkPlan,
  type TeamworkPlan,
} from "./artifact.js";
import { findBatchReservation } from "./batch-reservation.js";
import {
  assertTeamworkPlanCurrent,
  readPlanFile,
  readSettledTeamworkReceipt,
  assertTeamworkReuseChain,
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

function resumeLaunchIntent(
  plan: TeamworkPlan,
  taskRoot: string,
  assignmentId: string,
  attemptId: string,
  events: readonly TeamworkEvent[],
): ReturnType<typeof readTeammateLaunchIntent> {
  const assignment = plan.assignments.find(
    (item) => item.assignmentId === assignmentId,
  );
  const facts = events.filter(
    (event) =>
      event.kind === "coordination" &&
      event.batchId === plan.batchId &&
      event.attemptId === attemptId,
  );
  const command = facts.find(
    (event) =>
      event.kind === "coordination" && event.action === "command_issued",
  );
  const start = facts.find(
    (event) =>
      event.kind === "coordination" && event.action === "process_started",
  );
  if (
    !assignment ||
    command?.kind !== "coordination" ||
    start?.kind !== "coordination" ||
    !start.teammateId ||
    typeof command.payload?.claimSha256 !== "string" ||
    typeof command.payload.claimBytes !== "number" ||
    typeof start.payload?.launchIntentSha256 !== "string"
  )
    throw new Error(
      "Managed resume has no original launch intent and claim proof",
    );
  const intent = readTeammateLaunchIntent({
    taskRoot,
    briefPath: assignment.briefPath,
    identity: {
      taskId: plan.taskId,
      batchId: plan.batchId,
      assignmentId,
      attemptId,
      teammateId: start.teammateId,
    },
    planHash: plan.planHash,
    sourceDigest: assignment.sourceDigest,
    briefDigest: assignment.briefDigest,
    claim: {
      sha256: command.payload.claimSha256,
      bytes: command.payload.claimBytes,
    },
    sha256: start.payload.launchIntentSha256,
  });
  if (intent.providerReuse) {
    const proof = assertTeamworkReuseChain({
      plan,
      taskRoot,
      assignment,
      reuse: intent.providerReuse,
      events: [...events],
      beforeSeq: start.seq,
    });
    const original = intent.providerReuse;
    for (const event of facts) {
      if (
        event.kind !== "coordination" ||
        ![
          "provider_turn_intent",
          "provider_turn_started",
          "provider_turn_completed",
        ].includes(event.action)
      )
        continue;
      const payload = event.payload;
      if (
        payload?.previousAssignmentId !== original.assignmentId ||
        payload.previousAttemptId !== original.attemptId ||
        payload.previousTeammateId !== original.teammateId ||
        payload.previousTurnId !== original.turnId ||
        payload.threadId !== original.threadId ||
        payload.configurationSha256 !== proof.configurationSha256 ||
        payload.executableIdentity !== proof.executableIdentity
      )
        throw new Error(
          "Managed recovery changed its original shared-history execution binding",
        );
    }
  }
  return intent;
}

/** Read-only ancestry verification also applies to a recovered report's review. */
export function assertTeamworkRecoverySharedHistory(
  plan: TeamworkPlan,
  taskRoot: string,
  events: readonly TeamworkEvent[],
): void {
  const automatic = events.filter(
    (event) =>
      event.kind === "coordination" &&
      event.batchId === plan.batchId &&
      event.action === "command_issued" &&
      typeof event.payload?.automaticResumeFrom === "string" &&
      events.some(
        (exit) =>
          exit.kind === "coordination" &&
          exit.batchId === plan.batchId &&
          exit.attemptId === event.attemptId &&
          exit.action === "process_exited",
      ),
  );
  if (automatic.length) {
    const state = reduceCoordinationState(
      events.filter(
        (event) =>
          event.kind === "coordination" && event.batchId === plan.batchId,
      ),
    );
    for (const command of automatic) {
      if (
        command.kind !== "coordination" ||
        !command.assignmentId ||
        !command.attemptId
      )
        throw new Error("Automatic resume command lost its assignment binding");
      const proof = readAutomaticResumeAdmission(
        plan,
        taskRoot,
        command.assignmentId,
        command.payload?.automaticResumeFrom as string,
        state,
        events,
        command.attemptId,
      );
      const intent = resumeLaunchIntent(
        plan,
        taskRoot,
        command.assignmentId,
        command.attemptId,
        events,
      );
      if (intent.providerThreadId !== proof.threadId)
        throw new Error("Automatic resume changed its original native thread");
      for (const event of events) {
        if (
          event.kind === "coordination" &&
          event.batchId === plan.batchId &&
          event.attemptId === command.attemptId &&
          [
            "provider_turn_intent",
            "provider_turn_started",
            "provider_turn_completed",
          ].includes(event.action) &&
          (event.payload?.threadId !== proof.threadId ||
            event.payload.configurationSha256 !== proof.configurationSha256 ||
            event.payload.executableIdentity !== proof.executableIdentity)
        )
          throw new Error(
            "Automatic resume changed its original execution configuration",
          );
      }
    }
  }
  const seen = new Set<string>();
  let child = plan;
  while (child.retryOf || child.resumeOf) {
    if (seen.has(child.planHash))
      throw new Error("Cyclic managed recovery lineage");
    seen.add(child.planHash);
    const parent = readParentPlan(child, taskRoot);
    if (child.resumeOf && parent.schemaVersion === 4)
      resumeLaunchIntent(
        parent,
        taskRoot,
        child.resumeOf.assignmentId,
        child.resumeOf.attemptId,
        events,
      );
    child = parent;
  }
}

export async function readTeamworkResumeAdmission(
  plan: TeamworkPlan,
  taskRoot: string,
  cwd: string,
): Promise<{
  turnId?: string;
  interrupted?: true;
  configurationSha256?: string;
  executableIdentity?: string;
}> {
  const origin = plan.resumeOf;
  if (!origin || plan.schemaVersion !== 4)
    throw new Error(
      "Native resume admission requires the original schema-4 recovery",
    );
  const parent = readParentPlan(plan, taskRoot);
  const ref = await resolveTeamworkBatchSession({
    sessionId: parent.sessionId,
    batchId: parent.batchId,
    planHash: parent.planHash,
    cwd,
  });
  const events = await readTeamworkEvents({
    sessionId: parent.sessionId,
    projectKey: ref.project,
    cwd,
  });
  assertTeamworkRecoverySharedHistory(plan, taskRoot, events);
  const admission = readAttemptResumeAdmission(
    parent,
    taskRoot,
    origin.assignmentId,
    origin.attemptId,
    origin.codexSessionId,
    events,
  );
  return !admission.turnId && parent.resumeOf
    ? readTeamworkResumeAdmission(parent, taskRoot, cwd)
    : admission;
}

function readAttemptResumeAdmission(
  parent: TeamworkPlan,
  taskRoot: string,
  assignmentId: string,
  attemptId: string,
  threadId: string,
  events: readonly TeamworkEvent[],
): {
  turnId?: string;
  interrupted?: true;
  configurationSha256?: string;
  executableIdentity?: string;
} {
  const intent = resumeLaunchIntent(
    parent,
    taskRoot,
    assignmentId,
    attemptId,
    events,
  );
  if (
    intent.providerThreadId !== undefined &&
    intent.providerThreadId !== threadId
  )
    throw new Error(
      "Managed resume changed its original expected native thread",
    );
  const facts = events.filter(
    (event) =>
      event.kind === "coordination" &&
      event.batchId === parent.batchId &&
      event.attemptId === attemptId,
  );
  const sending = facts.find(
    (event) =>
      event.kind === "coordination" && event.action === "provider_turn_intent",
  );
  const running = facts.find(
    (event) =>
      event.kind === "coordination" && event.action === "provider_turn_started",
  );
  if (sending && !running)
    throw new Error(
      "Original input has an unknown native turn; retain it for reconciliation",
    );
  if (running?.kind === "coordination") {
    if (
      running.payload?.threadId !== threadId ||
      typeof running.payload.turnId !== "string" ||
      typeof running.payload.configurationSha256 !== "string" ||
      typeof running.payload.executableIdentity !== "string"
    )
      throw new Error(
        "Original resume lacks its exact native turn and execution configuration",
      );
    return {
      turnId: running.payload.turnId,
      interrupted: true,
      configurationSha256: running.payload.configurationSha256,
      executableIdentity: running.payload.executableIdentity,
    };
  }
  if (intent.providerReuse) {
    const assignment = parent.assignments.find(
      (item) => item.assignmentId === assignmentId,
    );
    if (!assignment) throw new Error("Original resume assignment disappeared");
    return {
      turnId: intent.providerReuse.turnId,
      ...assertTeamworkReuseChain({
        plan: parent,
        taskRoot,
        assignment,
        reuse: intent.providerReuse,
        events: [...events],
      }),
    };
  }
  return {};
}

export function readAutomaticResumeAdmission(
  plan: TeamworkPlan,
  taskRoot: string,
  assignmentId: string,
  attemptId: string,
  state: CoordinationProjection,
  events: readonly TeamworkEvent[],
  currentAttemptId?: string,
): ReturnType<typeof readAttemptResumeAdmission> & {
  threadId: string;
  remainingMs: number;
} {
  const assignment = plan.assignments.find(
    (item) => item.assignmentId === assignmentId,
  );
  if (plan.schemaVersion !== 4 || assignment?.autoResume !== true)
    throw new Error("Automatic resume has no frozen assignment authorization");
  const commands = events.filter(
    (event) =>
      event.kind === "coordination" &&
      event.batchId === plan.batchId &&
      event.assignmentId === assignmentId &&
      event.action === "command_issued" &&
      event.payload?.automaticResumeFrom !== undefined,
  );
  if (
    commands.length > 1 ||
    (currentAttemptId === undefined
      ? commands.length !== 0
      : commands.length !== 1 ||
        commands[0].kind !== "coordination" ||
        commands[0].attemptId !== currentAttemptId ||
        commands[0].payload?.automaticResumeFrom !== attemptId)
  )
    throw new Error(
      "Automatic resume allowance is exhausted or its predecessor changed",
    );
  const threadId = verifiedTeamworkResumeThread(
    plan,
    taskRoot,
    assignmentId,
    attemptId,
    state,
    events,
    true,
  );
  const exit = events.find(
    (event) =>
      event.kind === "coordination" &&
      event.batchId === plan.batchId &&
      event.attemptId === attemptId &&
      event.action === "process_exited",
  );
  const used =
    exit?.kind === "coordination" ? exit.payload?.consumedMs : undefined;
  if (
    typeof used !== "number" ||
    !Number.isFinite(used) ||
    used < 0 ||
    assignment.executionBudgetSeconds === undefined ||
    used >= assignment.executionBudgetSeconds * 1000
  )
    throw new Error("Original execution has no proven remaining budget");
  const admission = readAttemptResumeAdmission(
    plan,
    taskRoot,
    assignmentId,
    attemptId,
    threadId,
    events,
  );
  if (
    !admission.turnId ||
    !admission.configurationSha256 ||
    !admission.executableIdentity
  )
    throw new Error(
      "Automatic resume requires the original native turn and effective configuration",
    );
  return {
    ...admission,
    threadId,
    remainingMs: assignment.executionBudgetSeconds * 1000 - used,
  };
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
  automatic = false,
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
    (!automatic && work?.attemptId !== attemptId) ||
    (attempt?.state !== "FINAL_FAILED" &&
      !(automatic && attempt?.state === "FAILED")) ||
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
  if (plan.schemaVersion === 4) {
    resumeLaunchIntent(plan, taskRoot, assignmentId, attemptId, events);
    const sending = facts.find(
      (event) =>
        event.kind === "coordination" &&
        event.action === "provider_turn_intent",
    );
    if (
      sending &&
      !facts.some(
        (event) =>
          event.kind === "coordination" &&
          event.action === "provider_turn_started",
      )
    )
      throw new Error(
        "Original input has an unknown native turn; retain it for reconciliation",
      );
    if (
      events.some(
        (event) =>
          event.kind === "coordination" &&
          event.action === "provider_turn_intent" &&
          event.payload?.threadId === binding.sessionId &&
          event.seq > exited.seq &&
          !(
            automatic &&
            events.some(
              (command) =>
                command.kind === "coordination" &&
                command.batchId === plan.batchId &&
                command.assignmentId === assignmentId &&
                command.attemptId === event.attemptId &&
                command.action === "command_issued" &&
                command.payload?.automaticResumeFrom === attemptId,
            )
          ),
      )
    )
      throw new Error(
        "Original native thread has a later assignment input; it cannot be resumed",
      );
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
