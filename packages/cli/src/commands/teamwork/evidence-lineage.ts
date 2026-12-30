import fs from "node:fs";
import path from "node:path";

import {
  attemptArtifactPath,
  readTeammateLaunchIntent,
  safePath,
  validateTeamworkPlan,
  readTeammateReport,
  type TeamworkPlan,
} from "./artifact.js";
import { canonicalJson } from "./canonical-json.js";
import type { EvidenceScanState } from "./evidence-scan.js";
import { readPlanFile, assertTeamworkReportDelivery } from "./coordinator.js";
import {
  readTeamworkEvents,
  reduceCoordinationState,
  resolveTeamworkBatchSession,
  type TeamworkEvent,
} from "@pennixrv/trellis-core/teamwork";

/** Frozen inputs, pending recovery plans and retained reports own evidence dependencies. */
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
    [2, 3, 4].some((version) => record.schema_version === version) &&
    "task_id" in record &&
    "session_id" in record &&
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
    const source = path.relative(cwd, file);
    if (existing) {
      const { sourceFiles: _files, ...identity } = existing;
      if (canonicalJson(identity) !== canonicalJson(control))
        throw new Error("Ambiguous frozen plan for retained shared history");
      existing.sourceFiles ??= [];
      if (!existing.sourceFiles.includes(source))
        existing.sourceFiles.push(source);
    } else state.plans.push({ ...control, sourceFiles: [source] });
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

