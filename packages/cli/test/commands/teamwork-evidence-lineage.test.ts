import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import {
  attemptArtifactPath,
  computeTeamworkPlanHash,
  validateTeamworkPlan,
  writeTeammateClaim,
  writeTeammateLaunchIntent,
  type TeamworkPlan,
  type TeammateReuseReference,
} from "../../src/commands/teamwork/artifact.js";
import { constructTeamworkPlan } from "../../src/commands/teamwork/plan.js";
import { CLI_TEAMMATE_HOST } from "../../src/commands/teamwork/runtime.js";
import { inspectEvidenceReferences } from "../../src/commands/teamwork/evidence-references.js";
import { installTeammateAssets } from "../helpers/teammate-assets.js";

let root: string;
let taskRoot: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-evidence-lineage-"));
  taskRoot = path.join(root, ".trellis/tasks/in_progress/task");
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
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function makePlan(
  batch: string,
  ids: string[],
  resumeOf?: TeamworkPlan["resumeOf"],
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
      ...(resumeOf ? { requested_capacity: 1 } : {}),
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
      })),
    },
  });
  if (resumeOf) {
    raw.resume_of = {
      batch_id: resumeOf.batchId,
      plan_hash: resumeOf.planHash,
      assignment_id: resumeOf.assignmentId,
      attempt_id: resumeOf.attemptId,
      codex_session_id: resumeOf.codexSessionId,
      approval_ref: resumeOf.approvalRef,
    };
    raw.plan_hash = computeTeamworkPlanHash(raw);
    fs.writeFileSync(output, JSON.stringify(raw));
  }
  return validateTeamworkPlan(raw, taskRoot);
}

function attempt(
  plan: TeamworkPlan,
  id: string,
  reuse?: TeammateReuseReference,
) {
  const assignment = plan.assignments.find((item) => item.assignmentId === id);
  if (!assignment) throw new Error("missing fixture assignment");
  const identity = {
    taskId: plan.taskId,
    batchId: plan.batchId,
    assignmentId: id,
    attemptId: `${plan.batchId}-${id}`,
    teammateId: `worker-${plan.batchId}-${id}`,
  };
  const input = {
    taskRoot,
    briefPath: assignment.briefPath,
    identity,
    planHash: plan.planHash,
    sourceDigest: assignment.sourceDigest,
    briefDigest: assignment.briefDigest,
    slot: 0,
  };
  const claim = writeTeammateClaim(input);
  writeTeammateLaunchIntent({
    ...input,
    claim,
    invocation: { command: "codex", args: ["app-server"] },
    providerThreadId: "shared-thread",
    ...(reuse ? { providerReuse: reuse } : {}),
  });
  const report = attemptArtifactPath(
    taskRoot,
    assignment.briefPath,
    identity.attemptId,
    "report.json",
  );
  fs.writeFileSync(report, "{}");
  return {
    report,
    claim: path.join(path.dirname(report), "claim.json"),
    reuse: {
      assignmentId: id,
      attemptId: identity.attemptId,
      teammateId: identity.teammateId,
      threadId: "shared-thread",
      turnId: `turn-${identity.attemptId}`,
    },
  };
}

it.each([".json", ""])(
  "protects every shared ancestor from its retained report with a %j plan suffix, not its permanent launch intent",
  async (suffix) => {
    const plan = makePlan("batch", ["a", "b", "c"]);
    if (!suffix)
      fs.renameSync(
        path.join(taskRoot, "batch.json"),
        path.join(taskRoot, "batch"),
      );
    const a = attempt(plan, "a");
    const b = attempt(plan, "b", a.reuse);
    const c = attempt(plan, "c", b.reuse);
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
  const a = attempt(plan, "a");
  const b = attempt(plan, "b", a.reuse);
  fs.unlinkSync(a.report);
  const checked = await inspectEvidenceReferences(root, [b.report]);
  expect(checked.complete).toBe(false);
  expect(checked.issues.join(" ")).toContain(
    "Missing original shared-history report",
  );
});

it("inherits shared history through an approved recovery whose failed parent has no report", async () => {
  const plan = makePlan("batch", ["a", "b"]);
  const a = attempt(plan, "a");
  const b = attempt(plan, "b", a.reuse);
  fs.unlinkSync(b.report);
  const recovery = makePlan("recovery", ["b"], {
    batchId: plan.batchId,
    planHash: plan.planHash,
    assignmentId: "b",
    attemptId: b.reuse.attemptId,
    codexSessionId: "shared-thread",
    approvalRef: "approval.md",
  });
  const c = attempt(recovery, "b");
  const checked = await inspectEvidenceReferences(root, [a.report]);
  expect(checked.complete).toBe(true);
  expect(checked.protected).toContainEqual({
    source: path.relative(root, c.report),
    target: a.report,
    role: "provider-shared-history",
  });
});

it("does not mistake an unfrozen schema-4 draft for an uninterpretable native plan", async () => {
  const plan = makePlan("batch", ["a", "b"]);
  const a = attempt(plan, "a");
  const b = attempt(plan, "b", a.reuse);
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
  const a = attempt(plan, "a");
  attempt(plan, "b", a.reuse);
  fs.appendFileSync(a.claim, "\n");
  const checked = await inspectEvidenceReferences(root, [a.report]);
  expect(checked.complete).toBe(false);
  expect(checked.issues.join(" ")).toContain("claim changed");
});
