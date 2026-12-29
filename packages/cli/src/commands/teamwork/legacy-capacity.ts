import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import {
  isCoordinationEvent,
  projectKey,
  readTeamworkEvents,
  recordCoordinationEvent,
  reduceCoordinationState,
} from "@pennixrv/trellis-core/teamwork";
import {
  attemptArtifactPath,
  batchDeadline,
  readTeammateReport,
  safePath,
  validateTeammateClaim,
  validateTeamworkPlan,
  type TeamworkPlan,
} from "./artifact.js";
import {
  batchOwnerState,
  findBatchReservation,
  type BatchReservation,
} from "./batch-reservation.js";
import { assertObservedBatchPrefix, readPlanFile } from "./coordinator.js";
import { hasForegroundWait } from "./foreground-wait.js";
import { scanLiveWorkers } from "./guard.js";
import {
  matchingTaskRelocationHold,
  withHistoricalTeamworkOwner,
} from "./task-relocation.js";

function requireEvidence(ok: unknown, detail: string): asserts ok {
  if (!ok) throw new Error(`Cannot retire legacy capacity: ${detail}`);
}

// The original local runtime spawned a child, not a remote or resumable job.
// Require a single recorded boot spanning dispatch and recovery, not just an old timestamp.
function previousBoot(start: number, end: number): object {
  requireEvidence(
    process.platform === "linux",
    "local Linux boot history required",
  );
  const current = fs
    .readFileSync("/proc/sys/kernel/random/boot_id", "utf8")
    .trim()
    .replaceAll("-", "");
  const boots = JSON.parse(
    childProcess.execFileSync(
      "/usr/bin/journalctl",
      ["--list-boots", "--no-pager", "-o", "json"],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    ),
  ) as {
    index: number;
    boot_id: string;
    first_entry: number;
    last_entry: number;
  }[];
  const matches = boots.filter(
    (b) => b.first_entry <= start * 1000 && b.last_entry >= end * 1000,
  );
  const boot = matches[0];
  requireEvidence(
    matches.length === 1 &&
      boot &&
      boot.index < 0 &&
      /^[a-f0-9]{32}$/.test(boot.boot_id) &&
      boot.boot_id !== current &&
      boots.some(
        (b) =>
          b.index === 0 &&
          b.boot_id === current &&
          b.first_entry > boot.last_entry,
      ),
    "no unique ended local boot covers the original run",
  );
  return {
    boot: boot.boot_id,
    current,
    first: boot.first_entry,
    last: boot.last_entry,
  };
}

function reservationIdentity(record: {
  file: string;
  value: BatchReservation;
}): object {
  const stat = fs.lstatSync(record.file);
  requireEvidence(
    stat.isFile() &&
      stat.nlink === 1 &&
      stat.uid === process.getuid?.() &&
      stat.birthtimeMs > 0 &&
      stat.mtimeMs === stat.birthtimeMs &&
      record.value.ownerIdentity === undefined &&
      record.value.remaining === undefined &&
      record.value.capacity === 1 &&
      batchOwnerState(record.value) === "exited",
    "expected one unchanged legacy reservation with an absent coordinator",
  );
  return {
    ...record.value,
    dev: stat.dev,
    ino: stat.ino,
    birth: stat.birthtimeMs,
  };
}