export async function protectSharedHistory(
  cwd: string,
  candidates: ReadonlySet<string>,
  state: EvidenceScanState,
  resolveTarget: (absolute: string) => string | undefined,
): Promise<void> {
  const files = new Set(
    state.walk.inventory
      .filter((entry) => entry.kind === "file")
      .map((entry) => path.resolve(cwd, entry.path)),
  );
  const nativePlans = new Map<
    EvidenceScanState["plans"][number],
    TeamworkPlan
  >();
  const histories = new Map<
    EvidenceScanState["plans"][number],
    Promise<TeamworkEvent[]>
  >();
  const history = (
    control: EvidenceScanState["plans"][number],
  ): Promise<TeamworkEvent[]> => {
    let result = histories.get(control);
    if (!result) {
      const plan = nativePlans.get(control);
      if (!plan) throw new Error("Missing verified frozen plan for evidence");
      result = resolveTeamworkBatchSession({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        planHash: plan.planHash,
        cwd,
      }).then((ref) =>
        readTeamworkEvents({
          sessionId: plan.sessionId,
          projectKey: ref.project,
        }),
      );
      histories.set(control, result);
    }
    return result;
  };
  const protect = (source: string, target: string, role: string): void => {
    if (!candidates.has(target) || path.resolve(cwd, source) === target) return;
    const edge = { source, target, role };
    if (
      !state.protected.some(
        (item) => canonicalJson(item) === canonicalJson(edge),
      )
    )
      state.protected.push(edge);
  };
  for (const control of state.plans) {
    const source = control.sourceFiles?.[0];
    if (!source)
      throw new Error(
        "Frozen plan reference snapshot predates native source tracking; start a fresh preview",
      );
    const taskRoot = safePath(cwd, control.taskRoot);
    const plan = validateTeamworkPlan(
      readPlanFile(safePath(cwd, source)),
      taskRoot,
      undefined,
      {
        historical: true,
        allowExpired: true,
      },
    );
    if (
      plan.taskId !== control.taskId ||
      plan.batchId !== control.batchId ||
      plan.planHash !== control.planHash
    )
      throw new Error("Frozen evidence plan changed after reference discovery");
    nativePlans.set(control, plan);
  }
  for (const [control, plan] of nativePlans) {
    const taskRoot = safePath(cwd, control.taskRoot);
    const task = readPlanFile(path.join(taskRoot, "task.json")) as {
      status?: unknown;
    };
    const active = task.status !== "completed" && task.status !== "cancelled";
    const shared =
      plan.schemaVersion === 4 &&
      (plan.resumeOf !== undefined ||
        plan.assignments.some(
          (assignment) => assignment.reuseGroup !== undefined,
        ));
    for (const assignment of plan.assignments) {
      const attempts = path.join(
        taskRoot,
        path.dirname(assignment.briefPath),
        "attempts",
      );
      const reports = [...files].filter(
        (file) =>
          file.startsWith(attempts + path.sep) &&
          path.relative(attempts, file).split(path.sep).length === 2 &&
          path.basename(file) === "report.json",
      );
      for (const label of [
        ...assignment.execution.launch.contextPaths,
        ...assignment.execution.launch.contextManifests,
      ]) {
        const target = resolveTarget(path.resolve(cwd, label));
        if (!target) continue;
        for (const owner of active
          ? [
              ...(control.sourceFiles ?? []),
              ...reports.map((file) => path.relative(cwd, file)),
            ]
          : reports.map((file) => path.relative(cwd, file)))
          protect(owner, target, "frozen-teammate-context");
      }
      if (!shared) continue;
      const events = await history(control);
      const projection = reduceCoordinationState(
        events.filter(
          (event) =>
            event.kind === "coordination" && event.batchId === plan.batchId,
        ),
      );
      for (const file of reports) {
        const attemptId = path.basename(path.dirname(file));
        const attempt = projection.attempts.find(
          (item) =>
            item.batchId === plan.batchId &&
            item.assignmentId === assignment.assignmentId &&
            item.attemptId === attemptId,
        );
        if (!attempt?.teammateId)
          throw new Error(
            `Missing native attempt for retained shared-history report: ${path.relative(cwd, file)}`,
          );
        if (attempt.terminal === true && attempt.state !== "REPORT_SUBMITTED")
          continue;
        const report = readTeammateReport({
          taskRoot,
          briefPath: assignment.briefPath,
          attemptId,
          identity: {
            taskId: plan.taskId,
            batchId: plan.batchId,
            assignmentId: assignment.assignmentId,
            teammateId: attempt.teammateId,
            planHash: plan.planHash,
            phaseId: plan.phaseId,
            taskRouteRevision: plan.taskRouteRevision,
            inputRevision: plan.inputRevision,
          },
          sourceDigest: assignment.sourceDigest,
        });
        assertTeamworkReportDelivery({
          plan,
          taskRoot,
          assignment,
          attemptId,
          teammateId: attempt.teammateId,
          reportSha256: report.artifact.sha256,
          events,
        });
      }
    }
  }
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
  const original = async (
    intent: EvidenceScanState["intents"][number],
    required: boolean,
  ): Promise<
    | {
        plan: EvidenceScanState["plans"][number];
        launch: ReturnType<typeof readTeammateLaunchIntent>;
        report: string;
      }
    | undefined
  > => {
    const plan = planFor(intent);
    if (!plan) {
      if (required || intent.requiresPlan)
        throw new Error(`Missing frozen shared-history plan: ${intent.source}`);
      return undefined;
    }
    const native = nativePlans.get(plan);
    if (
      !required &&
      !intent.requiresPlan &&
      !plan.resumeOf &&
      !native?.assignments.some(
        (assignment) => assignment.reuseGroup !== undefined,
      )
    )
      return undefined;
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
    if (native && native.schemaVersion >= 3) {
      const starts = (await history(plan)).filter(
        (event) =>
          event.kind === "coordination" &&
          event.batchId === plan.batchId &&
          event.attemptId === intent.attemptId &&
          event.action === "process_started",
      );
      const start = starts[0];
      if (
        starts.length !== 1 ||
        start?.kind !== "coordination" ||
        start.payload?.launchIntentSha256 !== intent.sha256 ||
        start.payload.claimSha256 !== intent.claimSha256
      )
        throw new Error(
          `Launch intent has no matching original native digest: ${intent.source}`,
        );
    }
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
  const roots: {
    start: EvidenceScanState["intents"][number];
    source: string;
    required: boolean;
  }[] = [];
  for (const start of state.intents) {
    const first = await original(start, false);
    if (!first || !files.has(first.report)) continue;
    roots.push({
      start,
      source: path.relative(cwd, first.report),
      required: false,
    });
  }
  for (const [control, plan] of nativePlans) {
    if (!plan.resumeOf) continue;
    const task = readPlanFile(
      safePath(cwd, path.join(control.taskRoot, "task.json")),
    ) as { status?: unknown };
    if (task.status === "completed" || task.status === "cancelled") continue;
    const parent = state.intents.filter(
      (intent) =>
        intent.taskRoot === control.taskRoot &&
        intent.taskId === control.taskId &&
        intent.batchId === plan.resumeOf?.batchId &&
        intent.planHash === plan.resumeOf.planHash &&
        intent.assignmentId === plan.resumeOf.assignmentId &&
        intent.attemptId === plan.resumeOf.attemptId,
    );
    if (parent.length !== 1)
      throw new Error(
        `Missing or ambiguous original attempt for pending resume plan: ${control.sourceFiles?.[0]}`,
      );
    roots.push({
      start: parent[0],
      source: control.sourceFiles?.[0] ?? "",
      required: true,
    });
  }
  for (const { start, source, required } of roots) {
    const seen = new Set<string>();
    let current = start;
    for (;;) {
      if (seen.has(current.source))
        throw new Error(`Cyclic shared-history lineage: ${current.source}`);
      seen.add(current.source);
      const control = await original(current, required || current !== start);
      if (!control)
        throw new Error(
          `Missing native shared-history intent: ${current.source}`,
        );
      if (files.has(control.report) && candidates.has(control.report)) {
        protect(source, control.report, "provider-shared-history");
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
        const ancestor = await original(previous[0], true);
        if (!ancestor || !files.has(ancestor.report))
          throw new Error(
            `Missing original shared-history report: ${previous[0].source}`,
          );
      }
      current = previous[0];
    }
  }
}
