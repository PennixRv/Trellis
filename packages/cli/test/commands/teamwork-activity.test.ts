import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GLOBAL_PROJECT_KEY,
  appendEvent,
  projectKey,
  rebuildTeamworkLifecycle,
} from "@pennixrv/trellis-core/teamwork";
import { readTeamworkActivity } from "../../src/commands/teamwork/activity.js";
import { writeBatchReservation } from "../../src/commands/teamwork/batch-reservation.js";

let directory: string;
let cwd: string;
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-activity-"));
  cwd = path.join(directory, "project");
  fs.mkdirSync(cwd);
  vi.stubEnv("TRELLIS_TEAMWORK_ROOT", path.join(directory, "teamwork"));
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(directory, { recursive: true, force: true });
});

function log(
  bucket: string,
  channel: string,
  ownerSessionId: string,
  events: object[],
  createdCwd = cwd,
) {
  const projectDir = path.join(directory, "teamwork", bucket);
  const folder = path.join(projectDir, channel);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(projectDir, ".bucket"), "");
  const file = path.join(folder, "events.jsonl");
  fs.writeFileSync(
    file,
    [{ kind: "create", ownerSessionId, cwd: createdCwd }, ...events]
      .map((event, i) =>
        JSON.stringify({
          seq: i + 1,
          ts: "2026-12-14T02:00:00Z",
          by: "owner",
          ...event,
        }),
      )
      .join("\n") + "\n",
  );
  return file;
}

const assignment = (state: string) => ({
  kind: "coordination",
  action: "state_transition",
  entity: "assignment",
  batchId: "batch",
  assignmentId: "work",
  attemptId: "attempt",
  teammateId: "reviewer",
  state,
});

it("projects new timeout facts and corroborated historical budget expiry, not similar failures", () => {
  const hash = "a".repeat(64);
  const admitted = {
    ...assignment("PREPARED"),
    entity: "batch",
    planHash: hash,
    assignmentId: undefined,
    attemptId: undefined,
    teammateId: undefined,
  };
  const active = ["QUEUED", "ASSIGNED", "EXECUTING"].map(assignment);
  const confirmedAt = Date.parse("2026-12-14T02:00:00Z");
  const start = {
    ...assignment("RUNNING"),
    state: undefined,
    entity: "attempt",
    action: "execution_started",
    planHash: hash,
    payload: { confirmedAt, remainingMs: 300_000 },
  };
  const exit = {
    ...start,
    action: "process_exited",
    assignmentId: undefined,
    payload: { pid: 1 },
    ts: "2026-12-14T02:05:00.065Z",
  };
  const failed = {
    ...assignment("FINAL_FAILED"),
    payload: {
      reason: "member execution budget elapsed",
      reportState: "missing",
    },
  };
  for (const [channel, history] of [
    ["legacy", [start, exit, failed]],
    ["wrong-plan", [start, { ...exit, planHash: "b".repeat(64) }, failed]],
    ["early", [start, { ...exit, ts: "2026-12-14T02:04:59.999Z" }, failed]],
    ["no-exit", [start, failed]],
    [
      "provider",
      [
        start,
        exit,
        {
          ...failed,
          payload: { ...failed.payload, failureCategory: "transport" },
        },
      ],
    ],
    [
      "native",
      [
        {
          ...failed,
          payload: {
            ...failed.payload,
            termination: "execution_budget_elapsed",
          },
        },
      ],
    ],
  ] as const) {
    log(projectKey(cwd), channel, "thread", [admitted, ...active, ...history]);
  }
  const activity = readTeamworkActivity(cwd, "thread", 2);
  const rows = activity.history;
  expect(activity.coverage).toBe("partial");
  expect(rows?.filter((row) => row.assignment === "work")).toHaveLength(5);
  expect(rows?.some((row) => row.channel === "wrong-plan")).toBe(false);
  expect(rows?.find((row) => row.channel === "legacy")?.execution).toEqual({
    startedAt: confirmedAt,
    elapsedMs: 300_065,
  });
  expect(rows?.find((row) => row.channel === "no-exit")?.execution).toEqual({
    startedAt: confirmedAt,
  });
  expect(
    rows
      ?.filter((row) => row.termination)
      .map((row) => row.channel)
      .sort(),
  ).toEqual(["legacy", "native"]);
});