/** Called under the project worker guard. The original result is never reconciled as an exit. */
export async function retireLegacyCapacity(input: {
  plan: TeamworkPlan;
  taskRoot: string;
  planPath: string;
  cwd: string;
  projectKey: string;
  bucket: string;
  record: ReturnType<typeof findBatchReservation>;
  digest?: string;
  reason?: string;
}): Promise<object> {
  const { plan, taskRoot, cwd, bucket, record, digest, reason } = input;
  const { batchId, sessionId, planHash, taskId } = plan;
  const ref = { batchId, sessionId, cwd, projectKey: input.projectKey };
  return withHistoricalTeamworkOwner(
    taskRoot,
    plan,
    async (_generation, terminal, session) => {
      requireEvidence(
        terminal &&
          session &&
          cwd === process.cwd() &&
          projectKey(cwd) === input.projectKey &&
          plan.schemaVersion === 2 &&
          plan.ownerGeneration === undefined &&
          !plan.taskLocation &&
          !plan.retryOf &&
          !plan.resumeOf &&
          plan.requestedCapacity === 1 &&
          batchDeadline(plan) < Date.now(),
        "expected the original project, terminal task and expired legacy plan",
      );
      const planPath = path.relative(taskRoot, path.resolve(input.planPath));
      const current = validateTeamworkPlan(
        readPlanFile(safePath(taskRoot, planPath)),
        taskRoot,
        undefined,
        { allowExpired: true, historical: true },
      );
      requireEvidence(
        isDeepStrictEqual(current, plan) &&
          !matchingTaskRelocationHold(taskRoot, plan) &&
          !hasForegroundWait(cwd, plan),
        "plan changed or a live task dependency remains",
      );
      const events = await readTeamworkEvents(ref);
      const last = events.at(-1);
      const prior =
        last?.kind === "coordination" &&
        last.action === "historical_capacity_retired"
          ? last
          : undefined;
      const original = prior ? events.slice(0, -1) : events;
      const created = original[0];
      const facts = original.filter(isCoordinationEvent);
      const projection = reduceCoordinationState(original);
      const [batch] = projection.batches;
      const [attempt] = projection.attempts;
      const [lease] = projection.leases;
      const receipt = facts.at(-1);
      const dispatch = facts.find((e) => e.action === "command_issued");
      const recovery = facts.find(
        (e) => e.action === "reconciliation_required",
      );
      const assignment = plan.assignments[0];
      requireEvidence(
        created?.kind === "create" &&
          created.cwd === cwd &&
          created.scope === "project" &&
          created.meta?.trellis &&
          isDeepStrictEqual(created.meta.trellis, { createMode: "batch" }) &&
          created.task ===
            `.trellis/tasks/in_progress/${path.basename(taskRoot)}` &&
          facts.length === original.length - 1 &&
          facts.every(
            (e) =>
              e.batchId === batchId &&
              e.by === "main" &&
              (!e.planHash || e.planHash === planHash) &&
              !e.providerSessionId &&
              !e.terminal &&
              [
                "state_transition",
                "claim_created",
                "command_issued",
                "lease_acquired",
                "reconciliation_required",
                "receipt_recorded",
              ].includes(e.action),
          ) &&
          !projection.invalidHistory.length &&
          batch?.state === "RECONCILIATION_REQUIRED" &&
          batch.planHash === planHash &&
          batch.effectiveCapacity === 1 &&
          projection.unresolvedBatchIds.length === 1 &&
          projection.attempts.length === 1 &&
          projection.teammates.length === 1 &&
          projection.teammates[0]?.state === "RUNNING" &&
          projection.leases.length === 1 &&
          lease?.protected &&
          attempt?.state === "RUNNING" &&
          attempt.assignmentId === assignment?.assignmentId &&
          assignment.provider === "codex" &&
          attempt.teammateId &&
          dispatch?.attemptId === attempt.attemptId &&
          dispatch.teammateId === attempt.teammateId &&
          projection.commands.length === 1 &&
          facts.filter((e) => e.action === "command_issued").length === 1 &&
          lease.leaseId === `${batchId}:${attempt.attemptId}` &&
          lease.lastSeq < dispatch.seq &&
          dispatch.commandId === `${batchId}:dispatch:${attempt.attemptId}` &&
          dispatch.seq < attempt.lastSeq &&
          attempt.lastSeq < batch.lastSeq &&
          recovery?.seq === batch.lastSeq + 1 &&
          facts.find((e) => e.seq === batch.lastSeq)?.payload
            ?.recoveredAfterRestart === true &&
          receipt?.action === "receipt_recorded" &&
          receipt.seq === recovery.seq + 1 &&
          receipt.payload?.schemaVersion === 1 &&
          facts.filter((e) => e.action === "reconciliation_required").length ===
            1 &&
          facts.filter((e) => e.action === "lease_acquired").length === 1 &&
          receipt.receiptId === `${batchId}:RECONCILIATION_REQUIRED` &&
          receipt.payload?.status === "RECONCILIATION_REQUIRED" &&
          receipt.payload.batchId === batchId &&
          receipt.payload.capacity === 1 &&
          isDeepStrictEqual(
            receipt.payload.assignments,
            plan.assignments.map((a) => ({
              assignmentId: a.assignmentId,
              status: "UNKNOWN",
            })),
          ) &&
          projection.receipts.length === 1 &&
          projection.assignments.length === plan.assignments.length &&
          plan.assignments.every((a, i) =>
            projection.assignments.some(
              (w) =>
                w.assignmentId === a.assignmentId &&
                (i === 0
                  ? w.state === "EXECUTING" &&
                    w.attemptId === attempt.attemptId &&
                    w.slot === 0
                  : w.state === "QUEUED" && !w.attemptId),
            ),
          ),
        "the original local dispatch, queue, lease or recovery receipt is not unique",
      );
      assertObservedBatchPrefix(plan, taskRoot, projection, original);
      const identity = {
        taskId,
        batchId,
        assignmentId: assignment.assignmentId,
        attemptId: attempt.attemptId,
        teammateId: attempt.teammateId,
      };
      const claimPath = attemptArtifactPath(
        taskRoot,
        assignment.briefPath,
        attempt.attemptId,
        "claim.json",
      );
      const claim = validateTeammateClaim(
        JSON.parse(fs.readFileSync(claimPath, "utf8")),
        identity,
        planHash,
        assignment.sourceDigest,
        assignment.briefDigest,
      );
      requireEvidence(
        claim.slot === 0 &&
          claim.execution?.provider === "codex" &&
          !fs.lstatSync(
            path.join(path.dirname(claimPath), "disposition.json"),
            { throwIfNoEntry: false },
          ),
        "claim or disposition conflicts with the original dispatch",
      );
      const report = readTeammateReport({
        taskRoot,
        briefPath: assignment.briefPath,
        attemptId: attempt.attemptId,
        identity: {
          ...identity,
          planHash,
          phaseId: plan.phaseId,
          taskRouteRevision: plan.taskRouteRevision,
          inputRevision: plan.inputRevision,
        },
        sourceDigest: assignment.sourceDigest,
      });
      const start = Date.parse(created.ts);
      const end = Date.parse(receipt.ts);
      requireEvidence(
        original.every(
          (e, index) =>
            Date.parse(e.ts) >= Date.parse(original[Math.max(0, index - 1)].ts),
        ) &&
          end <= batchDeadline(plan) &&
          !scanLiveWorkers({ projectKey: input.projectKey }).some(
            (w) => w.sessionId === sessionId && !w.batchReservation,
          ),
        "inconsistent timestamps or a live worker in the original session",
      );
      const reservation = record
        ? reservationIdentity(record)
        : prior?.payload?.reservation;
      requireEvidence(
        record
          ? record.value.planHash === planHash &&
              fs.lstatSync(record.file).birthtimeMs >=
                Date.parse(dispatch.ts) &&
              fs.lstatSync(record.file).birthtimeMs <= end
          : prior,
        "the original reservation is absent or outside the run",
      );
      const snapshot = {
        ...identity,
        sessionId,
        planHash,
        planPath,
        taskRoot,
        terminal,
        baseSeq: receipt.seq,
        leaseId: lease.leaseId,
        reservation,
        result: "UNKNOWN",
        reportSha256: report.artifact.sha256,
        environment: prior?.payload?.environment ?? previousBoot(start, end),
        history: createHash("sha256")
          .update(JSON.stringify(original))
          .digest("hex"),
      };
      const previewSha256 = createHash("sha256")
        .update(JSON.stringify(snapshot))
        .digest("hex");
      const payload = { ...snapshot, previewSha256 };
      requireEvidence(
        !prior ||
          (!reduceCoordinationState(events).invalidHistory.length &&
            isDeepStrictEqual(prior.payload, payload) &&
            (!reason || prior.reason === reason)),
        "recorded retirement differs from the original evidence",
      );
      if (digest !== undefined) {
        requireEvidence(
          digest === previewSha256 && reason && reason.length <= 4096,
          "preview changed or missing reason",
        );
        const event = await recordCoordinationEvent({
          ...ref,
          ...identity,
          by: prior?.by ?? session,
          entity: "batch",
          action: "historical_capacity_retired",
          planHash,
          leaseId: lease.leaseId,
          reason,
          payload,
          receiptId: `${batchId}:historical_capacity_retired`,
          idempotencyKey: `${batchId}:historical_capacity_retired`,
        });
        const observed = await readTeamworkEvents(ref);
        const state = reduceCoordinationState(observed);
        requireEvidence(
          isDeepStrictEqual(observed.at(-1), event) &&
            !state.invalidHistory.length &&
            state.batches[0]?.capacityRetired &&
            !state.leases.length &&
            !state.unresolvedBatchIds.length,
          "cannot verify the durable retirement receipt",
        );
        if (record) {
          const currentRecord = findBatchReservation(
            bucket,
            sessionId,
            batchId,
          );
          requireEvidence(
            currentRecord &&
              isDeepStrictEqual(
                reservationIdentity(currentRecord),
                reservation,
              ),
            "reservation changed after receipt",
          );
          fs.unlinkSync(currentRecord.file);
          requireEvidence(
            !findBatchReservation(bucket, sessionId, batchId),
            "reservation still exists",
          );
        }
      }
      return {
        status:
          digest || (prior && !record)
            ? "CAPACITY_RETIRED"
            : prior
              ? "cleanup_pending"
              : "preview",
        ...payload,
        remaining: digest || !record ? 0 : 1,
        ...(prior || digest ? { reason: prior?.reason ?? reason } : {}),
      };
    },
  );
}
