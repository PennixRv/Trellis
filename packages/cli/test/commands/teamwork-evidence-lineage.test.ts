import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import {
  attemptArtifactPath,
  validateTeamworkPlan,
  writeTeammateReport,
  readTeammateReport,
  type TeamworkPlan,
  type TeammateReuseReference,
} from "../../src/commands/teamwork/artifact.js";
import { constructTeamworkPlan, prepareTeamworkResume } from "../../src/commands/teamwork/plan.js";
import { CLI_TEAMMATE_HOST } from "../../src/commands/teamwork/runtime.js";
import { inspectEvidenceReferences } from "../../src/commands/teamwork/evidence-references.js";
import { installTeammateAssets } from "../helpers/teammate-assets.js";
import { recordReportExit } from "../helpers/teamwork-delivery.js";
import { createTeamworkSession } from "../../src/commands/teamwork/create.js";
import { resolveTeamworkSession } from "@pennixrv/trellis-core/teamwork";
import { cleanupTeamworkAttemptEvidence } from "../../src/commands/teamwork/batch.js";
import {
  runTeamworkCoordinator,
  reviewTeamworkReport,
  type TeammateDispatchContext,
} from "../../src/commands/teamwork/coordinator.js";

let root: string;
let taskRoot: string;
let previousRuntime: string | undefined;
const executions = new Map<
  TeamworkPlan,
  Promise<Map<string, TeammateDispatchContext>>
>();
const frozenPaths = new WeakMap<TeamworkPlan, string>();
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-evidence-lineage-"));
  taskRoot = path.join(root, ".trellis/tasks/in_progress/task");
  previousRuntime = process.env.TRELLIS_TEAMWORK_ROOT;
  process.env.TRELLIS_TEAMWORK_ROOT = path.join(root, "runtime");
  executions.clear();
  fs.mkdirSync(taskRoot, { recursive: true });
  installTeammateAssets(root);
  fs.writeFileSync(
    path.join(taskRoot, "task.json"),
    JSON.stringify({
      id: "task",
      status: "in_progress",
      meta: {
        task_workflow: {
          schema_version: 1,
          task_route_revision: "1",
          task_kind: "analysis",
          complexity: "standard",
          project_context: "existing",
          phase_ids: [
            "goal_exploration_and_requirements",
            "delivery_review_and_closeout",
          ],
          current_phase_id: "goal_exploration_and_requirements",
          input_revision: "1",
          phases: {
            goal_exploration_and_requirements: {
              status: "active",
              input_revision: "1",
              artifact_revision: "a".repeat(64),
              result_revision: "0",
              artifact_refs: [],
              result_ref: null,
              outcome_kind: null,
              reason: null,
              evidence_refs: [],
              acceptance: null,
            },
            delivery_review_and_closeout: {
              status: "not_started",
              input_revision: "1",
              artifact_revision: "a".repeat(64),
              result_revision: "0",
              artifact_refs: [],
              result_ref: null,
              outcome_kind: null,
              reason: null,
              evidence_refs: [],
              acceptance: null,
            },
          },
          implementation_authorization: null,
          closeout_disposition: null,
          skip_records: {},
          return_record: null,
        },
      },
    }),
  );
});
afterEach(() => {
  if (previousRuntime === undefined) delete process.env.TRELLIS_TEAMWORK_ROOT;
  else process.env.TRELLIS_TEAMWORK_ROOT = previousRuntime;
  fs.rmSync(root, { recursive: true, force: true });
});

function makePlan(
  batch: string,
  ids: string[],
  context?: { files?: string[]; manifests?: string[] },
): TeamworkPlan {
  const output = path.join(taskRoot, `${batch}.json`);
  const raw = constructTeamworkPlan({
    cwd: root,
    taskRoot,
    output,
    host: CLI_TEAMMATE_HOST,
    draft: {
      schema_version: 4,
      task_id: "task",
      batch_id: batch,
      session_id: batch,
      phase_id: "goal_exploration_and_requirements",
      task_route_revision: "1",
      input_revision: "1",
      plan_summary: "Inspect independent source areas",
      requested_capacity: 1,
      assignments: ids.map((id) => ({
        assignment_id: id,
        profile: "research",
        reuse_group: "research-line",
        history_visibility: "reuse_group",
        summary: `Inspect ${id}`,
        scope: "docs",
        acceptance: ["Cite the source"],
        input: `Inspect source area ${id}`,
        selection_reason: "Configured investigator",
        source_digest: "b".repeat(64),
        max_retries: 0,
        ...(context?.files ? { context_files: context.files } : {}),
        ...(context?.manifests ? { context_manifests: context.manifests } : {}),
      })),
    },
  });
  const plan = validateTeamworkPlan(raw, taskRoot);
  frozenPaths.set(plan, output);
  return plan;
}