it("measures only the current attempt, excluding review and queued time", () => {
  const planHash = "a".repeat(64);
  const startedAt = Date.parse("2026-12-14T02:00:00Z");
  vi.spyOn(Date, "now").mockReturnValue(startedAt + 60_000);
  const start = {
    ...assignment("EXECUTING"),
    entity: "attempt",
    action: "execution_started",
    state: undefined,
    planHash,
    payload: { confirmedAt: startedAt, remainingMs: 300_000 },
  };
  const events = [
    {
      ...assignment("PREPARED"),
      entity: "batch",
      planHash,
      assignmentId: undefined,
      attemptId: undefined,
      teammateId: undefined,
    },
    ...["QUEUED", "ASSIGNED", "EXECUTING"].map(assignment),
  ];
  const bucket = projectKey(cwd);
  log(bucket, "live", "thread", [...events, start]);
  log(bucket, "lost", "thread", [...events, start]);
  writeBatchReservation(path.join(directory, "teamwork", bucket), {
    schemaVersion: 1,
    sessionId: "lost",
    batchId: "batch",
    planHash,
    ownerPid: process.pid,
    capacity: 1,
  });
  log(bucket, "review", "thread", [
    ...events,
    start,
    {
      ...start,
      action: "process_exited",
      ts: "2026-12-14T02:00:12Z",
      payload: { pid: 1 },
    },
    ...["REPORT_PENDING", "VALIDATING", "AWAITING_REVIEW"].map(assignment),
  ]);
  log(bucket, "old", "thread", [...events, { ...start, attemptId: "earlier" }]);
  const view = readTeamworkActivity(cwd, "thread", 2);
  vi.restoreAllMocks();
  expect(view.rows.find((row) => row.channel === "live")?.execution).toEqual({
    startedAt,
    elapsedMs: 60_000,
  });
  const lost = view.rows.find((row) => row.channel === "lost");
  expect(lost?.state).toBe("needs_reconciliation");
  expect(lost?.execution).toBeUndefined();
  expect(view.rows.find((row) => row.channel === "review")?.execution).toEqual({
    startedAt,
    elapsedMs: 12_000,
  });
  expect(
    view.rows.find((row) => row.channel === "old")?.execution,
  ).toBeUndefined();
  expect(
    readTeamworkActivity(cwd, "thread").rows.some((row) => row.execution),
  ).toBe(false);
});

it("includes a valid dot-prefixed session in owner activity", () => {
  log(projectKey(cwd), ".visible", "thread", [
    { kind: "spawned", as: "worker", provider: "codex" },
  ]);
  const view = readTeamworkActivity(cwd, "thread", 2);
  expect(view.rows.some((row) => row.channel === ".visible")).toBe(true);
});

it("times the interactive turn, not the worker lifetime, and stops when idle", () => {
  const startedAt = Date.parse("2026-12-14T02:00:00Z");
  const events = [
    {
      kind: "spawned",
      as: "worker",
      provider: "codex",
      ts: "2026-12-14T01:00:00Z",
    },
    { kind: "message", by: "main", to: "worker", text: "work" },
    { kind: "turn_started", worker: "worker", turnId: "turn", inputSeq: 3 },
  ];
  const bucket = projectKey(cwd);
  log(bucket, "live", "thread", events);
  log(bucket, "idle", "thread", [
    ...events,
    {
      kind: "turn_finished",
      worker: "worker",
      turnId: "turn",
      inputSeq: 3,
      outcome: "done",
    },
  ]);
  const view = readTeamworkActivity(cwd, "thread", 2);
  expect(
    view.rows.find((row) => row.channel === "live")?.execution,
  ).toMatchObject({ startedAt });
  expect(
    view.rows.find((row) => row.channel === "idle")?.execution,
  ).toBeUndefined();
});

