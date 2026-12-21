import fs from "node:fs";
import { teamworkOwnerGeneration } from "./task-relocation.js";
import path from "node:path";

import { z } from "zod";

import {
  DEFAULT_EXECUTION_BUDGET_SECONDS,
  MAX_EXECUTION_BUDGET_SECONDS,
  assertExecutionBudgetMinimum,
  computeTeamworkPlanHash,
  readTeammateReport,
  safePath,
  TeammateReportReadError,
  validateTeamworkPlan,
} from "./artifact.js";
import {
  readCoordinationState,
  readTeamworkEvents,
  resolveTeamworkBatchSession,
} from "@pennixrv/trellis-core/teamwork";
import {
  resolveCoordination,
  assertCoordinationMembers,
  COORDINATION_MODES,
} from "./coordination.js";
import { resolveTeammateProfile, REASONING_EFFORTS } from "./profiles.js";
import {
  buildTeammateLaunchSpec,
  assertTeammateContextCurrent,
} from "./teammate-launch.js";
import type { TeammateHostCapabilities } from "./teammate-adapters.js";
import {
  assertTeamworkPlanCurrent,
  assertTeamworkReceiptDurable,
  readPlanFile,
  readSettledTeamworkReceipt,
} from "./coordinator.js";
import { assertFrozenCoordination } from "./coordination.js";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import { withLock } from "./store/lock.js";
import { projectDir } from "./store/paths.js";
import { findBatchReservation } from "./batch-reservation.js";

const identifier = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
const text = z.string().trim().min(1).max(4096);
const executionBudget = z
  .number()
  .int()
  .min(1)
  .max(MAX_EXECUTION_BUDGET_SECONDS);
const assignmentSchema = z
  .object({
    assignment_id: identifier,
    profile: identifier.optional(),
    configuration: identifier.optional(),
    provider: z.enum(["claude", "codex", "copilot", "dsh"]).optional(),
    model: text.optional(),
    reasoning_effort: z.enum(REASONING_EFFORTS).optional(),
    options: z
      .record(z.string(), z.union([z.string(), z.number(), z.boolean()]))
      .optional(),
    summary: text,
    scope: text,
    lens: text.optional(),
    selection_reason: text,
    input: z.string().min(1).max(32768),
    source_digest: z.string().regex(/^[a-f0-9]{64}$/),
    context_files: z.array(text).optional(),
    context_manifests: z.array(text).optional(),
    acceptance: z.array(text).min(1),
    max_retries: z.number().int().min(0).max(10),
    execution_budget_seconds: executionBudget.optional(),
  })
  .strict();
const draftSchema = z
  .object({
    schema_version: z.literal(3),
    task_id: identifier,
    batch_id: identifier,
    session_id: identifier,
    phase_id: text,
    task_route_revision: text,
    input_revision: text,
    plan_summary: text,
    coordination_mode: z.enum(COORDINATION_MODES).optional(),
    requested_capacity: z.number().int().positive().optional(),
    default_execution_budget_seconds: executionBudget.default(
      DEFAULT_EXECUTION_BUDGET_SECONDS,
    ),
    protected_targets: z.array(text).default([]),
    assignments: z.array(assignmentSchema).min(1).max(32),
  })
  .strict();