async function attempt(
  plan: TeamworkPlan,
  id: string,
  reuse?: TeammateReuseReference,
  failed?: string,
) {
  let execution = executions.get(plan);
  if (!execution) {
    execution = (async () => {
      if (!fs.existsSync(resolveTeamworkSession({ sessionId: plan.sessionId, cwd: root, forCreate: true }).dir))
        await createTeamworkSession(plan.sessionId, { cwd: root, quiet: true });
      const contexts = new Map<string, TeammateDispatchContext>();
      const planPath = frozenPaths.get(plan);
      if (!planPath) throw new Error("missing original fixture plan");
      const receipt = await runTeamworkCoordinator({
        plan: JSON.parse(fs.readFileSync(planPath, "utf8")),
        taskRoot,
        cwd: root,
        host: CLI_TEAMMATE_HOST,
        config: {
          teammate: { maxConcurrency: 1 },
          guard: { maxLiveTeammates: 8, nonBatchReserved: 0 },
        },
        guard: {
          acquire: async () => undefined,
          release: async () => undefined,
        },
        runtime: {
          async dispatch(context) {
            contexts.set(context.assignment.assignmentId, context);
            const delivered = context.assignment.assignmentId !== failed;
            if (delivered) {
              const evidence = [
                {
                  id: "source",
                  locator: "task-input",
                  summary: "Original fixture input",
                },
              ];
              writeTeammateReport({
                taskRoot,
                briefPath: context.assignment.briefPath,
                identity: {
                  taskId: plan.taskId,
                  batchId: plan.batchId,
                  assignmentId: context.assignment.assignmentId,
                  attemptId: context.attemptId,
                  teammateId: context.teammateId,
                  planHash: plan.planHash,
                  phaseId: plan.phaseId,
                  taskRouteRevision: plan.taskRouteRevision,
                  inputRevision: plan.inputRevision,
                },
                sourceDigest: context.assignment.sourceDigest,
                status: "complete",
                evidence,
                content: {
                  schema_version: 2,
                  status: "complete",
                  answer: "Verified the original input.",
                  evidence,
                  limitations: [],
                  unresolved: [],
                  deviations: [],
                },
              });
            }
            await recordReportExit(
              taskRoot,
              context,
              true,
              undefined,
              true,
              "shared-thread",
              delivered,
            );
            return { providerSessionId: "shared-thread" };
          },
          async wait(context) {
            return context.assignment.assignmentId === failed
              ? {
                  kind: "failed" as const,
                  terminal: true as const,
                  reason: "member execution budget elapsed",
                }
              : { kind: "report" as const, terminal: true as const };
          },
          async continue() {
            throw new Error("no continuation");
          },
        },
      });
      expect(receipt.status, JSON.stringify(receipt)).toBe("AWAITING_REVIEW");
      {
        for (const context of contexts.values()) {
          if (context.assignment.assignmentId === failed) continue;
          const report = readTeammateReport({
            taskRoot,
            briefPath: context.assignment.briefPath,
            attemptId: context.attemptId,
            identity: {
              taskId: plan.taskId,
              batchId: plan.batchId,
              assignmentId: context.assignment.assignmentId,
              teammateId: context.teammateId,
              planHash: plan.planHash,
              phaseId: plan.phaseId,
              taskRouteRevision: plan.taskRouteRevision,
              inputRevision: plan.inputRevision,
            },
            sourceDigest: context.assignment.sourceDigest,
          });
          await reviewTeamworkReport({
            plan,
            taskRoot,
            cwd: root,
            assignmentId: context.assignment.assignmentId,
            reportSha256: report.artifact.sha256,
            decision: "accepted",
            reason: "Verified fixture delivery",
          });
        }
      }
      return contexts;
    })();
    executions.set(plan, execution);
  }
  const context = (await execution).get(id);
  if (!context) throw new Error("fixture did not dispatch the assignment");
  if (reuse) expect(context.reuse).toMatchObject(reuse);
  const report = attemptArtifactPath(
    taskRoot,
    context.assignment.briefPath,
    context.attemptId,
    "report.json",
  );
  return {
    report,
    claim: path.join(path.dirname(report), "claim.json"),
    reuse: {
      assignmentId: id,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
      threadId: "shared-thread",
      turnId: `fixture-turn-${context.attemptId}`,
    },
  };
}

