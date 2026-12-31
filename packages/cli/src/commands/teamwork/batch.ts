import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import {
  eventsPath,
  resolveTeamworkSession,
  readCoordinationState,
  reduceCoordinationState,
  resolveTeamworkBatchSession,
} from "@pennixrv/trellis-core/teamwork";
import {
  assertAdmissionBudget,
  assertNoUnobservedAttempts,
  batchDeadline,
  readTeammateReport,
  validateTeamworkPlan,
  safePath,
  type TeamworkPlan,
} from "./artifact.js";
import { assertFrozenCoordination } from "./coordination.js";
import {
  recordForegroundWait,
  clearForegroundWait,
  hasForegroundWait,
} from "./foreground-wait.js";
import type { TeamworkResult } from "./result.js";

import {
  assertTeamworkReceiptDurable,
  assertTeamworkReportDelivery,
  assertTeamworkPlanCurrent,
  runTeamworkCoordinator,
  readPlanFile,
  reconcileTeamworkBatch,
  readSettledTeamworkReceipt,
  reconciliationReceipt,
  terminalReceiptFromProjection,
  type TeamworkReceipt,
} from "./coordinator.js";
import { createTeamworkSession } from "./create.js";
import {
  effectiveTeammateCapacity,
  resolveTeammateRuntimeConfig,
} from "./teammate-config.js";
import { assertTeammateHostCapability } from "./teammate-adapters.js";
import { assertTeammateContextCurrent } from "./teammate-launch.js";
import { CLI_TEAMMATE_HOST, createCliCoordinatorRuntime } from "./runtime.js";
import { acquireLock, releaseLock } from "./store/lock.js";
import { isSafeName, projectDir } from "./store/paths.js";
import {
  hasWaitingFirstAdmission,
  scanLiveWorkers,
  withFirstAdmission,
} from "./guard.js";
import { readTeamworkEvents } from "./store/events.js";
import {
  evidenceDigest,
  evidenceReferenceIdentity,
  inspectEvidenceReferences,
} from "./evidence-references.js";
import {
  batchOwnerState,
  findBatchReservation,
  readBatchReservations,
  writeBatchReservation,
} from "./batch-reservation.js";
import { isCleanupEligibleState } from "./cleanup-policy.js";
import { retireLegacyCapacity } from "./legacy-capacity.js";
import {
  holdTaskRelocation,
  releaseTaskRelocation,
  teamworkTaskProject,
  teamworkOwnerGeneration,
  terminalTaskDirectory,
} from "./task-relocation.js";
import { readProcessIdentity } from "./process-identity.js";
import { settleHistoricalTeamwork } from "./historical-settlement.js";
import { assertTeamworkPlanLineage } from "./lineage.js";
import { planEvidenceRetirement } from "./evidence-retirement.js";
import { withEvidenceWindow } from "./evidence-window.js";
import {
  getTransactionPaths,
  withAblationProjectLock,
} from "../../utils/ablation-store.js";
import {
  evidenceFileFingerprint,
  readEvidenceContinuation,
  type EvidenceScanCheckpoint,
} from "./evidence-scan.js";

