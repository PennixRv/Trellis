import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  readCoordinationState,
  readTeamworkEvents,
  appendEvent,
  reduceCoordinationState,
  type CoordinationTeamworkEvent,
  type TeamworkEvent,
} from "@pennixrv/trellis-core/teamwork";
import {
  attemptArtifactPath,
  readTeammateReport,
  safePath,
  validateTeammateDisposition,
  validateTeamworkPlan,
  type TeamworkPlan,
  type TeammateDispositionStatus,
} from "./artifact.js";
import {
  assertTeamworkReceiptDurable,
  assertTerminalReceiptHistory,
  assertTeamworkReportDelivery,
  readPlanFile,
  terminalReceiptFromProjection,
  type TeamworkReceipt,
} from "./coordinator.js";
import { clearForegroundWait, hasForegroundWait } from "./foreground-wait.js";
import { withLock } from "./store/lock.js";
import {
  matchingTaskRelocationHold,
  terminalTaskDirectory,
  withHistoricalTeamworkOwner,
} from "./task-relocation.js";

function originalDisposition(
  taskRoot: string,
  plan: TeamworkPlan,
  assignment: TeamworkPlan["assignments"][number],
  attemptId: string,
  teammateId: string,
  reportSha256: string,
): { decision: TeammateDispositionStatus; sha256: string } | undefined {
  const file = attemptArtifactPath(
    taskRoot,
    assignment.briefPath,
    attemptId,
    "disposition.json",
  );
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile() || stat.size > 128 * 1024)
    throw new Error(
      "Original Teamwork disposition is not a bounded regular file",
    );
  const raw = fs.readFileSync(file);
  const value = JSON.parse(raw.toString("utf8"));
  const disposition = validateTeammateDisposition(
    value,
    {
      taskId: plan.taskId,
      batchId: plan.batchId,
      assignmentId: assignment.assignmentId,
      attemptId,
      teammateId,
    },
    assignment.sourceDigest,
  );
  const review = value.review;
  if (
    review?.plan_hash !== plan.planHash ||
    review?.phase_id !== plan.phaseId ||
    review?.task_route_revision !== plan.taskRouteRevision ||
    review?.input_revision !== plan.inputRevision ||
    review?.report_sha256 !== reportSha256 ||
    !isDeepStrictEqual(review?.acceptance, assignment.acceptance)
  )
    throw new Error(
      "Original disposition does not match the historical report and frozen review",
    );
  return {
    decision: disposition.status,
    sha256: createHash("sha256").update(raw).digest("hex"),
  };
}

