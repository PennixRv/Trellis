import fs from "node:fs";
import path from "node:path";

import {
  attemptArtifactPath,
  readTeammateLaunchIntent,
  safePath,
  validateTeamworkPlan,
} from "./artifact.js";
import { canonicalJson } from "./canonical-json.js";
import type { EvidenceScanState } from "./evidence-scan.js";

/** Retained reports, not permanent launch records, own shared-history dependencies. */
export function collectEvidenceLineage(
  cwd: string,
  file: string,
  value: unknown,
  sha256: string,
  state: EvidenceScanState,
): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const record = value as Record<string, unknown>;
  const isPlan =
    record.schema_version === 4 &&
    "assignments" in record &&
    "plan_hash" in record;
  const isIntent =
    record.schema_version === 1 && record.status === "dispatch_intent";
  if (!isPlan && !isIntent) return;
  const tasks = path.resolve(cwd, ".trellis/tasks");
  let taskRoot = path.dirname(file);
  while (taskRoot.startsWith(tasks + path.sep)) {
    if (fs.existsSync(safePath(taskRoot, "task.json"))) break;
    taskRoot = path.dirname(taskRoot);
  }
  if (!taskRoot.startsWith(tasks + path.sep)) return;
  const relativeRoot = path.relative(cwd, taskRoot);
  if (isPlan) {
    const plan = validateTeamworkPlan(value, taskRoot, undefined, {
      historical: true,
      allowExpired: true,
    });
    const control: EvidenceScanState["plans"][number] = {
      taskRoot: relativeRoot,
      taskId: plan.taskId,
      batchId: plan.batchId,
      planHash: plan.planHash,
      assignments: plan.assignments.map((assignment) => ({
        assignmentId: assignment.assignmentId,
        briefPath: assignment.briefPath,
        sourceDigest: assignment.sourceDigest,
        briefDigest: assignment.briefDigest,
      })),
      ...(plan.resumeOf
        ? {
            resumeOf: {
              batchId: plan.resumeOf.batchId,
              planHash: plan.resumeOf.planHash,
              assignmentId: plan.resumeOf.assignmentId,
              attemptId: plan.resumeOf.attemptId,
            },
          }
        : {}),
    };
    const existing = state.plans.find(
      (item) =>
        item.taskRoot === relativeRoot &&
        item.batchId === plan.batchId &&
        item.planHash === plan.planHash,
    );
    if (existing && canonicalJson(existing) !== canonicalJson(control))
      throw new Error("Ambiguous frozen plan for retained shared history");
    if (!existing) state.plans.push(control);
    return;
  }
  const keys = [
    "task_id",
    "batch_id",
    "plan_hash",
    "assignment_id",
    "attempt_id",
    "teammate_id",
    "claim_sha256",
  ] as const;
  if (
    keys.some((key) => typeof record[key] !== "string" || !record[key]) ||
    typeof record.claim_bytes !== "number" ||
    !Number.isSafeInteger(record.claim_bytes) ||
    record.claim_bytes <= 0
  )
    throw new Error("Cannot identify the original launch intent for evidence");
  const source = path.relative(cwd, file);
  if (!state.intents.some((item) => item.source === source))
    state.intents.push({
      source,
      taskRoot: relativeRoot,
      taskId: record.task_id as string,
      batchId: record.batch_id as string,
      planHash: record.plan_hash as string,
      assignmentId: record.assignment_id as string,
      attemptId: record.attempt_id as string,
      teammateId: record.teammate_id as string,
      sha256,
      claimSha256: record.claim_sha256 as string,
      claimBytes: record.claim_bytes,
      requiresPlan:
        record.provider_thread_reuse !== undefined ||
        record.provider_guard_token !== undefined,
    });
}