it.each([".json", ""])(
  "protects every shared ancestor from its retained report with a %j plan suffix, not its permanent launch intent",
  async (suffix) => {
    const plan = makePlan("batch", ["a", "b", "c"]);
    const a = await attempt(plan, "a");
    const b = await attempt(plan, "b", a.reuse);
    const c = await attempt(plan, "c", b.reuse);
    if (!suffix)
      fs.renameSync(
        path.join(taskRoot, "batch.json"),
        path.join(taskRoot, "batch"),
      );
    const checked = await inspectEvidenceReferences(root, [
      a.report,
      b.report,
      c.report,
    ]);
    expect(checked.complete).toBe(true);
    const edges = checked.protected.filter(
      (edge) => edge.role === "provider-shared-history",
    );
    expect(edges).toEqual(
      expect.arrayContaining([
        {
          source: path.relative(root, b.report),
          target: a.report,
          role: "provider-shared-history",
        },
        {
          source: path.relative(root, c.report),
          target: b.report,
          role: "provider-shared-history",
        },
        {
          source: path.relative(root, c.report),
          target: a.report,
          role: "provider-shared-history",
        },
      ]),
    );
    fs.unlinkSync(b.report);
    fs.unlinkSync(c.report);
    const retired = await inspectEvidenceReferences(root, [a.report]);
    expect(retired.complete).toBe(true);
    expect(
      retired.protected.filter(
        (edge) => edge.role === "provider-shared-history",
      ),
    ).toEqual([]);
  },
);

it("preserves uncertain evidence when a retained successor has lost an original ancestor report", async () => {
  const plan = makePlan("batch", ["a", "b"]);
  const a = await attempt(plan, "a");
  const b = await attempt(plan, "b", a.reuse);
  fs.unlinkSync(a.report);
  const checked = await inspectEvidenceReferences(root, [b.report]);
  expect(checked.complete).toBe(false);
  expect(checked.issues.join(" ")).toMatch(/missing.*report|report.*missing/i);
});

it("inherits shared history through an approved recovery whose failed parent has no report", async () => {
  const plan = makePlan("batch", ["a", "b"]);
  const a = await attempt(plan, "a", undefined, "b");
  const b = await attempt(plan, "b", a.reuse);
  const prepared = await prepareTeamworkResume({
    planPath: path.join(taskRoot, "batch.json"), taskRoot, cwd: root,
    assignmentId: "b", attemptId: b.reuse.attemptId,
    approvalRef: "approval.md",
  });
  const recovery = validateTeamworkPlan(JSON.parse(fs.readFileSync(prepared.planPath, "utf8")), taskRoot);
  frozenPaths.set(recovery, prepared.planPath);
  const c = await attempt(recovery, "b");
  const checked = await inspectEvidenceReferences(root, [a.report]);
  expect(checked.complete).toBe(true);
  expect(checked.protected).toContainEqual({
    source: path.relative(root, c.report),
    target: a.report,
    role: "provider-shared-history",
  });
});

it("keeps a failed attempt's diagnostic file distinct from a delivered shared report", async () => {
  const plan = makePlan("batch", ["a", "b"]);
  const a = await attempt(plan, "a", undefined, "b");
  const b = await attempt(plan, "b", a.reuse);
  fs.writeFileSync(b.report, JSON.stringify({ diagnostic: "Incomplete output, not a submitted report." }));
  const checked = await inspectEvidenceReferences(root, [a.report]);
  expect(checked.complete).toBe(true);
  expect(checked.protected).toContainEqual({
    source: path.relative(root, b.report),
    target: a.report,
    role: "provider-shared-history",
  });
});

it("does not mistake an unfrozen schema-4 draft for an uninterpretable native plan", async () => {
  const plan = makePlan("batch", ["a", "b"]);
  const a = await attempt(plan, "a");
  const b = await attempt(plan, "b", a.reuse);
  fs.writeFileSync(
    path.join(taskRoot, "draft.json"),
    JSON.stringify({
      schema_version: 4,
      task_id: "task",
      batch_id: "unfrozen",
      assignments: [],
    }),
  );
  const checked = await inspectEvidenceReferences(root, [a.report]);
  expect(checked.complete).toBe(true);
  expect(checked.protected).toContainEqual({
    source: path.relative(root, b.report),
    target: a.report,
    role: "provider-shared-history",
  });
});

it("retains uncertain native history instead of interpreting an altered claim as an unrelated mention", async () => {
  const plan = makePlan("batch", ["a", "b"]);
  const a = await attempt(plan, "a");
  await attempt(plan, "b", a.reuse);
  fs.appendFileSync(a.claim, "\n");
  const checked = await inspectEvidenceReferences(root, [a.report]);
  expect(checked.complete).toBe(false);
  expect(checked.issues.join(" ")).toContain("claim changed");
});