/** Resolve all mutable project inputs before publishing any immutable batch artifact. */
export function constructTeamworkPlan(input: {
  draft: unknown;
  cwd: string;
  taskRoot: string;
  output: string;
  host: TeammateHostCapabilities;
  dryRun?: boolean;
  onBudget?: (assignment: string, seconds: number, source: string) => void;
}): Record<string, unknown> {
  const draft = draftSchema.parse(input.draft);
  const batchOverride = Object.hasOwn(
    input.draft as object,
    "default_execution_budget_seconds",
  );
  assertExecutionBudgetMinimum(
    draft.default_execution_budget_seconds,
    "default_execution_budget_seconds",
  );
  for (const assignment of draft.assignments) {
    if (assignment.execution_budget_seconds !== undefined)
      assertExecutionBudgetMinimum(
        assignment.execution_budget_seconds,
        `${assignment.assignment_id}.execution_budget_seconds`,
      );
  }
  const taskRelative = path.relative(
    path.resolve(input.cwd, ".trellis/tasks"),
    path.resolve(input.taskRoot),
  );
  const outputRelative = path.relative(
    path.resolve(input.taskRoot),
    path.resolve(input.output),
  );
  if (
    !taskRelative ||
    taskRelative === ".." ||
    taskRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(taskRelative)
  )
    throw new Error("task root must be inside this project's .trellis/tasks");
  if (
    !outputRelative ||
    outputRelative === ".." ||
    outputRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(outputRelative)
  )
    throw new Error("plan output must be inside its task root");
  const coordination = resolveCoordination(input.cwd, draft.coordination_mode);
  assertCoordinationMembers(coordination.mode, draft.assignments);
  if (
    new Set(draft.assignments.map((entry) => entry.assignment_id)).size !==
    draft.assignments.length
  )
    throw new Error("duplicate assignment id");
  const pending: { file: string; data: string }[] = [];
  const assignments = draft.assignments.map((assignment) => {
    const profile = resolveTeammateProfile({
      cwd: input.cwd,
      profile: assignment.profile,
      configuration: assignment.configuration,
      provider: assignment.provider,
      model: assignment.model,
      reasoningEffort: assignment.reasoning_effort,
      options: assignment.options,
    });
    const launch = buildTeammateLaunchSpec({
      cwd: input.cwd,
      profile,
      host: input.host,
      contextFiles: assignment.context_files,
      contextManifests: assignment.context_manifests,
      protectedTargets: draft.protected_targets,
    });
    const execution = { profile, launch };
    const {
      input: taskInput,
      configuration: _configuration,
      reasoning_effort: _effort,
      options: _options,
      ...fields
    } = assignment;
    const executionBudgetSeconds =
      assignment.execution_budget_seconds ??
      draft.default_execution_budget_seconds;
    const brief = {
      ...fields,
      schema_version: 3,
      task_id: draft.task_id,
      batch_id: draft.batch_id,
      provider: profile.provider,
      profile: profile.profile,
      model: profile.model,
      execution,
      input: taskInput,
      execution_budget_seconds: executionBudgetSeconds,
    };
    const briefPath = path.join(
      "teammates",
      draft.batch_id,
      assignment.assignment_id,
      "brief.json",
    );
    pending.push({
      file: path.join(input.taskRoot, briefPath),
      data: `${JSON.stringify(brief, null, 2)}\n`,
    });
    return {
      ...fields,
      execution_budget_seconds: executionBudgetSeconds,
      provider: profile.provider,
      profile: profile.profile,
      model: profile.model,
      execution,
      brief_path: briefPath,
      brief_digest: computeTeamworkPlanHash(brief),
      ...(coordination.mode === "committee"
        ? { evaluation_group: { id: draft.batch_id, kind: "committee" } }
        : {}),
    };
  });
  const ownerGeneration = teamworkOwnerGeneration(
    input.taskRoot,
    draft.task_id,
  );
  const plan: Record<string, unknown> = {
    ...draft,
    task_location: fs.realpathSync(input.taskRoot),
    ...(ownerGeneration ? { owner_generation: ownerGeneration } : {}),
    coordination_mode: coordination.mode,
    coordination_digest: coordination.configDigest,
    coordination_snapshot: coordination.snapshot,
    assignments,
  };
  plan.plan_hash = computeTeamworkPlanHash(plan);
  // The native task gate is checked before writing, including in preview mode.
  assertTeamworkPlanCurrent(
    {
      taskId: draft.task_id,
      phaseId: draft.phase_id,
      taskRouteRevision: draft.task_route_revision,
      inputRevision: draft.input_revision,
      ownerGeneration,
    },
    input.taskRoot,
  );
  const published = publishTeamworkPlan(plan, pending, input);
  for (const assignment of draft.assignments) {
    const memberOverride = assignment.execution_budget_seconds;
    input.onBudget?.(
      assignment.assignment_id,
      memberOverride ?? draft.default_execution_budget_seconds,
      memberOverride !== undefined
        ? "assignment"
        : batchOverride
          ? "batch"
          : "default",
    );
  }
  return published;
}

function recoveryExecutionBudget(
  assignmentId: string,
  previous: number | undefined,
): number {
  const seconds = Math.max(previous ?? 0, DEFAULT_EXECUTION_BUDGET_SECONDS);
  if (previous !== undefined && previous < seconds)
    console.error(
      `[teamwork] ${assignmentId}: new recovery execution budget ${previous}s → ${seconds}s (current managed minimum); original plan unchanged.`,
    );
  return seconds;
}