it("projects only the exact unambiguous Codex binding for a teammate attempt", () => {
  const active = ["QUEUED", "ASSIGNED", "EXECUTING"].map(assignment);
  const agent = {
    ...assignment("ASSIGNED"),
    entity: "teammate",
    payload: { provider: "codex" },
  };
  const binding = {
    kind: "session_bound",
    batchId: "batch",
    worker: "reviewer",
    sessionId: "codex-session",
  };
  const bucket = projectKey(cwd);
  log(bucket, "codex", "thread", [...active, agent, binding]);
  log(bucket, "other-provider", "thread", [
    ...active,
    { ...agent, payload: { provider: "claude" } },
    binding,
  ]);
  log(bucket, "ambiguous", "thread", [
    ...active,
    agent,
    binding,
    { ...binding, sessionId: "other-session" },
  ]);
  const v2 = readTeamworkActivity(cwd, "thread", 2);
  expect(v2.coverage).toBe("partial");
  expect(
    v2.rows
      .filter((row) => row.codexSessionId)
      .map((row) => [row.channel, row.codexSessionId]),
  ).toEqual([["codex", "codex-session"]]);
  expect(
    readTeamworkActivity(cwd, "thread").rows.some((row) => row.codexSessionId),
  ).toBe(false);
});

it("shows submitted work as awaiting review until native acceptance; preserves separate channel identity", () => {
  const events = [
    "QUEUED",
    "ASSIGNED",
    "EXECUTING",
    "REPORT_PENDING",
    "VALIDATING",
    "AWAITING_REVIEW",
  ].map(assignment);
  log(projectKey(cwd), "same-name", "thread", events);
  log(GLOBAL_PROJECT_KEY, "same-name", "thread", events);
  log(projectKey(cwd), "other-owner", "other", events);
  log(
    "old-project",
    "other-project",
    "thread",
    events,
    path.join(directory, "other"),
  );
  const ready = readTeamworkActivity(cwd, "thread");
  expect(ready.coverage).toBe("complete");
  expect(ready.counts).toMatchObject({ awaiting_review: 2, settled: 0 });
  expect(ready.rows.map((row) => row.scope).sort()).toEqual([
    "global",
    "project",
  ]);
  expect(
    ready.rows.every(
      (row) => row.assignment === "work" && row.member === "reviewer",
    ),
  ).toBe(true);
  log(projectKey(cwd), "same-name", "thread", [
    ...events,
    assignment("ACCEPTED"),
  ]);
  expect(readTeamworkActivity(cwd, "thread").counts).toMatchObject({
    awaiting_review: 1,
    settled: 1,
  });
});

it("reports incomplete coverage without dropping an independent, owned channel", () => {
  const bad = log(projectKey(cwd), "incomplete", "thread", []);
  fs.appendFileSync(bad, '{"seq":2');
  log(GLOBAL_PROJECT_KEY, "good", "thread", [assignment("QUEUED")]);
  const result = readTeamworkActivity(cwd, "thread");
  expect(result.coverage).toBe("partial");
  expect(result.rows).toHaveLength(1);
  expect(result.rows[0]).toMatchObject({ channel: "good", state: "queued" });
});

it("backfills old large logs without allowing progress to hide known lifecycle", () => {
  const prepared = {
    kind: "coordination",
    action: "state_transition",
    entity: "batch",
    batchId: "batch",
    state: "PREPARED",
  };
  const failed = {
    ...assignment("FINAL_FAILED"),
    payload: { reportState: "missing", failureCategory: "policy" },
  };
  const file = log(projectKey(cwd), "long", "thread", [
    prepared,
    assignment("QUEUED"),
    ...Array.from({ length: 25000 }, () => ({
      kind: "progress",
      text: "x".repeat(155),
    })),
    failed,
  ]);
  expect(fs.statSync(file).size).toBeGreaterThan(2 * 1024 * 1024);
  const result = readTeamworkActivity(cwd, "thread", 2);
  expect(result).toMatchObject({
    coverage: "complete",
    activeCoverage: "complete",
    historyCoverage: "complete",
  });
  expect(result.history).toEqual([
    expect.objectContaining({
      channel: "long",
      report: "missing",
      failure: "policy",
      state: "settled_failed",
      endedAt: Date.parse("2026-12-14T02:00:00Z"),
    }),
  ]);
  expect(result.rows).toContainEqual(
    expect.objectContaining({ batch: "batch", state: "queued" }),
  );
});