/** Caller holds the project worker guard; review always precedes the native layout lock. */
export async function settleHistoricalTeamwork(input: {
  plan: TeamworkPlan;
  planFile: string;
  taskRoot: string;
  cwd: string;
  projectKey: string;
  execute?: boolean;
  reason?: string;
  retainReports?: string;
  removeReservation: () => void;
}): Promise<TeamworkReceipt | Record<string, unknown>> {
  const { plan, cwd, projectKey } = input;
  const taskRoot = fs.realpathSync(input.taskRoot);
  const planFile = safePath(
    taskRoot,
    path.relative(taskRoot, path.resolve(input.planFile)),
  );
  const reason = input.reason?.trim();
  const ref = {
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    projectKey,
    cwd,
  };
  const settle = (): Promise<TeamworkReceipt | Record<string, unknown>> =>
    withHistoricalTeamworkOwner(
      taskRoot,
      plan,
      async (ownerGeneration, terminalTask, session) => {
        if (
          validateTeamworkPlan(readPlanFile(planFile), taskRoot, undefined, {
            allowExpired: true,
            historical: true,
          }).planHash !== plan.planHash
        )
          throw new Error("Historical frozen plan changed");
        const events = (
          await readTeamworkEvents({
            sessionId: plan.sessionId,
            projectKey,
            cwd,
          })
        ).filter(
          (event): event is CoordinationTeamworkEvent =>
            event.kind === "coordination" && event.batchId === plan.batchId,
        );
        const settled = events.find(
          (event) => event.action === "historical_settled",
        );
        const originalEvents = settled
          ? events.filter((event) => event.seq < settled.seq)
          : events;
        const baseSeq = originalEvents.at(-1)?.seq;
        const projection = await readCoordinationState({
          ...ref,
          throughSeq: baseSeq,
        });
        assertTerminalReceiptHistory(plan, events);
        const state = projection.batches[0]?.state;
        const cleanupOnly =
          !!terminalTask &&
          !settled &&
          (state === "ALL_ACCEPTED" || state === "SETTLED_WITH_FAILURE");
        if (!baseSeq || (state !== "AWAITING_REVIEW" && !cleanupOnly))
          throw new Error(
            "Historical settlement requires a collected batch awaiting review",
          );
        const receipt = terminalReceiptFromProjection(
          plan,
          projection,
          !cleanupOnly,
        );
        if (
          !matchingTaskRelocationHold(taskRoot, plan) &&
          !settled &&
          !terminalTask
        )
          throw new Error(
            "Historical batch has no matching task relocation hold",
          );

        const attempts = projection.attempts.map((attempt) => {
          const facts = originalEvents.filter(
            (event) =>
              event.entity === "attempt" &&
              event.attemptId === attempt.attemptId &&
              event.teammateId === attempt.teammateId &&
              (event.assignmentId === attempt.assignmentId ||
                event.assignmentId === undefined),
          );
          const terminal = facts.find(
            (event) =>
              event.terminal === true &&
              (event.action === "terminal_observed" ||
                (event.action === "state_transition" &&
                  event.state === "FAILED")),
          );
          if (!terminal)
            throw new Error(
              `Historical attempt '${attempt.attemptId}' lacks durable termination evidence`,
            );
          const births = facts.filter(
            (event) => event.action === "process_started",
          );
          const exits = facts.filter(
            (event) => event.action === "process_exited",
          );
          const birth = births[0];
          const exit = exits[0];
          // Legacy cancellation could record a final failure before the exit callback.
          // This ordering cannot establish report delivery or authorize recovery.
          const lateFailureExit =
            terminalTask &&
            plan.schemaVersion === 2 &&
            plan.ownerGeneration === undefined &&
            terminal.state === "FAILED" &&
            attempt.state === "FINAL_FAILED" &&
            birth?.planHash === plan.planHash &&
            exit?.planHash === plan.planHash &&
            birth.seq < terminal.seq &&
            facts.some(
              (event) =>
                event.action === "state_transition" &&
                event.state === "FINAL_FAILED" &&
                event.seq > terminal.seq &&
                event.seq < exit.seq,
            );
          if (
            births.length !== exits.length ||
            births.length > 1 ||
            (birth &&
              (!exit ||
                !Number.isSafeInteger(birth.payload?.pid) ||
                exit.payload?.pid !== birth.payload?.pid ||
                exit.payload?.processScope !== birth.payload?.processScope ||
                exit.payload?.processScopeBoot !==
                  birth.payload?.processScopeBoot ||
                exit.seq <= birth.seq ||
                (exit.seq >= terminal.seq && !lateFailureExit))) ||
            (!birth &&
              attempt.state === "REPORT_SUBMITTED" &&
              plan.schemaVersion === 2)
          )
            throw new Error(
              `Historical attempt '${attempt.attemptId}' lacks verified legacy process-exit evidence or has conflicting process facts`,
            );
          return { ...attempt, terminalSeq: terminal.seq, exitSeq: exit?.seq };
        });
        const reports = projection.assignments.flatMap((work) => {
          const attempt = attempts.find(
            (item) =>
              item.assignmentId === work.assignmentId &&
              item.attemptId === work.attemptId &&
              item.teammateId === work.teammateId &&
              item.state === "REPORT_SUBMITTED",
          );
          if (!attempt) {
            if (work.state === "AWAITING_REVIEW" || work.state === "ACCEPTED")
              throw new Error(
                "Historical assignment does not match its original submitted attempt",
              );
            return [];
          }
          const assignment = plan.assignments.find(
            (item) => item.assignmentId === work.assignmentId,
          );
          if (!assignment || !attempt.teammateId)
            throw new Error(
              "Historical submitted attempt lacks its frozen assignment identity",
            );
          const delivery = originalEvents.find(
            (event) =>
              event.entity === "attempt" &&
              event.action === "state_transition" &&
              event.state === "REPORT_SUBMITTED" &&
              event.terminal === true &&
              event.seq > attempt.terminalSeq &&
              event.assignmentId === assignment.assignmentId &&
              event.attemptId === attempt.attemptId &&
              event.teammateId === attempt.teammateId,
          );
          if (!delivery)
            throw new Error(
              `Historical attempt '${attempt.attemptId}' lacks matching durable report delivery evidence`,
            );
          const submittedDigest = delivery.payload?.reportSha256;
          if (submittedDigest === undefined) {
            if (
              plan.schemaVersion !== 2 ||
              plan.ownerGeneration !== undefined ||
              !attempt.exitSeq
            )
              throw new Error(
                "Historical report lacks a delivery digest or verified legacy process-exit evidence",
              );
          } else if (
            typeof submittedDigest !== "string" ||
            !/^[a-f0-9]{64}$/.test(submittedDigest)
          ) {
            throw new Error("Historical report has an invalid delivery digest");
          }
          if (plan.schemaVersion >= 3)
            assertTeamworkReportDelivery({
              plan,
              taskRoot,
              assignment,
              attemptId: attempt.attemptId,
              teammateId: attempt.teammateId,
              events: originalEvents,
              reportSha256: submittedDigest as string,
            });
          const report = readTeammateReport({
            taskRoot,
            briefPath: assignment.briefPath,
            attemptId: attempt.attemptId,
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
            reportSha256: submittedDigest,
          });
          const reportSha256 = report.artifact.sha256;
          if (
            assignment.execution.launch.reportVersion === 2 &&
            report.schemaVersion !== 2
          )
            throw new Error(
              "Historical report does not match the frozen result contract",
            );
          const disposition = originalDisposition(
            taskRoot,
            plan,
            assignment,
            attempt.attemptId,
            attempt.teammateId,
            reportSha256,
          );
          if (
            work.state !== "AWAITING_REVIEW" &&
            disposition?.decision !==
              (work.state === "ACCEPTED" ? "accepted" : "final_failed")
          )
            throw new Error(
              "Historical report's original disposition conflicts with the projection",
            );
          return [
            {
              assignmentId: work.assignmentId,
              attemptId: attempt.attemptId,
              teammateId: attempt.teammateId,
              reportPath: path.relative(taskRoot, report.artifact.path),
              reportSha256,
              reportDigestSource:
                submittedDigest === undefined ? "legacy_preview" : "delivery",
              state: work.state,
              ...(disposition ? { disposition } : {}),
            },
          ];
        });
        if (
          reports.length !==
          attempts.filter((attempt) => attempt.state === "REPORT_SUBMITTED")
            .length
        )
          throw new Error(
            "Historical batch contains an unmatched submitted report",
          );
        const release = async (): Promise<TeamworkReceipt> => {
          await assertTeamworkReceiptDurable(plan, receipt, cwd);
          clearForegroundWait(cwd, plan);
          if (hasForegroundWait(cwd, plan))
            throw new Error(
              "Original foreground wait cannot be verified and cleared; preserve the relocation hold",
            );
          input.removeReservation();
          const hold = matchingTaskRelocationHold(taskRoot, plan);
          if (hold) fs.unlinkSync(hold);
          return receipt;
        };
        if (cleanupOnly) {
          if (
            input.execute &&
            reason &&
            reason.length <= 4096 &&
            input.retainReports === undefined
          )
            return release();
          if (input.execute)
            throw new Error(
              "Terminal reservation cleanup requires --reason without a new review",
            );
          await assertTeamworkReceiptDurable(plan, receipt, cwd);
          return {
            ...receipt,
            historical: true,
            disposition: "reservation_only",
          };
        }
        const snapshot = {
          taskRoot,
          taskId: plan.taskId,
          batchId: plan.batchId,
          planHash: plan.planHash,
          planPath: path.relative(taskRoot, planFile),
          originalGeneration: plan.ownerGeneration ?? 0,
          ...(terminalTask ? { terminalTask } : { ownerGeneration }),
          phaseId: plan.phaseId,
          taskRouteRevision: plan.taskRouteRevision,
          inputRevision: plan.inputRevision,
          baseSeq,
          attempts: attempts.map(
            ({
              attemptId,
              assignmentId,
              teammateId,
              state,
              terminalSeq,
              exitSeq,
            }) => ({
              attemptId,
              assignmentId,
              teammateId,
              state,
              terminalSeq,
              ...(terminalTask && exitSeq ? { exitSeq } : {}),
            }),
          ),
          reports,
        };
        const previewSha256 = createHash("sha256")
          .update(JSON.stringify(snapshot))
          .digest("hex");
        const pending = reports
          .filter((report) => report.state === "AWAITING_REVIEW")
          .map(
            ({
              assignmentId,
              attemptId,
              teammateId,
              reportSha256,
              disposition,
            }) => ({
              assignmentId,
              attemptId,
              teammateId,
              reportSha256,
              decision: disposition?.decision ?? "not_adopted",
            }),
          );
        const needsDecision = pending.some(
          (report) => report.decision === "not_adopted",
        );
        const payload = {
          snapshot,
          previewSha256,
          baseSeq,
          pending,
          receipt,
        };
        if (settled && !isDeepStrictEqual(settled.payload, payload))
          throw new Error(
            "Historical receipt no longer matches the original evidence",
          );
        if (!input.execute)
          return {
            status: settled ? "HISTORICAL_SETTLED" : "AWAITING_REVIEW",
            historical: true,
            ...snapshot,
            previewSha256,
            disposition: settled
              ? "recorded"
              : needsDecision
                ? "explicit_retention_required"
                : "existing_dispositions",
          };
        if (!reason || reason.length > 4096)
          throw new Error(
            "Historical settlement requires a nonempty --reason of at most 4096 characters",
          );
        if (input.retainReports === undefined)
          throw new Error(
            "Historical settlement requires explicit --retain-historical-reports <previewSha256>",
          );
        if (input.retainReports !== previewSha256)
          throw new Error(
            "Historical preview changed; run read-only reconcile again",
          );
        if (settled && settled.reason !== reason)
          throw new Error(
            "Historical settlement already recorded a different reason; retry the original decision",
          );
        const decision = {
          kind: "coordination" as const,
          batchId: plan.batchId,
          by: session ?? "main",
          entity: "batch" as const,
          action: "historical_settled" as const,
          planHash: plan.planHash,
          receiptId: `${plan.batchId}:HISTORICAL_SETTLED`,
          idempotencyKey: `${plan.batchId}:historical_settled`,
          reason,
          payload,
        };
        await appendEvent(
          plan.sessionId,
          (current: readonly TeamworkEvent[]) => {
            const history = current.filter(
              (event): event is CoordinationTeamworkEvent =>
                event.kind === "coordination" && event.batchId === plan.batchId,
            );
            assertTerminalReceiptHistory(plan, history);
            const original = history.find(
              (event) => event.action === "historical_settled",
            );
            if (!original) {
              if (history.at(-1)?.seq !== baseSeq)
                throw new Error(
                  "Historical preview changed before settlement append",
                );
              const prior = reduceCoordinationState(history);
              const next = reduceCoordinationState([
                ...history,
                {
                  ...decision,
                  seq: (current.at(-1)?.seq ?? 0) + 1,
                  ts: new Date().toISOString(),
                },
              ]);
              if (next.invalidHistory.length > prior.invalidHistory.length)
                throw new Error(
                  "Historical settlement no longer matches its original event prefix",
                );
            }
            return decision;
          },
          projectKey,
        );
        return release();
      },
    );
  // Terminal tasks have no live reviewer. Do not recreate a moved task to take a review lock.
  return terminalTaskDirectory(taskRoot)
    ? settle()
    : withLock(
        path.join(taskRoot, "teammates", `${plan.batchId}.review.lock`),
        settle,
      );
}