it.each(["direct", "manifest"] as const)(
  "retains frozen project-relative %s context through actual artifact preview and confirmation",
  async (mode) => {
    const producer = makePlan("producer", ["a"]);
    const a = await attempt(producer, "a");
    const relative = path.relative(root, a.report);
    const manifest = path.join(taskRoot, "consumer-context.jsonl");
    fs.writeFileSync(manifest, JSON.stringify({ file: relative, reason: "Read the original result", delivery: "required" }) + "\n");
    makePlan("consumer", ["consumer"], mode === "direct"
      ? { files: [relative] }
      : { manifests: [path.relative(root, manifest)] });
    const preview = await cleanupTeamworkAttemptEvidence(producer, taskRoot, root);
    expect(preview.references.complete).toBe(true);
    expect(preview.protected).toContainEqual(expect.objectContaining({
      path: expect.stringContaining("report.json"),
      reasons: expect.arrayContaining([expect.stringContaining("frozen-teammate-context")]),
    }));
    const confirmed = await cleanupTeamworkAttemptEvidence(
      producer, taskRoot, root, preview.digest, undefined, "fixture: external writers paused",
    );
    expect(confirmed.references.complete).toBe(true);
    expect(fs.existsSync(a.report)).toBe(true);
    expect(confirmed.removed.some(item => item.path.endsWith("report.json"))).toBe(false);
  },
);

it.each([false, true])("keeps only retained context roots after terminal relocation (delivered=%s)", async (delivered) => {
  const producer = makePlan("producer", ["a"]);
  const a = await attempt(producer, "a");
  const consumer = makePlan("consumer", ["consumer"], { files: [path.relative(root, a.report)] });
  const c = delivered ? await attempt(consumer, "consumer") : undefined;
  const oldRoot = taskRoot;
  const taskFile = path.join(taskRoot, "task.json");
  const task = JSON.parse(fs.readFileSync(taskFile, "utf8"));
  fs.writeFileSync(taskFile, JSON.stringify({ ...task, status: "cancelled" }));
  const archived = path.join(root, ".trellis/tasks/cancelled/task");
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.renameSync(taskRoot, archived);
  taskRoot = archived;
  const target = path.join(archived, path.relative(oldRoot, a.report));
  const checked = await inspectEvidenceReferences(root, [target]);
  expect(checked.complete, checked.issues.join("; ")).toBe(true);
  const contexts = checked.protected.filter(edge => edge.role === "frozen-teammate-context");
  if (c)
    expect(contexts).toContainEqual({
      source: path.relative(root, path.join(archived, path.relative(oldRoot, c.report))),
      target, role: "frozen-teammate-context",
    });
  else expect(contexts).toEqual([]);
});

it("preserves ancestors for a published recovery before its first launch, but not after cancellation", async () => {
  const parent = makePlan("batch", ["a", "b"]);
  const a = await attempt(parent, "a", undefined, "b");
  const b = await attempt(parent, "b", a.reuse);
  const prepared = await prepareTeamworkResume({
    planPath: path.join(taskRoot, "batch.json"), taskRoot, cwd: root,
    assignmentId: "b", attemptId: b.reuse.attemptId, approvalRef: "approval.md",
  });
  const checked = await inspectEvidenceReferences(root, [a.report]);
  expect(checked.complete, checked.issues.join("; ")).toBe(true);
  expect(checked.protected).toContainEqual({
    source: path.relative(root, prepared.planPath), target: a.report, role: "provider-shared-history",
  });
  const oldRoot = taskRoot;
  const record = JSON.parse(fs.readFileSync(path.join(taskRoot, "task.json"), "utf8"));
  fs.writeFileSync(path.join(taskRoot, "task.json"), JSON.stringify({ ...record, status: "cancelled" }));
  const archived = path.join(root, ".trellis/tasks/cancelled/task");
  fs.mkdirSync(path.dirname(archived), { recursive: true });
  fs.renameSync(taskRoot, archived);
  taskRoot = archived;
  const retired = await inspectEvidenceReferences(root, [path.join(archived, path.relative(oldRoot, a.report))]);
  expect(retired.complete, retired.issues.join("; ")).toBe(true);
  expect(retired.protected.filter(edge => edge.role === "provider-shared-history")).toEqual([]);
});

it.each(["missing-successor", "changed-ancestor"] as const)(
  "refuses incomplete native launch provenance instead of dropping shared dependencies: %s",
  async (failure) => {
    const plan = makePlan("batch", ["a", "b"]);
    const a = await attempt(plan, "a");
    const b = await attempt(plan, "b", a.reuse);
    if (failure === "missing-successor")
      fs.unlinkSync(path.join(path.dirname(b.report), "launch-intent.json"));
    else fs.appendFileSync(path.join(path.dirname(a.report), "launch-intent.json"), "\n");
    const checked = await inspectEvidenceReferences(root, [a.report]);
    expect(checked.complete).toBe(false);
    expect(checked.issues.join("; ")).toMatch(/launch.intent|intent.*changed|ENOENT/i);
    expect(fs.existsSync(a.report)).toBe(true);
    expect(fs.existsSync(b.report)).toBe(true);
  },
);