it("rebuilds one bounded page at a time and keeps canonical events intact", async () => {
  const bucket = projectKey(cwd);
  const file = log(bucket, "older", "thread", [
    assignment("QUEUED"),
    ...Array.from({ length: 10_000 }, () => ({
      kind: "progress",
      text: "x".repeat(900),
    })),
    assignment("FINAL_FAILED"),
  ]);
  const source = fs.readFileSync(file);
  expect(source.length).toBeGreaterThan(8 * 1024 * 1024);
  expect(readTeamworkActivity(cwd, "thread", 2).historyCoverage).toBe(
    "partial",
  );
  await expect(
    rebuildTeamworkLifecycle("older", bucket, "wrong-owner"),
  ).rejects.toThrow(/owner/);
  const first = await rebuildTeamworkLifecycle("older", bucket, "thread");
  expect(first).toMatchObject({ complete: false, progressed: true });
  const last = await rebuildTeamworkLifecycle("older", bucket, "thread");
  expect(last).toMatchObject({ complete: true, progressed: true });
  expect(last.lastSeq).toBe(10_003);
  expect(fs.readFileSync(file).equals(source)).toBe(true);
  await appendEvent(
    "older",
    { kind: "progress", by: "reviewer", text: "transient output" },
    bucket,
  );
  expect(fs.statSync(`${file}.lifecycle`).size).toBeLessThan(1024);
  expect(readTeamworkActivity(cwd, "thread", 2)).toMatchObject({
    activeCoverage: "complete",
    historyCoverage: "complete",
    history: [expect.objectContaining({ state: "settled_failed" })],
  });
  fs.appendFileSync(file, '{"seq":10005');
  expect(readTeamworkActivity(cwd, "thread", 2).activeCoverage).toBe("partial");
});

it("retains proven rows in the same channel when a sibling batch and the tail are damaged", () => {
  const file = log(projectKey(cwd), "partial", "thread", [
    assignment("QUEUED"),
    assignment("FINAL_FAILED"),
    { ...assignment("ACCEPTED"), batchId: "damaged" },
  ]);
  fs.appendFileSync(file, '{"seq":5');
  expect(readTeamworkActivity(cwd, "thread", 2)).toMatchObject({
    coverage: "partial",
    history: [
      expect.objectContaining({ batch: "batch", state: "settled_failed" }),
    ],
  });
});

it("keeps a pre-PREPARED reservation visible beside a live worker without attributing it to another owner", () => {
  const bucket = projectKey(cwd);
  const folder = path.join(directory, "teamwork", bucket);
  log(bucket, "mixed", "thread", [
    assignment("QUEUED"),
    assignment("ASSIGNED"),
    assignment("EXECUTING"),
  ]);
  log(bucket, "foreign", "other", []);
  for (const sessionId of ["mixed", "foreign"]) {
    writeBatchReservation(folder, {
      schemaVersion: 1,
      sessionId,
      batchId: "reserved",
      planHash: "a".repeat(64),
      ownerPid: process.pid,
      capacity: 1,
    });
  }
  const view = readTeamworkActivity(cwd, "thread", 2);
  expect(view.rows.map((row) => [row.channel, row.batch, row.state])).toEqual([
    ["mixed", "batch", "running"],
    ["mixed", "reserved", "needs_reconciliation"],
  ]);
  expect(view.activeCoverage).toBe("partial");
});