export function protectSharedHistory(
  cwd: string,
  candidates: ReadonlySet<string>,
  state: EvidenceScanState,
): void {
  const files = new Set(
    state.walk.inventory
      .filter((entry) => entry.kind === "file")
      .map((entry) => path.resolve(cwd, entry.path)),
  );
  const planFor = (
    intent: EvidenceScanState["intents"][number],
  ): EvidenceScanState["plans"][number] | undefined =>
    state.plans.find(
      (plan) =>
        plan.taskRoot === intent.taskRoot &&
        plan.taskId === intent.taskId &&
        plan.batchId === intent.batchId &&
        plan.planHash === intent.planHash,
    );
  const original = (
    intent: EvidenceScanState["intents"][number],
    required: boolean,
  ):
    | {
        plan: EvidenceScanState["plans"][number];
        launch: ReturnType<typeof readTeammateLaunchIntent>;
        report: string;
      }
    | undefined => {
    const plan = planFor(intent);
    if (!plan) {
      if (required || intent.requiresPlan)
        throw new Error(`Missing frozen shared-history plan: ${intent.source}`);
      return undefined;
    }
    const assignment = plan.assignments.find(
      (item) => item.assignmentId === intent.assignmentId,
    );
    if (!assignment)
      throw new Error(`Unknown shared-history assignment: ${intent.source}`);
    const taskRoot = safePath(cwd, plan.taskRoot);
    const file = attemptArtifactPath(
      taskRoot,
      assignment.briefPath,
      intent.attemptId,
      "launch-intent.json",
    );
    // A copied intent is a document, not a second native dispatch.
    if (file !== path.resolve(cwd, intent.source)) return undefined;
    const launch = readTeammateLaunchIntent({
      taskRoot,
      briefPath: assignment.briefPath,
      identity: intent,
      planHash: plan.planHash,
      sourceDigest: assignment.sourceDigest,
      briefDigest: assignment.briefDigest,
      claim: { sha256: intent.claimSha256, bytes: intent.claimBytes },
      sha256: intent.sha256,
    });
    return {
      plan,
      launch,
      report: attemptArtifactPath(
        taskRoot,
        assignment.briefPath,
        intent.attemptId,
        "report.json",
      ),
    };
  };
  for (const start of state.intents) {
    const first = original(start, false);
    if (!first || !files.has(first.report)) continue;
    const seen = new Set<string>();
    let current = start;
    for (;;) {
      if (seen.has(current.source))
        throw new Error(`Cyclic shared-history lineage: ${current.source}`);
      seen.add(current.source);
      const control = original(current, true);
      if (!control)
        throw new Error(
          `Missing native shared-history intent: ${current.source}`,
        );
      if (
        current !== start &&
        files.has(control.report) &&
        candidates.has(control.report)
      ) {
        const edge = {
          source: path.relative(cwd, first.report),
          target: control.report,
          role: "provider-shared-history",
        };
        if (
          !state.protected.some(
            (item) => canonicalJson(item) === canonicalJson(edge),
          )
        )
          state.protected.push(edge);
      }
      const reuse = control.launch.providerReuse;
      const resume = control.plan.resumeOf;
      if (!reuse && !resume) break;
      const previous = state.intents.filter(
        (item) =>
          item.taskRoot === current.taskRoot &&
          item.taskId === current.taskId &&
          item.batchId === (reuse ? current.batchId : resume?.batchId) &&
          item.planHash === (reuse ? current.planHash : resume?.planHash) &&
          item.assignmentId === (reuse?.assignmentId ?? resume?.assignmentId) &&
          item.attemptId === (reuse?.attemptId ?? resume?.attemptId) &&
          (!reuse || item.teammateId === reuse.teammateId),
      );
      if (previous.length !== 1)
        throw new Error(
          `Missing or ambiguous shared-history predecessor: ${current.source}`,
        );
      if (reuse) {
        const ancestor = original(previous[0], true);
        if (!ancestor || !files.has(ancestor.report))
          throw new Error(
            `Missing original shared-history report: ${previous[0].source}`,
          );
      }
      current = previous[0];
    }
  }
}
