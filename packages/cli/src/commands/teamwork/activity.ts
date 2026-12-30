import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

import {
  GLOBAL_PROJECT_KEY,
  eventsPath,
  isCreateEvent,
  isSafeName,
  listProjects,
  projectDir,
  projectKey,
  readTeamworkLifecycle,
  reduceCoordinationState,
  reduceWorkerRegistry,
  type CoordinationBatchState,
  type CoordinationTeamworkEvent,
  type TeamworkEvent,
} from "@pennixrv/trellis-core/teamwork";
import { batchOwnerState, readBatchReservations } from "./batch-reservation.js";
import { EXECUTION_BUDGET_ELAPSED } from "./artifact.js";

const assignmentStatus = {
  QUEUED: "queued",
  ASSIGNED: "queued",
  EXECUTING: "running",
  REPORT_PENDING: "awaiting_review",
  VALIDATING: "awaiting_review",
  AWAITING_REVIEW: "awaiting_review",
  WAITING_FOR_MAIN_COMMAND: "needs_reconciliation",
  ACCEPTED: "settled",
  FINAL_FAILED: "settled_failed",
  HISTORICAL_SETTLED: "settled",
} as const;

type Status =
  | (typeof assignmentStatus)[keyof typeof assignmentStatus]
  | "idle"
  | "settling";
const batchActivity = {
  PREPARED: "queued",
  VALIDATING_PLAN: "queued",
  RUNNING: "running",
  SETTLING: "settling",
  AWAITING_REVIEW: "awaiting_review",
  ALL_ACCEPTED: "settled",
  SETTLED_WITH_FAILURE: "settled_failed",
  HISTORICAL_SETTLED: "settled",
  SUSPENDED: "needs_reconciliation",
  CANCEL_PENDING: "needs_reconciliation",
  RECONCILIATION_REQUIRED: "needs_reconciliation",
} as const satisfies Record<CoordinationBatchState, Status>;
interface Row {
  scope: "project" | "global";
  project: string;
  channel: string;
  revision: number;
  generation: string;
  batch: string | null;
  member: string | null;
  assignment: string | null;
  state: Status;
  attempt?: string;
  codexSessionId?: string;
  resumedFrom?: { batch: string; attempt: string };
  report?: "missing" | "invalid" | "awaiting_review" | "accepted" | "unknown";
  capacityRetired?: true;
  failure?: string;
  termination?: "execution_budget_elapsed";
  endedAt?: number;
  execution?: { startedAt: number; elapsedMs?: number };
}

interface Activity {
  version: 1 | 2;
  owner: string;
  observedAt: number;
  scanStartedAt?: number;
  coverage: "complete" | "partial";
  activeCoverage?: "complete" | "partial";
  historyCoverage?: "complete" | "partial";
  counts: Record<Exclude<Status, "settling">, number> & { settling?: number };
  rows: Row[];
  history?: Row[];
  historyMore?: boolean;
  more: boolean;
}

const maxChannelBytes = 2 * 1024 * 1024;
const maxTotalBytes = 8 * 1024 * 1024;
const maxChannels = 512;
const maxRows = 128;
const isFinished = (state: Status): boolean =>
  state === "settled" || state === "settled_failed";

function execution(
  start: CoordinationTeamworkEvent | null | undefined,
  exit: CoordinationTeamworkEvent | null | undefined,
  observedAt: number,
  running: boolean,
): Row["execution"] {
  const startedAt = start?.payload?.confirmedAt;
  if (
    !start ||
    typeof startedAt !== "number" ||
    !Number.isSafeInteger(startedAt) ||
    startedAt <= 0 ||
    startedAt > observedAt
  )
    return;
  const stop =
    exit && exit.seq > start.seq
      ? (exit.payload?.observedAt ?? Date.parse(exit.ts))
      : exit === undefined && running
        ? observedAt
        : undefined;
  return typeof stop === "number" &&
    Number.isSafeInteger(stop) &&
    stop >= startedAt &&
    stop <= observedAt
    ? { startedAt, elapsedMs: stop - startedAt }
    : { startedAt };
}