it("keeps valid reservations visible when a sibling reservation is malformed", () => {
  const bucket = projectKey(cwd);
  const folder = path.join(directory, "teamwork", bucket);
  log(bucket, "mixed", "thread", []);
  writeBatchReservation(folder, {
    schemaVersion: 1,
    sessionId: "mixed",
    batchId: "held",
    planHash: "a".repeat(64),
    ownerPid: process.pid,
    capacity: 1,
  });
  fs.writeFileSync(path.join(folder, ".malformed.batch-reservation.json"), "{");
  const view = readTeamworkActivity(cwd, "thread", 2);
  expect(view.coverage).toBe("partial");
  expect(view.rows).toMatchObject([
    { batch: "held", state: "needs_reconciliation" },
  ]);
});

it("marks missing reserved sessions partial and never invents an owner for them", () => {
  const bucket = projectKey(cwd);
  const folder = path.join(directory, "teamwork", bucket);
  log(bucket, "known", "thread", [assignment("QUEUED")]);
  writeBatchReservation(folder, {
    schemaVersion: 1,
    sessionId: "missing",
    batchId: "reserved",
    planHash: "a".repeat(64),
    ownerPid: process.pid,
    capacity: 1,
  });
  const view = readTeamworkActivity(cwd, "thread", 2);
  expect(view.activeCoverage).toBe("partial");
  expect(view.rows.map((row) => row.channel)).toEqual(["known"]);
});

it("does not let an active assignment mask a reservation for a different plan", () => {
  const bucket = projectKey(cwd);
  log(bucket, "mismatched", "thread", [
    {
      kind: "coordination",
      action: "state_transition",
      entity: "batch",
      batchId: "batch",
      state: "PREPARED",
      planHash: "a".repeat(64),
    },
    assignment("QUEUED"),
    assignment("ASSIGNED"),
    assignment("EXECUTING"),
  ]);
  writeBatchReservation(path.join(directory, "teamwork", bucket), {
    schemaVersion: 1,
    sessionId: "mismatched",
    batchId: "batch",
    planHash: "b".repeat(64),
    ownerPid: process.pid,
    capacity: 1,
  });
  const view = readTeamworkActivity(cwd, "thread", 2);
  expect(view.activeCoverage).toBe("partial");
  expect(
    view.rows.some(
      (row) => row.batch === "batch" && row.state === "needs_reconciliation",
    ),
  ).toBe(true);
});

it("does not hide a held batch whose start precedes extensive output", () => {
  const bucket = projectKey(cwd);
  log(bucket, "long", "thread", [
    {
      kind: "coordination",
      action: "state_transition",
      entity: "batch",
      batchId: "old",
      state: "PREPARED",
      planHash: "a".repeat(64),
    },
    ...Array.from({ length: 2400 }, () => ({
      kind: "message",
      text: "x".repeat(1024),
    })),
  ]);
  writeBatchReservation(path.join(directory, "teamwork", bucket), {
    schemaVersion: 1,
    sessionId: "long",
    batchId: "old",
    planHash: "a".repeat(64),
    ownerPid: process.pid,
    capacity: 1,
  });
  expect(readTeamworkActivity(cwd, "thread", 2)).toMatchObject({
    coverage: "complete",
    rows: [
      expect.objectContaining({ batch: "old", state: "needs_reconciliation" }),
    ],
  });
});