function publishTeamworkPlan(
  plan: Record<string, unknown>,
  pending: { file: string; data: string }[],
  input: { taskRoot: string; output: string; dryRun?: boolean },
): Record<string, unknown> {
  const targets = [
    ...pending,
    { file: input.output, data: `${JSON.stringify(plan, null, 2)}\n` },
  ];
  for (const target of targets) {
    if (fs.existsSync(target.file))
      throw new Error(
        `immutable Teamwork artifact already exists: ${target.file}`,
      );
    let current = path.resolve(target.file);
    while (current !== path.dirname(current)) {
      if (fs.existsSync(current) && fs.lstatSync(current).isSymbolicLink())
        throw new Error(
          `Teamwork artifact path contains a symlink: ${target.file}`,
        );
      current = path.dirname(current);
    }
  }
  if (Buffer.byteLength(JSON.stringify(plan)) > 2 * 1024 * 1024)
    throw new Error("Teamwork plan exceeds 2097152 bytes");
  validateTeamworkPlan(plan, input.taskRoot, undefined, {
    briefContents: new Map(
      pending.map((entry) => [
        path.relative(input.taskRoot, entry.file),
        entry.data,
      ]),
    ),
  });
  if (input.dryRun) return plan;
  const written: string[] = [];
  try {
    for (const target of targets) {
      fs.mkdirSync(path.dirname(target.file), { recursive: true });
      // Exclusive publication preserves a concurrently created plan or brief.
      const reservation = fs.openSync(target.file, "wx", 0o600);
      fs.closeSync(reservation);
      written.push(target.file);
      writeFileAtomic(target.file, target.data);
    }
    validateTeamworkPlan(plan, input.taskRoot);
    return plan;
  } catch (error) {
    for (const file of written.reverse()) fs.unlinkSync(file);
    throw error;
  }
}