function isExecutionBudgetTimeout(
  disposition: CoordinationTeamworkEvent,
  start: CoordinationTeamworkEvent | null | undefined,
  exit: CoordinationTeamworkEvent | null | undefined,
): boolean {
  const detail = disposition.payload;
  if (detail?.failureCategory !== undefined) return false;
  if (detail?.termination !== undefined)
    return detail.termination === "execution_budget_elapsed";
  if (
    detail?.reason !== EXECUTION_BUDGET_ELAPSED ||
    !start ||
    !exit ||
    start.seq >= exit.seq ||
    exit.seq >= disposition.seq
  )
    return false;
  const confirmed = start.payload?.confirmedAt;
  const remaining = start.payload?.remainingMs;
  return (
    typeof confirmed === "number" &&
    Number.isSafeInteger(confirmed) &&
    confirmed > 0 &&
    typeof remaining === "number" &&
    Number.isSafeInteger(remaining) &&
    remaining > 0 &&
    Date.parse(exit.ts) >= confirmed + remaining
  );
}

function* channelEntries(
  entries: fs.Dir,
  priority: Set<string>,
): Generator<string | fs.Dirent> {
  yield* priority;
  for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
    if (priority.has(entry.name) || !isSafeName(entry.name)) continue;
    yield entry;
  }
}

function identity(value: string | null): boolean {
  return value === null || (value.length > 0 && value.length <= 128);
}