it("pages terminal history separately without changing the activity counts", () => {
  const rows = Array.from({ length: 129 }, (_, index) =>
    ["QUEUED", "FINAL_FAILED"].map((state) => ({
      ...assignment(state),
      assignmentId: `work-${index}`,
      attemptId: `attempt-${index}`,
      teammateId: `member-${index}`,
    })),
  ).flat();
  rows.push({ ...assignment("QUEUED"), assignmentId: "current", attemptId: "current-attempt", teammateId: "current-member" });
  log(projectKey(cwd), "history", "thread", rows);
  const first = readTeamworkActivity(cwd, "thread", 2);
  const second = readTeamworkActivity(cwd, "thread", 2, 2);
  expect(first.history).toHaveLength(128);
  expect(first.historyMore).toBe(true);
  expect(second.history).toHaveLength(1);
  expect(second.historyMore).toBe(false);
  expect(second.counts.settled_failed).toBe(129);
  expect(first.rows).toEqual([expect.objectContaining({ assignment: "current", state: "queued" })]);
  expect(first.more).toBe(false);
  expect(first.activeCoverage).toBe("complete");
  expect(second.rows).toEqual(first.rows);
  expect(first.counts.queued).toBe(1);
  expect(
    first.history?.some(
      (row) => row.assignment === second.history?.[0].assignment,
    ),
  ).toBe(false);
});

it("marks a truncated active list partial independently of a complete history page", () => {
  log(projectKey(cwd), "current", "thread", Array.from({ length: 201 }, (_, index) => ({
    ...assignment("QUEUED"), assignmentId: `work-${index}`, attemptId: `attempt-${index}`, teammateId: `member-${index}`,
  })));
  const view = readTeamworkActivity(cwd, "thread", 2);
  expect(view.rows).toHaveLength(128);
  expect(view.counts.queued).toBe(201);
  expect(view.more).toBe(true);
  expect(view.activeCoverage).toBe("partial");
  expect(view.historyCoverage).toBe("complete");
  expect(view.history).toEqual([]);
});

it("v2 keeps a settling or blocked batch visible after all individual rows become terminal", () => {
  const batch = (state: string) => ({
    kind: "coordination",
    action: "state_transition",
    entity: "batch",
    batchId: "batch",
    state,
  });
  const start = ["PREPARED", "VALIDATING_PLAN", "RUNNING"].map(batch);
  const failed = ["QUEUED", "FINAL_FAILED"].map(assignment);
  const bucket = projectKey(cwd);
  log(bucket, "batch-lifecycle", "thread", [
    ...start,
    ...failed,
    batch("SETTLING"),
  ]);
  const original = readTeamworkActivity(cwd, "thread");
  expect(original.version).toBe(1);
  expect(original.counts).not.toHaveProperty("settling");
  expect(original.rows.map((row) => row.state)).toEqual(["settled_failed"]);
  const settling = readTeamworkActivity(cwd, "thread", 2);
  expect(settling.coverage).toBe("complete");
  expect(settling.rows[0]).toMatchObject({
    batch: "batch",
    assignment: null,
    member: null,
    state: "settling",
  });
  log(bucket, "batch-lifecycle", "thread", [
    ...start,
    ...failed,
    batch("SETTLING"),
    batch("RECONCILIATION_REQUIRED"),
    {
      kind: "coordination",
      action: "reconciliation_required",
      entity: "batch",
      batchId: "batch",
      reason: "provider exit unknown",
    },
  ]);
  const recovery = readTeamworkActivity(cwd, "thread", 2);
  expect(recovery.coverage).toBe("complete");
  expect(recovery.counts).toMatchObject({
    needs_reconciliation: 1,
    settled_failed: 1,
  });
  log(bucket, "batch-lifecycle", "thread", [
    ...start,
    ...failed,
    batch("SETTLING"),
    batch("SETTLED_WITH_FAILURE"),
  ]);
  expect(readTeamworkActivity(cwd, "thread", 2).counts.settling).toBe(1);
  const receipt = {
    kind: "coordination",
    action: "receipt_recorded",
    entity: "batch",
    batchId: "batch",
    receiptId: "batch:review:opaque",
    payload: { status: "SETTLED_WITH_FAILURE" },
  };
  log(bucket, "batch-lifecycle", "thread", [
    ...start,
    ...failed,
    batch("SETTLING"),
    batch("SETTLED_WITH_FAILURE"),
    receipt,
  ]);
  const settled = readTeamworkActivity(cwd, "thread", 2);
  expect(settled.rows).toEqual([]);
  expect(settled.history?.map((row) => row.state)).toEqual(["settled_failed"]);
});
