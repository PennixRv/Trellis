import fs from "node:fs";
import fsp from "node:fs/promises";
import { readProcessIdentity } from "../../src/commands/teamwork/process-identity.js";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import childProcess from "node:child_process";
import { readTeamworkActivity } from "../../src/commands/teamwork/activity.js";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTeamworkSession } from "../../src/commands/teamwork/create.js";
import {
  computeTeamworkPlanHash,
  validateTeamworkPlan,
  writeTeammateDisposition,
  writeTeammateQueueFact,
  writeTeammateLaunchIntent,
  type TeammateReport,
} from "../../src/commands/teamwork/artifact.js";
import {
  buildBatchResult,
  teamworkBatch,
  teamworkReconcile,
  cleanupTeamworkAttemptEvidence,
} from "../../src/commands/teamwork/batch.js";
import {
  writeBatchReservation,
  batchReservationPath,
  readBatchReservations,
} from "../../src/commands/teamwork/batch-reservation.js";
import {
  recordForegroundWait,
  clearForegroundWait,
  foregroundWaitFile,
} from "../../src/commands/teamwork/foreground-wait.js";
import {
  eventsPath,
  projectDir,
} from "../../src/commands/teamwork/store/paths.js";
import {
  holdTaskRelocation,
  matchingTaskRelocationHold,
  teamworkTaskProject,
  withHistoricalTeamworkOwner,
} from "../../src/commands/teamwork/task-relocation.js";
import {
  runTeamworkCoordinator,
  reconcileTeamworkBatch,
  reviewTeamworkReport,
  readSettledTeamworkReceipt,
  compatibleTeammateReuse,
  assertTeamworkPlanCurrent,
  assertTeamworkReuseChain,
  type TeammateDispatchContext,
} from "../../src/commands/teamwork/coordinator.js";
import {
  constructTeamworkPlan,
  constructTeamworkRetry,
  prepareTeamworkResume,
} from "../../src/commands/teamwork/plan.js";
import { readCoordinationConfig } from "../../src/commands/teamwork/coordination.js";
import {
  acquireProviderSessionGuard,
  providerSessionGuardPath,
} from "../../src/commands/teamwork/provider-session-guard.js";
import {
  readCoordinationState,
  recordCoordinationEvent,
  readTeamworkEvents,
  appendEvent,
  projectKey,
  resolveTeamworkSession,
} from "@pennixrv/trellis-core/teamwork";
import {
  installTeammateAssets,
  frozenExecution,
} from "../helpers/teammate-assets.js";
import { readTeamworkResumeAdmission } from "../../src/commands/teamwork/lineage.js";
import { recordReportExit } from "../helpers/teamwork-delivery.js";
import * as processIdentity from "../../src/commands/teamwork/process-identity.js";
import * as providerScope from "../../src/commands/teamwork/process-scope.js";

const sourceDigest = "a".repeat(64);

interface TestEnv {
  tmpDir: string;
  projectDir: string;
  taskRoot: string;
  oldRoot: string | undefined;
  oldProject: string | undefined;
  originalCwd: typeof process.cwd;
}

function setup(): TestEnv {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "trellis-coordinator-test-"),
  );
  const projectDir = path.join(tmpDir, "project");
  const taskRoot = path.join(
    projectDir,
    ".trellis",
    "tasks",
    "in_progress",
    "task-1",
  );
  fs.mkdirSync(path.join(projectDir, ".trellis", "agents"), {
    recursive: true,
  });
  fs.mkdirSync(taskRoot, { recursive: true });
  const goalExplorationAndRequirements = "goal_exploration_and_requirements";
  const decisionSpaceConstructionAndMerging =
    "decision_space_construction_and_merging";
  const solutionDesignAndConvergence = "solution_design_and_convergence";
  const taskImplementation = "task_implementation";
  const deliveryReviewAndCloseout = "delivery_review_and_closeout";
  const artifactRevision = "e".repeat(64);
  const notStartedPhase = {
    status: "not_started",
    input_revision: "1",
    artifact_revision: artifactRevision,
    result_revision: "0",
    artifact_refs: [],
    result_ref: null,
    outcome_kind: null,
    reason: null,
    evidence_refs: [],
    acceptance: null,
  };
  fs.writeFileSync(
    path.join(taskRoot, "task.json"),
    JSON.stringify({
      id: "task-1",
      status: "in_progress",
      meta: {
        task_workflow: {
          schema_version: 1,
          task_route_revision: "1",
          task_kind: "combined",
          complexity: "standard",
          project_context: "existing",
          phase_ids: [
            goalExplorationAndRequirements,
            decisionSpaceConstructionAndMerging,
            solutionDesignAndConvergence,
            taskImplementation,
            deliveryReviewAndCloseout,
          ],
          current_phase_id: decisionSpaceConstructionAndMerging,
          input_revision: "1",
          phases: {
            [goalExplorationAndRequirements]: {
              status: "accepted",
              input_revision: "1",
              artifact_revision: artifactRevision,
              result_revision: "1",
              artifact_refs: [],
              result_ref: "requirements.md",
              outcome_kind: "accepted",
              reason: null,
              evidence_refs: ["requirements.md"],
              acceptance: {
                artifact_revision: artifactRevision,
                result_revision: "1",
                input_revision: "1",
                task_route_revision: "1",
                evidence_refs: ["requirements.md"],
              },
            },
            [decisionSpaceConstructionAndMerging]: {
              ...notStartedPhase,
              status: "active",
            },
            [solutionDesignAndConvergence]: notStartedPhase,
            [taskImplementation]: notStartedPhase,
            [deliveryReviewAndCloseout]: notStartedPhase,
          },
          implementation_authorization: null,
          closeout_disposition: null,
          skip_records: {},
          return_record: null,
        },
      },
    }),
  );
  fs.writeFileSync(
    path.join(projectDir, ".trellis", "agents", "teammate.md"),
    "---\nname: teammate\n---\nReview assigned evidence only.\n",
  );
  const oldRoot = process.env.TRELLIS_TEAMWORK_ROOT;
  const oldProject = process.env.TRELLIS_TEAMWORK_PROJECT;
  process.env.TRELLIS_TEAMWORK_ROOT = path.join(tmpDir, "teamwork");
  delete process.env.TRELLIS_TEAMWORK_PROJECT;
  const originalCwd = process.cwd;
  vi.spyOn(process, "cwd").mockReturnValue(projectDir);
  return { tmpDir, projectDir, taskRoot, oldRoot, oldProject, originalCwd };
}

function teardown(env: TestEnv): void {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (env.oldRoot === undefined) delete process.env.TRELLIS_TEAMWORK_ROOT;
  else process.env.TRELLIS_TEAMWORK_ROOT = env.oldRoot;
  if (env.oldProject === undefined) delete process.env.TRELLIS_TEAMWORK_PROJECT;
  else process.env.TRELLIS_TEAMWORK_PROJECT = env.oldProject;
  fs.rmSync(env.tmpDir, { recursive: true, force: true });
}

function createPlan(
  taskRoot: string,
  assignmentIds: string[],
  maxRetries = 0,
  legacy = false,
  contextFiles?: string[],
  deadline = new Date(Date.now() + 60 * 60 * 1000).toISOString(),
) {
  const cwd =
    teamworkTaskProject(taskRoot) ?? path.resolve(taskRoot, "../../..");
  installTeammateAssets(cwd);
  const execution = frozenExecution(cwd, "codex", contextFiles);
  if (legacy) {
    delete execution.launch.reportVersion;
    execution.launch.instructions = execution.profile.rolePrompt;
    execution.launch.prompt = execution.profile.rolePrompt;
  }
  const batchId = "batch-1";
  const work = assignmentIds.map((assignmentId) => {
    const briefPath = path.join(
      "teammates",
      batchId,
      assignmentId,
      "brief.json",
    );
    const briefFile = path.join(taskRoot, briefPath);
    fs.mkdirSync(path.dirname(briefFile), { recursive: true });
    const brief = {
      schema_version: 2,
      input: "Inspect the assigned source and return cited findings.",
      task_id: "task-1",
      batch_id: batchId,
      assignment_id: assignmentId,
      execution,
      profile: "review",
      model: execution.profile.model,
      selection_reason: "Independent configured review",
      provider: "codex",
      summary: `Review the ${assignmentId} source area and return evidence-backed findings.`,
      scope: `Inspect ${assignmentId}`,
      lens: "Find correctness risks and cite evidence",
      deadline,
      source_digest: sourceDigest,
      acceptance: ["Provide cited findings"],
    };
    fs.writeFileSync(briefFile, JSON.stringify(brief));
    return {
      assignment_id: assignmentId,
      brief_path: briefPath,
      execution,
      profile: brief.profile,
      model: brief.model,
      selection_reason: brief.selection_reason,
      provider: "codex",
      summary: brief.summary,
      scope: brief.scope,
      lens: brief.lens,
      brief_digest: computeTeamworkPlanHash(brief),
      source_digest: sourceDigest,
      acceptance: ["Provide cited findings"],
      max_retries: maxRetries,
    };
  });
  const plan: Record<string, unknown> = {
    schema_version: 2,
    task_location: fs.realpathSync(taskRoot),
    coordination_digest: "c".repeat(64),
    task_id: "task-1",
    batch_id: batchId,
    session_id: "parallel",
    phase_id: "decision_space_construction_and_merging",
    task_route_revision: "1",
    input_revision: "1",
    plan_summary: "Run the frozen Teamwork assignments.",
    coordination_mode: "general",
    requested_capacity: assignmentIds.length > 1 ? 2 : 1,
    deadline,
    assignments: work,
    protected_targets: [],
  };
  plan.plan_hash = computeTeamworkPlanHash(plan);
  return plan;
}

function writeReport(
  taskRoot: string,
  context: TeammateDispatchContext,
  evidence = [
    { id: "e1", locator: "src/example.ts:1", summary: "Verified behavior." },
  ],
  status: TeammateReport["status"] = "complete",
): void {
  const reportPath = path.join(
    taskRoot,
    "teammates",
    context.plan.batchId,
    context.assignment.assignmentId,
    "attempts",
    context.attemptId,
    "report.json",
  );
  fs.mkdirSync(path.dirname(reportPath), { recursive: true });
  const report: TeammateReport = {
    schemaVersion: context.launch.reportVersion ?? 1,
    taskId: context.plan.taskId,
    batchId: context.plan.batchId,
    assignmentId: context.assignment.assignmentId,
    attemptId: context.attemptId,
    teammateId: context.teammateId,
    planHash: context.plan.planHash,
    phaseId: context.plan.phaseId,
    taskRouteRevision: context.plan.taskRouteRevision,
    inputRevision: context.plan.inputRevision,
    status,
    sourceDigest,
    evidence,
  };
  fs.writeFileSync(
    reportPath,
    JSON.stringify({
      ...(report.schemaVersion === 2
        ? {
            answer: "Verified the assigned behavior against the cited source.",
            limitations: [],
            unresolved:
              status === "complete" ? [] : ["Assigned check is blocked."],
            deviations: [],
          }
        : {}),
      schema_version: report.schemaVersion,
      task_id: report.taskId,
      batch_id: report.batchId,
      assignment_id: report.assignmentId,
      attempt_id: report.attemptId,
      teammate_id: report.teammateId,
      plan_hash: report.planHash,
      phase_id: report.phaseId,
      task_route_revision: report.taskRouteRevision,
      input_revision: report.inputRevision,
      status: report.status,
      source_digest: report.sourceDigest,
      evidence: report.evidence,
    }),
  );
}

function createRelatedPlan(
  taskRoot: string,
  relation: "committee",
  maxRetries = 1,
) {
  const plan = createPlan(taskRoot, ["work-primary"], maxRetries);
  const work = plan.assignments as Record<string, unknown>[];
  const primary = work[0];
  if (!primary) throw new Error("fixture is missing primary work");
  const primaryBriefPath = path.join(taskRoot, String(primary.brief_path));
  const primaryBrief = JSON.parse(
    fs.readFileSync(primaryBriefPath, "utf8"),
  ) as Record<string, unknown>;
  const group = { id: "review-pair", kind: "committee" };
  const secondBrief: Record<string, unknown> = {
    ...primaryBrief,
    assignment_id: "work-counter",
    provider: "codex",
    lens: "Review the contract from an independent lens",
  };
  const secondBriefPath = path.join(
    taskRoot,
    "teammates",
    "batch-1",
    "work-counter",
    "brief.json",
  );
  fs.mkdirSync(path.dirname(secondBriefPath), { recursive: true });
  fs.writeFileSync(secondBriefPath, JSON.stringify(secondBrief));
  const secondWork: Record<string, unknown> = {
    ...primary,
    assignment_id: "work-counter",
    brief_path: "teammates/batch-1/work-counter/brief.json",
    provider: "codex",
    lens: secondBrief.lens,
    brief_digest: computeTeamworkPlanHash(secondBrief),
    evaluation_group: group,
  };
  primary.evaluation_group = group;
  fs.writeFileSync(primaryBriefPath, JSON.stringify(primaryBrief));
  primary.brief_digest = computeTeamworkPlanHash(primaryBrief);
  secondWork.brief_digest = computeTeamworkPlanHash(secondBrief);
  work.push(secondWork);
  plan.coordination_mode = "committee";
  plan.requested_capacity = 2;
  plan.plan_hash = computeTeamworkPlanHash(plan);
  return plan;
}

const host = {
  foregroundWait: true,
  protectedArtifactWrites: true,
  attemptArtifactWrites: true,
  providerTransports: ["codex-app-server" as const],
  providerOptions: { codex: [] },
  verifiedHostCap: 2,
};

const guard = {
  acquire: vi.fn(async () => undefined),
  release: vi.fn(async () => undefined),
};

const config = {
  teammate: { maxConcurrency: 2 },
  guard: { maxLiveTeammates: 2, nonBatchReserved: 0 },
};