function physical(cwd: string): string {
  try {
    return fs.realpathSync(cwd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return cwd;
  }
}

export function readTeamworkActivity(
  cwd: string,
  owner: string,
  version: 1 | 2 = 1,
  historyPage = 1,
  historyBatch?: string,
): Activity {
  if (!identity(owner)) throw new Error("Teamwork owner identity is invalid");
  const scanStartedAt = Date.now();
  if (
    !Number.isSafeInteger(historyPage) ||
    historyPage < 1 ||
    historyPage > 10_000
  )
    throw new Error("Teamwork history page must be between 1 and 10000");
  const rows: Row[] = [];
  let coverage: "complete" | "partial" = "complete";
  const project = projectKey(cwd);
  const buckets = [
    ...new Set([project, GLOBAL_PROJECT_KEY, ...listProjects()]),
  ];
  const counts: Activity["counts"] = {
    queued: 0,
    running: 0,
    idle: 0,
    awaiting_review: 0,
    ...(version === 2 ? { settling: 0 } : {}),
    needs_reconciliation: 0,
    settled: 0,
    settled_failed: 0,
  };
  let channels = 0;
  let bytes = 0;
  const root = physical(cwd);
  scan: for (const bucket of buckets) {
    if (!isSafeName(bucket) || bucket.length > 512) {
      coverage = "partial";
      continue;
    }
    const scope = bucket === GLOBAL_PROJECT_KEY ? "global" : "project";
    const directory = projectDir(bucket);
    let reservations: ReturnType<typeof readBatchReservations> | undefined;
    try {
      const info = fs.lstatSync(directory, { throwIfNoEntry: false });
      if (info === undefined) continue;
      if (!info.isDirectory()) throw new Error("Unverified Teamwork bucket");
      const priority = new Set<string>();
      if (version === 2) {
        try {
          reservations = readBatchReservations(directory, () => {
            coverage = "partial";
          });
          for (const reservation of reservations)
            priority.add(reservation.sessionId);
        } catch {
          coverage = "partial";
        }
      }
      const entries = fs.opendirSync(directory);
      try {
        for (const entry of channelEntries(entries, priority)) {
          const name = typeof entry === "string" ? entry : entry.name;
          if (typeof entry !== "string") {
            if (entry.isSymbolicLink()) {
              coverage = "partial";
              continue;
            }
            if (!entry.isDirectory()) continue;
          }
          if (++channels > maxChannels || bytes >= maxTotalBytes) {
            coverage = "partial";
            break scan;
          }
          try {
            if (
              typeof entry === "string" &&
              !fs.lstatSync(path.join(directory, name)).isDirectory()
            )
              throw new Error("Unverified reserved Teamwork channel");
            const file = eventsPath(name, bucket);
            const fd = fs.openSync(
              file,
              fs.constants.O_RDONLY |
                fs.constants.O_NOFOLLOW |
                fs.constants.O_NONBLOCK,
            );
            try {
              const before = fs.fstatSync(fd);
              if (!before.isFile() || before.size === 0)
                throw new Error("Unverified Teamwork log");
              const head = Buffer.alloc(Math.min(64 * 1024, before.size));
              let headerBytes = 0;
              let end = -1;
              while (
                headerBytes < head.length &&
                bytes + headerBytes < maxTotalBytes
              ) {
                const size = Math.min(
                  4096,
                  head.length - headerBytes,
                  maxTotalBytes - bytes - headerBytes,
                );
                const read = fs.readSync(
                  fd,
                  head,
                  headerBytes,
                  size,
                  headerBytes,
                );
                if (!read) break;
                end = head
                  .subarray(headerBytes, headerBytes + read)
                  .indexOf(10);
                headerBytes += read;
                if (end >= 0) {
                  end += headerBytes - read;
                  break;
                }
              }
              bytes += headerBytes;
              if (end < 0 || end >= headerBytes)
                throw new Error("Missing Teamwork create event");
              const first = JSON.parse(
                head.subarray(0, end).toString("utf8"),
              ) as TeamworkEvent;
              if (!isCreateEvent(first) || first.seq !== 1)
                throw new Error("Invalid Teamwork create event");
              if (first.ownerSessionId !== owner) {
                if (priority.has(name) && !first.ownerSessionId)
                  coverage = "partial";
                continue;
              }
              if (!Number.isFinite(Date.parse(first.ts)))
                throw new Error("Invalid Teamwork creation time");
              if (
                scope === "project" &&
                (first.cwd ? physical(first.cwd) !== root : bucket !== project)
              )
                continue;
              if (name.length > 128)
                throw new Error("Teamwork observation budget exceeded");
              const budget = maxTotalBytes - bytes;
              if (budget <= 0)
                throw new Error("Teamwork observation budget exceeded");
              if (
                version === 1 &&
                (before.size > maxChannelBytes || before.size > budget)
              )
                throw new Error("Teamwork observation budget exceeded");
              const view = readTeamworkLifecycle(
                file,
                fd,
                before,
                version === 1 ? before.size : budget,
              );
              bytes += view.bytes;
              let incomplete = !view.complete;
              if (incomplete && version === 1)
                throw new Error("Incomplete Teamwork observation");
              const lastSeq = view.revision;
              let events: TeamworkEvent[] = view.events;
              let coordination = reduceCoordinationState(events);
              if (version === 2 && coordination.invalidHistory.length) {
                const valid = new Map<string, TeamworkEvent[]>();
                for (const event of events) {
                  if (event.kind !== "coordination") continue;
                  let group = valid.get(event.batchId);
                  if (!group) valid.set(event.batchId, (group = []));
                  group.push(event);
                }
                for (const [batchId, group] of valid)
                  if (reduceCoordinationState(group).invalidHistory.length)
                    valid.delete(batchId);
                events = events.filter(
                  (event) =>
                    event.kind !== "coordination" || valid.has(event.batchId),
                );
                coordination = reduceCoordinationState(events);
                incomplete = true;
              }
              if (incomplete) coverage = "partial";
              if (
                (version === 2
                  ? coordination.invalidHistory
                  : coordination.issues
                ).length
              )
                throw new Error("Invalid Teamwork coordination");
              const base = {
                scope,
                project: bucket,
                channel: name,
                revision: lastSeq ?? 0,
                generation: createHash("sha256")
                  .update(
                    `${bucket}/${name}/${first.ts}/${before.dev}/${before.ino}`,
                  )
                  .digest("hex"),
              } as const;
              const found: Row[] = [];
              const observedAt = Date.now();
              const unresolved = new Set(
                version === 2 ? coordination.unresolvedBatchIds : [],
              );
              const batches = new Map(
                coordination.batches.map((batch) => [
                  batch.batchId,
                  unresolved.has(batch.batchId)
                    ? "RECONCILIATION_REQUIRED"
                    : batch.state,
                ]),
              );
              const plans = new Map(
                coordination.batches.map((batch) => [
                  batch.batchId,
                  batch.planHash,
                ]),
              );
              const channelReservations = (reservations ?? []).filter(
                (entry) => entry.sessionId === name,
              );
              const unverified = new Set<string>();
              for (const reservation of channelReservations) {
                if (plans.get(reservation.batchId) !== reservation.planHash) {
                  unverified.add(reservation.batchId);
                  coverage = "partial";
                } else if (batchOwnerState(reservation) !== "alive") {
                  unverified.add(reservation.batchId);
                }
              }
              const dispositions = new Map<string, CoordinationTeamworkEvent>();
              const executionStarts = new Map<
                string,
                CoordinationTeamworkEvent | null
              >();
              const processExits = new Map<
                string,
                CoordinationTeamworkEvent | null
              >();
              const attemptKey = (
                batch: string,
                plan: string,
                attempt: string,
              ): string => JSON.stringify([batch, plan, attempt]);
              const eventTimes = new Map<number, number>();
              const resumeOrigins = new Map<
                string,
                NonNullable<Row["resumedFrom"]>
              >();
              const codexAttempts = new Map<string, string>();
              const sessionBindings = new Map<string, string | null>();
              const memberKey = (
                batch: string | undefined,
                member: string,
              ): string => JSON.stringify([batch ?? null, member]);
              if (version === 2)
                for (const event of events) {
                  const at = Date.parse(event.ts);
                  if (Number.isFinite(at) && at >= 0)
                    eventTimes.set(event.seq, at);
                  if (
                    event.kind === "coordination" &&
                    event.entity === "batch" &&
                    event.state === "PREPARED" &&
                    typeof event.payload?.resumedBatch === "string" &&
                    typeof event.payload.resumedAttempt === "string"
                  )
                    resumeOrigins.set(event.batchId, {
                      batch: event.payload.resumedBatch,
                      attempt: event.payload.resumedAttempt,
                    });
                  if (
                    event.kind === "coordination" &&
                    event.entity === "teammate" &&
                    event.state === "ASSIGNED" &&
                    event.teammateId &&
                    event.attemptId &&
                    event.payload?.provider === "codex"
                  ) {
                    codexAttempts.set(
                      memberKey(event.batchId, event.teammateId),
                      event.attemptId,
                    );
                  }
                  if (
                    event.kind === "session_bound" &&
                    event.worker &&
                    /^[a-zA-Z0-9_-]{1,128}$/.test(event.sessionId)
                  ) {
                    const key =
                      memberKey(event.batchId, event.worker) +
                      (event.batchId === undefined &&
                      event.spawnSeq !== undefined
                        ? `:${event.spawnSeq}`
                        : "");
                    const prior = sessionBindings.get(key);
                    sessionBindings.set(
                      key,
                      prior === undefined || prior === event.sessionId
                        ? event.sessionId
                        : null,
                    );
                  }
                  if (event.kind === "coordination") {
                    if (
                      event.entity === "assignment" &&
                      event.action === "state_transition" &&
                      event.state === "FINAL_FAILED" &&
                      event.assignmentId
                    )
                      dispositions.set(
                        JSON.stringify([event.batchId, event.assignmentId]),
                        event,
                      );
                    if (
                      event.entity === "attempt" &&
                      event.attemptId &&
                      event.planHash
                    ) {
                      const facts =
                        event.action === "execution_started"
                          ? executionStarts
                          : event.action === "process_exited"
                            ? processExits
                            : undefined;
                      if (facts) {
                        const key = attemptKey(
                          event.batchId,
                          event.planHash,
                          event.attemptId,
                        );
                        facts.set(key, facts.has(key) ? null : event);
                      }
                    }
                  }
                }
              for (const item of coordination.assignments) {
                const { batchId, assignmentId, teammateId } = item;
                const retired = coordination.batches.find(
                  (batch) => batch.batchId === batchId,
                )?.capacityRetired;
                if (
                  retired &&
                  version === 2 &&
                  reservations &&
                  !reservations.some(
                    (entry) =>
                      entry.batchId === batchId && entry.sessionId === name,
                  )
                ) {
                  found.push({
                    ...base,
                    batch: batchId,
                    assignment: assignmentId,
                    member: teammateId ?? null,
                    state: "settled",
                    capacityRetired: true,
                    ...(item.attemptId
                      ? { attempt: item.attemptId, report: "unknown" }
                      : {}),
                  });
                  continue;
                }
                const batchState = batches.get(batchId);
                const state = assignmentStatus[item.state];
                const failureEvent = dispositions.get(
                  JSON.stringify([batchId, assignmentId]),
                );
                const disposition =
                  item.state === "FINAL_FAILED" &&
                  failureEvent?.attemptId === item.attemptId &&
                  (!failureEvent?.planHash ||
                    failureEvent.planHash === plans.get(batchId))
                    ? failureEvent
                    : undefined;
                const detail = disposition?.payload;
                const failure = detail?.failureCategory;
                const report = detail?.reportState;
                const plan = plans.get(batchId);
                const attempt =
                  plan &&
                  item.attemptId &&
                  attemptKey(batchId, plan, item.attemptId);
                const timedOut =
                  state === "settled_failed" &&
                  attempt &&
                  disposition &&
                  item.attemptId === disposition.attemptId &&
                  (!disposition.planHash || disposition.planHash === plan) &&
                  isExecutionBudgetTimeout(
                    disposition,
                    executionStarts.get(attempt),
                    processExits.get(attempt),
                  );
                const endedAt = isFinished(state)
                  ? eventTimes.get(item.lastSeq)
                  : undefined;
                const timing =
                  attempt && !unverified.has(batchId)
                    ? execution(
                        executionStarts.get(attempt),
                        processExits.get(attempt),
                        observedAt,
                        state === "running" &&
                          !incomplete &&
                          batchState !== "RECONCILIATION_REQUIRED" &&
                          batchState !== "SUSPENDED" &&
                          batchState !== "CANCEL_PENDING",
                      )
                    : undefined;
                const key = teammateId && memberKey(batchId, teammateId);
                const codexSessionId =
                  item.attemptId &&
                  key &&
                  codexAttempts.get(key) === item.attemptId &&
                  sessionBindings.get(key);
                found.push({
                  ...base,
                  batch: batchId,
                  assignment: assignmentId,
                  member: teammateId ?? null,
                  ...(version === 2 && item.attemptId
                    ? { attempt: item.attemptId }
                    : {}),
                  ...(codexSessionId ? { codexSessionId } : {}),
                  ...(resumeOrigins.has(batchId)
                    ? { resumedFrom: resumeOrigins.get(batchId) }
                    : {}),
                  ...(endedAt === undefined ? {} : { endedAt }),
                  ...(timing ? { execution: timing } : {}),
                  ...(timedOut
                    ? { termination: "execution_budget_elapsed" as const }
                    : {}),
                  ...(version === 2 && item.state === "ACCEPTED"
                    ? { report: "accepted" as const }
                    : {}),
                  ...(version === 2 && item.state === "AWAITING_REVIEW"
                    ? { report: "awaiting_review" as const }
                    : {}),
                  ...(report === "missing" ||
                  report === "invalid" ||
                  report === "unknown"
                    ? { report }
                    : {}),
                  ...(typeof failure === "string" &&
                  [
                    "capacity",
                    "transport",
                    "rate_limit",
                    "unavailable",
                    "policy",
                    "permission",
                    "unknown",
                  ].includes(failure)
                    ? { failure }
                    : {}),
                  state:
                    !isFinished(state) &&
                    (unverified.has(batchId) ||
                      batchState === "RECONCILIATION_REQUIRED" ||
                      batchState === "SUSPENDED" ||
                      batchState === "CANCEL_PENDING")
                      ? "needs_reconciliation"
                      : state,
                });
              }
              if (version === 2) {
                // Member dispositions can all be terminal before its batch finishes,
                // or while the coordinator still needs recovery. Show one batch
                // marker only when the member rows no longer account for it.
                const activeBatches = new Set(
                  found
                    .filter((row) => !isFinished(row.state))
                    .map((row) => row.batch),
                );
                const receipts = new Map<
                  string,
                  { seq: number; status: unknown }
                >();
                for (const event of events) {
                  if (
                    event.kind === "coordination" &&
                    (event.action === "receipt_recorded" ||
                      event.action === "historical_settled")
                  )
                    receipts.set(event.batchId, {
                      seq: event.seq,
                      status:
                        event.action === "historical_settled"
                          ? "HISTORICAL_SETTLED"
                          : event.payload?.status,
                    });
                }
                for (const batch of coordination.batches) {
                  if (
                    batch.capacityRetired &&
                    reservations &&
                    !channelReservations.some(
                      (entry) => entry.batchId === batch.batchId,
                    )
                  )
                    continue;
                  let state: Status = unresolved.has(batch.batchId)
                    ? "needs_reconciliation"
                    : batchActivity[batch.state];
                  const receipt = receipts.get(batch.batchId);
                  const reservation = channelReservations.find(
                    (entry) => entry.batchId === batch.batchId,
                  );
                  if (unverified.has(batch.batchId))
                    state = "needs_reconciliation";
                  if (
                    isFinished(state) &&
                    (receipt?.status !== batch.state ||
                      receipt.seq < batch.lastSeq ||
                      (receipt.seq === batch.lastSeq &&
                        batch.state !== "HISTORICAL_SETTLED") ||
                      reservation)
                  ) {
                    state = "settling";
                  }
                  if (!isFinished(state) && !activeBatches.has(batch.batchId)) {
                    found.push({
                      ...base,
                      batch: batch.batchId,
                      member: null,
                      assignment: null,
                      state,
                    });
                  }
                }
                // Admission reserves capacity before PREPARED. A reservation alone
                // does not prove dispatch, even when the coordinator PID is alive.
                for (const reservation of channelReservations) {
                  if (
                    batches.has(reservation.batchId) ||
                    activeBatches.has(reservation.batchId)
                  )
                    continue;
                  found.push({
                    ...base,
                    batch: reservation.batchId,
                    member: null,
                    assignment: null,
                    state: "needs_reconciliation",
                  });
                }
              }
              for (const worker of reduceWorkerRegistry(events).workers) {
                const startedAt =
                  worker.activeTurnStartedAt &&
                  Date.parse(worker.activeTurnStartedAt);
                const bindingKey = memberKey(undefined, worker.workerId);
                const codexSessionId =
                  worker.provider === "codex" &&
                  (sessionBindings.has(`${bindingKey}:${worker.spawnSeq}`)
                    ? sessionBindings.get(`${bindingKey}:${worker.spawnSeq}`)
                    : sessionBindings.get(bindingKey));
                found.push({
                  ...base,
                  batch: null,
                  assignment: null,
                  member: worker.workerId,
                  ...(codexSessionId ? { codexSessionId } : {}),
                  ...(version === 2 &&
                  !incomplete &&
                  worker.lifecycle === "running" &&
                  worker.activity === "mid-turn" &&
                  typeof startedAt === "number" &&
                  startedAt > 0 &&
                  startedAt <= observedAt
                    ? {
                        execution: {
                          startedAt,
                          elapsedMs: observedAt - startedAt,
                        },
                      }
                    : {}),
                  ...(version === 2 &&
                  worker.terminal &&
                  eventTimes.has(worker.lastSeq)
                    ? { endedAt: eventTimes.get(worker.lastSeq) }
                    : {}),
                  state:
                    worker.lifecycle === "starting"
                      ? "queued"
                      : worker.lifecycle === "running"
                        ? worker.activity === "mid-turn"
                          ? "running"
                          : "idle"
                        : worker.lifecycle === "done" ||
                            worker.lifecycle === "killed"
                          ? "settled"
                          : "settled_failed",
                });
              }
              if (
                found.some(
                  (row) =>
                    !row.state ||
                    !identity(row.batch) ||
                    !identity(row.member) ||
                    !identity(row.assignment),
                )
              )
                throw new Error("Malformed Teamwork activity row");
              rows.push(...found);
            } finally {
              fs.closeSync(fd);
            }
          } catch (error) {
            if (
              priority.has(name) ||
              (error as NodeJS.ErrnoException).code !== "ENOENT"
            )
              coverage = "partial";
          }
        }
      } finally {
        entries.closeSync();
      }
    } catch {
      coverage = "partial";
    }
  }
  rows.sort(
    (left, right) =>
      Number(isFinished(left.state)) - Number(isFinished(right.state)) ||
      (right.endedAt ?? 0) - (left.endedAt ?? 0) ||
      right.revision - left.revision,
  );
  for (const row of rows) counts[row.state] = (counts[row.state] ?? 0) + 1;
  const current =
    version === 2 ? rows.filter((row) => !isFinished(row.state)) : rows;
  const activeCoverage = current.length > maxRows ? "partial" : coverage;
  const history =
    version === 2
      ? rows.filter(
          (row) =>
            isFinished(row.state) &&
            (historyBatch === undefined ||
              historyBatch ===
                JSON.stringify([
                  row.scope,
                  row.project,
                  row.channel,
                  row.generation,
                  row.batch,
                ])),
        )
      : [];
  return {
    version,
    owner,
    observedAt: Date.now(),
    ...(version === 2
      ? { scanStartedAt, activeCoverage, historyCoverage: coverage }
      : {}),
    coverage:
      version === 2 && activeCoverage === "partial" ? "partial" : coverage,
    counts,
    rows: current.slice(0, maxRows),
    ...(version === 2
      ? {
          history: history.slice(
            (historyPage - 1) * maxRows,
            historyPage * maxRows,
          ),
          historyMore: history.length > historyPage * maxRows,
        }
      : {}),
    more: current.length > maxRows,
  };
}