export async function teamworkBatch(
  planPath: string,
  options: {
    task: string;
    preflight?: boolean;
    json?: boolean;
    resumePlanHash?: string;
  },
): Promise<void> {
  const taskRoot = path.resolve(options.task);
  const project = teamworkTaskProject(taskRoot);
  const cwd = project ?? process.cwd();
  const requestedPlan = path.resolve(planPath);
  if (fs.lstatSync(requestedPlan).isSymbolicLink())
    throw new Error("Teamwork plan must not be a symlink");
  const planFile = project
    ? safePath(fs.realpathSync(taskRoot), fs.realpathSync(requestedPlan))
    : requestedPlan;
  const frozenInput = readPlanFile(planFile);
  const candidate = validateTeamworkPlan(frozenInput, taskRoot, undefined, {
    allowExpired: true,
    historical: true,
  });
  const outputWithLineage = (
    result: TeamworkReceipt | TeamworkResult,
  ): (TeamworkReceipt | TeamworkResult) & {
    resumeOf?: TeamworkPlan["resumeOf"];
    resumePlan?: string;
  } =>
    candidate.resumeOf
      ? { ...result, resumeOf: candidate.resumeOf, resumePlan: planFile }
      : result;
  if (
    candidate.taskLocation &&
    fs.realpathSync(taskRoot) !== candidate.taskLocation
  )
    throw new Error(
      "Teamwork plan belongs to a different physical task directory",
    );
  const settled = await readSettledTeamworkReceipt(candidate, cwd);
  if (settled && !options.preflight) {
    const ref = await resolveTeamworkBatchSession({
      sessionId: candidate.sessionId,
      batchId: candidate.batchId,
      planHash: candidate.planHash,
      cwd,
    });
    const cleanup = pendingBatchCleanup(
      cwd,
      projectDir(ref.project),
      candidate,
    );
    if (cleanup.length > 0) {
      process.exitCode = 1;
      console.log(
        JSON.stringify({
          outcome: "reconciliation_required",
          receipt: settled,
          blockers: cleanup,
        }),
      );
      return;
    }
    if (
      isCleanupEligibleState(settled.status) &&
      teamworkOwnerGeneration(taskRoot, candidate.taskId) ===
        (candidate.ownerGeneration ?? 0)
    )
      releaseTaskRelocation(taskRoot, candidate);
    const result = options.json
      ? await buildBatchResult(candidate, settled, taskRoot, cwd)
      : undefined;
    console.log(JSON.stringify(outputWithLineage(result ?? settled)));
    if (result?.reports.some((item) => item.validation === "failed"))
      process.exitCode = 1;
    if (!["AWAITING_REVIEW", "ALL_ACCEPTED"].includes(settled.status))
      process.exitCode = 1;
    return;
  }
  const plan = validateTeamworkPlan(frozenInput, taskRoot, undefined, {
    allowExpired: true,
  });
  if (
    plan.resumeOf &&
    !options.preflight &&
    options.resumePlanHash !== plan.planHash
  )
    throw new Error(
      "Revalidate this managed attempt through teamwork resume with its original plan",
    );
  assertTeamworkPlanCurrent(plan, taskRoot);
  await assertTeamworkPlanLineage(plan, taskRoot, cwd);
  assertFrozenCoordination(
    cwd,
    plan.coordinationDigest,
    plan.coordinationSnapshot,
  );
  const config = resolveTeammateRuntimeConfig(
    cwd,
    process.env,
    plan.coordinationMode,
  );
  for (const diagnostic of config.diagnostics ?? [])
    console.error(`[teamwork] ${diagnostic}`);
  const capacity = effectiveTeammateCapacity({
    config,
    requested: plan.requestedCapacity,
    assignmentCount: plan.assignments.length,
    verifiedHostCap: CLI_TEAMMATE_HOST.verifiedHostCap,
  });
  assertFrozenCoordination(
    cwd,
    plan.coordinationDigest,
    plan.coordinationSnapshot,
    {
      mode: plan.coordinationMode,
      maxConcurrency: config.teammate.maxConcurrency,
      guard: config.guard,
    },
  );
  for (const assignment of plan.assignments)
    assertTeammateHostCapability(
      assignment.provider,
      CLI_TEAMMATE_HOST,
      assignment.execution.profile.options,
    );
  if (options.preflight) {
    try {
      assertAdmissionBudget(plan);
    } catch (error) {
      const ref = await resolveTeamworkBatchSession({ ...plan, cwd });
      if (!fs.existsSync(eventsPath(plan.sessionId, ref.project))) throw error;
      const state = await readCoordinationState({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        projectKey: ref.project,
      });
      if (
        state.issues.length ||
        !state.batches.some(
          (batch) =>
            batch.batchId === plan.batchId && batch.planHash === plan.planHash,
        )
      )
        throw error;
    }
    for (const assignment of plan.assignments)
      assertTeammateContextCurrent(assignment.execution.launch, cwd);
    console.log(
      JSON.stringify({
        status: "ready",
        processProbe: "not_run",
        planHash: plan.planHash,
        assignments: plan.assignments.length,
        capacity,
        capacityPolicy: config,
        rolePolicy: "source-and-git-read-only",
        ...(plan.schemaVersion === 4
          ? {
              sessionReuse: plan.assignments.map((assignment) => ({
                assignmentId: assignment.assignmentId,
                reuseGroup: assignment.reuseGroup ?? null,
                strategy:
                  assignment.reuseGroup &&
                  assignment.historyVisibility === "reuse_group" &&
                  assignment.provider === "codex" &&
                  !plan.resumeOf &&
                  !plan.retryOf
                    ? "compatible-idle-native-thread"
                    : "isolated",
                reason:
                  !assignment.reuseGroup || !assignment.historyVisibility
                    ? "No explicit group-history permission; packs remain isolated"
                    : plan.resumeOf || plan.retryOf
                      ? "Derived recovery does not borrow another pack's thread"
                      : assignment.provider !== "codex"
                        ? "Cross-pack native-session reuse is not enabled for this transport"
                        : "Native tail and effective configuration must be verified before input",
              })),
            }
          : {}),
      }),
    );
    return;
  }
  if (batchDeadline(plan) <= Date.now())
    throw new Error("deadline elapsed before batch dispatch");
  const session = resolveTeamworkSession({
    sessionId: plan.sessionId,
    cwd,
    forCreate: true,
  });
  if (!fs.existsSync(session.dir))
    await createTeamworkSession(plan.sessionId, {
      cwd,
      task: options.task,
      by: "main",
      origin: "batch",
      quiet: true,
    });
  const ref = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  if (ref.project !== session.project)
    throw new Error(
      "Frozen batch belongs to another project bucket; use native reconciliation",
    );
  const bucket = projectDir(ref.project);
  const lock = path.join(bucket, ".worker-guard.lock");
  const reservation = (): ReturnType<typeof findBatchReservation> =>
    findBatchReservation(bucket, plan.sessionId, plan.batchId);
  const ownedReservation = (): NonNullable<
    ReturnType<typeof findBatchReservation>
  > => {
    const record = reservation();
    if (
      record?.value.ownerPid !== process.pid ||
      record.value.planHash !== plan.planHash ||
      (process.platform === "linux" &&
        (!record.value.ownerIdentity ||
          record.value.ownerIdentity !== readProcessIdentity(process.pid)))
    ) {
      throw new Error("Cannot verify this coordinator's capacity reservation");
    }
    return record;
  };
  const canReserve = (remaining: number, alreadyHeld = 0): boolean => {
    if (config.guard.maxLiveTeammates === 0) return true;
    const live = scanLiveWorkers({ projectKey: ref.project });
    const nonBatch = live.filter((worker) => !worker.batchReservation).length;
    return (
      live.length -
        nonBatch -
        alreadyHeld +
        remaining +
        Math.max(nonBatch, config.guard.nonBatchReserved) <=
      config.guard.maxLiveTeammates
    );
  };
  const runtime = createCliCoordinatorRuntime(
    cwd,
    taskRoot,
    config.sourceDigest,
    ref.project,
  );
  const interrupted = new AbortController();
  const onSignal = (): void => {
    interrupted.abort();
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  let output: TeamworkResult | TeamworkReceipt;
  try {
    const receipt = await runTeamworkCoordinator({
      plan: frozenInput,
      taskRoot,
      cwd,
      config,
      host: CLI_TEAMMATE_HOST,
      runtime,
      signal: interrupted.signal,
      guard: {
        acquire: () =>
          withFirstAdmission(bucket, async () => {
            const handle = await acquireLock(lock);
            try {
              const previous = reservation()?.value;
              if (previous) {
                if (
                  previous.planHash !== plan.planHash ||
                  previous.capacity !== capacity
                )
                  throw new Error(
                    "batch capacity reservation does not match the frozen plan",
                  );
                const owner = batchOwnerState(previous);
                throw new Error(
                  owner === "alive"
                    ? "batch coordinator is already running"
                    : "batch capacity is still reserved; use native reconcile before starting",
                );
              }
              if (!canReserve(capacity))
                throw new Error(
                  "batch capacity exceeds the remaining live teammate budget",
                );
              const ownerIdentity = readProcessIdentity(process.pid);
              if (process.platform === "linux" && !ownerIdentity)
                throw new Error(
                  "Cannot verify the coordinator process identity",
                );
              writeBatchReservation(bucket, {
                schemaVersion: 1,
                sessionId: plan.sessionId,
                batchId: plan.batchId,
                planHash: plan.planHash,
                capacity,
                ownerPid: process.pid,
                ...(ownerIdentity ? { ownerIdentity } : {}),
              });
              try {
                holdTaskRelocation(taskRoot, plan);
                assertTeamworkPlanCurrent(plan, taskRoot);
                recordForegroundWait(cwd, plan, {
                  planPath: planFile,
                  taskRoot: fs.realpathSync(taskRoot),
                });
              } catch (error) {
                const record = ownedReservation();
                releaseTaskRelocation(taskRoot, plan);
                fs.unlinkSync(record.file);
                throw error;
              }
            } finally {
              releaseLock(lock, handle);
            }
          }),
        async resize(remaining): Promise<boolean> {
          if (process.platform !== "linux") return false;
          const handle = await acquireLock(lock);
          try {
            const { value: entry } = ownedReservation();
            const held = entry.remaining ?? entry.capacity;
            if (
              remaining > held &&
              (hasWaitingFirstAdmission(bucket) || !canReserve(remaining, held))
            )
              return false;
            if (remaining !== held)
              writeBatchReservation(bucket, { ...entry, remaining });
            return true;
          } finally {
            releaseLock(lock, handle);
          }
        },
        async release({ retainTaskHold }): Promise<void> {
          const handle = await acquireLock(lock);
          try {
            const record = ownedReservation();
            clearForegroundWait(cwd, plan);
            if (!retainTaskHold) releaseTaskRelocation(taskRoot, plan);
            fs.unlinkSync(record.file);
          } finally {
            releaseLock(lock, handle);
          }
        },
      },
    });
    if (options.json) {
      const result = await buildBatchResult(plan, receipt, taskRoot, cwd);
      output = result;
      if (result.reports.some((item) => item.validation === "failed"))
        process.exitCode = 1;
    } else output = receipt;
    if (!["AWAITING_REVIEW", "ALL_ACCEPTED"].includes(receipt.status))
      process.exitCode = 1;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    await runtime.shutdown("batch coordinator finished");
  }
  console.log(JSON.stringify(outputWithLineage(output)));
}

export async function teamworkReconcile(
  planPath: string,
  options: {
    task: string;
    execute?: boolean;
    reason?: string;
    confirmUnknownProcessExit?: boolean;
    wait?: string;
    retainHistoricalReports?: string;
    retireLegacyCapacity?: true | string;
  },
): Promise<void> {
  const retire = options.retireLegacyCapacity;
  if (
    retire !== undefined &&
    (options.wait !== undefined ||
      options.confirmUnknownProcessExit ||
      options.retainHistoricalReports !== undefined ||
      (options.execute
        ? typeof retire !== "string" ||
          !/^[a-f0-9]{64}$/.test(retire) ||
          !options.reason?.trim()
        : retire !== true || options.reason !== undefined))
  )
    throw new Error(
      "Preview legacy capacity separately; execution requires its digest and a reason",
    );
  if (
    options.wait !== undefined &&
    (options.execute ||
      options.reason !== undefined ||
      options.confirmUnknownProcessExit ||
      options.retainHistoricalReports !== undefined)
  )
    throw new Error("--wait cannot be combined with disposition options");
  if (
    options.wait !== undefined &&
    !/^(?:[1-9]|[1-5][0-9]|60)$/.test(options.wait)
  )
    throw new Error("--wait must be an integer from 1 to 60 seconds");
  if (options.confirmUnknownProcessExit && !options.execute)
    throw new Error("--confirm-unknown-process-exit requires --execute");
  if (
    options.retainHistoricalReports !== undefined &&
    (!options.execute ||
      options.confirmUnknownProcessExit ||
      !/^[a-f0-9]{64}$/.test(options.retainHistoricalReports))
  )
    throw new Error(
      "--retain-historical-reports requires --execute and a preview digest, without --confirm-unknown-process-exit",
    );
  if (options.execute && !options.reason?.trim())
    throw new Error(
      "--execute requires --reason <text>; cite the verified disposition without changing the original plan",
    );
  const cwd = teamworkTaskProject(path.resolve(options.task)) ?? process.cwd();
  const plan = validateTeamworkPlan(
    readPlanFile(path.resolve(planPath)),
    path.resolve(options.task),
    undefined,
    { allowExpired: true, historical: true },
  );
  const terminal = terminalTaskDirectory(options.task);
  if (terminal && options.confirmUnknownProcessExit)
    throw new Error(
      "Historical settlement requires durable exit evidence, not manual confirmation",
    );
  if (
    plan.taskLocation &&
    fs.realpathSync(options.task) !== plan.taskLocation &&
    !(
      terminal &&
      path.basename(plan.taskLocation) === path.basename(options.task) &&
      /^(?:planning|in_progress)\/[^/]+$/.test(
        path
          .relative(path.join(cwd, ".trellis", "tasks"), plan.taskLocation)
          .split(path.sep)
          .join("/"),
      )
    )
  )
    throw new Error(
      "Teamwork plan belongs to a different physical task directory",
    );
  const ref = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  const bucket = projectDir(ref.project);
  if (options.wait !== undefined) {
    await observeTeamworkBatch(
      plan,
      path.resolve(options.task),
      cwd,
      bucket,
      Number(options.wait),
    );
    return;
  }
  const lock = path.join(bucket, ".worker-guard.lock");
  await withAblationProjectLock(getTransactionPaths(cwd), async () => {
    const handle = await acquireLock(lock);
    try {
      const record = findBatchReservation(bucket, plan.sessionId, plan.batchId);
      const reservation = record?.value;
      let coordinatorExited = false;
      if (reservation) {
        if (reservation.planHash !== plan.planHash)
          throw new Error(
            "Capacity reservation does not match the frozen plan",
          );
        const owner = batchOwnerState(reservation);
        if (owner !== "exited")
          throw new Error(
            owner === "alive"
              ? "Batch coordinator is still alive; use the original invocation"
              : "Cannot verify the original coordinator process; preserve its reservation",
          );
        coordinatorExited = true;
      }
      const state = await readCoordinationState({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        projectKey: ref.project,
        cwd,
      });
      const batch = state.batches.find(
        (entry) => entry.batchId === plan.batchId,
      );
      if (retire !== undefined || batch?.capacityRetired) {
        if (!terminal || (options.execute && retire === undefined))
          throw new Error(
            "Historical capacity retirement requires a terminal task and explicit disposition",
          );
        console.log(
          JSON.stringify(
            await retireLegacyCapacity({
              plan,
              planPath,
              taskRoot: path.resolve(options.task),
              cwd,
              projectKey: ref.project,
              bucket,
              record,
              digest: typeof retire === "string" ? retire : undefined,
              reason: options.reason?.trim(),
            }),
          ),
        );
        return;
      }
      const historicalCandidate =
        batch?.state === "AWAITING_REVIEW" ||
        batch?.state === "HISTORICAL_SETTLED";
      let changedOwner = false;
      if (!terminal && (options.execute || historicalCandidate)) {
        try {
          changedOwner =
            teamworkOwnerGeneration(path.resolve(options.task), plan.taskId) !==
            (plan.ownerGeneration ?? 0);
        } catch (error) {
          if (options.execute) throw error;
        }
      }
      const terminalCleanup =
        terminal &&
        !!record &&
        (batch?.state === "ALL_ACCEPTED" ||
          batch?.state === "SETTLED_WITH_FAILURE");
      if (
        ((changedOwner || terminal) && historicalCandidate) ||
        terminalCleanup
      ) {
        if (options.confirmUnknownProcessExit)
          throw new Error(
            "Historical settlement requires durable exit evidence, not manual confirmation",
          );
        console.log(
          JSON.stringify(
            await settleHistoricalTeamwork({
              plan,
              planFile: planPath,
              taskRoot: path.resolve(options.task),
              cwd,
              projectKey: ref.project,
              execute: options.execute,
              reason: options.reason,
              retainReports: options.retainHistoricalReports,
              removeReservation: () => {
                if (record) {
                  fs.unlinkSync(record.file);
                  if (
                    findBatchReservation(bucket, plan.sessionId, plan.batchId)
                  )
                    throw new Error(
                      "Historical reservation still exists after settlement",
                    );
                }
              },
            }),
          ),
        );
        return;
      }
      if (terminal && options.execute)
        throw new Error(
          "Terminal task requires a verified historical settlement; preserve unresolved capacity",
        );
      if (
        options.retainHistoricalReports !== undefined ||
        (options.execute && changedOwner)
      )
        throw new Error(
          "Teamwork reconciliation belongs to another native task owner generation or is not a historical review batch",
        );
      if (batch?.state === "HISTORICAL_SETTLED") {
        if (options.execute)
          throw new Error(
            "Only the current historical settlement owner can finish cleanup",
          );
        console.log(
          JSON.stringify(await readSettledTeamworkReceipt(plan, cwd)),
        );
        return;
      }
      if (
        record &&
        coordinatorExited &&
        !state.batches.some((batch) => batch.batchId === plan.batchId)
      ) {
        const events = await readTeamworkEvents(plan.sessionId, ref.project);
        const hasBatchEvidence = events.some(
          (event) =>
            event.kind === "coordination" && event.batchId === plan.batchId,
        );
        if (hasBatchEvidence)
          throw new Error(
            "Unprojected batch evidence exists; preserve the original reservation",
          );
        assertNoUnobservedAttempts(plan, path.resolve(options.task));
        if (!options.execute) {
          console.log(
            JSON.stringify({
              status: "ready",
              disposition: "release_unstarted_reservation",
            }),
          );
          return;
        }
        if (!options.reason?.trim())
          throw new Error(
            "Releasing an unstarted reservation requires an explicit disposition reason",
          );
        clearForegroundWait(cwd, plan, true);
        releaseTaskRelocation(path.resolve(options.task), plan);
        fs.unlinkSync(record.file);
        console.log(
          JSON.stringify({
            status: "released",
            disposition: "unstarted_reservation",
          }),
        );
        return;
      }
      const result = await reconcileTeamworkBatch({
        plan,
        cwd,
        taskRoot: path.resolve(options.task),
        execute: options.execute,
        reason: options.reason,
        confirmUnknownProcessExit: options.confirmUnknownProcessExit,
        coordinatorExited,
        retainCapacity: reservation
          ? (unverified) => {
              if (unverified < (reservation.remaining ?? reservation.capacity))
                writeBatchReservation(bucket, {
                  ...reservation,
                  remaining: unverified,
                });
            }
          : undefined,
      });
      if (
        options.execute &&
        "schemaVersion" in result &&
        result.status !== "RECONCILIATION_REQUIRED"
      ) {
        await assertTeamworkReceiptDurable(plan, result, cwd);
        clearForegroundWait(cwd, plan, true);
        if (isCleanupEligibleState(result.status))
          releaseTaskRelocation(path.resolve(options.task), plan);
        if (record) fs.unlinkSync(record.file);
      }
      console.log(JSON.stringify(result));
    } finally {
      releaseLock(lock, handle);
    }
  });
}

function pendingBatchCleanup(
  cwd: string,
  bucket: string,
  plan: TeamworkPlan,
): string[] {
  const blockers: string[] = [];
  if (findBatchReservation(bucket, plan.sessionId, plan.batchId)) {
    blockers.push(
      "Capacity reservation remains; continue the original coordinator or use native reconcile",
    );
  }
  if (hasForegroundWait(cwd, plan)) {
    blockers.push(
      "Foreground wait remains; continue the original coordinator or use native reconcile",
    );
  }
  return blockers;
}

/** Observe durable facts; the original coordinator keeps execution and cleanup. */
async function observeTeamworkBatch(
  plan: TeamworkPlan,
  taskRoot: string,
  cwd: string,
  bucket: string,
  seconds: number,
): Promise<void> {
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  const until = performance.now() + seconds * 1000;
  while (true) {
    const projection = await readCoordinationState({
      sessionId: plan.sessionId,
      batchId: plan.batchId,
      projectKey,
      cwd,
    });
    const batch = projection.batches.find(
      (entry) => entry.batchId === plan.batchId,
    );
    if (batch && batch.planHash !== plan.planHash)
      throw new Error("Batch does not match the frozen plan");
    const reservation = findBatchReservation(
      bucket,
      plan.sessionId,
      plan.batchId,
    )?.value;
    if (reservation && reservation.planHash !== plan.planHash)
      throw new Error("Capacity reservation does not match the frozen plan");
    const snapshot = {
      mode: "observe",
      sessionId: plan.sessionId,
      batchId: plan.batchId,
      planHash: plan.planHash,
      deadline: plan.deadline,
      state: batch?.state ?? null,
    };
    let ownerExited = false;
    let ownerAlive = false;
    if (reservation) {
      const owner = batchOwnerState(reservation);
      ownerAlive = owner === "alive";
      ownerExited = owner === "exited";
      if (owner === "unknown") {
        console.log(
          JSON.stringify({
            ...snapshot,
            outcome: "blocked",
            blockers: ["Cannot verify the original coordinator process"],
          }),
        );
        return;
      }
    }
    let awaitingCleanup = false;
    // A terminal transition can precede its receipt append; never repair it here.
    const terminal =
      batch &&
      [
        "AWAITING_REVIEW",
        "ALL_ACCEPTED",
        "SETTLED_WITH_FAILURE",
        "HISTORICAL_SETTLED",
      ].includes(batch.state);
    if (terminal) {
      const receipt = await readSettledTeamworkReceipt(plan, cwd);
      if (receipt) {
        const blockers = pendingBatchCleanup(cwd, bucket, plan);
        if (blockers.length > 0 && !ownerAlive) {
          process.exitCode = 1;
          console.log(
            JSON.stringify({
              ...snapshot,
              outcome: "reconciliation_required",
              receipt,
              blockers,
            }),
          );
          return;
        }
        if (!blockers.length) {
          const result = await buildBatchResult(plan, receipt, taskRoot, cwd);
          if (result.reports.some((item) => item.validation === "failed"))
            process.exitCode = 1;
          console.log(
            JSON.stringify({
              ...snapshot,
              outcome: "settled",
              receipt,
              result,
            }),
          );
          return;
        }
        awaitingCleanup = true;
      } else if (!ownerAlive) {
        console.log(
          JSON.stringify({
            ...snapshot,
            outcome: "reconciliation_required",
            blockers: [
              "The latest settled facts have no matching receipt; run native reconcile",
            ],
          }),
        );
        return;
      }
    }
    if (ownerExited || batch?.state === "RECONCILIATION_REQUIRED") {
      console.log(
        JSON.stringify({
          ...snapshot,
          outcome: "reconciliation_required",
          blockers: [
            "Preview native reconcile; retain capacity until process exit is verified",
          ],
        }),
      );
      return;
    }
    if (projection.issues.length) {
      console.log(
        JSON.stringify({
          ...snapshot,
          outcome: "blocked",
          blockers: projection.issues,
        }),
      );
      return;
    }
    const remaining = until - performance.now();
    if (remaining <= 0) {
      console.log(
        JSON.stringify({
          ...snapshot,
          outcome: "pending",
          ...(!batch && !reservation
            ? {
                blockers: [
                  "No native batch or reservation facts are observable yet; inspect the original invocation before deciding whether it was dispatched",
                ],
              }
            : awaitingCleanup
              ? {
                  blockers: [
                    "The original coordinator is releasing its capacity",
                  ],
                }
              : batch &&
                  [
                    "AWAITING_REVIEW",
                    "ALL_ACCEPTED",
                    "SETTLED_WITH_FAILURE",
                    "HISTORICAL_SETTLED",
                  ].includes(batch.state)
                ? {
                    blockers: [
                      "Awaiting matching durable receipt; observation does not release capacity",
                    ],
                  }
                : {}),
        }),
      );
      return;
    }
    await new Promise<void>((resolve) =>
      setTimeout(resolve, Math.min(250, remaining)),
    );
  }
}

/** Explicit preview/confirm deletion of settled attempt evidence; never automatic retention. */
export async function cleanupTeamworkAttemptEvidence(
  plan: TeamworkPlan,
  taskRoot: string,
  cwd: string,
  confirm?: string,
  continueCursor?: string,
  exclusiveWindow?: string,
): Promise<{
  status: "preview" | "removed" | "partial";
  digest: string;
  files: string[];
  runtimeFiles: string[];
  protected: { scope: string; path: string; reasons: string[] }[];
  references: Awaited<ReturnType<typeof inspectEvidenceReferences>>;
  failed: { scope: string; path: string; reason: string }[];
  removed: { scope: string; path: string }[];
  cleanupWindow: { required: true; agreement: string | null };
  scan?: Awaited<ReturnType<typeof inspectEvidenceReferences>>["scan"];
}> {
  cwd = teamworkTaskProject(taskRoot) ?? cwd;
  const execute = async (
    assertWindowHeld: () => void,
  ): Promise<Awaited<ReturnType<typeof cleanupTeamworkAttemptEvidence>>> => {
    if (!(await readSettledTeamworkReceipt(plan, cwd)))
      throw new Error("Only durably settled batch evidence can be cleaned");
    const ref = await resolveTeamworkBatchSession({
      sessionId: plan.sessionId,
      batchId: plan.batchId,
      planHash: plan.planHash,
      cwd,
    });
    const bucket = projectDir(ref.project);
    const lock = path.join(bucket, ".worker-guard.lock");
    const handle = await acquireLock(lock);
    try {
      if (
        readBatchReservations(bucket).some(
          (entry) =>
            entry.sessionId === plan.sessionId &&
            entry.batchId === plan.batchId,
        )
      )
        throw new Error(
          "Batch still has a capacity reservation; reconcile it first",
        );
      const projection = await readCoordinationState({
        sessionId: plan.sessionId,
        batchId: plan.batchId,
        projectKey: ref.project,
        cwd,
      });
      const receipt = await readSettledTeamworkReceipt(plan, cwd);
      if (
        !receipt ||
        !isCleanupEligibleState(receipt.status) ||
        projection.issues.length
      )
        throw new Error("Settled evidence changed or requires reconciliation");
      const candidates: {
        scope: "task" | "project-runtime";
        path: string;
        absolute: string;
        fingerprint: unknown[];
        reasons: string[];
      }[] = [];
      const continued = continueCursor
        ? readEvidenceContinuation(cwd, continueCursor, "artifacts")
        : undefined;
      for (const attempt of projection.attempts.filter(
        (entry) => entry.batchId === plan.batchId,
      )) {
        const assignment = plan.assignments.find(
          (entry) => entry.assignmentId === attempt.assignmentId,
        );
        if (
          !assignment ||
          !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(attempt.attemptId)
        )
          throw new Error("Invalid settled attempt identity");
        const locations: {
          scope: "task" | "project-runtime";
          relative: string;
        }[] = ["report.json", "worklog.md", "provider-stderr.log"].map(
          (name) => ({
            scope: "task",
            relative: path.join(
              path.dirname(assignment.briefPath),
              "attempts",
              attempt.attemptId,
              name,
            ),
          }),
        );
        locations.push({
          scope: "project-runtime",
          relative: path.join(
            ".trellis/.runtime/teamwork-diagnostics",
            plan.batchId,
            attempt.attemptId,
            "provider-stderr.log",
          ),
        });
        for (const location of locations) {
          const { scope, relative } = location;
          const file = safePath(scope === "task" ? taskRoot : cwd, relative);
          const prior = continued?.removed.find((item) => item.path === file);
          if (!fs.existsSync(file) && !prior) continue;
          const stat = prior ? undefined : fs.lstatSync(file);
          if (stat && !stat.isFile())
            throw new Error("Attempt evidence must be a regular file");
          if (stat && stat.size > 8 * 1024 * 1024)
            throw new Error(
              "Attempt evidence exceeds the bounded cleanup limit",
            );
          const reasons: string[] = [];
          if (scope !== "task") {
            try {
              const sessions = fs
                .readdirSync(bucket, { withFileTypes: true })
                .filter(
                  (entry) => entry.isDirectory() && isSafeName(entry.name),
                );
              if (sessions.length > 256)
                throw new Error("session scan limit exceeded");
              for (const session of sessions) {
                const events = safePath(
                  bucket,
                  path.join(session.name, "events.jsonl"),
                );
                if (fs.statSync(events).size > 64 * 1024 * 1024)
                  throw new Error("event scan limit exceeded");
                const text = fs.readFileSync(events, "utf8");
                if (
                  !text.includes(plan.batchId) ||
                  !text.includes(attempt.attemptId)
                )
                  continue;
                for (const line of text
                  .split("\n")
                  .filter((line) => line.trim())) {
                  const event = JSON.parse(line) as Record<string, unknown>;
                  if (
                    session.name !== plan.sessionId &&
                    event.kind === "coordination" &&
                    event.batchId === plan.batchId &&
                    event.attemptId === attempt.attemptId
                  )
                    reasons.push(
                      "Legacy diagnostic identity occurs in another session",
                    );
                }
              }
            } catch {
              reasons.push(
                "Cannot verify the legacy diagnostic's session association",
              );
            }
          }
          candidates.push({
            scope,
            path: relative,
            absolute: file,
            reasons,
            fingerprint: prior?.fingerprint ?? evidenceFileFingerprint(file),
          });
        }
      }
      let outcome:
        | Awaited<ReturnType<typeof cleanupTeamworkAttemptEvidence>>
        | undefined;
      const consumeReferences = async (
        references: Awaited<ReturnType<typeof inspectEvidenceReferences>>,
        checkpoint?: EvidenceScanCheckpoint,
      ): Promise<void> => {
        for (const item of candidates) {
          if (!references.complete) item.reasons.push(...references.issues);
        }
        const retirement = planEvidenceRetirement(cwd, candidates, references);
        const eligible = retirement.ordered;
        const files = eligible
          .filter((item) => item.scope === "task")
          .map((item) => item.path);
        const runtimeFiles = eligible
          .filter((item) => item.scope === "project-runtime")
          .map((item) => item.path);
        const digest = evidenceDigest([
          plan.planHash,
          receipt,
          projection,
          candidates,
          evidenceReferenceIdentity(references),
        ]);
        const failed: { scope: string; path: string; reason: string }[] = [];
        const removed: { scope: string; path: string }[] = candidates
          .filter((item) =>
            checkpoint?.removed.some((prior) => prior.path === item.absolute),
          )
          .map(({ scope, path }) => ({ scope, path }));
        if (confirm !== undefined && references.complete) {
          if (confirm !== digest)
            throw new Error(
              "Cleanup preview changed; inspect a fresh preview before confirming",
            );
          for (const item of exclusiveWindow ? eligible : []) {
            if (
              checkpoint?.removed.some((prior) => prior.path === item.absolute)
            )
              continue;
            if (item.reasons.length) continue;
            try {
              assertWindowHeld();
              if (!checkpoint)
                throw new Error(
                  "Evidence removal requires its original native checkpoint",
                );
              const file = safePath(
                item.scope === "task" ? taskRoot : cwd,
                item.path,
              );
              checkpoint.remove(file, item.fingerprint);
              removed.push({ scope: item.scope, path: item.path });
            } catch (error) {
              const reason =
                error instanceof Error ? error.message : String(error);
              retirement.retain(
                item,
                `Retained referencer ${item.path}: ${reason}`,
              );
              failed.push({
                scope: item.scope,
                path: item.path,
                reason,
              });
              if (
                checkpoint?.pendingRemoval &&
                !fs.lstatSync(checkpoint.pendingRemoval.path, {
                  throwIfNoEntry: false,
                })
              ) {
                for (const candidate of eligible)
                  if (
                    !removed.some(
                      (entry) =>
                        entry.scope === candidate.scope &&
                        entry.path === candidate.path,
                    )
                  )
                    retirement.retain(
                      candidate,
                      "A removal has unknown durable state; retain the remaining scope",
                    );
                break;
              }
            }
          }
          if (!failed.length) checkpoint?.finish();
        }
        outcome = {
          status: !references.complete
            ? "partial"
            : confirm === undefined || !exclusiveWindow
              ? "preview"
              : failed.length
                ? "partial"
                : "removed",
          digest,
          files,
          runtimeFiles,
          protected: candidates
            .filter((item) => item.reasons.length)
            .map(({ scope, path, reasons }) => ({ scope, path, reasons })),
          references,
          scan: references.scan,
          failed,
          removed,
          cleanupWindow: { required: true, agreement: exclusiveWindow ?? null },
        };
      };
      const references = await inspectEvidenceReferences(
        cwd,
        candidates.map((item) => item.absolute),
        undefined,
        {
          continue: continueCursor,
          operation: "artifacts",
          stage: confirm === undefined ? "preview" : "confirm",
          input: {
            planHash: plan.planHash,
            receipt,
            projection,
            candidates,
            confirmation: confirm ?? null,
            exclusiveWindow: exclusiveWindow ?? null,
          },
          consume: consumeReferences,
        },
      );
      if (!outcome) await consumeReferences(references);
      if (!outcome) throw new Error("Evidence cleanup has no native result");
      return { ...outcome, references, scan: references.scan };
    } finally {
      releaseLock(lock, handle);
    }
  };
  return confirm !== undefined && exclusiveWindow
    ? withEvidenceWindow(cwd, exclusiveWindow, execute)
    : execute(() => undefined);
}

/** A view over durable facts and validated artifacts; it does not accept task results. */
export async function buildBatchResult(
  plan: TeamworkPlan,
  receipt: TeamworkReceipt,
  taskRoot: string,
  cwd: string,
): Promise<TeamworkResult> {
  cwd = teamworkTaskProject(taskRoot) ?? cwd;
  const { project: projectKey } = await resolveTeamworkBatchSession({
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    cwd,
  });
  const allEvents = await readTeamworkEvents(plan.sessionId, projectKey);
  const receiptEvent = [...allEvents].reverse().find((event) => {
    if (event.kind !== "coordination" || event.batchId !== plan.batchId)
      return false;
    if (receipt.status === "HISTORICAL_SETTLED")
      return (
        event.action === "historical_settled" &&
        isDeepStrictEqual(event.payload?.receipt, receipt)
      );
    if (event.action !== "receipt_recorded" || !event.payload) return false;
    const { reason: _reason, ...payload } = event.payload;
    return isDeepStrictEqual(payload, receipt);
  });
  const events = receiptEvent
    ? allEvents.filter((event) => event.seq <= receiptEvent.seq)
    : allEvents;
  const projection = reduceCoordinationState(
    events.filter(
      (event) =>
        event.kind === "coordination" && event.batchId === plan.batchId,
    ),
  );
  if (!receiptEvent) {
    const observed =
      receipt.status === "RECONCILIATION_REQUIRED"
        ? reconciliationReceipt(plan, projection, receipt.capacity)
        : terminalReceiptFromProjection(plan, projection);
    if (!isDeepStrictEqual(observed, receipt))
      throw new Error(
        "Result receipt does not match its captured event snapshot",
      );
  }
  if (
    projection.batches.find((entry) => entry.batchId === plan.batchId)
      ?.planHash !== plan.planHash
  )
    throw new Error("Batch does not match the frozen plan");
  const recordedHistorical = events.find(
    (event) =>
      event.kind === "coordination" &&
      event.batchId === plan.batchId &&
      event.action === "historical_settled",
  );
  const historicalReports =
    recordedHistorical?.kind === "coordination"
      ? recordedHistorical.payload?.pending
      : undefined;
  const result: TeamworkResult = {
    schemaVersion: 1,
    kind: "trellis_result",
    mode: "batch",
    association: {
      taskId: plan.taskId,
      batchId: plan.batchId,
      sessionId: plan.sessionId,
      planHash: plan.planHash,
      ...(plan.retryOf
        ? {
            parentBatchId: plan.retryOf.batchId,
            parentPlanHash: plan.retryOf.planHash,
            approvalRef: plan.retryOf.approvalRef,
          }
        : {}),
    },
    execution: {
      status:
        receipt.status === "RECONCILIATION_REQUIRED"
          ? "uncertain"
          : "completed",
      stopped: receipt.status !== "RECONCILIATION_REQUIRED",
    },
    reports: [],
    attempts: [],
    semanticValidation:
      receipt.status === "ALL_ACCEPTED" ? "passed" : "not_run",
    disposition: receipt.status,
  };
  for (const assignment of plan.assignments) {
    const projected = projection.assignments.find(
      (entry) =>
        entry.batchId === plan.batchId &&
        entry.assignmentId === assignment.assignmentId,
    );
    const attempts = projection.attempts
      .filter(
        (entry) =>
          entry.batchId === plan.batchId &&
          entry.assignmentId === assignment.assignmentId,
      )
      .sort((a, b) => a.lastSeq - b.lastSeq);
    for (const [index, attempt] of (attempts.length
      ? attempts
      : [undefined]
    ).entries()) {
      const item: TeamworkResult["reports"][number] = {
        association: { assignmentId: assignment.assignmentId },
        report: null,
        validation: "not_run",
      };
      result.attempts?.push(item);
      const latest = index === Math.max(0, attempts.length - 1);
      const review = events
        .filter(
          (event) =>
            event.kind === "coordination" &&
            event.entity === "assignment" &&
            event.action === "state_transition" &&
            event.batchId === plan.batchId &&
            event.assignmentId === assignment.assignmentId &&
            event.attemptId === attempt?.attemptId &&
            event.teammateId === attempt?.teammateId &&
            (event.state === "ACCEPTED" || event.state === "FINAL_FAILED") &&
            typeof event.payload?.reportSha256 === "string",
        )
        .at(-1);
      const historical =
        projected?.state === "HISTORICAL_SETTLED" &&
        Array.isArray(historicalReports)
          ? historicalReports.find(
              (report) =>
                report?.assignmentId === assignment.assignmentId &&
                report?.attemptId === attempt?.attemptId &&
                report?.teammateId === attempt?.teammateId,
            )
          : undefined;
      item.disposition = historical
        ? "historical_retained"
        : review?.kind === "coordination"
          ? review.state === "ACCEPTED"
            ? "accepted"
            : "rejected"
          : projected?.state === "ACCEPTED" &&
              projected.attemptId === attempt?.attemptId
            ? "accepted"
            : projected?.state === "AWAITING_REVIEW" &&
                projected.attemptId === attempt?.attemptId
              ? "pending"
              : "execution_failed";
      if (
        review &&
        receipt.status !== "ALL_ACCEPTED" &&
        receipt.status !== "HISTORICAL_SETTLED"
      )
        result.semanticValidation =
          receipt.status === "AWAITING_REVIEW" ? "partial" : "failed";
      const failure = events
        .filter(
          (event) =>
            event.kind === "coordination" &&
            event.batchId === plan.batchId &&
            event.assignmentId === assignment.assignmentId &&
            (!attempt || event.attemptId === attempt.attemptId) &&
            event.state === "FINAL_FAILED",
        )
        .pop();
      if (
        failure?.kind === "coordination" &&
        typeof failure.payload?.reason === "string"
      )
        item.error = failure.payload.reason;
      if (!attempt?.attemptId || !attempt.teammateId) {
        if (projected?.state === "ACCEPTED") {
          item.validation = "failed";
          item.error = "Accepted report has no matching attempt identity";
        }
        if (latest) result.reports.push(item);
        continue;
      }
      item.association.attemptId = attempt.attemptId;
      item.association.teammateId = attempt.teammateId;
      const file = path.join(
        taskRoot,
        path.dirname(assignment.briefPath),
        "attempts",
        attempt.attemptId,
        "report.json",
      );
      item.worklogPath = path.join(path.dirname(file), "worklog.md");
      const reviewable =
        attempt.terminal &&
        (historical !== undefined ||
          review !== undefined ||
          (projected?.attemptId === attempt.attemptId &&
            projected.state === "AWAITING_REVIEW"));
      if (latest) result.reports.push(item);
      if (!reviewable) {
        item.disposition =
          attempt.terminal === true ? "execution_failed" : "unconfirmed";
        if (attempt.terminal === true) item.validation = "failed";
        item.error ??=
          attempt.terminal === true
            ? "Report is not associated with a terminal, reviewable attempt"
            : "Attempt exit is unconfirmed; preserve the original execution evidence";
        continue;
      }
      try {
        if (
          projected?.state === "ACCEPTED" &&
          projected.attemptId === attempt.attemptId &&
          !review
        )
          throw new Error("Accepted report has no matching review digest");
        const submitted = events.find(
          (event) =>
            event.kind === "coordination" &&
            event.entity === "attempt" &&
            event.action === "state_transition" &&
            event.state === "REPORT_SUBMITTED" &&
            event.terminal === true &&
            event.batchId === plan.batchId &&
            event.assignmentId === assignment.assignmentId &&
            event.attemptId === attempt.attemptId &&
            event.teammateId === attempt.teammateId,
        );
        const reportSha256 =
          typeof historical?.reportSha256 === "string"
            ? historical.reportSha256
            : review?.kind === "coordination" &&
                typeof review.payload?.reportSha256 === "string"
              ? review.payload.reportSha256
              : submitted?.kind === "coordination" &&
                  typeof submitted.payload?.reportSha256 === "string"
                ? submitted.payload.reportSha256
                : undefined;
        const deliverySha256 =
          plan.schemaVersion >= 3 && reviewable
            ? assertTeamworkReportDelivery({
                plan,
                taskRoot,
                assignment,
                attemptId: attempt.attemptId,
                teammateId: attempt.teammateId,
                events,
                reportSha256,
              })
            : reportSha256;
        if (!deliverySha256)
          throw new Error(
            "Report has no original delivery digest; use historical legacy_preview retention",
          );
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
          reportSha256: deliverySha256,
        });
        if (
          assignment.execution.launch.reportVersion === 2 &&
          report.schemaVersion !== 2
        )
          throw new Error("Report does not match the frozen result contract");
        item.report = report.content ?? null;
        item.validation = report.content ? "passed" : "legacy";
        item.artifact = report.artifact;
      } catch (error) {
        item.validation = "failed";
        item.error = [
          item.error,
          error instanceof Error ? error.message : String(error),
        ]
          .filter(Boolean)
          .join("; ");
      }
    }
  }
  if (result.reports.some((item) => item.validation === "failed"))
    result.semanticValidation = "failed";
  return result;
}