/** A new linked round retries only explicitly selected failed assignments. */
export async function constructTeamworkRetry(input: {
  planPath: string;
  cwd: string;
  taskRoot: string;
  output: string;
  batch: string;
  assignments: string;
  deadline?: string;
  approvalRef: string;
}): Promise<Record<string, unknown>> {
  identifier.parse(input.batch);
  if (!input.approvalRef.trim())
    throw new Error("Retry requires an explicit approval reference");
  const relative = path.relative(
    path.resolve(input.taskRoot),
    path.resolve(input.output),
  );
  const taskRelative = path.relative(
    path.resolve(input.cwd, ".trellis/tasks"),
    path.resolve(input.taskRoot),
  );
  if (
    !relative ||
    relative.startsWith("..") ||
    path.isAbsolute(relative) ||
    !taskRelative ||
    taskRelative.startsWith("..") ||
    path.isAbsolute(taskRelative)
  )
    throw new Error("Retry plan must be inside its project task directory");
  const original = readPlanFile(input.planPath) as Record<string, unknown>;
  const plan = validateTeamworkPlan(original, input.taskRoot, undefined, {
    allowExpired: true,
  });
  if (plan.resumeOf)
    throw new Error(
      "Continue a managed resume through native reconciliation, not retry",
    );
  if ((plan.schemaVersion === 2) !== (input.deadline !== undefined))
    throw new Error(
      "A retry deadline is required for legacy v2 plans and forbidden for v3 plans",
    );
  assertTeamworkPlanCurrent(plan, input.taskRoot);
  assertFrozenCoordination(
    input.cwd,
    plan.coordinationDigest,
    plan.coordinationSnapshot,
  );
  if (input.batch === plan.batchId)
    throw new Error("Retry must use a new batch identity");
  const selected = input.assignments.split(",").map((entry) => entry.trim());
  if (!selected.length || new Set(selected).size !== selected.length)
    throw new Error("Select unique failed assignment ids");
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd: input.cwd,
  });
  const state = await readCoordinationState({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    projectKey,
    cwd: input.cwd,
  });
  const events = await readTeamworkEvents({
    sessionId: plan.sessionId,
    projectKey,
    cwd: input.cwd,
  });
  const receipt = events
    .filter(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.action === "receipt_recorded" &&
        event.payload?.status === "SETTLED_WITH_FAILURE",
    )
    .pop();
  if (receipt?.kind !== "coordination")
    throw new Error(
      "Retry requires a settled failed batch with a durable receipt",
    );
  await assertTeamworkReceiptDurable(
    plan,
    receipt.payload as unknown as Parameters<
      typeof assertTeamworkReceiptDurable
    >[1],
    input.cwd,
  );
  for (const id of selected) {
    if (
      !plan.assignments.some((entry) => entry.assignmentId === id) ||
      state.assignments.find(
        (entry) => entry.batchId === plan.batchId && entry.assignmentId === id,
      )?.state !== "FINAL_FAILED"
    )
      throw new Error(
        `Assignment ${id} is not a settled failure in the original batch`,
      );
    const failure = events
      .filter(
        (event) =>
          event.kind === "coordination" &&
          event.batchId === plan.batchId &&
          event.entity === "assignment" &&
          event.assignmentId === id &&
          event.action === "state_transition" &&
          event.state === "FINAL_FAILED",
      )
      .at(-1);
    if (
      failure?.kind === "coordination" &&
      failure.payload?.failureCategory === "policy"
    )
      throw new Error(
        `Assignment ${id} was refused by the provider; use its native review process, not Teamwork retry`,
      );
  }
  const retryOf = {
    batch_id: plan.batchId,
    plan_hash: plan.planHash,
    assignment_ids: selected,
    approval_ref: input.approvalRef,
  };
  if (fs.existsSync(input.output)) {
    const existing = readPlanFile(input.output) as Record<string, unknown>;
    const parsed = validateTeamworkPlan(existing, input.taskRoot, undefined, {
      allowExpired: true,
    });
    if (
      parsed.batchId === input.batch &&
      JSON.stringify(existing.retry_of) === JSON.stringify(retryOf) &&
      parsed.deadline === input.deadline
    )
      return existing;
    throw new Error("Retry output already belongs to a different request");
  }
  const pending: { file: string; data: string }[] = [];
  const assignments = (original.assignments as Record<string, unknown>[])
    .filter((entry) => selected.includes(String(entry.assignment_id)))
    .map((entry) => {
      const assignment = plan.assignments.find(
        (candidate) => candidate.assignmentId === entry.assignment_id,
      );
      if (!assignment) throw new Error("Original assignment is missing");
      assertTeammateContextCurrent(assignment.execution.launch, input.cwd);
      const brief = JSON.parse(
        fs.readFileSync(
          path.join(input.taskRoot, assignment.briefPath),
          "utf8",
        ),
      ) as Record<string, unknown>;
      brief.batch_id = input.batch;
      if (input.deadline !== undefined) brief.deadline = input.deadline;
      const seconds =
        plan.schemaVersion === 3
          ? recoveryExecutionBudget(
              assignment.assignmentId,
              assignment.executionBudgetSeconds,
            )
          : undefined;
      if (seconds !== undefined) brief.execution_budget_seconds = seconds;
      const briefPath = path.join(
        "teammates",
        input.batch,
        assignment.assignmentId,
        "brief.json",
      );
      pending.push({
        file: path.join(input.taskRoot, briefPath),
        data: `${JSON.stringify(brief, null, 2)}\n`,
      });
      const { evaluation_group: _group, ...fields } = entry;
      return {
        ...fields,
        ...(seconds === undefined ? {} : { execution_budget_seconds: seconds }),
        brief_path: briefPath,
        brief_digest: computeTeamworkPlanHash(brief),
      };
    });
  const next: Record<string, unknown> = {
    ...original,
    task_location: fs.realpathSync(input.taskRoot),
    batch_id: input.batch,
    coordination_mode: "general",
    ...(input.deadline === undefined ? {} : { deadline: input.deadline }),
    requested_capacity: Math.min(
      plan.requestedCapacity ?? selected.length,
      selected.length,
    ),
    retry_of: retryOf,
    assignments,
  };
  next.plan_hash = computeTeamworkPlanHash(next);
  return publishTeamworkPlan(next, pending, input);
}