describe("TeamworkSession teammate coordinator", () => {
  let env: TestEnv;

  beforeEach(async () => {
    env = setup();
    await createTeamworkSession("parallel", { by: "main" });
  });

  afterEach(() => teardown(env));

  function sharedPlan(
    groups: string[],
    capacity: number,
    firstContext?: string,
    autoResume?: boolean,
  ): ReturnType<typeof constructTeamworkPlan> {
    installTeammateAssets(env.projectDir);
    return constructTeamworkPlan({
      cwd: env.projectDir,
      taskRoot: env.taskRoot,
      output: path.join(env.taskRoot, "shared-plan.json"),
      host: { ...host, verifiedHostCap: capacity },
      draft: {
        schema_version: 4,
        task_id: "task-1",
        batch_id: "shared-batch",
        session_id: "parallel",
        phase_id: "decision_space_construction_and_merging",
        task_route_revision: "1",
        input_revision: "1",
        plan_summary: "Run related packs without binding them to worker slots.",
        requested_capacity: capacity,
        assignments: groups.map((group, index) => ({
          assignment_id: `work-${index}`,
          reuse_group: group,
          history_visibility: "reuse_group",
          profile: "research",
          summary: `Research pack ${index}`,
          scope: `Independent current input ${index}`,
          input: `Return the result of pack ${index}.`,
          selection_reason: "Same authorized research line",
          source_digest: sourceDigest,
          acceptance: ["Cite the current input"],
          max_retries: 0,
          ...(autoResume !== undefined ? { auto_resume: autoResume } : {}),
          ...(index === 0 && firstContext
            ? { context_files: [firstContext] }
            : {}),
        })),
      },
    });
  }

  it("verifies accepted source bytes through the native Task owner without injecting their content", () => {
    const nativeTask = path.join(
      env.projectDir,
      ".trellis/tasks/in_progress/task-1",
    );
    fs.mkdirSync(path.dirname(nativeTask), { recursive: true });
    if (env.taskRoot !== nativeTask) fs.renameSync(env.taskRoot, nativeTask);
    env.taskRoot = nativeTask;
    const taskFile = path.join(env.taskRoot, "task.json");
    const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
    const file = path.join(env.taskRoot, "requirements.md");
    fs.writeFileSync(file, "Accepted requirements.");
    const revision = crypto
      .createHash("sha256")
      .update("requirements.md\0Accepted requirements.\0")
      .digest("hex");
    const accepted =
      task.meta.task_workflow.phases.goal_exploration_and_requirements;
    accepted.artifact_refs = ["requirements.md"];
    accepted.artifact_revision = revision;
    accepted.acceptance.artifact_revision = revision;
    fs.writeFileSync(taskFile, JSON.stringify(task));
    const raw = sharedPlan(["independent-line"], 1);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    expect(plan.assignments[0].execution.launch.contextPaths).not.toContain(
      file,
    );
    expect(() => assertTeamworkPlanCurrent(plan, env.taskRoot)).not.toThrow();
    fs.writeFileSync(path.join(env.taskRoot, "unrelated.md"), "Unrelated.");
    expect(() => assertTeamworkPlanCurrent(plan, env.taskRoot)).not.toThrow();
    fs.writeFileSync(file, "Changed without a phase revision.");
    expect(() => assertTeamworkPlanCurrent(plan, env.taskRoot)).toThrow(
      /accepted artifacts changed/,
    );
  });

  it.each(["incomplete", "invalid", "credential"] as const)(
    "settles a delivered %s report without cancelling another member",
    async (failure) => {
      const raw = sharedPlan(["first-line", "second-line"], 2);
      const contexts: TeammateDispatchContext[] = [];
      const cancel = vi.fn();
      const receipt = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            contexts.push(context);
            writeReport(env.taskRoot, context);
            if (context.assignment.assignmentId === "work-0") {
              const file = path.join(
                env.taskRoot,
                path.dirname(context.assignment.briefPath),
                "attempts",
                context.attemptId,
                "report.json",
              );
              const report = JSON.parse(fs.readFileSync(file, "utf8"));
              if (failure === "invalid") report.answer = "";
              if (failure === "credential")
                report.answer = "Bearer synthetic-sensitive-test-value";
              fs.writeFileSync(
                file,
                failure === "incomplete" ? "{" : JSON.stringify(report),
              );
            }
            await recordReportExit(env.taskRoot, context);
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("no second input");
          },
          cancel,
        },
      });
      expect(receipt.status, JSON.stringify(receipt)).toBe("AWAITING_REVIEW");
      expect(receipt.assignments).toEqual([
        { assignmentId: "work-0", status: "FINAL_FAILED" },
        { assignmentId: "work-1", status: "AWAITING_REVIEW" },
      ]);
      expect(contexts).toHaveLength(2);
      expect(cancel).not.toHaveBeenCalled();
      const events = await readTeamworkEvents({
        sessionId: "parallel",
        cwd: env.projectDir,
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "coordination",
          entity: "assignment",
          assignmentId: "work-0",
          state: "FINAL_FAILED",
          payload: expect.objectContaining({ reportState: "invalid" }),
        }),
      );
      expect(JSON.stringify(events)).not.toContain("synthetic-sensitive");
    },
  );

  it.each(["binding", "source", "digest", "exit"] as const)(
    "retains reconciliation for a report with %s uncertainty",
    async (failure) => {
      const raw = sharedPlan(["first-line"], 1);
      const receipt = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            writeReport(env.taskRoot, context);
            const file = path.join(
              env.taskRoot,
              path.dirname(context.assignment.briefPath),
              "attempts",
              context.attemptId,
              "report.json",
            );
            if (failure === "binding" || failure === "source") {
              const report = JSON.parse(fs.readFileSync(file, "utf8"));
              if (failure === "binding")
                report.assignment_id = "another-assignment";
              else report.source_digest = "d".repeat(64);
              report.answer = "";
              fs.writeFileSync(file, JSON.stringify(report));
            }
            if (failure !== "exit")
              await recordReportExit(env.taskRoot, context);
            if (failure === "digest") fs.writeFileSync(file, "{");
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("no second input");
          },
        },
      });
      expect(receipt.status).toBe("RECONCILIATION_REQUIRED");
      expect(receipt.assignments).not.toContainEqual({
        assignmentId: "work-0",
        status: "FINAL_FAILED",
      });
    },
  );

  it("reports schema-4 reuse as conditional native admission, not a successful process probe", async () => {
    sharedPlan(["research-line", "research-line"], 2);
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await teamworkBatch(path.join(env.taskRoot, "shared-plan.json"), {
      task: env.taskRoot,
      preflight: true,
    });
    const result = JSON.parse(String(output.mock.calls.at(-1)?.[0]));
    expect(result.processProbe).toBe("not_run");
    expect(
      result.sessionReuse.map((item: { strategy: string }) => item.strategy),
    ).toEqual([
      "compatible-idle-native-thread",
      "compatible-idle-native-thread",
    ]);
  });

  it("runs an old unstarted plan without rewriting it or exposing ungranted cross-pack history", async () => {
    const raw = sharedPlan(["line", "line", "line"], 2);
    for (const assignment of raw.assignments as Record<string, unknown>[]) {
      const file = path.join(env.taskRoot, String(assignment.brief_path));
      const brief = JSON.parse(fs.readFileSync(file, "utf8"));
      delete brief.history_visibility;
      delete assignment.history_visibility;
      fs.writeFileSync(file, JSON.stringify(brief));
      assignment.brief_digest = computeTeamworkPlanHash(brief);
    }
    raw.plan_hash = computeTeamworkPlanHash(raw);
    const original = JSON.stringify(raw);
    const contexts: TeammateDispatchContext[] = [];
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          contexts.push(context);
          writeReport(env.taskRoot, context);
          await recordReportExit(env.taskRoot, context);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no second input");
        },
      },
    });
    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(contexts).toHaveLength(3);
    expect(contexts.every((context) => !context.reuse)).toBe(true);
    expect(JSON.stringify(raw)).toBe(original);
  });

  it("rolls 24 packs through eight settled compatible threads and preserves executed descendants after ancestor drift", async () => {
    const raw = sharedPlan(
      Array.from({ length: 24 }, () => "research-line"),
      8,
    );
    const contexts: TeammateDispatchContext[] = [];
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host: { ...host, verifiedHostCap: 8 },
      guard,
      config: {
        teammate: { maxConcurrency: 8 },
        guard: { maxLiveTeammates: 8, nonBatchReserved: 0 },
      },
      runtime: {
        async dispatch(context) {
          contexts.push(context);
          writeReport(env.taskRoot, context);
          await recordReportExit(env.taskRoot, context, true, undefined, true);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no second input");
        },
      },
    });
    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(contexts).toHaveLength(24);
    expect(contexts.filter((context) => !context.reuse)).toHaveLength(8);
    expect(contexts.filter((context) => context.reuse)).toHaveLength(16);
    const events = await readTeamworkEvents({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    const native = events.filter((event) => event.kind === "session_bound");
    expect(new Set(native.map((event) => event.sessionId)).size).toBe(8);
    const descendant = contexts.find((context) => context.reuse);
    if (!descendant?.reuse) throw new Error("fixture did not reuse a thread");
    const ancestor = contexts.find(
      (context) => context.attemptId === descendant.reuse?.attemptId,
    );
    if (!ancestor) throw new Error("fixture lost its exact ancestor");
    const reportPath = (context: TeammateDispatchContext) =>
      path.join(
        env.taskRoot,
        path.dirname(context.assignment.briefPath),
        "attempts",
        context.attemptId,
        "report.json",
      );
    const digest = crypto
      .createHash("sha256")
      .update(fs.readFileSync(reportPath(descendant)))
      .digest("hex");
    fs.appendFileSync(reportPath(ancestor), "\n");
    await expect(
      reviewTeamworkReport({
        plan: validateTeamworkPlan(raw, env.taskRoot),
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        assignmentId: descendant.assignment.assignmentId,
        reportSha256: digest,
        decision: "accepted",
        reason: "Inspect the original chain",
      }),
    ).rejects.toThrow(/digest|changed/);
    expect(
      await readTeamworkEvents({ sessionId: "parallel", cwd: env.projectDir }),
    ).toEqual(events);
  });

  it("keeps FIFO moving past a busy compatible thread and reuses an idle thread from another slot", async () => {
    const raw = sharedPlan(["g", "h", "h", "g"], 2);
    let releaseB = (): void => {
      throw new Error("B not waiting");
    };
    let releaseC = (): void => {
      throw new Error("C not waiting");
    };
    const b = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const c = new Promise<void>((resolve) => {
      releaseC = resolve;
    });
    const contexts: TeammateDispatchContext[] = [];
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          contexts.push(context);
          writeReport(env.taskRoot, context);
          await recordReportExit(env.taskRoot, context, true, undefined, true);
          if (context.assignment.assignmentId === "work-2") releaseB();
          if (context.assignment.assignmentId === "work-3") releaseC();
        },
        async wait(context) {
          if (context.assignment.assignmentId === "work-1") await b;
          if (context.assignment.assignmentId === "work-2") await c;
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation");
        },
      },
    });
    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(contexts.map((context) => context.assignment.assignmentId)).toEqual([
      "work-0",
      "work-1",
      "work-2",
      "work-3",
    ]);
    expect(contexts[2]?.reuse).toBeUndefined();
    expect(contexts[3]?.reuse?.attemptId).toBe(contexts[0]?.attemptId);
    const slots = contexts
      .filter((context) =>
        ["work-0", "work-3"].includes(context.assignment.assignmentId),
      )
      .map(
        (context) =>
          JSON.parse(
            fs.readFileSync(
              path.join(
                env.taskRoot,
                path.dirname(context.assignment.briefPath),
                "attempts",
                context.attemptId,
                "claim.json",
              ),
              "utf8",
            ),
          ).slot,
      );
    expect(slots).toEqual([0, 1]);
    const assignments = validateTeamworkPlan(raw, env.taskRoot).assignments;
    const first = assignments[0];
    if (!first) throw new Error("missing fixture assignment");
    expect(
      compatibleTeammateReuse(first, { ...first, reuseGroup: "another-line" }),
    ).toBe(false);
    expect(
      compatibleTeammateReuse(first, {
        ...first,
        evaluationGroup: { id: "blind-line", kind: "review_line" },
      }),
    ).toBe(false);
    expect(
      compatibleTeammateReuse(first, {
        ...first,
        execution: {
          ...first.execution,
          launch: { ...first.execution.launch, model: "another-model" },
        },
      }),
    ).toBe(false);
  });

  it("stops later admission when an ancestor context changes instead of hiding it with a fresh thread", async () => {
    const file = path.join(env.projectDir, "research-source.md");
    fs.writeFileSync(file, "Original research source.\n");
    const raw = sharedPlan(
      ["research-line", "research-line"],
      1,
      path.basename(file),
    );
    const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
      writeReport(env.taskRoot, context);
      await recordReportExit(env.taskRoot, context, true, undefined, true);
    });
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch,
        async wait() {
          fs.writeFileSync(file, "Revoked source after the original exit.\n");
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation");
        },
      },
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(
      receipt.assignments.find((item) => item.assignmentId === "work-1")
        ?.status,
    ).toBe("FINAL_FAILED");
  });

  it.each(["blocked", "incomplete", "error"] as const)(
    "does not lend a thread whose delivered content status is %s",
    async (status) => {
      const raw = sharedPlan(["research-line", "research-line"], 1);
      const contexts: TeammateDispatchContext[] = [];
      const receipt = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            contexts.push(context);
            writeReport(
              env.taskRoot,
              context,
              undefined,
              context.assignment.assignmentId === "work-0"
                ? status
                : "complete",
            );
            await recordReportExit(
              env.taskRoot,
              context,
              true,
              undefined,
              true,
            );
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("no continuation");
          },
        },
      });
      expect(receipt.status).toBe("AWAITING_REVIEW");
      expect(contexts).toHaveLength(2);
      expect(contexts.every((context) => !context.reuse)).toBe(true);
    },
  );

  it.each([
    "unchanged",
    "source-revoked",
    "report-changed",
    "unknown-turn",
    "changed-binding",
    "later-input",
  ] as const)(
    "revalidates all shared history before resuming the last failed pack: %s",
    async (condition) => {
      const source = path.join(env.projectDir, "prior-source.md");
      fs.writeFileSync(source, "Original shared source.\n");
      const raw = sharedPlan(
        ["research-line", "research-line"],
        1,
        path.basename(source),
      );
      let ancestor!: TeammateDispatchContext;
      let failed!: TeammateDispatchContext;
      await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            if (context.assignment.assignmentId === "work-0") {
              ancestor = context;
              writeReport(env.taskRoot, context);
              await recordReportExit(
                env.taskRoot,
                context,
                true,
                undefined,
                true,
              );
              return;
            }
            failed = context;
            if (!context.claim || !context.reuse)
              throw new Error(
                "Fixture requires the real selected predecessor and claim",
              );
            const scope = {
              unit: "trellis-provider-fixture.scope",
              boot: "fixture-boot",
            };
            const token = crypto.randomUUID();
            const launch = writeTeammateLaunchIntent({
              taskRoot: env.taskRoot,
              briefPath: context.assignment.briefPath,
              identity: {
                taskId: context.plan.taskId,
                batchId: context.plan.batchId,
                assignmentId: context.assignment.assignmentId,
                attemptId: context.attemptId,
                teammateId: context.teammateId,
              },
              planHash: context.plan.planHash,
              briefDigest: context.assignment.briefDigest,
              sourceDigest: context.assignment.sourceDigest,
              claim: context.claim,
              invocation: { command: "fixture-provider", args: [] },
              scope,
              providerGuardToken: token,
              providerThreadId: context.reuse.threadId,
              providerReuse: context.reuse,
            });
            const base = {
              sessionId: context.plan.sessionId,
              cwd: env.projectDir,
              by: "main",
              batchId: context.plan.batchId,
              entity: "attempt" as const,
              assignmentId: context.assignment.assignmentId,
              attemptId: context.attemptId,
              teammateId: context.teammateId,
              planHash: context.plan.planHash,
            };
            const process = {
              pid: 1234,
              processScope: scope.unit,
              processScopeBoot: scope.boot,
              claimSha256: context.claim.sha256,
              launchIntentSha256: launch.sha256,
            };
            await recordCoordinationEvent({
              ...base,
              action: "process_started",
              payload: process,
            });
            await appendEvent(context.plan.sessionId, {
              kind: "session_bound",
              by: context.teammateId,
              worker: context.teammateId,
              batchId: context.plan.batchId,
              attemptId: context.attemptId,
              sessionId: context.reuse.threadId,
            });
            const native = {
              connectionId: "failed-connection",
              threadId: context.reuse.threadId,
              requestId: 9,
              inputSha256: "f".repeat(64),
              providerGuardToken: token,
              configurationSha256: (condition === "changed-binding"
                ? "a"
                : "e"
              ).repeat(64),
              executableIdentity: "/fixture/native/codex",
              previousAssignmentId: context.reuse.assignmentId,
              previousAttemptId: context.reuse.attemptId,
              previousTeammateId: context.reuse.teammateId,
              previousTurnId: context.reuse.turnId,
            };
            await recordCoordinationEvent({
              ...base,
              action: "provider_turn_intent",
              payload: native,
            });
            if (condition !== "unknown-turn")
              await recordCoordinationEvent({
                ...base,
                action: "provider_turn_started",
                payload: { ...native, turnId: "failed-pack-turn" },
              });
            await recordCoordinationEvent({
              ...base,
              action: "process_exited",
              payload: process,
            });
          },
          async wait(context) {
            return context.assignment.assignmentId === "work-0"
              ? { kind: "report", terminal: true }
              : {
                  kind: "failed",
                  terminal: true,
                  reason: "member execution budget elapsed",
                };
          },
          async continue() {
            throw new Error("no continuation");
          },
        },
      });
      const reportFile = path.join(
        env.taskRoot,
        path.dirname(ancestor.assignment.briefPath),
        "attempts",
        ancestor.attemptId,
        "report.json",
      );
      await reviewTeamworkReport({
        plan: ancestor.plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        assignmentId: ancestor.assignment.assignmentId,
        reportSha256: crypto
          .createHash("sha256")
          .update(fs.readFileSync(reportFile))
          .digest("hex"),
        decision: "accepted",
        reason: "Original source and report were checked",
      });
      const query = {
        planPath: path.join(env.taskRoot, "shared-plan.json"),
        cwd: env.projectDir,
        taskRoot: env.taskRoot,
        assignmentId: failed.assignment.assignmentId,
        attemptId: failed.attemptId,
        approvalRef: "Explicitly approved recovery of this last failed pack",
      };
      if (condition === "later-input") {
        await recordCoordinationEvent({
          sessionId: failed.plan.sessionId,
          cwd: env.projectDir,
          by: "main",
          batchId: "later-batch",
          entity: "attempt",
          action: "provider_turn_intent",
          assignmentId: "later-pack",
          attemptId: "later-attempt",
          teammateId: "later-teammate",
          planHash: "b".repeat(64),
          providerSessionId: failed.reuse?.threadId,
          payload: {
            threadId: failed.reuse?.threadId,
            connectionId: "later-connection",
            requestId: 1,
            inputSha256: "d".repeat(64),
          },
        });
        await expect(prepareTeamworkResume(query)).rejects.toThrow(
          "later assignment input",
        );
        return;
      }
      if (condition === "unknown-turn" || condition === "changed-binding") {
        await expect(prepareTeamworkResume(query)).rejects.toThrow(
          condition === "unknown-turn"
            ? "unknown native turn"
            : "shared-history execution binding",
        );
        return;
      }
      const resumed = await prepareTeamworkResume(query);
      const recovery = validateTeamworkPlan(
        JSON.parse(fs.readFileSync(resumed.planPath, "utf8")),
        env.taskRoot,
      );
      expect(
        await readTeamworkResumeAdmission(
          recovery,
          env.taskRoot,
          env.projectDir,
        ),
      ).toEqual({
        turnId: "failed-pack-turn",
        interrupted: true,
        configurationSha256: "e".repeat(64),
        executableIdentity: "/fixture/native/codex",
      });
      if (condition === "source-revoked")
        fs.writeFileSync(source, "Revoked ancestor input.\n");
      if (condition === "report-changed") fs.appendFileSync(reportFile, "\n");
      if (condition !== "unchanged") {
        await expect(
          readTeamworkResumeAdmission(recovery, env.taskRoot, env.projectDir),
        ).rejects.toThrow();
        await expect(prepareTeamworkResume(query)).rejects.toThrow();
      } else {
        let recovered!: TeammateDispatchContext;
        const receipt = await runTeamworkCoordinator({
          plan: JSON.parse(fs.readFileSync(resumed.planPath, "utf8")),
          taskRoot: env.taskRoot,
          cwd: env.projectDir,
          host,
          guard,
          config,
          runtime: {
            async dispatch(context) {
              recovered = context;
              writeReport(env.taskRoot, context);
              await recordReportExit(
                env.taskRoot,
                context,
                true,
                undefined,
                true,
                failed.reuse?.threadId,
              );
            },
            async wait() {
              return { kind: "report", terminal: true };
            },
            async continue() {
              throw new Error("no continuation");
            },
          },
        });
        expect(receipt.status).toBe("AWAITING_REVIEW");
        const recoveredFile = path.join(
          env.taskRoot,
          path.dirname(recovered.assignment.briefPath),
          "attempts",
          recovered.attemptId,
          "report.json",
        );
        fs.writeFileSync(
          source,
          "Ancestor revoked after the recovered execution.\n",
        );
        await expect(
          reviewTeamworkReport({
            plan: recovery,
            taskRoot: env.taskRoot,
            cwd: env.projectDir,
            assignmentId: recovered.assignment.assignmentId,
            reportSha256: crypto
              .createHash("sha256")
              .update(fs.readFileSync(recoveredFile))
              .digest("hex"),
            decision: "accepted",
            reason: "Check the entire original shared history",
          }),
        ).rejects.toThrow();
      }
    },
  );

  it("observes the original live coordinator without its host handle or another dispatch", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const file = path.join(env.taskRoot, "plan.json");
    fs.writeFileSync(file, JSON.stringify(raw));
    vi.stubEnv("CODEX_THREAD_ID", "recovery-fixture-owner");
    recordForegroundWait(env.projectDir, plan, {
      planPath: file,
      taskRoot: env.taskRoot,
    });
    const bucket = projectDir(
      resolveTeamworkSession({ sessionId: plan.sessionId, cwd: env.projectDir })
        .project,
    );
    writeBatchReservation(bucket, {
      schemaVersion: 1,
      sessionId: plan.sessionId,
      batchId: plan.batchId,
      planHash: plan.planHash,
      capacity: 1,
      ownerPid: process.pid,
      ownerIdentity: readProcessIdentity(process.pid),
    });
    const localBin = path.join(env.tmpDir, "bin");
    fs.mkdirSync(localBin);
    fs.symlinkSync(
      path.resolve(__dirname, "../../bin/trellis.js"),
      path.join(localBin, "trellis"),
    );
    const nativeObserve = () => {
      const observed = spawnSync(
        "trellis",
        ["teamwork", "reconcile", file, "--task", env.taskRoot, "--wait", "1"],
        {
          cwd: env.projectDir,
          env: {
            ...process.env,
            PATH: `${localBin}${path.delimiter}${process.env.PATH ?? ""}`,
          },
          encoding: "utf8",
          timeout: 10000,
        },
      );
      expect(observed.status, observed.stderr).toBe(0);
      return JSON.parse(observed.stdout) as {
        outcome: string;
        planHash: string;
      };
    };
    let finish = (): void => {
      throw new Error("wait not initialized");
    };
    let started = (): void => {
      throw new Error("start not initialized");
    };
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const ready = new Promise<void>((resolve) => {
      started = resolve;
    });
    const dispatch = vi.fn();
    const original = runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard: {
        acquire: guard.acquire,
        release: async () => {
          fs.unlinkSync(
            batchReservationPath(bucket, plan.sessionId, plan.batchId),
          );
          clearForegroundWait(env.projectDir, plan);
        },
      },
      config,
      runtime: {
        dispatch,
        wait: async (context) => {
          started();
          await pending;
          writeReport(env.taskRoot, context);
          return { kind: "report", terminal: true };
        },
        continue: vi.fn(),
      },
    });
    await ready;
    const before = await readTeamworkEvents({
      sessionId: plan.sessionId,
      cwd: env.projectDir,
    });
    const log = vi.spyOn(console, "log").mockImplementation(vi.fn());
    try {
      const hook = spawnSync(
        "python3",
        [
          path.resolve(
            __dirname,
            "../../src/templates/shared-hooks/guard-teamwork-wait.py",
          ),
        ],
        {
          encoding: "utf8",
          input: JSON.stringify({
            cwd: env.projectDir,
            session_id: "recovery-fixture-owner",
            tool_name: "Bash",
            tool_input: {
              command: `trellis teamwork reconcile ${file} --task ${env.taskRoot} --wait 1`,
            },
          }),
        },
      );
      expect(hook.status, hook.stderr).toBe(0);
      expect(JSON.parse(hook.stdout).hookSpecificOutput).toMatchObject({
        additionalContext: expect.stringContaining("native CLI checks"),
      });
      expect(JSON.parse(hook.stdout).hookSpecificOutput.permissionDecision).toBeUndefined();
      expect(nativeObserve()).toMatchObject({
        outcome: "pending",
        planHash: plan.planHash,
      });
      expect(
        fs.existsSync(foregroundWaitFile(env.projectDir, plan) ?? ""),
      ).toBe(true);
      await Promise.all([
        teamworkReconcile(file, { task: env.taskRoot, wait: "1" }),
        teamworkReconcile(file, { task: env.taskRoot, wait: "1" }),
      ]);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
        mode: "observe",
        outcome: "pending",
        state: "RUNNING",
        planHash: plan.planHash,
        deadline: plan.deadline,
      });
      expect(
        await readTeamworkEvents({
          sessionId: plan.sessionId,
          cwd: env.projectDir,
        }),
      ).toEqual(before);
      expect(dispatch).toHaveBeenCalledTimes(1);
      writeBatchReservation(bucket, {
        schemaVersion: 1,
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        planHash: plan.planHash,
        capacity: 1,
        ownerPid: 99999999,
      });
      await teamworkReconcile(file, { task: env.taskRoot });
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
        status: "blocked",
        coordinatorRecoveryRequired: true,
      });
      await expect(
        teamworkReconcile(file, {
          task: env.taskRoot,
          execute: true,
          reason: "owner absent but provider exit unconfirmed",
        }),
      ).rejects.toThrow(/preserve its lease/);
      expect(
        await readTeamworkEvents({
          sessionId: plan.sessionId,
          cwd: env.projectDir,
        }),
      ).toEqual(before);
      writeBatchReservation(bucket, {
        schemaVersion: 1,
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        planHash: plan.planHash,
        capacity: 1,
        ownerPid: process.pid,
      });
      finish();
      expect(await original).toMatchObject({ status: "AWAITING_REVIEW" });
      expect(nativeObserve()).toMatchObject({
        outcome: "settled",
        planHash: plan.planHash,
      });
      expect(
        fs.existsSync(foregroundWaitFile(env.projectDir, plan) ?? ""),
      ).toBe(false);
      await teamworkReconcile(file, { task: env.taskRoot, wait: "1" });
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
        outcome: "settled",
        receipt: { status: "AWAITING_REVIEW" },
        result: {
          semanticValidation: "not_run",
          reports: [{ disposition: "pending" }],
        },
      });
      const oldExitCode = process.exitCode;
      try {
        recordForegroundWait(env.projectDir, plan, {
          planPath: file,
          taskRoot: env.taskRoot,
        });
        writeBatchReservation(bucket, {
          schemaVersion: 1,
          sessionId: plan.sessionId,
          batchId: plan.batchId,
          planHash: plan.planHash,
          capacity: 1,
          ownerPid: process.pid,
          ownerIdentity: readProcessIdentity(process.pid),
        });
        const reservation = batchReservationPath(
          bucket,
          plan.sessionId,
          plan.batchId,
        );
        await teamworkReconcile(file, { task: env.taskRoot, wait: "1" });
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
          outcome: "pending",
          state: "AWAITING_REVIEW",
          blockers: [expect.stringContaining("original coordinator")],
        });
        expect(process.exitCode).toBe(oldExitCode);
        expect(fs.existsSync(reservation)).toBe(true);
        await expect(
          teamworkReconcile(file, {
            task: env.taskRoot,
            execute: true,
            reason: "live coordinator must not lose its reservation",
          }),
        ).rejects.toThrow(/still alive/);
        fs.unlinkSync(reservation);
        process.exitCode = 0;
        await teamworkBatch(file, { task: env.taskRoot, json: true });
        expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
          outcome: "reconciliation_required",
          blockers: [expect.stringContaining("Foreground wait")],
        });
        expect(process.exitCode).toBe(1);
        expect(
          fs.existsSync(foregroundWaitFile(env.projectDir, plan) ?? ""),
        ).toBe(true);
        await teamworkReconcile(file, {
          task: env.taskRoot,
          execute: true,
          reason: "remove orphan wait for settled batch",
        });
        expect(
          fs.existsSync(foregroundWaitFile(env.projectDir, plan) ?? ""),
        ).toBe(false);
      } finally {
        process.exitCode = oldExitCode;
      }
      expect(dispatch).toHaveBeenCalledTimes(1);
    } finally {
      finish();
      await original;
    }
  });

  it("previews and explicitly reconciles a dead coordinator still recorded RUNNING", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const file = path.join(env.taskRoot, "plan.json");
    fs.writeFileSync(file, JSON.stringify(raw));
    for (const [queueIndex, assignment] of plan.assignments.entries())
      writeTeammateQueueFact({
        taskRoot: env.taskRoot,
        briefPath: assignment.briefPath,
        taskId: plan.taskId,
        batchId: plan.batchId,
        assignmentId: assignment.assignmentId,
        planHash: plan.planHash,
        briefDigest: assignment.briefDigest,
        sourceDigest: assignment.sourceDigest,
        queueIndex,
      });
    for (const state of ["PREPARED", "VALIDATING_PLAN", "RUNNING"] as const)
      await recordCoordinationEvent({
        sessionId: plan.sessionId,
        cwd: env.projectDir,
        by: "main",
        batchId: plan.batchId,
        entity: "batch",
        action: "state_transition",
        state,
        planHash: plan.planHash,
        ...(state === "PREPARED" ? { payload: { effectiveCapacity: 1 } } : {}),
      });
    await recordCoordinationEvent({
      sessionId: plan.sessionId,
      cwd: env.projectDir,
      by: "main",
      batchId: plan.batchId,
      entity: "assignment",
      assignmentId: "work-a",
      action: "state_transition",
      state: "QUEUED",
      planHash: plan.planHash,
    });
    const bucket = projectDir(
      resolveTeamworkSession({ sessionId: plan.sessionId, cwd: env.projectDir })
        .project,
    );
    writeBatchReservation(bucket, {
      schemaVersion: 1,
      sessionId: plan.sessionId,
      batchId: plan.batchId,
      planHash: plan.planHash,
      capacity: 1,
      ownerPid: 99999999,
    });
    const before = await readTeamworkEvents({
      sessionId: plan.sessionId,
      cwd: env.projectDir,
    });
    const log = vi.spyOn(console, "log").mockImplementation(vi.fn());
    await teamworkReconcile(file, { task: env.taskRoot });
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: "ready",
      coordinatorRecoveryRequired: true,
    });
    expect(
      await readTeamworkEvents({
        sessionId: plan.sessionId,
        cwd: env.projectDir,
      }),
    ).toEqual(before);
    await teamworkReconcile(file, {
      task: env.taskRoot,
      execute: true,
      reason: "verified original owner exited before dispatch",
    });
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      status: "SETTLED_WITH_FAILURE",
    });
    expect(
      (
        await readCoordinationState({
          sessionId: plan.sessionId,
          cwd: env.projectDir,
        })
      ).issues,
    ).toEqual([]);
  });

  it("rejects invalid observation budgets and disposition combinations before reading a plan", async () => {
    for (const wait of ["0", "61", "1.5", "01", "NaN", ""])
      await expect(
        teamworkReconcile("missing.json", { task: env.taskRoot, wait }),
      ).rejects.toThrow(/1 to 60/);
    for (const disposition of [
      { execute: true },
      { reason: "do not mutate" },
      { confirmUnknownProcessExit: true },
    ])
      await expect(
        teamworkReconcile("missing.json", {
          task: env.taskRoot,
          wait: "1",
          ...disposition,
        }),
      ).rejects.toThrow(/cannot be combined/);
  });

  it("requires associated exit evidence before retiring an uncertain batch", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"], 0);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch: vi.fn(),
        wait: async () => ({
          kind: "reconciliation",
          reason: "lost provider handle",
        }),
        continue: vi.fn(),
      },
    });
    const request = {
      plan,
      cwd: env.projectDir,
      reason: "verified provider termination",
    };
    expect(await reconcileTeamworkBatch(request)).toMatchObject({
      status: "blocked",
    });
    await expect(
      reconcileTeamworkBatch({ ...request, execute: true }),
    ).rejects.toThrow(/preserve its lease/);
    const identity = {
      sessionId: plan.sessionId,
      cwd: env.projectDir,
      by: "main",
      batchId: plan.batchId,
      entity: "attempt" as const,
      attemptId: "work-a.attempt.0",
      planHash: plan.planHash,
    };
    const scope = {
      pid: 120,
      processScope:
        "trellis-provider-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.scope",
      processScopeBoot: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    };
    await recordCoordinationEvent({
      ...identity,
      action: "process_started",
      payload: scope,
      idempotencyKey: "fixture-start",
    });
    await recordCoordinationEvent({
      ...identity,
      action: "process_exited",
      payload: { pid: scope.pid },
      idempotencyKey: "legacy-exit",
    });
    expect(await reconcileTeamworkBatch(request)).toMatchObject({
      status: "blocked",
    });
    await expect(
      recordCoordinationEvent({
        ...identity,
        action: "process_exited",
        payload: scope,
        idempotencyKey: "fixture-exit",
      }),
    ).rejects.toThrow(/conflicting coordination fact/);
    // The complete-exit positive case has no earlier incomplete exit observation.
    const file = eventsPath(plan.sessionId, projectKey(env.projectDir));
    const lines = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    const incomplete = JSON.parse(lines.pop() ?? "{}");
    expect(incomplete.idempotencyKey).toBe("legacy-exit");
    fs.writeFileSync(file, lines.join("\n") + "\n");
    await recordCoordinationEvent({
      ...identity,
      action: "process_exited",
      payload: scope,
      idempotencyKey: "fixture-exit",
    });
    expect(await reconcileTeamworkBatch(request)).toEqual({
      status: "ready",
      blockers: [],
    });
    expect(
      await reconcileTeamworkBatch({ ...request, execute: true }),
    ).toMatchObject({ status: "SETTLED_WITH_FAILURE" });
    expect(
      await reconcileTeamworkBatch({ ...request, execute: true }),
    ).toMatchObject({ status: "SETTLED_WITH_FAILURE" });
    const state = await readCoordinationState({
      sessionId: plan.sessionId,
      cwd: env.projectDir,
    });
    expect(state.leases).toHaveLength(0);
    expect(state.issues).toEqual([]);
  });

  it("checks launcher death before probing the scope, preserving a late descendant", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const pid = 2147000001;
    const boot = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    const initial = await runTeamworkCoordinator({
      plan: raw, taskRoot: env.taskRoot, cwd: env.projectDir, host, guard, config,
      runtime: {
        async dispatch(context) {
          await recordCoordinationEvent({
            sessionId: context.plan.sessionId, cwd: env.projectDir, by: "main",
            batchId: context.plan.batchId, entity: "attempt", action: "process_started",
            assignmentId: context.assignment.assignmentId, attemptId: context.attemptId,
            teammateId: context.teammateId, planHash: context.plan.planHash,
            payload: {
              pid, processIdentity: `${pid}:${boot}:1`,
              processScope: "trellis-provider-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.scope",
              processScopeBoot: boot,
            },
          });
        },
        async wait() { return { kind: "reconciliation", reason: "lost original handle" }; },
        async continue() { throw new Error("no continuation"); },
      },
    });
    expect(initial.status).toBe("RECONCILIATION_REQUIRED");
    const calls: string[] = [];
    let launcherGone = false;
    vi.spyOn(processIdentity, "processBirthGone").mockImplementation(() => {
      calls.push("launcher");
      launcherGone = true;
      return true;
    });
    vi.spyOn(providerScope, "providerScopeState").mockImplementation(async () => {
      calls.push("scope");
      return launcherGone ? "alive" : "exited";
    });
    const request = {
      plan: validateTeamworkPlan(raw, env.taskRoot), taskRoot: env.taskRoot,
      cwd: env.projectDir, reason: "Check the original scope",
    };
    expect(await reconcileTeamworkBatch(request)).toMatchObject({ status: "blocked" });
    expect(calls).toEqual(["launcher", "scope"]);
    await expect(reconcileTeamworkBatch({ ...request, execute: true })).rejects.toThrow(/preserve its lease/);
    const state = await readCoordinationState({ sessionId: "parallel", cwd: env.projectDir });
    expect(state.leases).toHaveLength(1);
  });

  it("requires explicit audited confirmation to retire an attempt with unknown process identity", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"], 0);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch: vi.fn(),
        wait: async () => ({
          kind: "reconciliation",
          reason: "lost provider handle",
        }),
        continue: vi.fn(),
      },
    });
    const request = {
      plan,
      cwd: env.projectDir,
      reason: "Operator confirmed the provider process is no longer active",
    };
    expect(await reconcileTeamworkBatch(request)).toMatchObject({
      status: "blocked",
    });
    await expect(
      reconcileTeamworkBatch({ ...request, execute: true }),
    ).rejects.toThrow(/preserve its lease/);
    const file = eventsPath(plan.sessionId);
    const beforeConfirmation = fs.readFileSync(file);
    const open = fsp.open.bind(fsp);
    const failConfirmation = vi
      .spyOn(fsp, "open")
      .mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] === file) {
          const write = handle.writeFile.bind(handle);
          vi.spyOn(handle, "writeFile").mockImplementation(
            async (data, ...options) => {
              if (
                typeof data === "string" &&
                data.includes('"confirmedUnknownProcessExit":true')
              )
                throw new Error("confirmation persistence failed");
              return write(data, ...options);
            },
          );
        }
        return handle;
      });
    try {
      await expect(
        reconcileTeamworkBatch({
          ...request,
          execute: true,
          confirmUnknownProcessExit: true,
        }),
      ).rejects.toThrow("confirmation persistence failed");
    } finally {
      failConfirmation.mockRestore();
    }
    expect(fs.readFileSync(file)).toEqual(beforeConfirmation);
    await expect(
      reconcileTeamworkBatch({
        ...request,
        execute: true,
        confirmUnknownProcessExit: true,
      }),
    ).resolves.toMatchObject({ status: "SETTLED_WITH_FAILURE" });
    const events = await readTeamworkEvents({
      sessionId: plan.sessionId,
      cwd: env.projectDir,
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "coordination",
        action: "reconciliation_resolved",
        reason: request.reason,
        payload: { confirmedUnknownProcessExit: true },
      }),
    );
    const confirmation = events.find(
      (event) =>
        event.kind === "coordination" &&
        event.entity === "attempt" &&
        event.action === "reconciliation_resolved" &&
        event.payload?.confirmedUnknownProcessExit === true,
    );
    expect(confirmation).toMatchObject({
      attemptId: "work-a.attempt.0",
      assignmentId: "work-a",
      teammateId: "work-a.teammate.0",
      planHash: plan.planHash,
      payload: { processStartSeq: null },
    });
    if (!confirmation) throw new Error("Missing original exit confirmation");
    const irreversible = events.find(
      (event) =>
        event.kind === "coordination" &&
        (event.action === "terminal_observed" ||
          event.action === "lease_released"),
    );
    if (!irreversible) throw new Error("Missing terminal settlement");
    expect(irreversible.seq).toBeGreaterThan(confirmation.seq);
    fs.writeFileSync(
      file,
      events
        .filter((event) => event.seq <= confirmation.seq)
        .map((event) => JSON.stringify(event))
        .join("\n") + "\n",
    );
    expect(
      (await readCoordinationState({ sessionId: plan.sessionId })).leases,
    ).toHaveLength(1);
    expect(
      await reconcileTeamworkBatch({ ...request, execute: true }),
    ).toMatchObject({
      status: "SETTLED_WITH_FAILURE",
    });
  });

  it("preserves a changed reconciliation disposition reason after an interrupted resolution", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"], 0);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch: vi.fn(),
        wait: async () => ({
          kind: "reconciliation",
          reason: "lost provider handle",
        }),
        continue: vi.fn(),
      },
    });
    const identity = {
      sessionId: plan.sessionId,
      cwd: env.projectDir,
      by: "main",
      batchId: plan.batchId,
      entity: "attempt" as const,
      attemptId: "work-a.attempt.0",
      planHash: plan.planHash,
    };
    const scope = {
      pid: 120,
      processScope:
        "trellis-provider-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.scope",
      processScopeBoot: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb",
    };
    await recordCoordinationEvent({
      ...identity,
      action: "process_started",
      payload: scope,
      idempotencyKey: "fixture-start",
    });
    await recordCoordinationEvent({
      ...identity,
      action: "process_exited",
      payload: scope,
      idempotencyKey: "fixture-exit",
    });
    await recordCoordinationEvent({
      sessionId: plan.sessionId,
      cwd: env.projectDir,
      by: "main",
      batchId: plan.batchId,
      entity: "batch",
      action: "reconciliation_resolved",
      reason: "first resolution before crash",
      idempotencyKey: `${plan.batchId}:reconciled`,
    });
    await reconcileTeamworkBatch({
      plan,
      cwd: env.projectDir,
      execute: true,
      reason: "verified termination after recovery",
    });
    const resolutions = (
      await readTeamworkEvents({
        sessionId: plan.sessionId,
        cwd: env.projectDir,
      })
    ).filter(
      (event) =>
        event.kind === "coordination" &&
        event.batchId === plan.batchId &&
        event.action === "reconciliation_resolved",
    );
    expect(resolutions.map((event) => event.reason)).toEqual([
      "first resolution before crash",
      "verified termination after recovery",
    ]);
  });

  it.each([
    "reservation",
    "foreground",
    "input",
    "execution",
    "budget",
    "independence",
    "late-reservation",
    "source",
  ] as const)(
    "rejects a derived retry with changed %s evidence at construction and dispatch",
    async (changed) => {
      const sourceFile = path.join(env.projectDir, "reference.md");
      if (changed === "source")
        fs.writeFileSync(sourceFile, "Approved input\n");
      const raw = createPlan(
        env.taskRoot,
        ["work-a"],
        0,
        false,
        changed === "source" ? ["reference.md"] : undefined,
      );
      raw.coordination_digest = readCoordinationConfig(
        env.projectDir,
      ).configDigest;
      raw.plan_hash = computeTeamworkPlanHash(raw);
      const file = path.join(env.taskRoot, "original-plan.json");
      fs.writeFileSync(file, JSON.stringify(raw));
      await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          dispatch: vi.fn(async () => undefined),
          wait: vi.fn(async () => ({
            kind: "failed" as const,
            terminal: true as const,
            reason: "failed work",
          })),
          continue: vi.fn(),
        },
      });
      const original = validateTeamworkPlan(raw, env.taskRoot);
      const request = {
        planPath: file,
        cwd: env.projectDir,
        taskRoot: env.taskRoot,
        output: path.join(env.taskRoot, "retry.json"),
        batch: "retry-1",
        assignments: "work-a",
        deadline: new Date(Date.now() + 60000).toISOString(),
        approvalRef: "user-retry-1",
      };
      const retry = await constructTeamworkRetry(request);
      if (changed === "reservation") {
        writeBatchReservation(projectDir(projectKey(env.projectDir)), {
          schemaVersion: 1,
          sessionId: original.sessionId,
          batchId: original.batchId,
          planHash: original.planHash,
          capacity: 1,
          ownerPid: process.pid,
        });
      } else if (changed === "foreground") {
        vi.stubEnv("CODEX_THREAD_ID", "original-owner");
        recordForegroundWait(env.projectDir, original);
      } else if (changed === "source") {
        fs.appendFileSync(sourceFile, "Unapproved source revision\n");
      } else if (changed !== "late-reservation") {
        const member = (retry.assignments as Record<string, unknown>[])[0];
        const briefFile = path.join(env.taskRoot, String(member.brief_path));
        const brief = JSON.parse(fs.readFileSync(briefFile, "utf8"));
        if (changed === "input")
          brief.input = "A different task not authorized by the original plan";
        if (changed === "execution") {
          brief.execution.profile.model = "different-model";
          brief.execution.launch.model = "different-model";
          brief.model = "different-model";
          member.execution = brief.execution;
          member.model = brief.model;
        }
        if (changed === "budget") {
          brief.max_retries = 1;
          member.max_retries = 1;
        }
        if (changed === "independence") {
          brief.lens = "A different review line";
          member.lens = brief.lens;
        }
        fs.writeFileSync(briefFile, JSON.stringify(brief));
        member.brief_digest = computeTeamworkPlanHash(brief);
        retry.plan_hash = computeTeamworkPlanHash(retry);
        fs.writeFileSync(request.output, JSON.stringify(retry));
        expect(() => validateTeamworkPlan(retry, env.taskRoot)).not.toThrow();
      }
      if (changed === "late-reservation")
        expect(await constructTeamworkRetry(request)).toEqual(retry);
      else
        await expect(constructTeamworkRetry(request)).rejects.toThrow(
          /reservation|foreground|inherit|changed/i,
        );
      if (changed === "reservation" || changed === "foreground")
        await expect(
          constructTeamworkRetry({
            ...request,
            output: path.join(env.taskRoot, "other-retry.json"),
            batch: "other-retry",
          }),
        ).rejects.toThrow(/reservation|foreground/i);
      const dispatch = vi.fn(async () => undefined);
      const running = runTeamworkCoordinator({
        plan: retry,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard:
          changed === "late-reservation"
            ? {
                ...guard,
                async acquire() {
                  writeBatchReservation(
                    projectDir(projectKey(env.projectDir)),
                    {
                      schemaVersion: 1,
                      sessionId: original.sessionId,
                      batchId: original.batchId,
                      planHash: original.planHash,
                      capacity: 1,
                      ownerPid: process.pid,
                    },
                  );
                },
              }
            : guard,
        config,
        runtime: {
          dispatch,
          wait: vi.fn(async () => ({
            kind: "failed" as const,
            terminal: true as const,
            reason: "failed work",
          })),
          continue: vi.fn(),
        },
      });
      if (changed === "late-reservation")
        expect((await running).status).toBe("RECONCILIATION_REQUIRED");
      else
        await expect(running).rejects.toThrow(
          /reservation|foreground|inherit|changed/i,
        );
      expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it("publishes an idempotent linked retry round containing only failed work", async () => {
    const raw = createPlan(env.taskRoot, ["work-a", "work-b"], 0);
    raw.coordination_digest = readCoordinationConfig(
      env.projectDir,
    ).configDigest;
    raw.plan_hash = computeTeamworkPlanHash(raw);
    const file = path.join(env.taskRoot, "original-plan.json");
    fs.writeFileSync(file, JSON.stringify(raw));
    await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          if (context.assignment.assignmentId === "work-a")
            writeReport(env.taskRoot, context);
        },
        async wait(context) {
          return context.assignment.assignmentId === "work-a"
            ? { kind: "report", terminal: true }
            : { kind: "failed", terminal: true, reason: "failed work" };
        },
        continue: vi.fn(),
      },
    });
    const reviewedFile = path.join(
      env.taskRoot,
      "teammates/batch-1/work-a/attempts/work-a.attempt.0/report.json",
    );
    await reviewTeamworkReport({
      plan: validateTeamworkPlan(raw, env.taskRoot),
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      assignmentId: "work-a",
      decision: "accepted",
      reason: "Evidence accepted by main agent",
      reportSha256: crypto
        .createHash("sha256")
        .update(fs.readFileSync(reviewedFile))
        .digest("hex"),
    });
    const request = {
      planPath: file,
      cwd: env.projectDir,
      taskRoot: env.taskRoot,
      output: path.join(env.taskRoot, "retry.json"),
      batch: "retry-1",
      assignments: "work-b",
      deadline: new Date(Date.now() + 60000).toISOString(),
      approvalRef: "user-retry-1",
    };
    const retry = await constructTeamworkRetry(request);
    expect(
      (retry.assignments as Record<string, unknown>[]).map(
        (entry) => entry.assignment_id,
      ),
    ).toEqual(["work-b"]);
    expect(retry.retry_of).toMatchObject({
      batch_id: "batch-1",
      approval_ref: "user-retry-1",
    });
    expect(await constructTeamworkRetry(request)).toEqual(retry);
    const legacyLineage = { ...(retry.retry_of as Record<string, unknown>) };
    delete legacyLineage.plan_path;
    const legacy = { ...retry, retry_of: legacyLineage };
    legacy.plan_hash = computeTeamworkPlanHash(legacy);
    fs.writeFileSync(request.output, JSON.stringify(legacy));
    expect(await constructTeamworkRetry(request)).toEqual(legacy);
    const output = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await teamworkBatch(request.output, {
      task: env.taskRoot,
      preflight: true,
    });
    expect(output).toHaveBeenLastCalledWith(
      expect.stringContaining('"status":"ready"'),
    );
    output.mockRestore();
    await expect(
      constructTeamworkRetry({ ...request, assignments: "work-a" }),
    ).rejects.toThrow(/not a settled failure/);
    const original = validateTeamworkPlan(raw, env.taskRoot);
    const preview = await cleanupTeamworkAttemptEvidence(
      original,
      env.taskRoot,
      env.projectDir,
    );
    expect(preview.files).toHaveLength(1);
    const artifactPath = preview.files[0];
    if (!artifactPath) throw new Error("Expected retained report artifact");
    await expect(
      cleanupTeamworkAttemptEvidence(
        original,
        env.taskRoot,
        env.projectDir,
        "wrong-preview",
      ),
    ).rejects.toThrow(/preview changed/);
    expect(fs.existsSync(path.join(env.taskRoot, artifactPath))).toBe(true);
    expect(
      (
        await cleanupTeamworkAttemptEvidence(
          original,
          env.taskRoot,
          env.projectDir,
          preview.digest,
          undefined,
          "fixture: all external writers paused",
        )
      ).status,
    ).toBe("removed");
    expect(fs.existsSync(path.join(env.taskRoot, artifactPath))).toBe(false);
  });

  it.each([
    "second-delete-failure",
    "external-change-after-removal",
    "after-unlink-checkpoint-failure",
    "cycle",
  ] as const)(
    "keeps retained report dependencies through native cleanup: %s",
    async (condition) => {
      const raw = createPlan(env.taskRoot, ["work-a", "work-b", "work-c"], 0);
      const reportPath = (id: string): string =>
        path.join(
          env.taskRoot,
          "teammates/batch-1",
          id,
          "attempts",
          `${id}.attempt.0`,
          "report.json",
        );
      await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            const id = context.assignment.assignmentId;
            const dependencies =
              id === "work-a"
                ? ["work-b"]
                : id === "work-b"
                  ? condition === "cycle"
                    ? ["work-a", "work-c"]
                    : ["work-c"]
                  : [];
            writeReport(
              env.taskRoot,
              context,
              dependencies.length
                ? dependencies.map((target, index) => ({
                    id: `proof-${index}`,
                    locator: reportPath(target),
                    summary: "Required original report.",
                  }))
                : undefined,
            );
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          continue: vi.fn(),
        },
      });
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      for (const id of ["work-a", "work-b", "work-c"])
        await reviewTeamworkReport({
          plan,
          taskRoot: env.taskRoot,
          cwd: env.projectDir,
          assignmentId: id,
          decision: "accepted",
          reason: "Evidence accepted",
          reportSha256: crypto
            .createHash("sha256")
            .update(fs.readFileSync(reportPath(id)))
            .digest("hex"),
        });
      const preview = await cleanupTeamworkAttemptEvidence(
        plan,
        env.taskRoot,
        env.projectDir,
      );
      if (condition === "cycle") {
        expect(preview.files).toEqual([]);
        expect(
          preview.protected.filter((item) =>
            item.reasons.join().includes("Cyclic"),
          ),
        ).toHaveLength(3);
      }
      const unlink = fs.unlinkSync;
      const rename = fs.renameSync;
      const record = vi
        .spyOn(fs, "renameSync")
        .mockImplementation((from, to) => {
          if (
            condition === "after-unlink-checkpoint-failure" &&
            path.basename(path.dirname(String(to))) ===
              "teamwork-evidence-scans"
          )
            throw Object.assign(
              new Error("removal fact could not be published"),
              { code: "EIO" },
            );
          rename(from, to);
        });
      const deletions: string[] = [];
      const remove = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
        const current = String(file);
        if (current.endsWith("report.json")) {
          deletions.push(current);
          if (
            (condition === "second-delete-failure" ||
              condition === "external-change-after-removal") &&
            current === reportPath("work-b")
          )
            throw Object.assign(new Error("second report removal failed"), {
              code: "EIO",
            });
        }
        unlink(file);
      });
      const result = await cleanupTeamworkAttemptEvidence(
        plan,
        env.taskRoot,
        env.projectDir,
        preview.digest,
        undefined,
        "fixture: all external writers paused",
      );
      remove.mockRestore();
      record.mockRestore();
      if (
        condition === "second-delete-failure" ||
        condition === "external-change-after-removal"
      ) {
        expect(deletions).toEqual([reportPath("work-a"), reportPath("work-b")]);
        expect(result.status).toBe("partial");
        expect(result.removed).toEqual([
          {
            scope: "task",
            path: path.relative(env.taskRoot, reportPath("work-a")),
          },
        ]);
        expect(result.failed).toHaveLength(1);
        expect(fs.existsSync(reportPath("work-a"))).toBe(false);
        expect(
          result.protected.some(
            (item) =>
              item.path === path.relative(env.taskRoot, reportPath("work-c")),
          ),
        ).toBe(true);
        expect(fs.existsSync(reportPath("work-b"))).toBe(true);
        expect(fs.existsSync(reportPath("work-c"))).toBe(true);
        if (!result.scan?.next_cursor)
          throw new Error("missing original deletion continuation");
        if (condition === "external-change-after-removal") {
          const docs = path.join(env.projectDir, "docs");
          fs.mkdirSync(docs);
          const changed = path.join(docs, "new-reference.json");
          fs.writeFileSync(
            changed,
            JSON.stringify({ evidence_refs: [reportPath("work-c")] }),
          );
          const resume = (): ReturnType<
            typeof cleanupTeamworkAttemptEvidence
          > =>
            cleanupTeamworkAttemptEvidence(
              plan,
              env.taskRoot,
              env.projectDir,
              preview.digest,
              result.scan?.next_cursor ?? undefined,
              "fixture: all external writers paused",
            );
          await expect(resume()).rejects.toThrow(
            "appeared during confirmation",
          );
          fs.unlinkSync(changed);
          fs.rmdirSync(docs);
          await expect(resume()).rejects.toThrow(
            "confirmation was invalidated",
          );
          expect(fs.existsSync(reportPath("work-b"))).toBe(true);
          expect(fs.existsSync(reportPath("work-c"))).toBe(true);
          return;
        }
        const resumed = await cleanupTeamworkAttemptEvidence(
          plan,
          env.taskRoot,
          env.projectDir,
          preview.digest,
          result.scan.next_cursor,
          "fixture: all external writers paused",
        );
        expect(resumed.status).toBe("removed");
        expect(resumed.removed).toHaveLength(3);
        expect(resumed.digest).toBe(preview.digest);
        expect(resumed.scan?.next_cursor).toBeNull();
        expect(fs.existsSync(reportPath("work-b"))).toBe(false);
        expect(fs.existsSync(reportPath("work-c"))).toBe(false);
      } else if (condition === "after-unlink-checkpoint-failure") {
        expect(deletions).toEqual([reportPath("work-a")]);
        expect(result.status).toBe("partial");
        expect(result.removed).toEqual([]);
        expect(fs.existsSync(reportPath("work-a"))).toBe(false);
        expect(fs.existsSync(reportPath("work-b"))).toBe(true);
        expect(fs.existsSync(reportPath("work-c"))).toBe(true);
        if (!result.scan?.next_cursor)
          throw new Error("missing unknown-removal checkpoint");
        await expect(
          cleanupTeamworkAttemptEvidence(
            plan,
            env.taskRoot,
            env.projectDir,
            preview.digest,
            result.scan.next_cursor,
            "fixture: all external writers paused",
          ),
        ).rejects.toThrow("unknown after interruption");
      } else {
        expect(deletions).toEqual([]);
        expect(fs.existsSync(reportPath("work-a"))).toBe(true);
      }
      if (condition === "cycle") {
        expect(fs.existsSync(reportPath("work-b"))).toBe(true);
        expect(fs.existsSync(reportPath("work-c"))).toBe(true);
      }
    },
  );

  it.each(["entry-budget", "byte-budget"] as const)(
    "pages both real cleanup CLI entrypoints through preview and exact confirmation without deleting an incomplete %s scan",
    async (budget) => {
      const raw = createPlan(env.taskRoot, ["work-a"], 0);
      const file = path.join(env.taskRoot, "cleanup-plan.json");
      fs.writeFileSync(file, JSON.stringify(raw));
      await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            writeReport(env.taskRoot, context);
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          continue: vi.fn(),
        },
      });
      const report = path.join(
        env.taskRoot,
        "teammates/batch-1/work-a/attempts/work-a.attempt.0/report.json",
      );
      await reviewTeamworkReport({
        plan: validateTeamworkPlan(raw, env.taskRoot),
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        assignmentId: "work-a",
        decision: "accepted",
        reason: "Accepted native fixture evidence",
        reportSha256: crypto
          .createHash("sha256")
          .update(fs.readFileSync(report))
          .digest("hex"),
      });
      const spec = path.join(env.projectDir, ".trellis/spec");
      fs.mkdirSync(spec);
      const content =
        budget === "byte-budget" ? Buffer.alloc(8 * 1024 * 1024, 32) : "source";
      for (
        let index = 0;
        index < (budget === "byte-budget" ? 17 : 10_050);
        index++
      )
        fs.writeFileSync(
          path.join(spec, `${String(index).padStart(5, "0")}.md`),
          content,
        );
      interface Preview {
        status: string;
        digest: string;
        project: string;
        scan: { complete: boolean; next_cursor: string | null };
        removed: unknown[];
      }
      const cli = path.resolve(__dirname, "../../bin/trellis.js");
      const query = (args: string[]): Preview => {
        const result = spawnSync(process.execPath, [cli, "teamwork", ...args], {
          cwd: env.projectDir,
          env: process.env,
          encoding: "utf8",
          timeout: 15_000,
        });
        expect(result.status, result.stderr).toBe(0);
        return JSON.parse(result.stdout) as Preview;
      };
      const complete = (args: string[], page: Preview): Preview => {
        let pages = 0;
        while (page.scan.next_cursor) {
          expect(++pages).toBeLessThanOrEqual(2);
          expect(page.status).toBe("partial");
          expect(fs.existsSync(report)).toBe(args[0] === "cleanup-artifacts");
          page = query([...args, "--continue", page.scan.next_cursor]);
        }
        return page;
      };
      const artifacts = ["cleanup-artifacts", file, "--task", env.taskRoot];
      const partial = query(artifacts);
      expect(partial.scan.complete).toBe(false);
      expect(fs.existsSync(report)).toBe(true);
      const preview = complete(artifacts, partial);
      expect(preview.status).toBe("preview");
      const artifactConfirm = [
        ...artifacts,
        "--confirm",
        preview.digest,
        "--exclusive-window",
        "fixture exclusive window",
      ];
      const confirming = query(artifactConfirm);
      expect(confirming.scan.complete).toBe(false);
      expect(fs.existsSync(report)).toBe(true);
      const removed = complete(artifactConfirm, confirming);
      expect(removed.status).toBe("removed");
      expect(removed.removed).toHaveLength(1);
      expect(fs.existsSync(report)).toBe(false);
      const sessionPreview = complete(
        ["rm", "parallel"],
        query(["rm", "parallel"]),
      );
      expect(sessionPreview.status).toBe("preview");
      const pruning = spawnSync(
        process.execPath,
        [cli, "teamwork", "prune", "--all", "--dry-run"],
        {
          cwd: env.projectDir,
          env: process.env,
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      expect(pruning.status, pruning.stderr).toBe(0);
      const pruneLine = pruning.stdout
        .split("\n")
        .find((line) => line.startsWith('{"status":"preview"'));
      if (!pruneLine)
        throw new Error("real prune CLI did not expose its structured preview");
      const prune = JSON.parse(pruneLine) as {
        candidates: {
          status: string;
          continuation: { cwd: string; argv: string[] };
        }[];
      };
      expect(prune.candidates).toHaveLength(1);
      expect(prune.candidates[0].status).toBe("partial");
      expect(prune.candidates[0].continuation.cwd).toBe(env.projectDir);
      expect(prune.candidates[0].continuation.argv).toEqual(
        expect.arrayContaining(["rm", "parallel", "--project", "--continue"]),
      );
      const rm = [
        "rm",
        "parallel",
        "--project",
        sessionPreview.project,
        "--confirm",
        sessionPreview.digest,
        "--exclusive-window",
        "fixture exclusive window",
      ];
      const sessionConfirming = query(rm);
      expect(sessionConfirming.scan.complete).toBe(false);
      const sessionRemoved = complete(rm, sessionConfirming);
      expect(sessionRemoved.status).toBe("removed");
    },
    30_000,
  );

  it.each([
    "oversize-document",
    "nested-json",
    "deep-directory",
    "redirected-scope",
    "damaged-handoff",
  ] as const)(
    "preserves evidence with a named %s failure through both real cleanup CLI entrypoints",
    async (failure) => {
      const raw = createPlan(env.taskRoot, ["work-a"], 0);
      const file = path.join(env.taskRoot, "cleanup-plan.json");
      fs.writeFileSync(file, JSON.stringify(raw));
      await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            writeReport(env.taskRoot, context);
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          continue: vi.fn(),
        },
      });
      const report = path.join(
        env.taskRoot,
        "teammates/batch-1/work-a/attempts/work-a.attempt.0/report.json",
      );
      await reviewTeamworkReport({
        plan: validateTeamworkPlan(raw, env.taskRoot),
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        assignmentId: "work-a",
        decision: "accepted",
        reason: "Accepted native fixture evidence",
        reportSha256: crypto
          .createHash("sha256")
          .update(fs.readFileSync(report))
          .digest("hex"),
      });
      const docs = path.join(env.projectDir, "docs");
      if (failure === "redirected-scope")
        fs.symlinkSync(env.taskRoot, docs, "dir");
      else fs.mkdirSync(docs);
      if (failure === "oversize-document")
        fs.writeFileSync(
          path.join(docs, "too-large.md"),
          Buffer.alloc(8 * 1024 * 1024 + 1, 32),
        );
      if (failure === "nested-json") {
        let nested: unknown = { evidence_refs: [report] };
        for (let depth = 0; depth < 66; depth++) nested = { child: nested };
        fs.writeFileSync(
          path.join(docs, "too-deep.json"),
          JSON.stringify(nested),
        );
      }
      if (failure === "deep-directory") {
        let directory = docs;
        for (let depth = 0; depth < 18; depth++) {
          directory = path.join(directory, "child");
          fs.mkdirSync(directory);
        }
      }
      if (failure === "damaged-handoff") {
        const handoffs = path.join(env.projectDir, ".trellis/session-handoffs");
        fs.mkdirSync(handoffs);
        fs.writeFileSync(
          path.join(handoffs, "20261228T000000000000Z.zip"),
          "not an archive",
        );
      }
      const cli = path.resolve(__dirname, "../../bin/trellis.js");
      for (const args of [
        ["cleanup-artifacts", file, "--task", env.taskRoot],
        ["rm", "parallel"],
      ]) {
        const result = spawnSync(process.execPath, [cli, "teamwork", ...args], {
          cwd: env.projectDir,
          env: process.env,
          encoding: "utf8",
          timeout: 15_000,
        });
        expect(result.status, result.stderr).toBe(0);
        const preview = JSON.parse(result.stdout) as {
          status: string;
          references: { complete: boolean; issues: string[] };
        };
        expect(preview.status).toBe("partial");
        expect(preview.references.complete).toBe(false);
        expect(preview.references.issues.join(" ")).toMatch(
          {
            "oversize-document": /byte limit.*too-large\.md/,
            "nested-json": /too-deep\.json.*nesting limit/,
            "deep-directory": /directory depth limit/,
            "redirected-scope": /Redirected|non-directory/,
            "damaged-handoff": /Cannot verify archived handoff/,
          }[failure],
        );
        expect(fs.existsSync(report)).toBe(true);
      }
    },
    30_000,
  );

  it("rejects a changed frozen reference during read-only batch preflight", async () => {
    const reference = path.join(env.projectDir, "reference.md");
    fs.writeFileSync(reference, "Approved context\n");
    const raw = createPlan(env.taskRoot, ["work-a"], 0, false, [
      "reference.md",
    ]);
    raw.coordination_digest = readCoordinationConfig(
      env.projectDir,
    ).configDigest;
    raw.plan_hash = computeTeamworkPlanHash(raw);
    const file = path.join(env.taskRoot, "plan.json");
    fs.writeFileSync(file, JSON.stringify(raw));
    const preview = () =>
      teamworkBatch(file, { task: env.taskRoot, preflight: true });
    await expect(preview()).resolves.toBeUndefined();
    fs.writeFileSync(reference, "Changed after approval\n");
    await expect(preview()).rejects.toThrow(/Frozen teammate context changed/);
    const ref = resolveTeamworkSession({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(readBatchReservations(projectDir(ref.project))).toEqual([]);
  });

  it("counts other durable batch reservations before starting a provider", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"], 0);
    raw.coordination_digest = readCoordinationConfig(
      env.projectDir,
    ).configDigest;
    raw.plan_hash = computeTeamworkPlanHash(raw);
    const file = path.join(env.taskRoot, "plan.json");
    fs.writeFileSync(file, JSON.stringify(raw));
    const ref = resolveTeamworkSession({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    writeBatchReservation(projectDir(ref.project), {
      schemaVersion: 1,
      sessionId: "another",
      batchId: "reserved",
      planHash: "f".repeat(64),
      capacity: 8,
      ownerPid: process.pid,
    });
    await expect(
      teamworkBatch(file, { task: env.taskRoot, json: true }),
    ).rejects.toThrow(/remaining live teammate budget/);
    expect(
      (
        await readCoordinationState({
          sessionId: "parallel",
          cwd: env.projectDir,
        })
      ).attempts,
    ).toHaveLength(0);
  });

  it("only releases a reservation with no batch events after proving its coordinator has exited", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const file = path.join(env.taskRoot, "unstarted.json");
    fs.writeFileSync(file, JSON.stringify(raw));
    const ref = resolveTeamworkSession({
      sessionId: plan.sessionId,
      cwd: env.projectDir,
    });
    const bucket = projectDir(ref.project);
    const record = {
      schemaVersion: 1 as const,
      sessionId: plan.sessionId,
      batchId: plan.batchId,
      planHash: plan.planHash,
      capacity: 1,
      ownerPid: process.pid,
      ownerIdentity: readProcessIdentity(process.pid),
    };
    writeBatchReservation(bucket, record);
    holdTaskRelocation(env.taskRoot, plan);
    const hold = path.join(
      env.projectDir,
      ".trellis",
      ".runtime",
      "teamwork-task-holds",
      plan.sessionId,
      `${plan.batchId}.json`,
    );
    const options = {
      task: env.taskRoot,
      reason: "Original coordinator did not dispatch",
    };
    await expect(
      teamworkReconcile(file, { ...options, execute: true }),
    ).rejects.toThrow(/still alive/);
    writeBatchReservation(bucket, { ...record, ownerPid: 99999999 });
    const independentAttempts = path.join(
      env.taskRoot,
      path.dirname(plan.assignments[0].briefPath),
      "attempts",
    );
    fs.mkdirSync(independentAttempts);
    for (const execute of [false, true]) {
      await expect(
        teamworkReconcile(file, { ...options, execute }),
      ).rejects.toThrow(/independent attempt evidence/);
      expect(readBatchReservations(bucket)).toHaveLength(1);
      expect(fs.existsSync(hold)).toBe(true);
    }
    fs.rmdirSync(independentAttempts);
    await teamworkReconcile(file, options);
    expect(readBatchReservations(bucket)).toHaveLength(1);
    expect(fs.existsSync(hold)).toBe(true);
    await teamworkReconcile(file, { ...options, execute: true });
    expect(readBatchReservations(bucket)).toEqual([]);
    expect(fs.existsSync(hold)).toBe(false);
    expect(
      (
        await readCoordinationState({
          sessionId: plan.sessionId,
          cwd: env.projectDir,
        })
      ).attempts,
    ).toEqual([]);
  });

  it("settles a launch preflight failure without dispatching or retaining leases", async () => {
    const dispatch = vi.fn(async () => undefined);
    const receipt = await runTeamworkCoordinator({
      plan: createPlan(env.taskRoot, ["work-a", "work-b"]),
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        prepare() {
          throw new Error("frozen context changed");
        },
        dispatch,
        wait: vi.fn(),
        continue: vi.fn(),
      },
    });
    expect(receipt.status).toBe("SETTLED_WITH_FAILURE");
    expect(dispatch).not.toHaveBeenCalled();
    const projection = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(projection.leases).toHaveLength(0);
    expect(projection.attempts).toHaveLength(0);
  });

  it("ends a rejected handshake without RUNNING and advances the queue", async () => {
    const wait = vi.fn();
    const raw = createPlan(env.taskRoot, ["work-a", "work-b"], 0);
    delete raw.task_location;
    raw.plan_hash = computeTeamworkPlanHash(raw);
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          for (const action of ["process_started", "process_exited"] as const)
            await recordCoordinationEvent({
              sessionId: context.plan.sessionId,
              cwd: env.projectDir,
              by: "main",
              batchId: context.plan.batchId,
              entity: "attempt",
              action,
              attemptId: context.attemptId,
              teammateId: context.teammateId,
              payload: { pid: 3000 },
            });
          return {
            result: {
              kind: "failed",
              terminal: true,
              reason: "session/new rejected",
            },
          };
        },
        wait,
        continue: vi.fn(),
      },
    });
    expect(receipt.status).toBe("SETTLED_WITH_FAILURE");
    expect(wait).not.toHaveBeenCalled();
    const projection = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(projection.leases).toHaveLength(0);
    expect(projection.attempts.map((a) => a.state)).toEqual([
      "FINAL_FAILED",
      "FINAL_FAILED",
    ]);
    const events = await readTeamworkEvents({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(
      events.filter(
        (e) =>
          e.kind === "coordination" &&
          e.entity !== "batch" &&
          (e.state === "RUNNING" || e.action === "execution_started"),
      ),
    ).toEqual([]);
    if (process.platform === "win32") return;
    const terminal = path.join(
      env.projectDir,
      ".trellis/tasks/cancelled/task-1",
    );
    fs.mkdirSync(path.dirname(terminal), { recursive: true });
    fs.renameSync(env.taskRoot, terminal);
    const task = path.join(terminal, "task.json");
    const planFile = path.join(terminal, "plan.json");
    fs.writeFileSync(
      task,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(task, "utf8")),
        status: "cancelled",
      }),
    );
    fs.writeFileSync(planFile, JSON.stringify(raw));
    fs.mkdirSync(path.join(env.projectDir, ".trellis/.runtime"), {
      recursive: true,
    });
    vi.stubEnv("TRELLIS_CONTEXT_ID", "later-session");
    const bucket = projectDir(projectKey(env.projectDir));
    const reservation = batchReservationPath(
      bucket,
      raw.session_id,
      raw.batch_id,
    );
    writeBatchReservation(bucket, {
      schemaVersion: 1,
      sessionId: raw.session_id,
      batchId: raw.batch_id,
      planHash: raw.plan_hash,
      capacity: 1,
      ownerPid: 2147483646,
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await teamworkReconcile(planFile, { task: terminal });
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).disposition).toBe(
      "reservation_only",
    );
    expect(fs.existsSync(reservation)).toBe(true);
    await teamworkReconcile(planFile, {
      task: terminal,
      execute: true,
      reason: "Verify original receipt",
    });
    expect(fs.existsSync(reservation)).toBe(false);
    expect(
      await readTeamworkEvents({ sessionId: "parallel", cwd: env.projectDir }),
    ).toEqual(events);
  });

  it("reads historical schema-1 plans but never dispatches them as new work", async () => {
    const plan = createPlan(env.taskRoot, ["legacy"], 0, true);
    expect(
      validateTeamworkPlan(plan, env.taskRoot, undefined, { historical: true })
        .assignments[0].execution.launch.reportVersion,
    ).toBeUndefined();
    const dispatch = vi.fn();
    await expect(
      runTeamworkCoordinator({
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          dispatch,
          async wait() {
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("unexpected continuation");
          },
        },
      }),
    ).rejects.toThrow(/current execution policy/);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("rejects missing host proof before guard acquisition or runtime dispatch", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    const batchGuard = {
      acquire: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const dispatch = vi.fn(async () => undefined);

    await expect(
      runTeamworkCoordinator({
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host: { ...host, attemptArtifactWrites: false },
        guard: batchGuard,
        config,
        runtime: {
          dispatch,
          async wait() {
            return { kind: "reconciliation", reason: "unexpected wait" };
          },
          async continue() {
            return {
              kind: "reconciliation",
              reason: "unexpected continuation",
            };
          },
        },
      }),
    ).rejects.toThrow(/capability proof is incomplete/);

    expect(batchGuard.acquire).not.toHaveBeenCalled();
    expect(batchGuard.release).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(
      fs.existsSync(
        path.join(env.taskRoot, "teammates", "batch-1", "work-a", "queue.json"),
      ),
    ).toBe(false);
  });

  it("dispatches FIFO work into rolling slots and returns one terminal receipt", async () => {
    const plan = createPlan(env.taskRoot, ["work-a", "work-b", "work-c"]);
    const dispatched: TeammateDispatchContext[] = [];
    const waiters = new Map<
      string,
      (result: {
        kind: "report";
        terminal: true;
        providerSessionId?: string;
      }) => void
    >();
    let resolveTwoStarted!: () => void;
    let resolveThreeStarted!: () => void;
    let resolveThreeWaiting!: () => void;
    const twoStarted = new Promise<void>(
      (resolve) => (resolveTwoStarted = resolve),
    );
    const threeStarted = new Promise<void>(
      (resolve) => (resolveThreeStarted = resolve),
    );
    const threeWaiting = new Promise<void>(
      (resolve) => (resolveThreeWaiting = resolve),
    );
    let finishFirstLaunch!: () => void;
    const firstLaunch = new Promise<void>((resolve) => {
      finishFirstLaunch = resolve;
    });

    const run = runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
          if (context.assignment.assignmentId === "work-a") {
            await firstLaunch;
            return { providerSessionId: "session-a" };
          }
          if (dispatched.length === 2) resolveTwoStarted();
          if (dispatched.length === 3) resolveThreeStarted();
        },
        wait(context) {
          return new Promise((resolve) => {
            waiters.set(context.assignment.assignmentId, resolve);
            if (context.assignment.assignmentId === "work-c")
              resolveThreeWaiting();
          });
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });

    await twoStarted;
    await vi.waitUntil(() => waiters.has("work-b"));
    expect(waiters.has("work-a")).toBe(false);
    expect(dispatched.map((item) => item.assignment.assignmentId)).toEqual([
      "work-a",
      "work-b",
    ]);
    const workB = dispatched[1];
    writeReport(env.taskRoot, workB);
    waiters.get("work-b")?.({
      kind: "report",
      terminal: true,
      providerSessionId: "session-b",
    });

    await threeStarted;
    await threeWaiting;
    expect(dispatched.map((item) => item.assignment.assignmentId)).toEqual([
      "work-a",
      "work-b",
      "work-c",
    ]);
    finishFirstLaunch();
    await vi.waitUntil(() => waiters.has("work-a"));
    for (const assignmentId of ["work-c", "work-a"]) {
      const context = dispatched.find(
        (item) => item.assignment.assignmentId === assignmentId,
      );
      expect(context).toBeDefined();
      if (!context) throw new Error(`missing dispatch for ${assignmentId}`);
      writeReport(env.taskRoot, context);
      waiters.get(assignmentId)?.({
        kind: "report",
        terminal: true,
        providerSessionId:
          assignmentId === "work-a" ? "session-a" : `session-${assignmentId}`,
      });
    }

    const receipt = await run;
    expect(receipt.status).toBe("AWAITING_REVIEW");
    const result = await buildBatchResult(
      validateTeamworkPlan(plan, env.taskRoot),
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    expect(result.semanticValidation).toBe("not_run");
    expect(result.reports).toHaveLength(3);
    for (const item of result.reports) {
      expect(item.validation).toBe("passed");
      expect(item.report?.answer).toContain("Verified");
      expect(item.artifact?.sha256).toMatch(/^[a-f0-9]{64}$/);
      expect(fs.existsSync(item.artifact?.path ?? "")).toBe(true);
    }
    const damaged = result.reports[0]?.artifact?.path;
    if (!damaged) throw new Error("Missing report artifact");
    const original = fs.readFileSync(damaged, "utf8");
    fs.writeFileSync(damaged, "{}");
    const invalid = await buildBatchResult(
      validateTeamworkPlan(plan, env.taskRoot),
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    expect(invalid.reports[0]?.validation).toBe("failed");
    fs.writeFileSync(damaged, original);
    expect(receipt.assignments.map((item) => item.status)).toEqual([
      "AWAITING_REVIEW",
      "AWAITING_REVIEW",
      "AWAITING_REVIEW",
    ]);
    expect(receipt.capacity).toBe(2);
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.batches[0].state).toBe("AWAITING_REVIEW");
    expect(state.assignments.map((item) => item.state)).toEqual([
      "AWAITING_REVIEW",
      "AWAITING_REVIEW",
      "AWAITING_REVIEW",
    ]);
    expect(state.leases).toEqual([]);
    const acceptedAttempt = dispatched.find(
      (item) => item.assignment.assignmentId === "work-a",
    );
    if (!acceptedAttempt) throw new Error("work-a was not dispatched");
    const attemptDir = path.join(
      env.taskRoot,
      "teammates",
      "batch-1",
      "work-a",
      "attempts",
      acceptedAttempt.attemptId,
    );
    expect(fs.existsSync(path.join(attemptDir, "report.json"))).toBe(true);
    expect(fs.existsSync(path.join(attemptDir, "claim.json"))).toBe(true);
    expect(
      fs.existsSync(
        path.join(env.taskRoot, "teammates", "batch-1", "work-a", "queue.json"),
      ),
    ).toBe(true);
  });

  it("fills a freed slot while another slot is waiting on the same attempt", async () => {
    const plan = createPlan(env.taskRoot, ["work-a", "work-b", "work-c"]);
    const dispatched: TeammateDispatchContext[] = [];
    const waiters = new Map<
      string,
      (result: { kind: "report"; terminal: true }) => void
    >();
    let resolveTwoWaiting!: () => void;
    let resolveThreeStarted!: () => void;
    let resolveThreeWaiting!: () => void;
    let resolveContinuationStarted!: () => void;
    let resolveContinuation!: (result: {
      kind: "report";
      terminal: true;
    }) => void;
    const twoWaiting = new Promise<void>((resolve) => {
      resolveTwoWaiting = resolve;
    });
    const threeStarted = new Promise<void>((resolve) => {
      resolveThreeStarted = resolve;
    });
    const threeWaiting = new Promise<void>((resolve) => {
      resolveThreeWaiting = resolve;
    });
    const continuationStarted = new Promise<void>((resolve) => {
      resolveContinuationStarted = resolve;
    });

    const run = runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
          if (dispatched.length === 3) resolveThreeStarted();
        },
        wait(context) {
          if (context.assignment.assignmentId === "work-a")
            return Promise.resolve({ kind: "timeout", reason: "yield wait" });
          return new Promise((resolve) => {
            waiters.set(context.assignment.assignmentId, resolve);
            if (context.assignment.assignmentId === "work-b")
              resolveTwoWaiting();
            if (context.assignment.assignmentId === "work-c")
              resolveThreeWaiting();
          });
        },
        continue() {
          resolveContinuationStarted();
          return new Promise((resolve) => {
            resolveContinuation = resolve;
          });
        },
      },
    });

    await twoWaiting;
    await continuationStarted;
    const workB = dispatched.find(
      (item) => item.assignment.assignmentId === "work-b",
    );
    if (!workB) throw new Error("work-b was not dispatched");
    writeReport(env.taskRoot, workB);
    waiters.get("work-b")?.({ kind: "report", terminal: true });
    await threeStarted;
    await threeWaiting;
    expect(dispatched.map((item) => item.assignment.assignmentId)).toEqual([
      "work-a",
      "work-b",
      "work-c",
    ]);
    const workC = dispatched.find(
      (item) => item.assignment.assignmentId === "work-c",
    );
    const workA = dispatched.find(
      (item) => item.assignment.assignmentId === "work-a",
    );
    if (!workA || !workC)
      throw new Error("FIFO fixture did not dispatch all work");
    writeReport(env.taskRoot, workA);
    resolveContinuation({ kind: "report", terminal: true });
    writeReport(env.taskRoot, workC);
    waiters.get("work-c")?.({ kind: "report", terminal: true });

    const receipt = await run;
    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(receipt.retryCounts).toMatchObject({
      "work-a": 0,
      "work-b": 0,
      "work-c": 0,
    });
  });

  it("reads and rejects an exactly delivered old-input report without accepting it", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const receipt = await runTeamworkCoordinator({
      plan: raw, taskRoot: env.taskRoot, cwd: env.projectDir, host, guard, config,
      runtime: {
        async dispatch(context) { writeReport(env.taskRoot, context); },
        async wait() { return { kind: "report", terminal: true }; },
        continue: vi.fn(),
      },
    });
    const file = path.join(env.taskRoot, "task.json");
    const task = JSON.parse(fs.readFileSync(file, "utf8"));
    const phase = task.meta.task_workflow.current_phase_id;
    task.meta.task_workflow.input_revision = "2";
    task.meta.task_workflow.phases[phase].input_revision = "2";
    fs.writeFileSync(file, JSON.stringify(task));
    const result = await buildBatchResult(plan, receipt, env.taskRoot, env.projectDir);
    expect(result.reports[0].report?.answer).toContain("Verified the assigned behavior");
    const artifact = result.reports[0].artifact;
    if (!artifact) throw new Error("Missing original delivered report");
    const request = { plan, taskRoot: env.taskRoot, cwd: env.projectDir,
      assignmentId: "work-a", reason: "Old input is no longer applicable", reportSha256: artifact.sha256 };
    await expect(reviewTeamworkReport({ ...request, decision: "accepted" })).rejects.toThrow();
    expect((await reviewTeamworkReport({ ...request, decision: "final_failed" })).status)
      .toBe("SETTLED_WITH_FAILURE");
    const disposition = JSON.parse(fs.readFileSync(path.join(path.dirname(artifact.path), "disposition.json"), "utf8"));
    expect(disposition.status).toBe("final_failed");
    expect(disposition.review.input_revision).toBe(plan.inputRevision);
  });

  it("rejects stale work and closes FIFO admission when the task route changes", async () => {
    const plan = createPlan(env.taskRoot, ["work-a", "work-b"]);
    plan.requested_capacity = 1;
    plan.plan_hash = computeTeamworkPlanHash(plan);
    const dispatched: TeammateDispatchContext[] = [];
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
        },
        async wait(context) {
          const taskFile = path.join(env.taskRoot, "task.json");
          const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
          task.meta.task_workflow.task_route_revision = "2";
          fs.writeFileSync(taskFile, JSON.stringify(task));
          writeReport(env.taskRoot, context);
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });

    expect(receipt.status).toBe("SETTLED_WITH_FAILURE");
    expect(receipt.assignments.map((item) => item.status)).toEqual([
      "FINAL_FAILED",
      "FINAL_FAILED",
    ]);
    expect(dispatched.map((item) => item.assignment.assignmentId)).toEqual([
      "work-a",
    ]);
    expect(
      fs.existsSync(
        path.join(
          env.taskRoot,
          "teammates",
          "batch-1",
          "work-a",
          "attempts",
          "work-a.attempt.0",
          "report.json",
        ),
      ),
    ).toBe(true);
  });

  it("settles a blocked report and continues the remaining FIFO assignments", async () => {
    const plan = createPlan(env.taskRoot, ["work-a", "work-b"]);
    plan.requested_capacity = 1;
    plan.plan_hash = computeTeamworkPlanHash(plan);
    const dispatched: TeammateDispatchContext[] = [];
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
        },
        async wait(context) {
          writeReport(
            env.taskRoot,
            context,
            undefined,
            context.assignment.assignmentId === "work-a"
              ? "blocked"
              : "complete",
          );
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });

    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(receipt.assignments.map((item) => item.status)).toEqual([
      "AWAITING_REVIEW",
      "AWAITING_REVIEW",
    ]);
    expect(dispatched.map((item) => item.assignment.assignmentId)).toEqual([
      "work-a",
      "work-b",
    ]);
    expect(
      fs.existsSync(
        path.join(
          env.taskRoot,
          "teammates",
          "batch-1",
          "work-a",
          "attempts",
          dispatched[0].attemptId,
          "report.json",
        ),
      ),
    ).toBe(true);
  });

  it("retries a failed attempt once in the same logical slot with a new identity", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"], 1);
    const dispatched: TeammateDispatchContext[] = [];
    const resized: number[] = [];
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard: {
        ...guard,
        async resize(remaining) {
          resized.push(remaining);
          return (
            remaining === 0 || resized.filter((value) => value === 1).length > 1
          );
        },
      },
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
          if (context.retryCount === 1) writeReport(env.taskRoot, context);
        },
        async wait(context) {
          return context.retryCount === 0
            ? {
                kind: "failed",
                terminal: true,
                reason: "provider exited before report",
                failure: { category: "unavailable", retryAfterMs: 0 },
              }
            : { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });

    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(receipt.retryCounts["work-a"]).toBe(1);
    expect(dispatched.map((item) => item.attemptId)).toEqual([
      "work-a.attempt.0",
      "work-a.attempt.1",
    ]);
    expect(dispatched[0].slot).toBe(dispatched[1].slot);
    expect(resized).toEqual([0, 1, 1, 0]);
    const result = await buildBatchResult(
      validateTeamworkPlan(plan, env.taskRoot),
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    expect(result.reports).toHaveLength(1);
    expect(result.reports[0]?.association.attemptId).toBe("work-a.attempt.1");
    expect(result.attempts?.map((item) => item.association.attemptId)).toEqual([
      "work-a.attempt.0",
      "work-a.attempt.1",
    ]);
    expect(result.attempts?.[0]?.validation).toBe("failed");
    expect(result.attempts?.[0]?.disposition).toBe("execution_failed");
    expect(result.attempts?.[1]?.validation).toBe("passed");
  });

  it("retains the latest failed result without exposing a late report", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    let launched: TeammateDispatchContext | undefined;
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          launched = context;
        },
        async wait() {
          return {
            kind: "failed",
            terminal: true,
            reason: "provider failed before report",
          };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });
    expect(receipt.status).toBe("SETTLED_WITH_FAILURE");
    const before = await buildBatchResult(
      plan,
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    expect(before.reports).toHaveLength(1);
    if (!launched) throw new Error("Missing original launch");
    writeReport(env.taskRoot, launched);
    const after = await buildBatchResult(
      plan,
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    expect(after.reports).toHaveLength(1);
    expect(after.reports[0]).toMatchObject({
      disposition: "execution_failed",
      validation: "failed",
      report: null,
      error: expect.stringContaining("provider failed before report"),
    });
    expect(after.attempts).toEqual(after.reports);
  });

  it("keeps generated identities within the protocol limit for maximum-length assignment ids", async () => {
    const assignmentId = "w".repeat(64);
    const plan = createPlan(env.taskRoot, [assignmentId], 1);
    const dispatched: TeammateDispatchContext[] = [];
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
          if (context.retryCount === 1) writeReport(env.taskRoot, context);
        },
        async wait(context) {
          return context.retryCount === 0
            ? {
                kind: "failed",
                terminal: true,
                reason: "retry fixture",
                failure: { category: "unavailable", retryAfterMs: 0 },
              }
            : { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });

    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(dispatched).toHaveLength(2);
    for (const context of dispatched) {
      expect(context.attemptId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
      expect(context.teammateId).toMatch(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
    }
    expect(dispatched[0].attemptId).not.toBe(dispatched[1].attemptId);
    expect(dispatched[0].teammateId).not.toBe(dispatched[1].teammateId);
  });

  it("does not start a retry after a user stop during backoff with no active provider", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"], 1);
    const stop = new AbortController();
    const dispatch = vi.fn(async () => undefined);
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      config,
      signal: stop.signal,
      guard: {
        ...guard,
        async resize(remaining) {
          expect(remaining).toBe(0);
          stop.abort();
          return true;
        },
      },
      runtime: {
        dispatch,
        async wait() {
          return {
            kind: "failed",
            terminal: true,
            reason: "temporary upstream outage",
            failure: { category: "unavailable", retryAfterMs: 1_000 },
          };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });
    expect(receipt.status).toBe("SETTLED_WITH_FAILURE");
    expect(receipt.retryCounts).toEqual({ "work-a": 0 });
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it.each([
    { decision: "accepted" as const, saved: false },
    { decision: "final_failed" as const, saved: false },
    { decision: "accepted" as const, saved: true },
    { decision: "final_failed" as const, saved: true },
  ])(
    "requires the original delivery digest for $decision, saved review=$saved",
    async ({ decision, saved }) => {
      const raw = createPlan(env.taskRoot, ["work-a"]);
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      const collected = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            writeReport(env.taskRoot, context);
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("no continuation expected");
          },
        },
      });
      const result = await buildBatchResult(
        plan,
        collected,
        env.taskRoot,
        env.projectDir,
      );
      const artifact = result.reports[0].artifact;
      if (!artifact) throw new Error("Missing collected report");
      const request = {
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        assignmentId: "work-a",
        decision,
        reason: "Checked the cited evidence",
        reportSha256: artifact.sha256,
      };
      if (saved)
        writeTeammateDisposition({
          taskRoot: env.taskRoot,
          briefPath: plan.assignments[0].briefPath,
          identity: {
            taskId: plan.taskId,
            batchId: plan.batchId,
            assignmentId: "work-a",
            attemptId: "work-a.attempt.0",
            teammateId: "work-a.teammate.0",
          },
          sourceDigest,
          status: decision,
          reason: request.reason,
          review: {
            plan_hash: plan.planHash,
            phase_id: plan.phaseId,
            task_route_revision: plan.taskRouteRevision,
            input_revision: plan.inputRevision,
            report_sha256: artifact.sha256,
            acceptance: plan.assignments[0].acceptance,
            by: "main",
          },
        });
      const file = eventsPath(plan.sessionId);
      const events = fs
        .readFileSync(file, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      const submission = events.find(
        (event) =>
          event.entity === "attempt" && event.state === "REPORT_SUBMITTED",
      );
      delete submission.payload;
      fs.writeFileSync(
        file,
        events.map((event) => JSON.stringify(event)).join("\n") + "\n",
      );
      const before = fs.readFileSync(file);
      await expect(reviewTeamworkReport(request)).rejects.toThrow(
        /delivery evidence/,
      );
      expect(fs.readFileSync(file)).toEqual(before);
      const preview = await buildBatchResult(
        plan,
        collected,
        env.taskRoot,
        env.projectDir,
      );
      expect(preview.reports[0]).toMatchObject({
        validation: "failed",
        report: null,
      });
    },
  );

  it("checks the original submitted digest before exposing a legacy-plan report", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const collected = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          writeReport(env.taskRoot, context);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });
    const initial = await buildBatchResult(
      plan,
      collected,
      env.taskRoot,
      env.projectDir,
    );
    const artifact = initial.reports[0].artifact;
    if (!artifact) throw new Error("Missing original report");
    const report = JSON.parse(fs.readFileSync(artifact.path, "utf8"));
    report.answer = "A replacement that was never collected";
    fs.writeFileSync(artifact.path, JSON.stringify(report));
    const changed = await buildBatchResult(
      plan,
      collected,
      env.taskRoot,
      env.projectDir,
    );
    expect(changed.reports[0]).toMatchObject({
      disposition: "pending",
      validation: "failed",
      report: null,
      error: expect.stringContaining("digest"),
    });
  });

  it("recovers only the matching saved review after a phase change", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const collected = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          writeReport(env.taskRoot, context);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });
    const result = await buildBatchResult(
      plan,
      collected,
      env.taskRoot,
      env.projectDir,
    );
    const artifact = result.reports[0].artifact;
    if (!artifact) throw new Error("Missing collected report");
    const request = {
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      assignmentId: "work-a",
      decision: "accepted" as const,
      reason: "Checked the cited evidence",
      reportSha256: artifact.sha256,
    };
    const file = eventsPath(plan.sessionId);
    const beforeReview = fs.readFileSync(file);
    await reviewTeamworkReport(request);
    fs.writeFileSync(file, beforeReview);
    const taskFile = path.join(env.taskRoot, "task.json");
    const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
    task.meta.task_workflow.input_revision = "2";
    fs.writeFileSync(taskFile, JSON.stringify(task));
    await expect(
      reviewTeamworkReport({ ...request, reason: "A different review" }),
    ).rejects.toThrow();
    expect(fs.readFileSync(file)).toEqual(beforeReview);
    expect((await reviewTeamworkReport(request)).status).toBe("ALL_ACCEPTED");
    const reviewed = (
      await readTeamworkEvents({ sessionId: plan.sessionId })
    ).find(
      (event) =>
        event.kind === "coordination" &&
        event.entity === "assignment" &&
        event.state === "ACCEPTED",
    );
    if (reviewed?.kind !== "coordination")
      throw new Error("Missing original review event");
    await recordCoordinationEvent({
      ...reviewed,
      sessionId: plan.sessionId,
      idempotencyKey: "repeated-review-receipt",
    });
    expect((await reviewTeamworkReport(request)).status).toBe("ALL_ACCEPTED");
    const events = fs
      .readFileSync(file, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    events.find((event) => event.seq === reviewed.seq).payload.reportSha256 =
      "0".repeat(64);
    fs.writeFileSync(
      file,
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
    );
    const conflicting = fs.readFileSync(file);
    await expect(reviewTeamworkReport(request)).rejects.toThrow(
      /original disposition|conflicting review identity/,
    );
    expect(fs.readFileSync(file)).toEqual(conflicting);
  });

  it("collects a report once and requires explicit main-agent review", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"], 1);
    const dispatched: TeammateDispatchContext[] = [];
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
          writeReport(env.taskRoot, context);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });

    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(receipt.retryCounts["work-a"]).toBe(0);
    expect(dispatched.map((item) => item.attemptId)).toEqual([
      "work-a.attempt.0",
    ]);
    const reportFile = path.join(
      env.taskRoot,
      "teammates/batch-1/work-a/attempts/work-a.attempt.0/report.json",
    );
    const review = {
      plan: validateTeamworkPlan(plan, env.taskRoot),
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      assignmentId: "work-a",
      decision: "accepted" as const,
      reason: "Main agent checked the evidence against all acceptance criteria",
      reportSha256: crypto
        .createHash("sha256")
        .update(fs.readFileSync(reportFile))
        .digest("hex"),
    };
    await expect(
      reviewTeamworkReport({ ...review, reportSha256: "0".repeat(64) }),
    ).rejects.toThrow(/digest/);
    expect((await reviewTeamworkReport(review)).status).toBe("ALL_ACCEPTED");
    expect((await reviewTeamworkReport(review)).status).toBe("ALL_ACCEPTED");
    const disposition = JSON.parse(
      fs.readFileSync(
        path.join(path.dirname(reportFile), "disposition.json"),
        "utf8",
      ),
    );
    expect(disposition.review).toMatchObject({
      plan_hash: review.plan.planHash,
      report_sha256: review.reportSha256,
    });
  });

  it.skipIf(process.platform !== "linux")(
    "retires one legacy slot without inventing an exit or adopting a report",
    async () => {
      const raw = createPlan(env.taskRoot, ["work-a", "work-b"]);
      delete raw.task_location;
      raw.requested_capacity = 1;
      raw.session_id = "legacy-slot";
      raw.plan_hash = computeTeamworkPlanHash(raw);
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      const ref = {
        sessionId: plan.sessionId,
        cwd: env.projectDir,
        batchId: plan.batchId,
      };
      await createTeamworkSession(plan.sessionId, {
        cwd: env.projectDir,
        task: ".trellis/tasks/in_progress/task-1",
        ownerSession: "legacy-reviewer",
        by: "main",
        origin: "batch",
        quiet: true,
      });
      const input = {
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        config,
        guard,
        runtime: {
          async dispatch(context: TeammateDispatchContext) {
            writeReport(env.taskRoot, context);
            throw new Error("lost coordinator");
          },
          wait: vi.fn(),
          continue: vi.fn(),
        },
      };
      await runTeamworkCoordinator(input);
      const bucket = projectDir();
      const file = path.join(
        bucket,
        `.${plan.sessionId}.${plan.batchId}.batch-reservation.json`,
      );
      const reservation = {
        schemaVersion: 1,
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        planHash: plan.planHash,
        capacity: 1,
        ownerPid: 2147483647,
      };
      fs.writeFileSync(file, JSON.stringify(reservation));
      const birth = fs.statSync(file).birthtimeMs;
      const original = await readTeamworkEvents(ref);
      const prefix = original.slice(
        0,
        original.findIndex(
          (e) => e.kind === "coordination" && e.action === "command_issued",
        ) + 1,
      );
      const attemptId = "work-a.attempt.0";
      const teammateId = "work-a.teammate.0";
      const identity = {
        kind: "coordination",
        by: "main",
        batchId: plan.batchId,
      };
      const transition = { ...identity, action: "state_transition" };
      const history = [
        ...prefix,
        {
          ...transition,
          entity: "attempt",
          attemptId,
          teammateId,
          assignmentId: "work-a",
          state: "RUNNING",
        },
        {
          ...transition,
          entity: "teammate",
          attemptId,
          teammateId,
          state: "RUNNING",
        },
        {
          ...transition,
          entity: "assignment",
          attemptId,
          teammateId,
          assignmentId: "work-a",
          state: "EXECUTING",
          slot: 0,
        },
        {
          ...transition,
          entity: "batch",
          state: "RECONCILIATION_REQUIRED",
          planHash: plan.planHash,
          payload: { recoveredAfterRestart: true },
        },
        { ...identity, entity: "batch", action: "reconciliation_required" },
        {
          ...identity,
          entity: "batch",
          action: "receipt_recorded",
          receiptId: `${plan.batchId}:RECONCILIATION_REQUIRED`,
          payload: {
            schemaVersion: 1,
            batchId: plan.batchId,
            capacity: 1,
            status: "RECONCILIATION_REQUIRED",
            assignments: plan.assignments.map((a) => ({
              assignmentId: a.assignmentId,
              status: "UNKNOWN",
            })),
          },
        },
      ].map((e, i) => ({
        ...e,
        seq: i + 1,
        ts: new Date(birth + (i - prefix.length) * 1000).toISOString(),
      }));
      const events = eventsPath(plan.sessionId);
      fs.writeFileSync(
        events,
        history.map((e) => JSON.stringify(e)).join("\n") + "\n",
      );
      const terminal = path.join(
        env.projectDir,
        ".trellis/tasks/completed/2026-11/task-1",
      );
      fs.mkdirSync(path.dirname(terminal), { recursive: true });
      fs.renameSync(env.taskRoot, terminal);
      const task = path.join(terminal, "task.json");
      fs.writeFileSync(
        task,
        JSON.stringify({ id: "task-1", name: "task-1", status: "completed" }),
      );
      const planFile = path.join(terminal, "plan.json");
      fs.writeFileSync(planFile, JSON.stringify(raw));
      fs.mkdirSync(path.join(env.projectDir, ".trellis/.runtime"), {
        recursive: true,
      });
      execFileSync("git", ["init", "-q"], { cwd: env.projectDir });
      vi.stubEnv("TRELLIS_CONTEXT_ID", "legacy-reviewer");
      const now = fs
        .readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
        .trim()
        .replaceAll("-", "");
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const opts = { task: terminal, retireLegacyCapacity: true as const };
      vi.setSystemTime(Date.now() + 7200000);
      const terminalBytes = fs.readFileSync(task);
      fs.writeFileSync(
        task,
        JSON.stringify({ id: "task-1", status: "in_progress" }),
      );
      await expect(teamworkReconcile(planFile, opts)).rejects.toThrow(
        /terminal task/,
      );
      fs.writeFileSync(task, terminalBytes);
      const originalBytes = fs.readFileSync(events);
      const conflict = history.map((e) =>
        e.seq === prefix.length
          ? {
              ...e,
              action: "lease_acquired",
              leaseId: "other-slot",
              protected: true,
            }
          : e,
      );
      fs.writeFileSync(
        events,
        conflict.map((e) => JSON.stringify(e)).join("\n") + "\n",
      );
      await expect(teamworkReconcile(planFile, opts)).rejects.toThrow(
        /original local dispatch/,
      );
      fs.writeFileSync(events, originalBytes);
      const active = vi.spyOn(process, "kill").mockReturnValue(true);
      await expect(teamworkReconcile(planFile, opts)).rejects.toThrow(
        /still alive|Cannot verify the original coordinator/,
      );
      active.mockRestore();
      const boots = vi.spyOn(childProcess, "execFileSync");
      const boot = {
        index: 0,
        boot_id: now,
        first_entry: (birth - 60000) * 1000,
        last_entry: (birth + 60000) * 1000,
      };
      boots.mockReturnValueOnce(JSON.stringify([boot]));
      await expect(teamworkReconcile(planFile, opts)).rejects.toThrow(
        /ended local boot/,
      );
      boots.mockReturnValueOnce("[]");
      await expect(teamworkReconcile(planFile, opts)).rejects.toThrow(
        /ended local boot/,
      );
      boots.mockReturnValue(
        JSON.stringify([
          { ...boot, index: -1, boot_id: "a".repeat(32) },
          { ...boot, first_entry: (birth + 120000) * 1000 },
        ]),
      );
      await teamworkReconcile(planFile, opts);
      const preview = JSON.parse(log.mock.lastCall?.[0] as string);
      expect(preview).toMatchObject({
        status: "preview",
        result: "UNKNOWN",
        remaining: 1,
      });
      const commit = {
        task: terminal,
        retireLegacyCapacity: preview.previewSha256,
        execute: true,
        reason: "Capacity only",
      };
      await expect(
        teamworkReconcile(planFile, {
          ...commit,
          retireLegacyCapacity: "0".repeat(64),
        }),
      ).rejects.toThrow(/preview changed/);
      const report = path.join(
        terminal,
        "teammates",
        plan.batchId,
        "work-a",
        "attempts",
        attemptId,
        "report.json",
      );
      const bytes = fs.readFileSync(report);
      fs.appendFileSync(report, "\n");
      await expect(teamworkReconcile(planFile, commit)).rejects.toThrow(
        /preview changed/,
      );
      fs.writeFileSync(report, bytes);
      const unlink = fs.unlinkSync.bind(fs);
      const fail = vi.spyOn(fs, "unlinkSync").mockImplementation((name) => {
        if (name === file) throw new Error("interrupted cleanup");
        unlink(name);
      });
      await expect(teamworkReconcile(planFile, commit)).rejects.toThrow(
        /interrupted cleanup/,
      );
      fail.mockRestore();
      expect(readBatchReservations(bucket)).toHaveLength(1);
      await teamworkReconcile(planFile, opts);
      expect(JSON.parse(log.mock.lastCall?.[0] as string).status).toBe(
        "cleanup_pending",
      );
      await Promise.all([
        teamworkReconcile(planFile, commit),
        teamworkReconcile(planFile, commit),
      ]);
      expect(readBatchReservations(bucket)).toHaveLength(0);
      expect(
        (await readTeamworkEvents(ref))
          .map((e) => e.kind === "coordination" && e.action)
          .filter((a) => a === "historical_capacity_retired"),
      ).toHaveLength(1);
      const state = await readCoordinationState(ref);
      expect(state.batches[0]).toMatchObject({ capacityRetired: true });
      expect(state.leases).toEqual([]);
      expect(state.issues).toEqual([]);
      expect(state.attempts[0]?.terminal).toBeUndefined();
      expect(fs.readFileSync(report)).toEqual(bytes);
      expect(JSON.parse(fs.readFileSync(task, "utf8")).status).toBe(
        "completed",
      );
      const activity = readTeamworkActivity(
        env.projectDir,
        "legacy-reviewer",
        2,
      );
      expect(
        activity.history
          ?.filter((r) => r.batch === plan.batchId)
          .map((r) => r.state),
      ).toEqual(["settled", "settled"]);
      expect(
        activity.rows
          .filter((r) => r.batch === plan.batchId)
          .map((r) => r.state),
      ).toEqual([]);
      expect(activity.history).toContainEqual(
        expect.objectContaining({
          batch: plan.batchId,
          attempt: attemptId,
          capacityRetired: true,
          report: "unknown",
        }),
      );
      await expect(
        teamworkReconcile(planFile, { ...commit, reason: "new decision" }),
      ).rejects.toThrow(/differs/);
      await expect(
        reconcileTeamworkBatch({
          plan,
          cwd: env.projectDir,
          taskRoot: terminal,
        }),
      ).rejects.toThrow(/cannot resume/);
      vi.useRealTimers();
    },
  );

  it
    .skipIf(process.platform === "win32")
    .each(["completed", "cancelled", "handoff"])(
    "settles a historical review without changing the task outcome: %s",
    async (mode) => {
      const currentTask = path.join(
        env.projectDir,
        ".trellis/tasks/in_progress/task-1",
      );
      fs.mkdirSync(path.dirname(currentTask), { recursive: true });
      if (env.taskRoot !== currentTask)
        fs.renameSync(env.taskRoot, currentTask);
      env.taskRoot = currentTask;
      const scripts = path.resolve(
        __dirname,
        "../../src/templates/trellis/scripts",
      );
      const taskPath = path.relative(env.projectDir, env.taskRoot);
      const taskFile = path.join(env.taskRoot, "task.json");
      const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
      fs.writeFileSync(
        taskFile,
        JSON.stringify({ ...task, name: "task-1", meta: {} }),
      );
      fs.writeFileSync(
        path.join(env.taskRoot, "prd.md"),
        "# Analysis evidence\n",
      );
      const run = (session: string, ...args: string[]) =>
        spawnSync("python3", [path.join(scripts, "task.py"), ...args], {
          cwd: env.projectDir,
          encoding: "utf8",
          env: { ...process.env, TRELLIS_CONTEXT_ID: session },
        });
      const native = (session: string, ...args: string[]) => {
        const result = run(session, ...args);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        return result.stdout;
      };
      const git = (...args: string[]) =>
        execFileSync("git", args, { cwd: env.projectDir, stdio: "ignore" });
      git("init", "-q");
      git("config", "user.email", "test@example.invalid");
      git("config", "user.name", "Trellis fixture");
      const source = "historical-source";
      const target = "historical-target";
      const requirements = "goal_exploration_and_requirements";
      const decision = "decision_space_construction_and_merging";
      const design = "solution_design_and_convergence";
      const closeout = "delivery_review_and_closeout";
      native(
        source,
        "phase",
        "init",
        "task-1",
        "--task-kind",
        "analysis",
        "--complexity",
        "standard",
        "--project-context",
        "existing",
        "--phase-ids",
        [requirements, decision, design, closeout].join(","),
        "--route-reason",
        "This task only assesses whether to proceed",
        "--route-evidence-ref",
        "prd.md",
      );
      const accept = (session: string, outcome: string, ...extra: string[]) => {
        const revision = JSON.parse(
          native(
            session,
            "phase",
            "artifact",
            "task-1",
            "--expected-route-revision",
            "1",
            "--artifact-ref",
            "prd.md",
          ),
        ).artifact_revision;
        native(
          session,
          "phase",
          "accept",
          "task-1",
          "--expected-route-revision",
          "1",
          "--artifact-revision",
          revision,
          "--result-ref",
          "prd.md",
          "--outcome-kind",
          outcome,
          "--evidence-ref",
          "prd.md",
          ...extra,
        );
      };
      accept(
        source,
        "accepted",
        "--evidence-ref",
        "user-message:requirements-approved",
      );
      native(source, "start", "task-1");
      const lateExit = mode === "cancelled";
      const raw = createPlan(
        env.taskRoot,
        lateExit ? ["work-a", "work-b", "work-c"] : ["work-a", "work-b"],
      );
      const workflow = JSON.parse(fs.readFileSync(taskFile, "utf8")).meta
        .task_workflow;
      raw.input_revision = workflow.input_revision;
      if (mode === "cancelled") delete raw.task_location;
      raw.plan_hash = computeTeamworkPlanHash(raw);
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      const planFile = path.join(env.taskRoot, "plan.json");
      fs.writeFileSync(planFile, JSON.stringify(raw));
      const processFact = (
        context: TeammateDispatchContext,
        action: "process_started" | "process_exited",
      ) =>
        recordCoordinationEvent({
          sessionId: plan.sessionId,
          cwd: env.projectDir,
          batchId: plan.batchId,
          entity: "attempt",
          by: "main",
          action,
          attemptId: context.attemptId,
          teammateId: context.teammateId,
          planHash: plan.planHash,
          payload: {
            pid: context.assignment.assignmentId === "work-c" ? 3002 : 3000,
          },
        });
      const collected = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            await processFact(context, "process_started");
            if (context.assignment.assignmentId !== "work-c")
              writeReport(env.taskRoot, context);
          },
          async wait(context) {
            await processFact(context, "process_exited");
            if (context.assignment.assignmentId === "work-c")
              return {
                kind: "failed",
                terminal: true,
                reason: "batch deadline elapsed",
              };
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("no continuation expected");
          },
        },
      });
      expect(collected.status).toBe("AWAITING_REVIEW");
      expect(raw).not.toHaveProperty("owner_generation");
      const eventFile = path.join(
        resolveTeamworkSession({
          sessionId: plan.sessionId,
          cwd: env.projectDir,
        }).dir,
        "events.jsonl",
      );
      const legacyEvents = fs
        .readFileSync(eventFile, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      if (lateExit) {
        // The old runtime could flush a failed worker's exit after the batch receipt.
        const index = legacyEvents.findIndex(
          (event) =>
            event.action === "process_exited" &&
            event.attemptId === "work-c.attempt.0",
        );
        expect(index).toBeGreaterThan(0);
        legacyEvents.push(...legacyEvents.splice(index, 1));
        legacyEvents.forEach((event, i) => {
          event.seq = i + 1;
        });
      }
      const legacyDelivery = legacyEvents.find(
        (event) =>
          event.entity === "attempt" &&
          event.state === "REPORT_SUBMITTED" &&
          event.assignmentId === "work-a",
      );
      delete legacyDelivery.payload;
      const writeEvents = (events: unknown[]) =>
        fs.writeFileSync(
          eventFile,
          events.map((event) => JSON.stringify(event)).join("\n") + "\n",
        );
      writeEvents(legacyEvents);
      const opts = { task: env.taskRoot };
      const reportA = path.join(
        env.taskRoot,
        "teammates/batch-1/work-a/attempts/work-a.attempt.0/report.json",
      );
      const reportB = path.join(
        env.taskRoot,
        "teammates/batch-1/work-b/attempts/work-b.attempt.0/report.json",
      );
      const submitted = JSON.parse(fs.readFileSync(reportB, "utf8"));
      writeTeammateDisposition({
        taskRoot: env.taskRoot,
        briefPath: plan.assignments[1].briefPath,
        identity: {
          taskId: plan.taskId,
          batchId: plan.batchId,
          assignmentId: "work-b",
          attemptId: submitted.attempt_id,
          teammateId: submitted.teammate_id,
        },
        sourceDigest,
        status: "accepted",
        reason: "Original verdict recorded before handoff",
        review: {
          plan_hash: plan.planHash,
          phase_id: plan.phaseId,
          task_route_revision: plan.taskRouteRevision,
          input_revision: plan.inputRevision,
          report_sha256: crypto
            .createHash("sha256")
            .update(fs.readFileSync(reportB))
            .digest("hex"),
          acceptance: plan.assignments[1].acceptance,
          by: "main",
        },
      });
      const dispositionFile = path.join(
        path.dirname(reportB),
        "disposition.json",
      );
      const originalDisposition = fs.readFileSync(dispositionFile);
      if (mode !== "handoff") {
        const terminal = path.join(
          env.projectDir,
          ".trellis/tasks",
          mode === "completed" ? "completed/2026-11" : mode,
          "task-1",
        );
        const record = {
          ...JSON.parse(fs.readFileSync(taskFile, "utf8")),
          status: mode,
        };
        fs.writeFileSync(taskFile, JSON.stringify(record));
        fs.mkdirSync(path.dirname(terminal), { recursive: true });
        fs.renameSync(env.taskRoot, terminal);
        const archivedPlan = path.join(terminal, "plan.json");
        const options = { task: terminal };
        vi.stubEnv("TRELLIS_CONTEXT_ID", "later-session");
        const log = vi
          .spyOn(console, "log")
          .mockImplementation(() => undefined);
        writeEvents(
          legacyEvents.map((event) =>
            event.action === "process_exited" &&
            event.attemptId === "work-b.attempt.0"
              ? { ...event, payload: { pid: 3001 } }
              : event,
          ),
        );
        await expect(teamworkReconcile(archivedPlan, options)).rejects.toThrow(
          /conflicting process facts/,
        );
        writeEvents(legacyEvents);
        await teamworkReconcile(archivedPlan, options);
        const preview = JSON.parse(log.mock.calls.at(-1)?.[0] as string);
        expect(preview).toMatchObject({
          historical: true,
          disposition: "explicit_retention_required",
        });
        if (lateExit) {
          expect(preview.attempts).toContainEqual(
            expect.objectContaining({
              assignmentId: "work-c",
              state: "FINAL_FAILED",
              exitSeq: legacyEvents.length,
            }),
          );
          expect(preview.reports).toHaveLength(2);
          const delivered = legacyEvents.find(
            (event) =>
              event.action === "process_exited" &&
              event.attemptId === "work-a.attempt.0",
          );
          writeEvents(
            [
              ...legacyEvents.filter((event) => event !== delivered),
              delivered,
            ].map((event, i) => ({ ...event, seq: i + 1 })),
          );
          await expect(
            teamworkReconcile(archivedPlan, options),
          ).rejects.toThrow(/conflicting process facts/);
          const missingExit = legacyEvents.slice(0, -1);
          writeEvents(missingExit);
          await expect(
            teamworkReconcile(archivedPlan, options),
          ).rejects.toThrow(/conflicting process facts/);
          writeEvents([
            ...missingExit,
            { ...legacyEvents.at(-1), payload: { pid: 3003 } },
          ]);
          await expect(
            teamworkReconcile(archivedPlan, options),
          ).rejects.toThrow(/conflicting process facts/);
          writeEvents(legacyEvents);
        }
        const execute = {
          ...options,
          execute: true,
          reason: "Retain original reports",
          retainHistoricalReports: preview.previewSha256,
        };
        await expect(
          teamworkReconcile(archivedPlan, {
            ...execute,
            retainHistoricalReports: "0".repeat(64),
          }),
        ).rejects.toThrow(/preview changed/);
        if (mode === "completed") {
          const priorReceipt = legacyEvents.find(
            (event) => event.action === "receipt_recorded",
          );
          if (!priorReceipt) throw new Error("fixture has no original receipt");
          const conflicting = {
            ...priorReceipt,
            seq: legacyEvents.length + 1,
            idempotencyKey: undefined,
            receiptId: `${plan.batchId}:conflicting-preview-receipt`,
            payload: { ...priorReceipt.payload, capacity: 999 },
          };
          writeEvents([...legacyEvents, conflicting]);
          const damaged = fs.readFileSync(eventFile);
          await expect(
            teamworkReconcile(archivedPlan, options),
          ).rejects.toThrow(/saved terminal receipt/);
          expect(fs.readFileSync(eventFile)).toEqual(damaged);
          writeEvents(legacyEvents);
          const read = fs.readFileSync.bind(fs);
          let injected = false;
          const spy = vi
            .spyOn(fs, "readFileSync")
            .mockImplementation((file, encoding) => {
              const value = read(file, encoding);
              if (
                !injected &&
                file ===
                  path.join(
                    terminal,
                    path.relative(env.taskRoot, dispositionFile),
                  )
              ) {
                injected = true;
                writeEvents([...legacyEvents, conflicting]);
              }
              return value;
            });
          try {
            await expect(
              teamworkReconcile(archivedPlan, execute),
            ).rejects.toThrow(/saved terminal receipt/);
            expect(injected).toBe(true);
            expect(fs.readFileSync(eventFile)).toEqual(damaged);
            expect(fs.readFileSync(eventFile, "utf8")).not.toContain(
              '"action":"historical_settled"',
            );
          } finally {
            spy.mockRestore();
            writeEvents(legacyEvents);
          }
        }
        await Promise.all([
          teamworkReconcile(archivedPlan, execute),
          teamworkReconcile(archivedPlan, execute),
        ]);
        expect(
          fs
            .readFileSync(eventFile, "utf8")
            .split("\n")
            .filter((line) => line.includes('"action":"historical_settled"')),
        ).toHaveLength(1);
        expect(JSON.parse(log.mock.calls.at(-1)?.[0] as string).status).toBe(
          "HISTORICAL_SETTLED",
        );
        expect(
          JSON.parse(fs.readFileSync(path.join(terminal, "task.json"), "utf8")),
        ).toEqual(record);
        expect(
          fs.readFileSync(
            path.join(terminal, path.relative(env.taskRoot, dispositionFile)),
          ),
        ).toEqual(originalDisposition);
        return;
      }
      fs.writeFileSync(
        path.join(env.projectDir, ".gitignore"),
        ".trellis/.runtime/\n",
      );
      git("add", ".");
      git("commit", "-qm", "Historical task fixture");
      const transfer = (session: string, action: string, generation: number) =>
        JSON.parse(
          native(
            session,
            "transfer",
            action,
            "--task-id",
            plan.taskId,
            "--task-path",
            taskPath,
            "--package-id",
            "historical-fixture",
            "--package-digest",
            "a".repeat(64),
            "--expected-generation",
            String(generation),
            "--explicit-user-request",
          ),
        );
      expect(transfer(source, "quiesce", 0).status).toBe("quiescing");
      expect(transfer(source, "seal", 1).status).toBe("sealed");
      expect(transfer(source, "retire", 2).status).toBe("ready");
      native(target, "start", "task-1");
      expect(transfer(target, "claim", 3).status).toBe("claimed");
      expect(transfer(target, "consume", 4)).toMatchObject({
        status: "consumed",
        generation: 5,
      });
      // Legacy batches could leave this hold after the task had already been transferred.
      holdTaskRelocation(env.taskRoot, plan);
      accept(target, "accepted");
      accept(target, "no_go");
      accept(target, "no_go", "--closeout-disposition", "no_go");
      const acceptedCloseout = JSON.parse(fs.readFileSync(taskFile, "utf8"))
        .meta.task_workflow;
      expect(run(target, "complete", "task-1").stderr).toContain(
        "prevents task relocation",
      );

      const reason =
        "Preserve the historical evidence; leave the accepted no-go unchanged";
      vi.stubEnv("TRELLIS_CONTEXT_ID", source);
      await expect(
        teamworkReconcile(planFile, { ...opts, execute: true, reason }),
      ).rejects.toThrow(/current native task owner/);
      vi.stubEnv("TRELLIS_CONTEXT_ID", target);
      const packagedCli = process.env.TRELLIS_CLI_UNDER_TEST;
      function packagedReconcile(...args: string[]) {
        if (!packagedCli)
          throw new Error("Packaged Trellis CLI fixture is missing");
        return JSON.parse(
          execFileSync(
            packagedCli,
            [
              "teamwork",
              "reconcile",
              planFile,
              "--task",
              env.taskRoot,
              ...args,
            ],
            { cwd: env.projectDir, encoding: "utf8" },
          ),
        );
      }
      await expect(
        reviewTeamworkReport({
          plan,
          taskRoot: env.taskRoot,
          cwd: env.projectDir,
          assignmentId: "work-a",
          reportSha256: crypto
            .createHash("sha256")
            .update(fs.readFileSync(reportA))
            .digest("hex"),
          decision: "accepted",
          reason,
        }),
      ).rejects.toThrow(/another native task owner generation/);
      await expect(
        teamworkReconcile(planFile, { ...opts, execute: true, reason }),
      ).rejects.toThrow(/explicit --retain/);
      await expect(
        teamworkReconcile(planFile, {
          ...opts,
          execute: true,
          reason,
          confirmUnknownProcessExit: true,
        }),
      ).rejects.toThrow(/durable exit evidence/);

      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      const withoutExit = legacyEvents.filter(
        (event) =>
          event.action !== "process_exited" ||
          event.attemptId !== "work-a.attempt.0",
      );
      writeEvents(withoutExit);
      await expect(teamworkReconcile(planFile, opts)).rejects.toThrow(
        /expected sequence/,
      );
      writeEvents(
        withoutExit.map((event, index) => ({ ...event, seq: index + 1 })),
      );
      await expect(teamworkReconcile(planFile, opts)).rejects.toThrow(
        /legacy process-exit evidence/,
      );
      writeEvents(legacyEvents);
      await teamworkReconcile(planFile, opts);
      const preview = JSON.parse(log.mock.lastCall?.[0] as string);
      if (packagedCli) expect(packagedReconcile()).toEqual(preview);
      expect(preview).toMatchObject({
        disposition: "explicit_retention_required",
        originalGeneration: 0,
        ownerGeneration: 5,
        reports: [
          { assignmentId: "work-a", reportDigestSource: "legacy_preview" },
          { assignmentId: "work-b", disposition: { decision: "accepted" } },
        ],
      });
      const commit = {
        ...opts,
        execute: true,
        reason,
        retainHistoricalReports: preview.previewSha256,
      };
      await expect(
        teamworkReconcile(planFile, {
          ...commit,
          retainHistoricalReports: "0".repeat(64),
        }),
      ).rejects.toThrow(/preview changed/);
      const originalReport = fs.readFileSync(reportA);
      fs.appendFileSync(reportA, "\n");
      await expect(teamworkReconcile(planFile, commit)).rejects.toThrow(
        /preview changed/,
      );
      fs.writeFileSync(reportA, originalReport);

      await withHistoricalTeamworkOwner(env.taskRoot, plan, async () => {
        const contender = spawnSync(
          "python3",
          [
            "-c",
            "import fcntl, sys; fcntl.flock(open(sys.argv[1], 'rb'), fcntl.LOCK_EX | fcntl.LOCK_NB)",
            path.join(env.projectDir, ".trellis/.runtime/task-layout.lock"),
          ],
          { encoding: "utf8" },
        );
        expect(contender.stderr).toContain("BlockingIOError");
      });
      const hold = matchingTaskRelocationHold(env.taskRoot, plan);
      expect(hold).toBeTruthy();
      const unlink = fs.unlinkSync.bind(fs);
      const failRelease = vi
        .spyOn(fs, "unlinkSync")
        .mockImplementation((file) => {
          if (file === hold)
            throw new Error("interrupted after durable receipt");
          unlink(file);
        });
      await expect(teamworkReconcile(planFile, commit)).rejects.toThrow(
        /interrupted/,
      );
      failRelease.mockRestore();
      expect(run(target, "complete", "task-1").stderr).toContain(
        "prevents task relocation",
      );
      const settled = await readSettledTeamworkReceipt(plan, env.projectDir);
      if (!settled) throw new Error("Expected the durable historical receipt");
      expect(settled.status).toBe("HISTORICAL_SETTLED");
      const result = await buildBatchResult(
        plan,
        settled,
        env.taskRoot,
        env.projectDir,
      );
      expect(result.semanticValidation).toBe("not_run");
      expect(result.reports.map((report) => report.disposition)).toEqual([
        "historical_retained",
        "historical_retained",
      ]);
      await expect(
        teamworkReconcile(planFile, { ...commit, reason: "Another verdict" }),
      ).rejects.toThrow(/different reason/);
      if (packagedCli) {
        expect(
          packagedReconcile(
            "--execute",
            "--reason",
            reason,
            "--retain-historical-reports",
            preview.previewSha256,
          ),
        ).toEqual(settled);
      } else {
        await teamworkReconcile(planFile, commit);
      }
      await teamworkReconcile(planFile, commit);
      const history = await readTeamworkEvents({
        sessionId: plan.sessionId,
        cwd: env.projectDir,
      });
      expect(
        history.filter(
          (event) =>
            event.kind === "coordination" &&
            event.action === "historical_settled",
        ),
      ).toHaveLength(1);
      expect(
        history.some(
          (event) =>
            event.kind === "coordination" &&
            event.entity === "assignment" &&
            event.state === "ACCEPTED",
        ),
      ).toBe(false);
      expect(matchingTaskRelocationHold(env.taskRoot, plan)).toBeUndefined();
      expect(fs.readFileSync(reportA)).toEqual(originalReport);
      expect(fs.readFileSync(dispositionFile)).toEqual(originalDisposition);
      const other = { ...plan, batchId: "another-unsettled-batch" };
      holdTaskRelocation(env.taskRoot, other);
      expect(run(target, "complete", "task-1").stderr).toContain(other.batchId);
      const otherHold = matchingTaskRelocationHold(env.taskRoot, other);
      if (!otherHold)
        throw new Error("Expected the second batch relocation hold");
      unlink(otherHold);
      expect(JSON.parse(native(target, "complete", "task-1")).status).toBe(
        "completed",
      );
      const completed = path.join(env.projectDir, ".trellis/tasks/completed");
      const archived = path.join(
        completed,
        fs.readdirSync(completed)[0],
        "task-1",
      );
      expect(
        JSON.parse(fs.readFileSync(path.join(archived, "task.json"), "utf8"))
          .meta.task_workflow,
      ).toEqual(acceptedCloseout);
      expect(
        fs.readFileSync(
          path.join(archived, path.relative(env.taskRoot, reportA)),
        ),
      ).toEqual(originalReport);
    },
    30_000,
  );

  it.each(["changed", "missing"])(
    "fails historical and observed content when an accepted report is %s",
    async (damage) => {
      const raw = createPlan(env.taskRoot, ["work-a", "work-b"]);
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      const collected = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            writeReport(env.taskRoot, context);
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("no continuation expected");
          },
        },
      });
      const initial = await buildBatchResult(
        plan,
        collected,
        env.taskRoot,
        env.projectDir,
      );
      const artifacts = initial.reports.map((item) => {
        if (!item.artifact) throw new Error("Missing report artifact");
        return item.artifact;
      });
      for (const [index, artifact] of artifacts.entries()) {
        await reviewTeamworkReport({
          plan,
          taskRoot: env.taskRoot,
          cwd: env.projectDir,
          assignmentId: plan.assignments[index].assignmentId,
          decision: "accepted",
          reason: "Checked the cited evidence",
          reportSha256: artifact.sha256,
        });
      }
      const receipt = await readSettledTeamworkReceipt(plan, env.projectDir);
      if (!receipt) throw new Error("Missing settled receipt");
      const file = artifacts[0].path;
      const original = fs.readFileSync(file);
      const ref = resolveTeamworkSession({
        sessionId: plan.sessionId,
        cwd: env.projectDir,
      });
      const eventsPath = path.join(ref.dir, "events.jsonl");
      const eventsBefore = fs.readFileSync(eventsPath);
      const dispositionPath = path.join(path.dirname(file), "disposition.json");
      const dispositionBefore = fs.readFileSync(dispositionPath);
      if (damage === "missing") fs.unlinkSync(file);
      else {
        const report = JSON.parse(original.toString("utf8"));
        report.answer = "Different, unreviewed answer with the same identity";
        fs.writeFileSync(file, JSON.stringify(report));
        await expect(
          reviewTeamworkReport({
            plan,
            taskRoot: env.taskRoot,
            cwd: env.projectDir,
            assignmentId: "work-a",
            decision: "accepted",
            reason: "Changed review",
            reportSha256: crypto
              .createHash("sha256")
              .update(fs.readFileSync(file))
              .digest("hex"),
          }),
        ).rejects.toThrow(/original disposition/);
      }
      await expect(
        reviewTeamworkReport({
          plan,
          taskRoot: env.taskRoot,
          cwd: env.projectDir,
          assignmentId: "work-a",
          decision: "accepted",
          reason: "Checked the cited evidence",
          reportSha256: artifacts[0].sha256,
        }),
      ).rejects.toThrow(damage === "missing" ? /missing/ : /digest/);
      const result = await buildBatchResult(
        plan,
        receipt,
        env.taskRoot,
        env.projectDir,
      );
      expect(result).toMatchObject({
        disposition: "ALL_ACCEPTED",
        semanticValidation: "failed",
      });
      expect(result.reports[0]).toMatchObject({
        disposition: "accepted",
        validation: "failed",
        report: null,
      });
      expect(result.reports[1]).toMatchObject({
        disposition: "accepted",
        validation: "passed",
      });

      const planPath = path.join(env.taskRoot, "plan.json");
      fs.writeFileSync(planPath, JSON.stringify(raw));
      const log = vi.spyOn(console, "log").mockImplementation(vi.fn());
      const oldExitCode = process.exitCode;
      try {
        process.exitCode = 0;
        await teamworkBatch(planPath, { task: env.taskRoot, json: true });
        expect(process.exitCode).toBe(1);
        expect(
          JSON.parse(log.mock.calls.at(-1)?.[0] as string).semanticValidation,
        ).toBe("failed");
        process.exitCode = 0;
        await teamworkReconcile(planPath, { task: env.taskRoot, wait: "1" });
        expect(process.exitCode).toBe(1);
        expect(JSON.parse(log.mock.calls.at(-1)?.[0] as string)).toMatchObject({
          outcome: "settled",
          result: { disposition: "ALL_ACCEPTED", semanticValidation: "failed" },
        });
      } finally {
        process.exitCode = oldExitCode;
        fs.writeFileSync(file, original);
      }
      expect(fs.readFileSync(eventsPath)).toEqual(eventsBefore);
      expect(fs.readFileSync(dispositionPath)).toEqual(dispositionBefore);
      expect(
        (await buildBatchResult(plan, receipt, env.taskRoot, env.projectDir))
          .semanticValidation,
      ).toBe("passed");
    },
  );

  it("reads and reviews the original settled batch from a same-named linked-checkout session", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          writeReport(env.taskRoot, context);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });
    const initial = await buildBatchResult(
      plan,
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    const artifact = initial.reports[0].artifact;
    if (!artifact) throw new Error("Missing report artifact");
    const linked = path.join(env.tmpDir, "linked-checkout");
    fs.mkdirSync(linked);
    vi.mocked(process.cwd).mockReturnValue(linked);
    delete process.env.TRELLIS_TEAMWORK_PROJECT;
    await createTeamworkSession("parallel", { by: "main", cwd: linked });
    const other = resolveTeamworkSession({
      sessionId: "parallel",
      cwd: linked,
      scope: "project",
    });
    const otherEvents = fs.readFileSync(path.join(other.dir, "events.jsonl"));
    const review = {
      plan,
      taskRoot: env.taskRoot,
      cwd: linked,
      assignmentId: "work-a",
      decision: "accepted" as const,
      reason: "Reviewed from the linked checkout",
      reportSha256: artifact.sha256,
    };
    expect((await reviewTeamworkReport(review)).status).toBe("ALL_ACCEPTED");
    expect((await reviewTeamworkReport(review)).status).toBe("ALL_ACCEPTED");
    const settled = await readSettledTeamworkReceipt(plan, linked);
    if (!settled) throw new Error("Wrong session was read as pending");
    expect(settled.status).toBe("ALL_ACCEPTED");
    expect(
      (await buildBatchResult(plan, settled, env.taskRoot, linked)).reports[0],
    ).toMatchObject({
      validation: "passed",
      disposition: "accepted",
      artifact,
    });
    expect((await reconcileTeamworkBatch({ plan, cwd: linked })).status).toBe(
      "ALL_ACCEPTED",
    );
    const planPath = path.join(env.taskRoot, "plan.json");
    fs.writeFileSync(planPath, JSON.stringify(raw));
    const log = vi.spyOn(console, "log").mockImplementation(vi.fn());
    await teamworkBatch(planPath, { task: env.taskRoot, json: true });
    expect(
      JSON.parse(log.mock.calls.at(-1)?.[0] as string).semanticValidation,
    ).toBe("passed");
    await teamworkReconcile(planPath, { task: env.taskRoot, wait: "1" });
    expect(JSON.parse(log.mock.calls.at(-1)?.[0] as string)).toMatchObject({
      outcome: "settled",
      result: { semanticValidation: "passed" },
    });
    expect(fs.readFileSync(path.join(other.dir, "events.jsonl"))).toEqual(
      otherEvents,
    );
  });

  it("derives committee completion in the terminal batch receipt", async () => {
    const plan = createRelatedPlan(env.taskRoot, "committee", 0);
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          writeReport(env.taskRoot, context, [
            {
              id: context.assignment.assignmentId,
              locator: `${context.assignment.assignmentId}.ts:1`,
              summary: "Independent evidence.",
            },
          ]);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });
    expect(receipt.evaluationGroups).toEqual([
      { id: "review-pair", status: "INCOMPLETE" },
    ]);
    const validated = validateTeamworkPlan(plan, env.taskRoot);
    for (const [index, assignment] of validated.assignments.entries()) {
      const reportFile = path.join(
        env.taskRoot,
        path.dirname(assignment.briefPath),
        "attempts",
        `${assignment.assignmentId}.attempt.0`,
        "report.json",
      );
      const reviewed = await reviewTeamworkReport({
        plan: validated,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        assignmentId: assignment.assignmentId,
        decision: "accepted",
        reason: "All assigned criteria checked against report evidence",
        reportSha256: crypto
          .createHash("sha256")
          .update(fs.readFileSync(reportFile))
          .digest("hex"),
      });
      expect(reviewed.status).toBe(
        index === validated.assignments.length - 1
          ? "ALL_ACCEPTED"
          : "AWAITING_REVIEW",
      );
    }
  });

  it("continues a timed-out attempt in place without consuming a retry", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"], 1);
    const dispatched: TeammateDispatchContext[] = [];
    let waits = 0;
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
        },
        async wait() {
          waits += 1;
          return { kind: "timeout", reason: "host wait elapsed" };
        },
        async continue(context) {
          writeReport(env.taskRoot, context);
          return {
            kind: "report",
            terminal: true,
            providerSessionId: "session-a",
          };
        },
      },
    });

    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(receipt.retryCounts["work-a"]).toBe(0);
    expect(waits).toBe(1);
    expect(dispatched).toHaveLength(1);
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.assignments[0]).toMatchObject({
      state: "AWAITING_REVIEW",
      retryCount: 0,
    });
    expect(state.attempts[0]).toMatchObject({
      state: "REPORT_SUBMITTED",
      providerSessionId: "session-a",
      terminal: true,
    });
  });

  it("keeps same-attempt continuations under the deadline without a fixed retry limit", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"], 1);
    const dispatch = vi.fn(async () => undefined);
    let continuations = 0;
    const continueAttempt = vi.fn(async (context: TeammateDispatchContext) => {
      continuations += 1;
      if (continuations < 9) return { kind: "timeout" as const };
      writeReport(env.taskRoot, context);
      return { kind: "report" as const, terminal: true as const };
    });
    const leaseGuard = {
      acquire: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };

    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard: leaseGuard,
      config,
      runtime: {
        dispatch,
        async wait() {
          return { kind: "timeout", reason: "host wait elapsed" };
        },
        continue: continueAttempt,
      },
    });

    expect(receipt.status).toBe("AWAITING_REVIEW");
    expect(receipt.assignments[0].status).toBe("AWAITING_REVIEW");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(continueAttempt).toHaveBeenCalledTimes(9);
    expect(leaseGuard.release).toHaveBeenCalledTimes(1);
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.attempts[0]).toMatchObject({
      state: "REPORT_SUBMITTED",
      retryCount: 0,
      terminal: true,
    });
    expect(state.assignments[0].state).toBe("AWAITING_REVIEW");
    expect(state.leases).toEqual([]);
  });

  it.each(["recovers", "fails-again", "not-authorized", "unknown-budget"] as const)(
    "handles automatic same-pack recovery inside its original batch: %s", async (condition) => {
      const raw = sharedPlan(["recovery-line", "independent-line"], 2, undefined,
        condition === "not-authorized" ? undefined : true);
      const seen: TeammateDispatchContext[] = [];
      const receipt = await runTeamworkCoordinator({
        plan: raw, taskRoot: env.taskRoot, cwd: env.projectDir, host, guard, config,
        runtime: {
          async dispatch(context) {
            seen.push(context);
            const failed = context.assignment.assignmentId === "work-0" &&
              (!context.automaticResumeFrom || condition === "fails-again");
            if (!failed) writeReport(env.taskRoot, context);
            await recordReportExit(env.taskRoot, context, true, undefined, true,
              context.automaticResumeThread, !failed,
              condition === "unknown-budget" ? undefined : context.automaticResumeFrom ? 2000 : 1000);
            return { providerSessionId: context.automaticResumeThread ??
              `fixture-thread-${context.attemptId.replaceAll(".", "-")}` };
          },
          async wait(context) {
            return context.assignment.assignmentId === "work-0" &&
              (!context.automaticResumeFrom || condition === "fails-again")
              ? { kind: "failed", terminal: true, reason: "provider failure: unavailable",
                  failure: { category: "unavailable", nativeRetryExhausted: true } }
              : { kind: "report", terminal: true };
          },
          continue: vi.fn(),
        },
      });
      const attempts = seen.filter((context) => context.assignment.assignmentId === "work-0");
      const enabled = condition === "recovers" || condition === "fails-again";
      expect(attempts).toHaveLength(enabled ? 2 : 1);
      expect(seen.filter((context) => context.assignment.assignmentId === "work-1")).toHaveLength(1);
      if (enabled) {
        expect(attempts[1].automaticResumeFrom).toBe(attempts[0].attemptId);
        expect(attempts[1].automaticResumeThread)
          .toBe(`fixture-thread-${attempts[0].attemptId.replaceAll(".", "-")}`);
      }
      expect(receipt.status, JSON.stringify((await readTeamworkEvents({
        sessionId: "parallel", cwd: env.projectDir,
      })).filter((event) => event.kind === "coordination" && event.action === "reconciliation_required")))
        .toBe("AWAITING_REVIEW");
      expect(receipt.assignments.find((item) => item.assignmentId === "work-0")?.status)
        .toBe(condition === "recovers" ? "AWAITING_REVIEW" : "FINAL_FAILED");
      expect(receipt.assignments.find((item) => item.assignmentId === "work-1")?.status).toBe("AWAITING_REVIEW");
      const state = await readCoordinationState({ sessionId: "parallel", cwd: env.projectDir });
      expect(state.leases).toEqual([]);
    });

  it("settles failed work only after each unit exhausts its own retry budget", async () => {
    const plan = createPlan(env.taskRoot, ["work-zero", "work-bounded"], 1);
    const work = plan.assignments as Record<string, unknown>[];
    work[0].max_retries = 0;
    plan.plan_hash = computeTeamworkPlanHash(plan);
    const dispatched: TeammateDispatchContext[] = [];
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
        },
        async wait() {
          return {
            kind: "failed",
            terminal: true,
            reason: "confirmed failure",
            failure: { category: "unavailable", retryAfterMs: 0 },
          };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });

    expect(receipt.status).toBe("SETTLED_WITH_FAILURE");
    expect(receipt.assignments.map((item) => item.status)).toEqual([
      "FINAL_FAILED",
      "FINAL_FAILED",
    ]);
    expect(receipt.retryCounts).toMatchObject({
      "work-zero": 0,
      "work-bounded": 1,
    });
    expect(dispatched.map((item) => item.assignment.assignmentId)).toEqual([
      "work-zero",
      "work-bounded",
      "work-bounded",
    ]);
    expect(dispatched[1].slot).toBe(dispatched[2].slot);
    const result = await buildBatchResult(
      validateTeamworkPlan(plan, env.taskRoot),
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    expect(result.reports[1]).toMatchObject({
      association: { attemptId: "work-bounded.attempt.1" },
      error: expect.stringContaining("confirmed failure"),
    });
  });

  it("refuses to dispatch when the shared guard is contended", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    const dispatch = vi.fn(async () => undefined);
    await expect(
      runTeamworkCoordinator({
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard: {
          acquire: async () => {
            throw new Error("shared guard is busy");
          },
          release: vi.fn(async () => undefined),
        },
        config,
        runtime: {
          dispatch,
          async wait() {
            return { kind: "failed", terminal: true, reason: "unused" };
          },
          async continue() {
            return { kind: "failed", terminal: true, reason: "unused" };
          },
        },
      }),
    ).rejects.toThrow(/guard is busy/);
    expect(dispatch).not.toHaveBeenCalled();
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.batches).toEqual([]);
  });

  it("drains confirmed cancellations and settles queued FIFO work as failed", async () => {
    const plan = createPlan(env.taskRoot, ["work-a", "work-b", "work-c"]);
    const dispatched: TeammateDispatchContext[] = [];
    const cancel = vi.fn(async () => ({
      kind: "cancelled" as const,
      terminal: true as const,
      reason: "coordinator cancellation",
    }));
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
        },
        async wait(context) {
          if (context.assignment.assignmentId === "work-a") {
            return {
              kind: "cancelled",
              terminal: true,
              reason: "host cancelled",
            };
          }
          return new Promise(() => undefined);
        },
        cancel,
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });

    expect(receipt.status).toBe("SETTLED_WITH_FAILURE");
    expect(receipt.assignments.map((item) => item.status)).toEqual([
      "FINAL_FAILED",
      "FINAL_FAILED",
      "FINAL_FAILED",
    ]);
    expect(dispatched.map((item) => item.assignment.assignmentId)).toEqual([
      "work-a",
      "work-b",
    ]);
    expect(cancel).toHaveBeenCalledTimes(1);
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.batches[0].state).toBe("SETTLED_WITH_FAILURE");
    expect(state.leases).toEqual([]);
  });

  it("cancels every active slot and retains only the unconfirmed lease", async () => {
    const plan = createPlan(env.taskRoot, ["work-a", "work-b", "work-c"]);
    const dispatched: TeammateDispatchContext[] = [];
    const cancelled: string[] = [];
    const cancel = vi.fn(async (context: TeammateDispatchContext) => {
      cancelled.push(context.assignment.assignmentId);
      return { kind: "reconciliation" as const, reason: "cannot confirm exit" };
    });
    const batchGuard = {
      acquire: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard: batchGuard,
      config,
      runtime: {
        async dispatch(context) {
          dispatched.push(context);
        },
        wait(context) {
          return context.assignment.assignmentId === "work-a"
            ? Promise.resolve({
                kind: "timeout",
                reason: "yield before cancel",
              })
            : new Promise(() => undefined);
        },
        async continue() {
          return {
            kind: "cancelled",
            terminal: true,
            reason: "process exit confirmed",
          };
        },
        cancel,
      },
    });

    expect(receipt.status).toBe("RECONCILIATION_REQUIRED");
    expect(dispatched.map((item) => item.assignment.assignmentId)).toEqual([
      "work-a",
      "work-b",
    ]);
    expect(cancelled).toEqual(["work-b"]);
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(batchGuard.release).not.toHaveBeenCalled();
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.leases).toHaveLength(1);
    expect(state.leases[0]?.leaseId).toContain(dispatched[1]?.attemptId);
    expect(
      state.assignments.find((item) => item.assignmentId === "work-a")?.state,
    ).toBe("FINAL_FAILED");
    expect(
      state.assignments.find((item) => item.assignmentId === "work-b")?.state,
    ).toBe("EXECUTING");
  });

  it("does not await a hung launch before cancelling all admitted slots at the deadline", async () => {
    const plan = createPlan(
      env.taskRoot,
      ["work-a", "work-b", "work-c"],
      0,
      false,
      undefined,
      new Date(Date.now() + 800).toISOString(),
    );
    const cancelled: string[] = [];
    const aborted: string[] = [];
    const report = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch(context, signal) {
          const id = context.assignment.assignmentId;
          if (id !== "work-a") return Promise.resolve(undefined);
          signal?.addEventListener("abort", () => {
            aborted.push(id);
          });
          return new Promise(() => undefined);
        },
        wait: () => new Promise(() => undefined),
        continue: () => new Promise(() => undefined),
        async cancel(context) {
          const id = context.assignment.assignmentId;
          cancelled.push(id);
          return id === "work-a"
            ? { kind: "reconciliation", reason: "launch outcome unknown" }
            : { kind: "cancelled", terminal: true };
        },
      },
    });
    expect(aborted).toEqual(["work-a"]);
    expect(cancelled).toEqual(["work-a", "work-b"]);
    expect(report.status).toBe("RECONCILIATION_REQUIRED");
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.leases).toHaveLength(1);
    expect(state.leases[0]?.leaseId).toContain("work-a");
  });

  it("does not read a report before the host confirms terminal completion", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          writeReport(env.taskRoot, context);
        },
        async wait() {
          return { kind: "report", terminal: false } as never;
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });

    expect(receipt.status).toBe("RECONCILIATION_REQUIRED");
    expect(receipt.assignments[0].status).toBe("UNKNOWN");
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.attempts[0].terminal).not.toBe(true);
    const result = await buildBatchResult(
      validateTeamworkPlan(plan, env.taskRoot),
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    expect(result.reports).toMatchObject([
      {
        association: { assignmentId: "work-a", attemptId: "work-a.attempt.0" },
        report: null,
        validation: "not_run",
        disposition: "unconfirmed",
      },
    ]);
    expect(result.attempts?.[0]).toMatchObject({
      association: { attemptId: "work-a.attempt.0" },
      report: null,
      validation: "not_run",
    });
  });

  it("accepts a report delivered before batch expiry even when reviewed later", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          writeReport(env.taskRoot, context);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation expected");
        },
      },
    });
    const projection = await buildBatchResult(
      plan,
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    const reportSha256 = projection.reports[0]?.artifact?.sha256;
    if (!reportSha256) throw new Error("expected reviewable report");
    const clock = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse(plan.deadline) + 1);
    try {
      const request = {
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        assignmentId: "work-a",
        reportSha256,
        reason: "accept timely report",
      };
      expect(
        (await reviewTeamworkReport({ ...request, decision: "accepted" }))
          .status,
      ).toBe("ALL_ACCEPTED");
    } finally {
      clock.mockRestore();
    }
  });

  it("refuses first admission of an old short plan but keeps its original admitted identity readable", async () => {
    installTeammateAssets(env.projectDir);
    const output = path.join(env.taskRoot, "historical.json");
    const raw = constructTeamworkPlan({
      cwd: env.projectDir,
      taskRoot: env.taskRoot,
      output,
      host,
      draft: {
        schema_version: 3,
        task_id: "task-1",
        batch_id: "old-v3",
        session_id: "parallel",
        phase_id: "decision_space_construction_and_merging",
        task_route_revision: "1",
        input_revision: "1",
        plan_summary: "Historical short plan",
        assignments: [
          {
            assignment_id: "work",
            summary: "Review",
            scope: "fixture",
            input: "Report a finding.",
            selection_reason: "Fixed role",
            source_digest: sourceDigest,
            acceptance: ["Cite a source"],
            max_retries: 0,
          },
        ],
      },
    });
    const [member] = raw.assignments as Record<string, unknown>[];
    const briefPath = path.join(env.taskRoot, String(member.brief_path));
    const brief = JSON.parse(fs.readFileSync(briefPath, "utf8")) as Record<
      string,
      unknown
    >;
    brief.execution_budget_seconds = member.execution_budget_seconds = 300;
    member.brief_digest = computeTeamworkPlanHash(brief);
    raw.plan_hash = computeTeamworkPlanHash(raw);
    fs.writeFileSync(briefPath, JSON.stringify(brief));
    fs.writeFileSync(output, JSON.stringify(raw));
    const acquire = vi.fn();
    const dispatch = vi.fn();
    const request = {
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      config,
      guard: { ...guard, acquire },
      runtime: { dispatch, wait: vi.fn(), continue: vi.fn() },
    };
    await expect(
      teamworkBatch(output, { task: env.taskRoot, preflight: true }),
    ).rejects.toThrow("work.execution_budget_seconds is 300s");
    await expect(runTeamworkCoordinator(request)).rejects.toThrow(
      "at least 2400s",
    );
    expect(acquire).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();

    await recordCoordinationEvent({
      cwd: env.projectDir,
      sessionId: "parallel",
      by: "main",
      batchId: "old-v3",
      entity: "batch",
      action: "state_transition",
      state: "PREPARED",
      planHash: String(raw.plan_hash),
      idempotencyKey: "old-prepared",
    });
    await expect(
      teamworkBatch(output, { task: env.taskRoot, preflight: true }),
    ).resolves.toBeUndefined();
    expect(dispatch).not.toHaveBeenCalled();
    expect(JSON.parse(fs.readFileSync(briefPath, "utf8"))).toMatchObject({
      execution_budget_seconds: 300,
    });
  });

  it.each(
    ([3, 4] as const).flatMap((version) =>
      [
        "missing exit",
        "late report",
        "changed intent",
        "changed claim",
        "unchanged",
        ...(version === 4 ? ["missing native"] : []),
      ].map((condition) => [version, condition] as const),
    ),
  )(
    "binds a schema-%s collected report to its original launch and exit (%s)",
    async (version, condition) => {
      installTeammateAssets(env.projectDir);
      const raw = constructTeamworkPlan({
        cwd: env.projectDir,
        taskRoot: env.taskRoot,
        output: path.join(env.taskRoot, "delivery.json"),
        host,
        draft: {
          schema_version: version,
          task_id: "task-1",
          batch_id: "delivery",
          session_id: "parallel",
          phase_id: "decision_space_construction_and_merging",
          task_route_revision: "1",
          input_revision: "1",
          plan_summary: "Verify report delivery",
          assignments: [
            {
              assignment_id: "work",
              summary: "Review",
              scope: "fixture",
              input: "Return a cited finding.",
              selection_reason: "Fixed fixture",
              source_digest: sourceDigest,
              acceptance: ["Cite a source"],
              max_retries: 0,
            },
          ],
        },
      });
      let context!: TeammateDispatchContext;
      const receipt = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(value) {
            context = value;
            writeReport(env.taskRoot, value);
          },
          async wait(value) {
            if (condition !== "missing exit")
              await recordReportExit(
                env.taskRoot,
                value,
                condition !== "missing native",
              );
            const directory = path.join(
              env.taskRoot,
              path.dirname(value.assignment.briefPath),
              "attempts",
              value.attemptId,
            );
            if (condition === "late report")
              fs.appendFileSync(path.join(directory, "report.json"), "\n");
            if (condition === "changed intent")
              fs.appendFileSync(
                path.join(directory, "launch-intent.json"),
                "\n",
              );
            if (condition === "changed claim")
              fs.appendFileSync(path.join(directory, "claim.json"), "\n");
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("unexpected continuation");
          },
        },
      });
      expect(receipt.status).toBe(
        condition === "unchanged"
          ? "AWAITING_REVIEW"
          : "RECONCILIATION_REQUIRED",
      );
      const events = await readTeamworkEvents({
        sessionId: "parallel",
        cwd: env.projectDir,
      });
      const submitted = events.filter(
        (event) =>
          event.kind === "coordination" &&
          event.entity === "attempt" &&
          event.state === "REPORT_SUBMITTED",
      );
      expect(submitted).toHaveLength(condition === "unchanged" ? 1 : 0);
      if (condition !== "unchanged") {
        expect(
          (
            await readCoordinationState({
              sessionId: "parallel",
              cwd: env.projectDir,
            })
          ).leases,
        ).toHaveLength(1);
        return;
      }
      const reportPath = path.join(
        env.taskRoot,
        path.dirname(context.assignment.briefPath),
        "attempts",
        context.attemptId,
        "report.json",
      );
      const originalReport = fs.readFileSync(reportPath);
      fs.appendFileSync(reportPath, "\n");
      const replacementDigest = crypto
        .createHash("sha256")
        .update(fs.readFileSync(reportPath))
        .digest("hex");
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      await expect(
        reviewTeamworkReport({
          plan,
          taskRoot: env.taskRoot,
          cwd: env.projectDir,
          assignmentId: "work",
          decision: "final_failed",
          reason: "Reject the original report",
          reportSha256: replacementDigest,
        }),
      ).rejects.toThrow(/digest chain/);
      expect(
        await readTeamworkEvents({
          sessionId: "parallel",
          cwd: env.projectDir,
        }),
      ).toEqual(events);
      fs.writeFileSync(reportPath, originalReport);
      expect(
        (
          await reviewTeamworkReport({
            plan,
            taskRoot: env.taskRoot,
            cwd: env.projectDir,
            assignmentId: "work",
            decision: "final_failed",
            reason: "Reject the original report",
            reportSha256: crypto
              .createHash("sha256")
              .update(originalReport)
              .digest("hex"),
          })
        ).status,
      ).toBe("SETTLED_WITH_FAILURE");
    },
  );

  it.each(["matching", "changed-token", "unbound"] as const)(
    "reconciles a dead native-thread guard only through its original launch intent: %s",
    async (condition) => {
      installTeammateAssets(env.projectDir);
      const raw = constructTeamworkPlan({
        cwd: env.projectDir,
        taskRoot: env.taskRoot,
        output: path.join(env.taskRoot, "guard-plan.json"),
        host,
        draft: {
          schema_version: 3,
          task_id: "task-1",
          batch_id: "guard-batch",
          session_id: "parallel",
          phase_id: "decision_space_construction_and_merging",
          task_route_revision: "1",
          input_revision: "1",
          plan_summary: "Recover only the original provider lease",
          assignments: [
            {
              assignment_id: "work",
              summary: "Review",
              scope: "fixture",
              input: "Report one finding",
              selection_reason: "Fixed fixture",
              source_digest: sourceDigest,
              acceptance: ["Cite a source"],
              max_retries: 0,
            },
          ],
        },
      });
      const token = crypto.randomUUID();
      const threadId = "orphan-native-thread";
      await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            if (!context.claim)
              throw new Error("fixture requires its native claim");
            const held = await acquireProviderSessionGuard(
              threadId,
              {
                kind: "managed",
                project: fs.realpathSync(env.projectDir),
                sessionId: context.plan.sessionId,
                workerId: context.teammateId,
                batchId: context.plan.batchId,
                attemptId: context.attemptId,
                planHash: context.plan.planHash,
                claimSha256: context.claim.sha256,
              },
              token,
            );
            fs.closeSync(held.handle.fd);
            held.handle.closed = true;
            fs.writeFileSync(
              held.file,
              JSON.stringify({
                ...held.record,
                ownerPid: 2147000000,
                ownerIdentity:
                  "2147000000:00000000-0000-4000-8000-000000000000:1",
                ...(condition === "changed-token"
                  ? { token: crypto.randomUUID() }
                  : {}),
              }) + "\n",
            );
            writeReport(env.taskRoot, context);
            await recordReportExit(
              env.taskRoot,
              context,
              true,
              token,
              false,
              threadId,
            );
            if (condition === "unbound") return undefined;
            await appendEvent(context.plan.sessionId, {
              kind: "session_bound",
              by: context.teammateId,
              worker: context.teammateId,
              batchId: context.plan.batchId,
              attemptId: context.attemptId,
              sessionId: threadId,
            });
            return { providerSessionId: threadId };
          },
          wait: async () => ({ kind: "report", terminal: true }),
          continue: vi.fn(),
        },
      });
      vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
        if (pid === process.pid && signal === 0) return true;
        throw Object.assign(new Error("gone"), { code: "ESRCH" });
      });
      const request = {
        plan: validateTeamworkPlan(raw, env.taskRoot),
        cwd: env.projectDir,
        taskRoot: env.taskRoot,
        execute: true,
        reason: "Verified original scope exit and guard owner",
      };
      if (condition === "changed-token") {
        await expect(reconcileTeamworkBatch(request)).rejects.toThrow(
          "token does not match",
        );
        expect(fs.existsSync(providerSessionGuardPath(threadId))).toBe(true);
      } else {
        expect((await reconcileTeamworkBatch(request)).status).toBe(
          "AWAITING_REVIEW",
        );
        expect(fs.existsSync(providerSessionGuardPath(threadId))).toBe(false);
      }
    },
  );

  it.each(["before-terminal", "after-terminal", "after-submission"] as const)(
    "recovers the original bound terminal payload at %s without redispatch",
    async (boundary) => {
      installTeammateAssets(env.projectDir);
      const raw = constructTeamworkPlan({
        cwd: env.projectDir,
        taskRoot: env.taskRoot,
        output: path.join(env.taskRoot, "bound-report.json"),
        host,
        draft: {
          schema_version: 3,
          task_id: "task-1",
          batch_id: "bound-report",
          session_id: "parallel",
          phase_id: "decision_space_construction_and_merging",
          task_route_revision: "1",
          input_revision: "1",
          plan_summary: "Recover exact terminal payload",
          assignments: [
            {
              assignment_id: "work",
              summary: "Review",
              scope: "fixture",
              input: "Return a cited finding",
              selection_reason: "Fixed fixture",
              source_digest: sourceDigest,
              acceptance: ["Cite a source"],
              max_retries: 0,
            },
          ],
        },
      });
      const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
        writeReport(env.taskRoot, context);
        await recordReportExit(env.taskRoot, context);
        return { providerSessionId: "original-bound-session" };
      });
      const input = {
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          dispatch,
          async wait() {
            const exit = (
              await readTeamworkEvents({ sessionId: "parallel" })
            ).find(
              (event) =>
                event.kind === "coordination" &&
                event.action === "process_exited",
            );
            return {
              kind: "report" as const,
              terminal: true as const,
              providerSessionId: "original-bound-session",
              observedAt: exit?.payload?.observedAt as number,
            };
          },
          async continue() {
            throw new Error("must not redispatch");
          },
        },
      };
      await runTeamworkCoordinator(input);
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      const file = eventsPath(plan.sessionId);
      const events = await readTeamworkEvents({ sessionId: plan.sessionId });
      const terminal = events.find(
        (event) =>
          event.kind === "coordination" && event.action === "terminal_observed",
      );
      const submitted = events.find(
        (event) =>
          event.kind === "coordination" &&
          event.entity === "teammate" &&
          event.state === "REPORT_SUBMITTED",
      );
      expect(terminal).toMatchObject({
        providerSessionId: "original-bound-session",
      });
      const lastSeq =
        boundary === "before-terminal"
          ? (terminal?.seq ?? 0) - 1
          : boundary === "after-terminal"
            ? terminal?.seq
            : submitted?.seq;
      fs.writeFileSync(
        file,
        events
          .filter((event) => event.seq <= (lastSeq ?? 0))
          .map((event) => JSON.stringify(event))
          .join("\n") + "\n",
      );
      const recovered = await runTeamworkCoordinator(input);
      const receipt =
        recovered.status === "RECONCILIATION_REQUIRED"
          ? await reconcileTeamworkBatch({
              plan,
              taskRoot: env.taskRoot,
              cwd: env.projectDir,
              execute: true,
              reason: "Verified original bound session and report exit",
            })
          : recovered;
      expect(receipt.status).toBe("AWAITING_REVIEW");
      expect(dispatch).toHaveBeenCalledOnce();
      const terminals = (
        await readTeamworkEvents({ sessionId: plan.sessionId })
      ).filter(
        (event) =>
          event.kind === "coordination" && event.action === "terminal_observed",
      );
      expect(terminals).toHaveLength(1);
      if (boundary !== "before-terminal")
        expect(terminals[0]).toEqual(terminal);
    },
  );

  it.each([3, 4] as const)(
    "recovers a fast schema-%s report without inventing a RUNNING prefix or another dispatch",
    async (version) => {
      installTeammateAssets(env.projectDir);
      const raw = constructTeamworkPlan({
        cwd: env.projectDir,
        taskRoot: env.taskRoot,
        output: path.join(env.taskRoot, "fast-report.json"),
        host,
        draft: {
          schema_version: version,
          task_id: "task-1",
          batch_id: "fast-report",
          session_id: "parallel",
          phase_id: "decision_space_construction_and_merging",
          task_route_revision: "1",
          input_revision: "1",
          plan_summary: "Recover the original exited report",
          assignments: [
            {
              assignment_id: "work",
              summary: "Review",
              scope: "fixture",
              input: "Return a cited finding.",
              selection_reason: "Fixed fixture",
              source_digest: sourceDigest,
              acceptance: ["Cite a source"],
              max_retries: 0,
            },
          ],
        },
      });
      const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
        writeReport(env.taskRoot, context);
        await recordReportExit(env.taskRoot, context);
        throw new Error("dispatch confirmation lost after provider exit");
      });
      const initial = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          dispatch,
          async wait() {
            throw new Error("no wait before confirmed dispatch");
          },
          async continue() {
            throw new Error("must not redispatch");
          },
        },
      });
      expect(initial.status).toBe("RECONCILIATION_REQUIRED");
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      const recovered = await reconcileTeamworkBatch({
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        execute: true,
        reason: "Verified the original launch, report and scope exit",
      });
      expect(recovered.status).toBe("AWAITING_REVIEW");
      const events = await readTeamworkEvents({ sessionId: plan.sessionId });
      expect(
        events.some(
          (event) =>
            event.kind === "coordination" &&
            event.entity !== "batch" &&
            event.state === "RUNNING",
        ),
      ).toBe(false);
      expect(dispatch).toHaveBeenCalledTimes(1);
      const state = await readCoordinationState({ sessionId: plan.sessionId });
      expect(state.issues).toEqual([]);
      expect(state.leases).toEqual([]);
      if (!("schemaVersion" in recovered))
        throw new Error("Missing recovered receipt");
      const result = await buildBatchResult(
        plan,
        recovered,
        env.taskRoot,
        env.projectDir,
      );
      expect(result.reports[0]).toMatchObject({
        disposition: "pending",
        validation: "passed",
      });
    },
  );

  it.each([3, 4] as const)(
    "schema-%s settles a member deadline separately and runs the entire 13-package queue at capacity eight",
    async (version) => {
      installTeammateAssets(env.projectDir);
      const jobs = Array.from({ length: 13 }, (_, index) => ({
        assignment_id: `work-${index}`,
        summary: "Review",
        scope: "synthetic fixture",
        input: "Report a cited observation.",
        selection_reason: "Fixed fixture role",
        source_digest: sourceDigest,
        acceptance: ["Cite a source"],
        max_retries: 0,
      }));
      const raw = constructTeamworkPlan({
        cwd: env.projectDir,
        taskRoot: env.taskRoot,
        output: path.join(env.taskRoot, `v${version}.json`),
        host: { ...host, verifiedHostCap: 8 },
        draft: {
          schema_version: version,
          task_id: "task-1",
          batch_id: `v${version}`,
          session_id: "parallel",
          phase_id: "decision_space_construction_and_merging",
          task_route_revision: "1",
          input_revision: "1",
          plan_summary: "Rolling allocation",
          requested_capacity: 8,
          assignments: jobs,
        },
      });
      let peak = 0;
      const active = new Set<string>();
      const dispatched: string[] = [];
      const receipt = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host: { ...host, verifiedHostCap: 8 },
        guard,
        config: {
          teammate: { maxConcurrency: 8 },
          guard: { maxLiveTeammates: 8, nonBatchReserved: 0 },
        },
        runtime: {
          async dispatch(context) {
            const id = context.assignment.assignmentId;
            active.add(id);
            peak = Math.max(peak, active.size);
            dispatched.push(id);
            if (id !== "work-0") writeReport(env.taskRoot, context);
          },
          async wait(context) {
            await new Promise((resolve) => setTimeout(resolve, 30));
            const id = context.assignment.assignmentId;
            active.delete(id);
            if (id !== "work-0") await recordReportExit(env.taskRoot, context);
            return id === "work-0"
              ? {
                  kind: "failed",
                  terminal: true,
                  reason: "member execution budget elapsed",
                  termination: "execution_budget_elapsed",
                }
              : { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("member expiry must not yield the whole batch");
          },
        },
      });
      expect(peak).toBe(8);
      expect(dispatched).toEqual(jobs.map((job) => job.assignment_id));
      expect(
        receipt.assignments.filter((item) => item.status === "FINAL_FAILED"),
      ).toEqual([{ assignmentId: "work-0", status: "FINAL_FAILED" }]);
      expect(
        receipt.assignments.filter((item) => item.status === "AWAITING_REVIEW"),
      ).toHaveLength(12);
      const events = await readTeamworkEvents({
        sessionId: "parallel",
        projectKey: projectKey(env.projectDir),
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "coordination",
          entity: "assignment",
          assignmentId: "work-0",
          state: "FINAL_FAILED",
          payload: expect.objectContaining({
            termination: "execution_budget_elapsed",
            reportState: "missing",
          }),
        }),
      );
    },
  );

  it.each([
    "unchanged",
    "legacy",
    "input",
    "execution",
    "budget",
    "independence",
    "foreground",
    "thread",
    "report",
  ] as const)(
    "binds a managed resume to its complete original contract: %s",
    async (changed) => {
      const raw = createPlan(env.taskRoot, ["work-a"]);
      raw.coordination_digest = readCoordinationConfig(
        env.projectDir,
      ).configDigest;
      raw.plan_hash = computeTeamworkPlanHash(raw);
      const planPath = path.join(env.taskRoot, "original.json");
      fs.writeFileSync(planPath, JSON.stringify(raw));
      let old!: TeammateDispatchContext;
      const oldReceipt = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            old = context;
            const key = projectKey(env.projectDir);
            const proof = {
              sessionId: old.plan.sessionId,
              cwd: env.projectDir,
              projectKey: key,
              by: "main",
              batchId: old.plan.batchId,
              entity: "attempt" as const,
              planHash: old.plan.planHash,
              attemptId: old.attemptId,
              teammateId: old.teammateId,
              payload: {
                pid: 1234,
                processScope: "trellis-fixture.scope",
                processScopeBoot: "fixture-boot",
              },
            };
            await recordCoordinationEvent({
              ...proof,
              action: "process_started",
            });
            await appendEvent(
              old.plan.sessionId,
              {
                kind: "session_bound",
                by: old.teammateId,
                batchId: old.plan.batchId,
                worker: old.teammateId,
                sessionId: "verified-old-thread",
              },
              key,
            );
            await recordCoordinationEvent({
              ...proof,
              action: "process_exited",
            });
            return { providerSessionId: "verified-old-thread" };
          },
          async wait() {
            return {
              kind: "failed",
              terminal: true,
              reason: "provider stream ended without a terminal turn",
            };
          },
          async continue() {
            throw new Error("no continuation");
          },
        },
      });
      expect(
        oldReceipt.status,
        JSON.stringify(
          (
            await readTeamworkEvents({
              sessionId: "parallel",
              cwd: env.projectDir,
            })
          ).filter(
            (event) =>
              event.kind === "coordination" &&
              event.action === "reconciliation_required",
          ),
        ),
      ).toBe("SETTLED_WITH_FAILURE");
      const query = {
        planPath,
        cwd: env.projectDir,
        taskRoot: env.taskRoot,
        assignmentId: old.assignment.assignmentId,
        attemptId: old.attemptId,
        approvalRef: "Owner approved this exact attempt",
      };
      await expect(
        prepareTeamworkResume({ ...query, attemptId: "other" }),
      ).rejects.toThrow(/confirmed terminal failure/);
      const [first, duplicate] = await Promise.all([
        prepareTeamworkResume(query),
        prepareTeamworkResume(query),
      ]);
      expect(duplicate).toEqual(first);
      const recovery = validateTeamworkPlan(
        JSON.parse(fs.readFileSync(first.planPath, "utf8")),
        env.taskRoot,
      );
      expect(recovery.resumeOf).toMatchObject({
        batchId: old.plan.batchId,
        attemptId: old.attemptId,
        codexSessionId: "verified-old-thread",
        assignmentId: old.assignment.assignmentId,
      });
      expect(recovery.assignments[0]).toMatchObject({
        execution: old.assignment.execution,
        taskInput: old.assignment.taskInput,
        executionBudgetSeconds: 2400,
      });
      await expect(
        teamworkBatch(first.planPath, { task: env.taskRoot }),
      ).rejects.toThrow(/original plan/);
      const next = JSON.parse(fs.readFileSync(first.planPath, "utf8"));
      const member = next.assignments[0];
      const briefFile = path.join(env.taskRoot, member.brief_path);
      const brief = JSON.parse(fs.readFileSync(briefFile, "utf8"));
      if (changed === "legacy") {
        delete next.resume_of.plan_path;
        next.plan_hash = computeTeamworkPlanHash(next);
        fs.writeFileSync(first.planPath, JSON.stringify(next));
        expect(await prepareTeamworkResume(query)).toEqual({
          planPath: first.planPath,
          planHash: next.plan_hash,
        });
      } else if (changed !== "unchanged") {
        if (changed === "input") brief.input = "Unrelated replacement task";
        if (changed === "execution") {
          brief.model = "different-model";
          brief.execution.profile.model = "different-model";
          brief.execution.launch.model = "different-model";
          member.execution = brief.execution;
          member.model = brief.model;
        }
        if (changed === "budget") {
          brief.execution_budget_seconds = 2600;
          member.execution_budget_seconds = 2600;
        }
        if (changed === "independence") {
          brief.lens = "Replacement review line";
          member.lens = brief.lens;
        }
        if (changed === "thread")
          next.resume_of.codex_session_id = "another-thread";
        if (changed === "foreground") {
          vi.stubEnv("CODEX_THREAD_ID", "old-owner");
          recordForegroundWait(env.projectDir, old.plan);
        }
        if (changed === "report") writeReport(env.taskRoot, old);
        fs.writeFileSync(briefFile, JSON.stringify(brief));
        member.brief_digest = computeTeamworkPlanHash(brief);
        next.plan_hash = computeTeamworkPlanHash(next);
        fs.writeFileSync(first.planPath, JSON.stringify(next));
        expect(() => validateTeamworkPlan(next, env.taskRoot)).not.toThrow();
        await expect(prepareTeamworkResume(query)).rejects.toThrow(
          /inherit|foreground|usable report/,
        );
        const dispatch = vi.fn(async () => undefined);
        await expect(
          runTeamworkCoordinator({
            plan: next,
            taskRoot: env.taskRoot,
            cwd: env.projectDir,
            host,
            guard,
            config,
            runtime: {
              dispatch,
              continue: vi.fn(),
              wait: vi.fn(async () => ({
                kind: "failed" as const,
                terminal: true as const,
                reason: "failed work",
              })),
            },
          }),
        ).rejects.toThrow(/inherit|foreground|usable report/);
        expect(dispatch).not.toHaveBeenCalled();
      }
      expect(
        await readSettledTeamworkReceipt(old.plan, env.projectDir),
      ).toEqual(oldReceipt);
    },
  );

  it.each(["directory", "malformed"] as const)(
    "settles a terminal attempt with a %s report artifact as member failure",
    async (artifactKind) => {
      const plan = createPlan(env.taskRoot, ["work-a"], 1);
      const batchGuard = {
        acquire: vi.fn(async () => undefined),
        release: vi.fn(async () => undefined),
      };
      const reportPath = path.join(
        env.taskRoot,
        "teammates",
        "batch-1",
        "work-a",
        "attempts",
        "work-a.attempt.0",
        "report.json",
      );
      const receipt = await runTeamworkCoordinator({
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard: batchGuard,
        config,
        runtime: {
          async dispatch() {
            fs.mkdirSync(path.dirname(reportPath), { recursive: true });
            if (artifactKind === "directory") fs.mkdirSync(reportPath);
            else fs.writeFileSync(reportPath, '{"schema_version":');
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("no continuation expected");
          },
        },
      });

      expect(receipt.status).toBe("SETTLED_WITH_FAILURE");
      expect(receipt.assignments[0]?.status).toBe("FINAL_FAILED");
      expect(batchGuard.release).toHaveBeenCalledOnce();
      const state = await readCoordinationState({
        sessionId: "parallel",
        cwd: env.projectDir,
      });
      expect(state.leases).toHaveLength(0);
    },
  );

  it("reads unchanged shared-history context after native task relocation without relaxing current dispatch", async () => {
    installTeammateAssets(env.projectDir);
    const source = path.join(env.taskRoot, "historical-note.md");
    fs.writeFileSync(source, "Original archived context.\n");
    const oldRoot = env.taskRoot;
    const raw = constructTeamworkPlan({
      cwd: env.projectDir,
      taskRoot: oldRoot,
      output: path.join(oldRoot, "history-plan.json"),
      host,
      draft: {
        schema_version: 4,
        task_id: "task-1",
        batch_id: "archived-history",
        session_id: "parallel",
        phase_id: "decision_space_construction_and_merging",
        task_route_revision: "1",
        input_revision: "1",
        requested_capacity: 1,
        plan_summary: "Read original archived shared history",
        assignments: ["work-a", "work-b"].map((assignment_id) => ({
          assignment_id,
          summary: "Review",
          scope: "fixture",
          input: "Cite the original context",
          selection_reason: "Fixed fixture",
          source_digest: sourceDigest,
          acceptance: ["Cite a source"],
          max_retries: 0,
          reuse_group: "shared",
          history_visibility: "reuse_group",
          context_files: [path.relative(env.projectDir, source)],
        })),
      },
    });
    let successor: TeammateDispatchContext | undefined;
    await runTeamworkCoordinator({
      plan: raw,
      taskRoot: oldRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          writeReport(oldRoot, context);
          await recordReportExit(oldRoot, context, true, undefined, true);
          if (context.reuse) successor = context;
          return {
            providerSessionId:
              context.reuse?.threadId ??
              `fixture-thread-${context.attemptId.replaceAll(".", "-")}`,
          };
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation");
        },
      },
    });
    expect(successor?.reuse).toBeDefined();
    if (!successor?.reuse)
      throw new Error("fixture did not reuse its original native thread");
    const archived = path.join(
      env.projectDir,
      ".trellis/tasks/completed/2026-12",
      path.basename(oldRoot),
    );
    fs.mkdirSync(path.dirname(archived), { recursive: true });
    fs.renameSync(oldRoot, archived);
    env.taskRoot = archived;
    const taskFile = path.join(archived, "task.json");
    const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
    fs.writeFileSync(
      taskFile,
      JSON.stringify({ ...task, status: "completed" }),
    );
    const check = () =>
      assertTeamworkReuseChain({
        plan: successor.plan,
        taskRoot: archived,
        assignment: successor.assignment,
        reuse: successor.reuse as NonNullable<TeammateDispatchContext["reuse"]>,
        events,
      });
    const events = await readTeamworkEvents({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(check).not.toThrow();
    expect(() => assertTeamworkPlanCurrent(successor.plan, archived)).toThrow(
      "physical task directory",
    );
    fs.writeFileSync(
      path.join(archived, "historical-note.md"),
      "Changed archived context.\n",
    );
    expect(check).toThrow("context changed");
  });

  it.each(["reviewable", "undispatched"] as const)(
    "reconstructs the same mixed reconciliation receipt and includes every member: %s",
    async (kind) => {
      const ids =
        kind === "undispatched"
          ? ["work-a", "work-b", "work-c"]
          : ["work-a", "work-b"];
      const raw = createPlan(env.taskRoot, ids);
      raw.requested_capacity = 1;
      raw.plan_hash = computeTeamworkPlanHash(raw);
      const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
        if (context.assignment.assignmentId === "work-a")
          writeReport(env.taskRoot, context);
      });
      const input = {
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config: {
          ...config,
          teammate: { ...config.teammate, maxConcurrency: 1 },
        },
        runtime: {
          dispatch,
          async wait(context: TeammateDispatchContext) {
            return context.assignment.assignmentId === "work-a"
              ? { kind: "report" as const, terminal: true as const }
              : {
                  kind: "reconciliation" as const,
                  reason: "original B exit is unknown",
                };
          },
          async continue() {
            throw new Error("must not redispatch");
          },
        },
      };
      const receipt = await runTeamworkCoordinator(input);
      expect(receipt.status).toBe("RECONCILIATION_REQUIRED");
      expect(receipt.assignments[0]).toMatchObject({
        status: "AWAITING_REVIEW",
      });
      expect(Object.keys(receipt.retryCounts)).toEqual(ids);
      expect(await runTeamworkCoordinator(input)).toEqual(receipt);
      expect(dispatch).toHaveBeenCalledTimes(2);
      const result = await buildBatchResult(
        validateTeamworkPlan(raw, env.taskRoot),
        receipt,
        env.taskRoot,
        env.projectDir,
      );
      expect(
        result.reports.map((item) => item.association.assignmentId),
      ).toEqual(ids);
      expect(result.reports[1]).toMatchObject({
        disposition: "unconfirmed",
        validation: "not_run",
      });
    },
  );

  it("keeps a result's receipt and dispositions at the same prefix after a later review", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          writeReport(env.taskRoot, context);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation");
        },
      },
    });
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const initial = await buildBatchResult(
      plan,
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    const digest = initial.reports[0].artifact?.sha256;
    if (!digest) throw new Error("fixture report has no digest");
    const accepted = await reviewTeamworkReport({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      assignmentId: "work-a",
      reportSha256: digest,
      decision: "accepted",
      reason: "Verified original source",
    });
    expect(accepted.status).toBe("ALL_ACCEPTED");
    const originalView = await buildBatchResult(
      plan,
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    expect(originalView).toMatchObject({
      disposition: "AWAITING_REVIEW",
      reports: [{ disposition: "pending", validation: "passed" }],
    });
    expect(
      await buildBatchResult(plan, accepted, env.taskRoot, env.projectDir),
    ).toMatchObject({
      disposition: "ALL_ACCEPTED",
      reports: [{ disposition: "accepted" }],
    });
    const taskFile = path.join(env.taskRoot, "task.json");
    const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
    task.meta.task_workflow.phases[plan.phaseId].input_revision = "2";
    fs.writeFileSync(taskFile, JSON.stringify(task));
    expect(
      (
        await reviewTeamworkReport({
          plan,
          taskRoot: env.taskRoot,
          cwd: env.projectDir,
          assignmentId: "work-a",
          reportSha256: digest,
          decision: "accepted",
          reason: "Verified original source",
        })
      ).status,
    ).toBe("ALL_ACCEPTED");
  });

  it("keeps an independent historical report readable but rejects a new decision after its own context changes", async () => {
    const source = path.join(env.projectDir, "review-source.md");
    fs.writeFileSync(source, "Original review evidence.\n");
    const raw = sharedPlan(["only"], 1, "review-source.md");
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        async dispatch(context) {
          writeReport(env.taskRoot, context);
          await recordReportExit(env.taskRoot, context, true, undefined, true);
        },
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("no continuation");
        },
      },
    });
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const result = await buildBatchResult(
      plan,
      receipt,
      env.taskRoot,
      env.projectDir,
    );
    const artifact = result.reports[0].artifact;
    if (!artifact) throw new Error("fixture has no report");
    fs.writeFileSync(source, "Changed evidence after collection.\n");
    expect(
      (await buildBatchResult(plan, receipt, env.taskRoot, env.projectDir))
        .reports[0].validation,
    ).toBe("passed");
    await expect(
      reviewTeamworkReport({
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        assignmentId: "work-0",
        reportSha256: artifact.sha256,
        decision: "accepted",
        reason: "Inspect the current evidence",
      }),
    ).rejects.toThrow(/context changed/);
    expect(
      fs.existsSync(path.join(path.dirname(artifact.path), "disposition.json")),
    ).toBe(false);
  });

  it("observes an undispatched plan without inventing native execution or changing its event stream", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const file = path.join(env.taskRoot, "plan.json");
    fs.writeFileSync(file, JSON.stringify(raw));
    const before = await readTeamworkEvents({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    await teamworkReconcile(file, { task: env.taskRoot, wait: "1" });
    expect(JSON.parse(String(log.mock.lastCall?.[0]))).toMatchObject({
      outcome: "pending",
      state: null,
      blockers: [
        expect.stringContaining("No native batch or reservation facts"),
      ],
    });
    expect(
      await readTeamworkEvents({ sessionId: "parallel", cwd: env.projectDir }),
    ).toEqual(before);
    for (const reason of [undefined, "   "])
      await expect(
        teamworkReconcile("missing.json", {
          task: env.taskRoot,
          execute: true,
          reason,
        }),
      ).rejects.toThrow(/--execute requires --reason/);
  });

  it.each(["accepted", "final_failed"] as const)(
    "rechecks phase changes at prepared publication only for %s acceptance",
    async (decision) => {
      const raw = createPlan(env.taskRoot, ["work-a"]);
      const receipt = await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch(context) {
            writeReport(env.taskRoot, context);
          },
          async wait() {
            return { kind: "report", terminal: true };
          },
          async continue() {
            throw new Error("no continuation");
          },
        },
      });
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      const initial = await buildBatchResult(
        plan,
        receipt,
        env.taskRoot,
        env.projectDir,
      );
      const artifact = initial.reports[0].artifact;
      if (!artifact) throw new Error("fixture report has no digest");
      const digest = artifact.sha256;
      const attemptDirectory = path.dirname(artifact.path);
      const originalSync = fs.fsyncSync;
      let changed = false;
      vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
        originalSync(fd);
        if (
          !changed &&
          fs
            .readdirSync(attemptDirectory)
            .some((name) => name.startsWith(".disposition.json."))
        ) {
          changed = true;
          const file = path.join(env.taskRoot, "task.json");
          const task = JSON.parse(fs.readFileSync(file, "utf8"));
          task.meta.task_workflow.phases[plan.phaseId].input_revision = "2";
          fs.writeFileSync(file, JSON.stringify(task));
        }
      });
      const reviewing = reviewTeamworkReport({
          plan,
          taskRoot: env.taskRoot,
          cwd: env.projectDir,
          assignmentId: "work-a",
          reportSha256: digest,
          decision,
          reason: "Review original source",
        });
      if (decision === "accepted") await expect(reviewing).rejects.toThrow(/current active task phase/);
      else expect((await reviewing).status).toBe("SETTLED_WITH_FAILURE");
      expect(changed).toBe(true);
      expect(
        fs.existsSync(path.join(attemptDirectory, "disposition.json")),
      ).toBe(decision === "final_failed");
      const state = await readCoordinationState({
        sessionId: "parallel",
        cwd: env.projectDir,
      });
      expect(state.assignments[0].state).toBe(decision === "accepted" ? "AWAITING_REVIEW" : "FINAL_FAILED");
    },
  );

  it("records reconciliation after an uncertain dispatch and never redispatches on recovery", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    const dispatch = vi.fn(async () => {
      throw new Error("provider launch failed after command issue");
    });
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch,
        async wait() {
          return { kind: "report", terminal: true };
        },
        async continue() {
          return { kind: "report", terminal: true };
        },
      },
    });

    expect(receipt.status).toBe("RECONCILIATION_REQUIRED");
    expect(receipt.assignments[0].status).toBe("UNKNOWN");
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.batches[0].state).toBe("RECONCILIATION_REQUIRED");
    expect(state.receipts).toEqual(["batch-1:RECONCILIATION_REQUIRED"]);
    expect(state.leases).toHaveLength(1);
    const eventFile = eventsPath("parallel");
    const originalEvents = fs.readFileSync(eventFile);

    const recover = () =>
      runTeamworkCoordinator({
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          dispatch,
          async wait() {
            throw new Error("recovery must not wait");
          },
          async continue() {
            throw new Error("recovery must not continue");
          },
        },
      });
    const damaged = Buffer.concat([Buffer.from("{bad}\n"), originalEvents]);
    const releasedBefore = guard.release.mock.calls.length;
    fs.writeFileSync(eventFile, damaged);
    await expect(recover()).rejects.toThrow("Teamwork event log");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(guard.release).toHaveBeenCalledTimes(releasedBefore);
    expect(fs.readFileSync(eventFile)).toEqual(damaged);
    const createOnly = Buffer.from(
      originalEvents.toString("utf8").split("\n")[0] + "\n",
    );
    fs.writeFileSync(eventFile, createOnly);
    const admittedBefore = guard.acquire.mock.calls.length;
    await expect(recover()).rejects.toThrow(/independent attempt evidence/);
    expect(guard.acquire).toHaveBeenCalledTimes(admittedBefore);
    expect(guard.release).toHaveBeenCalledTimes(releasedBefore);
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(eventFile)).toEqual(createOnly);
    fs.writeFileSync(eventFile, originalEvents);
    const recovered = await recover();
    expect(recovered.status).toBe("RECONCILIATION_REQUIRED");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(eventFile)).toEqual(originalEvents);
  });

  it("reenters the same durable queue before PREPARED without treating it as a dispatched attempt", async () => {
    const raw = createPlan(env.taskRoot, ["work-a"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    for (const [queueIndex, assignment] of plan.assignments.entries()) {
      writeTeammateQueueFact({
        taskRoot: env.taskRoot,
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
    const dispatch = vi.fn(async () => {
      throw new Error("fixture dispatch outcome is unknown");
    });
    const receipt = await runTeamworkCoordinator({
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch,
        async wait() {
          throw new Error("must not wait after uncertain dispatch");
        },
        async continue() {
          throw new Error("unused");
        },
      },
    });
    expect(receipt.status).toBe("RECONCILIATION_REQUIRED");
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("refuses terminal recovery while a conflicting capacity lease remains", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    const batchGuard = {
      acquire: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
      writeReport(env.taskRoot, context);
    });
    const input = {
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard: batchGuard,
      config,
      runtime: {
        dispatch,
        async wait() {
          return { kind: "report" as const, terminal: true as const };
        },
        async continue() {
          throw new Error("recovered terminal work must not continue");
        },
      },
    };
    expect((await runTeamworkCoordinator(input)).status).toBe(
      "AWAITING_REVIEW",
    );
    await recordCoordinationEvent({
      sessionId: "parallel",
      cwd: env.projectDir,
      by: "main",
      batchId: plan.batch_id as string,
      entity: "attempt",
      action: "lease_acquired",
      leaseId: "conflicting-live-lease",
      protected: true,
    });

    const recovered = await runTeamworkCoordinator(input);

    expect(recovered.status).toBe("RECONCILIATION_REQUIRED");
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(batchGuard.acquire).toHaveBeenCalledTimes(2);
    expect(batchGuard.release).toHaveBeenCalledTimes(1);
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.batches[0]?.state).toBe("AWAITING_REVIEW");
    expect(state.leases).toContainEqual(
      expect.objectContaining({ leaseId: "conflicting-live-lease" }),
    );
  });

  it.each([false, true])(
    "rejects a conflicting saved receipt even with a later matching receipt=%s",
    async (laterMatching) => {
      const plan = createPlan(env.taskRoot, ["work-a"]);
      const batchGuard = {
        acquire: vi.fn(async () => undefined),
        release: vi.fn(async () => undefined),
      };
      const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
        writeReport(env.taskRoot, context);
      });
      const input = {
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard: batchGuard,
        config,
        runtime: {
          dispatch,
          async wait() {
            return { kind: "report" as const, terminal: true as const };
          },
          async continue() {
            throw new Error("recovered terminal work must not continue");
          },
        },
      };
      const original = await runTeamworkCoordinator(input);
      expect(original.status).toBe("AWAITING_REVIEW");
      await recordCoordinationEvent({
        sessionId: "parallel",
        cwd: env.projectDir,
        by: "main",
        batchId: String(plan.batch_id),
        entity: "batch",
        action: "receipt_recorded",
        idempotencyKey: "conflicting-terminal-receipt",
        payload: {
          schemaVersion: 1,
          batchId: plan.batch_id,
          status: "AWAITING_REVIEW",
          assignments: [],
          capacity: 1,
          retryCounts: {},
          evaluationGroups: [],
        },
      });
      if (laterMatching) {
        await recordCoordinationEvent({
          sessionId: "parallel",
          cwd: env.projectDir,
          by: "main",
          batchId: String(plan.batch_id),
          entity: "batch",
          action: "receipt_recorded",
          idempotencyKey: "later-matching-terminal",
          payload: { ...original },
        });
        await expect(
          readSettledTeamworkReceipt(
            validateTeamworkPlan(plan, env.taskRoot),
            env.projectDir,
          ),
        ).rejects.toThrow(/receipt/);
      }

      const recovered = await runTeamworkCoordinator(input);

      expect(recovered.status).toBe("RECONCILIATION_REQUIRED");
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(batchGuard.release).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["before", "after"])(
    "keeps a sibling batch's invalid transition separate from the current receipt: %s",
    async (position) => {
      const plan = createPlan(env.taskRoot, ["work-a"]);
      const sibling = async (): Promise<void> => {
        for (const state of ["PREPARED", "ALL_ACCEPTED"]) {
          await appendEvent("parallel", {
            kind: "coordination",
            by: "main",
            entity: "batch",
            action: "state_transition",
            batchId: "invalid-sibling",
            state,
          });
        }
      };
      const receipt = await runTeamworkCoordinator({
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        config,
        guard: {
          acquire: async () => undefined,
          release: async () => undefined,
        },
        runtime: {
          async dispatch(context) {
            if (position === "before") await sibling();
            writeReport(env.taskRoot, context);
          },
          async wait() {
            return { kind: "report" as const, terminal: true as const };
          },
          async continue() {
            throw new Error("no continuation");
          },
        },
      });
      expect(receipt.status).toBe("AWAITING_REVIEW");
      if (position === "after") await sibling();
      expect(
        await readSettledTeamworkReceipt(
          validateTeamworkPlan(plan, env.taskRoot),
          env.projectDir,
        ),
      ).toEqual(receipt);
    },
  );

  it("returns a settled receipt from one validated snapshot without rereading a later damaged log", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      config,
      guard: { acquire: async () => undefined, release: async () => undefined },
      runtime: {
        async dispatch(context) {
          writeReport(env.taskRoot, context);
        },
        async wait() {
          return { kind: "report" as const, terminal: true as const };
        },
        async continue() {
          throw new Error("no continuation");
        },
      },
    });
    const file = eventsPath("parallel", projectKey(env.projectDir));
    const open = fsp.open.bind(fsp);
    let snapshots = 0;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === file && args[1] === "r" && ++snapshots === 2) {
        const close = handle.close.bind(handle);
        vi.spyOn(handle, "close").mockImplementation(async () => {
          await close();
          fs.appendFileSync(file, "damaged after the captured snapshot");
        });
      }
      return handle;
    });
    expect(
      await readSettledTeamworkReceipt(
        validateTeamworkPlan(plan, env.taskRoot),
        env.projectDir,
      ),
    ).toEqual(receipt);
    expect(snapshots).toBe(2);
  });

  it("reconstructs a missing terminal receipt only from validated durable facts", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    const batchGuard = {
      acquire: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
      writeReport(env.taskRoot, context);
    });
    const input = {
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard: batchGuard,
      config,
      runtime: {
        dispatch,
        async wait() {
          return { kind: "report" as const, terminal: true as const };
        },
        async continue() {
          throw new Error("recovered terminal work must not continue");
        },
      },
    };
    const original = await runTeamworkCoordinator(input);
    const session = resolveTeamworkSession({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    const eventPath = path.join(session.dir, "events.jsonl");
    const lines = fs.readFileSync(eventPath, "utf8").trimEnd().split("\n");
    const receiptLines = lines.filter((line) => {
      const event = JSON.parse(line) as {
        action?: string;
        batchId?: string;
        kind?: string;
      };
      return (
        event.kind === "coordination" &&
        event.batchId === plan.batch_id &&
        event.action === "receipt_recorded"
      );
    });
    expect(receiptLines).toHaveLength(1);
    fs.writeFileSync(
      eventPath,
      `${lines.filter((line) => !receiptLines.includes(line)).join("\n")}\n`,
    );

    const planFile = path.join(env.taskRoot, "plan.json");
    fs.writeFileSync(planFile, JSON.stringify(plan));
    const beforeObservation = fs.readFileSync(eventPath);
    const log = vi.spyOn(console, "log").mockImplementation(vi.fn());
    await teamworkReconcile(planFile, { task: env.taskRoot, wait: "1" });
    expect(JSON.parse(String(log.mock.calls.at(-1)?.[0]))).toMatchObject({
      outcome: "reconciliation_required",
      state: "AWAITING_REVIEW",
    });
    expect(fs.readFileSync(eventPath)).toEqual(beforeObservation);

    const recovered = await runTeamworkCoordinator(input);

    expect(recovered).toEqual(original);
    expect(dispatch).toHaveBeenCalledTimes(1);
    const restored = fs
      .readFileSync(eventPath, "utf8")
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line) as { action?: string; batchId?: string })
      .filter(
        (event) =>
          event.batchId === plan.batch_id &&
          event.action === "receipt_recorded",
      );
    expect(restored).toHaveLength(1);
  });

  it("repairs the batch suffix when the last accepted report was already recorded", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
      writeReport(env.taskRoot, context);
    });
    const input = {
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch,
        async wait() {
          return { kind: "report" as const, terminal: true as const };
        },
        async continue() {
          throw new Error("must not restart accepted work");
        },
      },
    };
    await runTeamworkCoordinator(input);
    const report = fs.readFileSync(
      path.join(
        env.taskRoot,
        "teammates/batch-1/work-a/attempts/work-a.attempt.0/report.json",
      ),
    );
    const accepted = await reviewTeamworkReport({
      ...input,
      plan: validateTeamworkPlan(plan, env.taskRoot),
      assignmentId: "work-a",
      decision: "accepted",
      reason: "Checked the frozen report.",
      reportSha256: crypto.createHash("sha256").update(report).digest("hex"),
    });
    const eventPath = path.join(
      resolveTeamworkSession({ sessionId: "parallel", cwd: env.projectDir })
        .dir,
      "events.jsonl",
    );
    const lines = fs.readFileSync(eventPath, "utf8").trimEnd().split("\n");
    const cutoff = lines.findIndex((line) => {
      const event = JSON.parse(line);
      return event.entity === "batch" && event.state === "ALL_ACCEPTED";
    });
    expect(cutoff).toBeGreaterThan(0);
    fs.writeFileSync(eventPath, `${lines.slice(0, cutoff).join("\n")}\n`);
    expect(await runTeamworkCoordinator(input)).toEqual(accepted);
    expect(await runTeamworkCoordinator(input)).toEqual(accepted);
    expect(dispatch).toHaveBeenCalledTimes(1);
  });

  it("revises a previously valid receipt when a partial review lost only its receipt append", async () => {
    const raw = createPlan(env.taskRoot, ["work-a", "work-b"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const dispatch = vi.fn(async (context: TeammateDispatchContext) =>
      writeReport(env.taskRoot, context),
    );
    const input = {
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch,
        async wait() {
          return { kind: "report" as const, terminal: true as const };
        },
        async continue() {
          throw new Error("must not restart reviewed work");
        },
      },
    };
    const collected = await runTeamworkCoordinator(input);
    const result = await buildBatchResult(
      plan,
      collected,
      env.taskRoot,
      env.projectDir,
    );
    const artifact = result.reports[0]?.artifact;
    if (!artifact) throw new Error("Missing report artifact");
    const revised = await reviewTeamworkReport({
      ...input,
      plan,
      assignmentId: "work-a",
      decision: "accepted",
      reason: "Checked the report",
      reportSha256: artifact.sha256,
    });
    expect(revised.status).toBe("AWAITING_REVIEW");
    const eventPath = path.join(
      resolveTeamworkSession({ sessionId: "parallel", cwd: env.projectDir })
        .dir,
      "events.jsonl",
    );
    const lines = fs.readFileSync(eventPath, "utf8").trimEnd().split("\n");
    expect(JSON.parse(lines.at(-1) ?? "{}").action).toBe("receipt_recorded");
    fs.writeFileSync(eventPath, `${lines.slice(0, -1).join("\n")}\n`);
    expect(
      await readSettledTeamworkReceipt(plan, env.projectDir),
    ).toBeUndefined();
    expect(
      await reconcileTeamworkBatch({
        plan,
        cwd: env.projectDir,
        execute: true,
        reason: "Recover the partial review receipt",
      }),
    ).toEqual(revised);
    expect(await readSettledTeamworkReceipt(plan, env.projectDir)).toEqual(
      revised,
    );
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("drains other live slots without releasing the slot whose exit is unknown", async () => {
    const plan = createPlan(env.taskRoot, ["work-a", "work-b", "work-c"]);
    const resize = vi.fn(async () => true);
    const cancel = vi.fn();
    const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
      if (context.assignment.assignmentId === "work-b")
        writeReport(env.taskRoot, context);
    });
    const receipt = await runTeamworkCoordinator({
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      config,
      guard: { acquire: vi.fn(), release: vi.fn(), resize },
      runtime: {
        dispatch,
        cancel,
        async wait(context) {
          if (context.assignment.assignmentId === "work-a")
            return {
              kind: "reconciliation",
              reason: "provider process exit could not be confirmed",
            };
          return { kind: "report", terminal: true };
        },
        async continue() {
          throw new Error("unexpected continuation");
        },
      },
    });
    expect(receipt.status).toBe("RECONCILIATION_REQUIRED");
    expect(receipt.assignments).toEqual([
      { assignmentId: "work-a", status: "UNKNOWN" },
      { assignmentId: "work-b", status: "AWAITING_REVIEW" },
      { assignmentId: "work-c", status: "FINAL_FAILED" },
    ]);
    expect(dispatch).toHaveBeenCalledTimes(2);
    expect(cancel).not.toHaveBeenCalled();
    expect(resize).toHaveBeenLastCalledWith(1);
  });

  it("retains capacity when recovery cannot read an uncertain batch", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    const batchGuard = {
      acquire: vi.fn(async () => undefined),
      release: vi.fn(async () => undefined),
    };
    const dispatch = vi.fn(async () => {
      throw new Error("provider launch outcome is unknown");
    });
    const input = {
      plan,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard: batchGuard,
      config,
      runtime: {
        dispatch,
        async wait() {
          throw new Error("uncertain attempt must not wait");
        },
        async continue() {
          throw new Error("uncertain attempt must not continue");
        },
      },
    };
    expect((await runTeamworkCoordinator(input)).status).toBe(
      "RECONCILIATION_REQUIRED",
    );
    const ref = resolveTeamworkSession({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    const events = path.join(ref.dir, "events.jsonl");
    fs.renameSync(events, `${events}.saved`);
    fs.mkdirSync(events);
    await expect(runTeamworkCoordinator(input)).rejects.toThrow();
    expect(batchGuard.acquire).toHaveBeenCalledTimes(1);
    expect(batchGuard.release).not.toHaveBeenCalled();
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(fs.existsSync(`${events}.saved`)).toBe(true);
  });

  it.each(["attempt", "queue"] as const)(
    "retains independent dispatch evidence beyond a valid %s event prefix",
    async (boundary) => {
      const releases = vi.mocked(guard.release).mock.calls.length;
      const raw = createPlan(env.taskRoot, ["work-a"]);
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
        if (!context.claim) throw new Error("missing native claim");
        writeTeammateLaunchIntent({
          taskRoot: env.taskRoot,
          briefPath: context.assignment.briefPath,
          identity: {
            taskId: plan.taskId,
            batchId: plan.batchId,
            assignmentId: context.assignment.assignmentId,
            attemptId: context.attemptId,
            teammateId: context.teammateId,
          },
          planHash: plan.planHash,
          sourceDigest: context.assignment.sourceDigest,
          briefDigest: context.assignment.briefDigest,
          claim: context.claim,
          invocation: { command: "provider", args: [] },
        });
        throw new Error("dispatch outcome unknown");
      });
      await runTeamworkCoordinator({
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          dispatch,
          async wait() {
            throw new Error("unexpected wait");
          },
          async continue() {
            throw new Error("unexpected continuation");
          },
        },
      });
      const file = path.join(
        resolveTeamworkSession({
          sessionId: plan.sessionId,
          cwd: env.projectDir,
        }).dir,
        "events.jsonl",
      );
      const rows = fs.readFileSync(file, "utf8").trimEnd().split("\n");
      const cutoff = rows.findIndex((row) => {
        const event = JSON.parse(row);
        return (
          event.entity ===
            (boundary === "attempt" ? "attempt" : "assignment") &&
          event.state === (boundary === "attempt" ? "ASSIGNED" : "QUEUED")
        );
      });
      expect(cutoff).toBeGreaterThanOrEqual(0);
      const prefix = rows.slice(0, cutoff + 1).join("\n") + "\n";
      fs.writeFileSync(file, prefix);
      const input = {
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        coordinatorExited: true,
      };
      expect(await reconcileTeamworkBatch(input)).toMatchObject({
        status: "blocked",
        blockers: [expect.stringMatching(/independent attempt evidence/)],
      });
      await expect(
        reconcileTeamworkBatch({
          ...input,
          execute: true,
          confirmUnknownProcessExit: true,
          reason: "A manual process assertion cannot restore missing history",
        }),
      ).rejects.toThrow(/independent attempt evidence/);
      expect(fs.readFileSync(file, "utf8")).toBe(prefix);
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(guard.release).toHaveBeenCalledTimes(releases);
    },
  );

  it.each([
    [
      "attempt assigned before teammate",
      "attempt",
      "ASSIGNED",
      "state_transition",
      "FINAL_FAILED",
    ],
    ["queue", "assignment", "QUEUED", "state_transition", "FINAL_FAILED"],
    [
      "terminal observation",
      "attempt",
      undefined,
      "terminal_observed",
      "FINAL_FAILED",
    ],
    [
      "teammate report",
      "teammate",
      "REPORT_SUBMITTED",
      "state_transition",
      "FINAL_FAILED",
    ],
    [
      "attempt report",
      "attempt",
      "REPORT_SUBMITTED",
      "state_transition",
      "AWAITING_REVIEW",
    ],
    [
      "report pending",
      "assignment",
      "REPORT_PENDING",
      "state_transition",
      "AWAITING_REVIEW",
    ],
    [
      "validation",
      "assignment",
      "VALIDATING",
      "state_transition",
      "AWAITING_REVIEW",
    ],
    [
      "pending review",
      "assignment",
      "AWAITING_REVIEW",
      "state_transition",
      "AWAITING_REVIEW",
    ],
    [
      "lease release",
      "attempt",
      undefined,
      "lease_released",
      "AWAITING_REVIEW",
    ],
    ["settling", "batch", "SETTLING", "state_transition", "AWAITING_REVIEW"],
    [
      "terminal batch",
      "batch",
      "AWAITING_REVIEW",
      "state_transition",
      "AWAITING_REVIEW",
    ],
  ] as const)(
    "recovers the durable %s boundary without redispatch or fabricated acceptance",
    async (_label, entity, state, action, expected) => {
      const raw = createPlan(env.taskRoot, ["work-a"]);
      const plan = validateTeamworkPlan(raw, env.taskRoot);
      const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
        writeReport(env.taskRoot, context);
        return undefined;
      });
      const input = {
        plan: raw,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          dispatch,
          async wait() {
            return { kind: "report" as const, terminal: true as const };
          },
          async continue() {
            throw new Error("recovery must not continue provider work");
          },
        },
      };
      await runTeamworkCoordinator(input);
      const ref = resolveTeamworkSession({
        sessionId: plan.sessionId,
        cwd: env.projectDir,
      });
      const file = path.join(ref.dir, "events.jsonl");
      const rows = fs.readFileSync(file, "utf8").trimEnd().split("\n");
      const boundary = rows.findIndex((row) => {
        const event = JSON.parse(row) as Record<string, unknown>;
        return (
          event.kind === "coordination" &&
          event.entity === entity &&
          event.action === action &&
          event.state === state
        );
      });
      expect(boundary).toBeGreaterThanOrEqual(0);
      // Simulate process death immediately after this durable append, including complete EOF.
      if (
        action === "state_transition" &&
        ((entity === "attempt" && state === "ASSIGNED") ||
          (entity === "assignment" && state === "QUEUED"))
      ) {
        // These later artifacts cannot exist at the simulated pre-claim boundary.
        for (const assignment of plan.assignments)
          fs.rmSync(
            path.join(
              env.taskRoot,
              path.dirname(assignment.briefPath),
              "attempts",
            ),
            {
              recursive: true,
              force: true,
            },
          );
      }
      fs.writeFileSync(file, rows.slice(0, boundary + 1).join("\n"));
      const recovered = await runTeamworkCoordinator(input);
      const result =
        recovered.status === "RECONCILIATION_REQUIRED"
          ? await reconcileTeamworkBatch({
              plan,
              cwd: env.projectDir,
              execute: true,
              reason: "verified terminal recovery",
            })
          : recovered;
      expect(result).toMatchObject({
        assignments: [{ assignmentId: "work-a", status: expected }],
      });
      expect(dispatch).toHaveBeenCalledTimes(1);
      const projection = await readCoordinationState({
        sessionId: plan.sessionId,
        cwd: env.projectDir,
      });
      expect(projection.leases).toEqual([]);
      expect(projection.issues).toEqual([]);
    },
  );

  it("reconciles a queue interrupted before every planned assignment was persisted", async () => {
    const raw = createPlan(env.taskRoot, ["work-a", "work-b"]);
    const plan = validateTeamworkPlan(raw, env.taskRoot);
    const dispatch = vi.fn(async (context: TeammateDispatchContext) => {
      writeReport(env.taskRoot, context);
      return undefined;
    });
    const input = {
      plan: raw,
      taskRoot: env.taskRoot,
      cwd: env.projectDir,
      host,
      guard,
      config,
      runtime: {
        dispatch,
        async wait() {
          return { kind: "report" as const, terminal: true as const };
        },
        async continue() {
          throw new Error("unused");
        },
      },
    };
    await runTeamworkCoordinator(input);
    const file = path.join(
      resolveTeamworkSession({ sessionId: plan.sessionId, cwd: env.projectDir })
        .dir,
      "events.jsonl",
    );
    const rows = fs.readFileSync(file, "utf8").trimEnd().split("\n");
    const boundary = rows.findIndex((row) => {
      const event = JSON.parse(row) as Record<string, unknown>;
      return event.entity === "assignment" && event.state === "QUEUED";
    });
    for (const assignment of plan.assignments)
      fs.rmSync(
        path.join(env.taskRoot, path.dirname(assignment.briefPath), "attempts"),
        {
          recursive: true,
          force: true,
        },
      );
    fs.writeFileSync(file, rows.slice(0, boundary + 1).join("\n") + "\n");
    expect((await runTeamworkCoordinator(input)).status).toBe(
      "RECONCILIATION_REQUIRED",
    );
    expect(
      await reconcileTeamworkBatch({
        plan,
        cwd: env.projectDir,
        execute: true,
        reason: "queue initialization interrupted before dispatch",
      }),
    ).toMatchObject({
      status: "SETTLED_WITH_FAILURE",
      assignments: [
        { assignmentId: "work-a", status: "FINAL_FAILED" },
        { assignmentId: "work-b", status: "FINAL_FAILED" },
      ],
    });
    expect(dispatch).toHaveBeenCalledTimes(2);
  });

  it("rejects a plan hash mismatch before writing coordinator state", async () => {
    const plan = createPlan(env.taskRoot, ["work-a"]);
    (plan as { plan_hash: string }).plan_hash = "0".repeat(64);
    await expect(
      runTeamworkCoordinator({
        plan,
        taskRoot: env.taskRoot,
        cwd: env.projectDir,
        host,
        guard,
        config,
        runtime: {
          async dispatch() {
            return;
          },
          async wait() {
            return { kind: "failed", terminal: true, reason: "unused" };
          },
          async continue() {
            return { kind: "failed", terminal: true, reason: "unused" };
          },
        },
      }),
    ).rejects.toThrow(/plan hash/);
    const state = await readCoordinationState({
      sessionId: "parallel",
      cwd: env.projectDir,
    });
    expect(state.batches).toEqual([]);
  });
});