/** A recovery lane owns one new attempt without amending the old receipt. */
export async function prepareTeamworkResume(input: {
  planPath: string;
  cwd: string;
  taskRoot: string;
  assignmentId: string;
  attemptId: string;
  approvalRef: string;
}): Promise<{ planPath: string; planHash: string }> {
  const { cwd, taskRoot } = input;
  const oldPath = safePath(
    fs.realpathSync(taskRoot),
    path.resolve(input.planPath),
  );
  const original = readPlanFile(oldPath) as Record<string, unknown>;
  const plan = validateTeamworkPlan(original, taskRoot, undefined, {
    allowExpired: true,
  });
  const assignmentId = identifier.parse(input.assignmentId);
  const attemptId = identifier.parse(input.attemptId);
  const approvalRef = text.parse(input.approvalRef);
  assertTeamworkPlanCurrent(plan, taskRoot);
  assertFrozenCoordination(
    cwd,
    plan.coordinationDigest,
    plan.coordinationSnapshot,
  );
  const assignment = plan.assignments.find(
    (entry) => entry.assignmentId === assignmentId,
  );
  if (assignment?.provider !== "codex")
    throw new Error(
      "Only a frozen Codex assignment can resume a verified thread",
    );
  const batchId = `resume-${computeTeamworkPlanHash([plan.planHash, assignmentId, attemptId]).slice(0, 32)}`;
  const output = path.join(taskRoot, "teammates", batchId, "plan.json");
  return withLock(
    safePath(taskRoot, path.join(taskRoot, "teammates", `${batchId}.lock`)),
    async () => {
      const { project: projectKey } = await resolveTeamworkBatchSession({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        planHash: plan.planHash,
        cwd,
      });
      const receipt = await readSettledTeamworkReceipt(plan, cwd);
      if (
        !receipt ||
        receipt.assignments.find((item) => item.assignmentId === assignmentId)
          ?.status !== "FINAL_FAILED"
      )
        throw new Error(
          "Resume requires a durable failed disposition for the original assignment",
        );
      if (
        findBatchReservation(
          projectDir(projectKey),
          plan.sessionId,
          plan.batchId,
        )
      )
        throw new Error(
          "Original batch still holds a reservation; reconcile it before resume",
        );
      const reader = { sessionId: plan.sessionId, projectKey, cwd };
      const state = await readCoordinationState({
        ...reader,
        batchId: plan.batchId,
      });
      const work = state.assignments.find(
        (entry) => entry.assignmentId === assignmentId,
      );
      const attempt = state.attempts.find(
        (entry) =>
          entry.attemptId === attemptId && entry.assignmentId === assignmentId,
      );
      if (
        work?.attemptId !== attemptId ||
        attempt?.state !== "FINAL_FAILED" ||
        !attempt.terminal ||
        !attempt.teammateId
      )
        throw new Error(
          "Original attempt is not the assignment's confirmed terminal failure",
        );
      const events = await readTeamworkEvents(reader);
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
        if (
          !(error instanceof TeammateReportReadError) ||
          error.kind !== "missing"
        )
          throw error;
      }
      assertTeammateContextCurrent(assignment.execution.launch, cwd);
      assertTeamworkPlanCurrent(plan, taskRoot);
      const resumeOf = {
        batch_id: plan.batchId,
        plan_hash: plan.planHash,
        assignment_id: assignmentId,
        attempt_id: attemptId,
        codex_session_id: binding.sessionId,
        approval_ref: approvalRef,
      };
      if (fs.existsSync(output)) {
        const existing = readPlanFile(output) as Record<string, unknown>;
        if (JSON.stringify(existing.resume_of) !== JSON.stringify(resumeOf))
          throw new Error(
            "This original attempt already has a different managed resume",
          );
        return {
          planPath: output,
          planHash: validateTeamworkPlan(existing, taskRoot).planHash,
        };
      }
      const raw = (original.assignments as Record<string, unknown>[]).find(
        (entry) => entry.assignment_id === assignmentId,
      );
      if (!raw) throw new Error("Original frozen assignment is missing");
      const brief = readPlanFile(
        path.join(taskRoot, assignment.briefPath),
      ) as Record<string, unknown>;
      const { deadline: _deadline, ...briefFields } = brief;
      const seconds = recoveryExecutionBudget(
        assignmentId,
        assignment.executionBudgetSeconds,
      );
      const resumed = {
        ...briefFields,
        schema_version: 3,
        batch_id: batchId,
        execution_budget_seconds: seconds,
        max_retries: 0,
      };
      const briefPath = path.join(
        "teammates",
        batchId,
        assignmentId,
        "brief.json",
      );
      const {
        deadline: _oldDeadline,
        retry_of: _retryOf,
        ...planFields
      } = original;
      const { evaluation_group: _group, ...assignmentFields } = raw;
      const next: Record<string, unknown> = {
        ...planFields,
        schema_version: 3,
        batch_id: batchId,
        coordination_mode: "general",
        resume_of: resumeOf,
        requested_capacity: 1,
        assignments: [
          {
            ...assignmentFields,
            execution_budget_seconds: seconds,
            max_retries: 0,
            brief_path: briefPath,
            brief_digest: computeTeamworkPlanHash(resumed),
          },
        ],
      };
      const planHash = computeTeamworkPlanHash(next);
      next.plan_hash = planHash;
      publishTeamworkPlan(
        next,
        [
          {
            file: path.join(taskRoot, briefPath),
            data: `${JSON.stringify(resumed, null, 2)}\n`,
          },
        ],
        { taskRoot, output },
      );
      return { planPath: output, planHash };
    },
  );
}
