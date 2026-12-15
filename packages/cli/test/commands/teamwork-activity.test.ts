import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  GLOBAL_PROJECT_KEY,
  projectKey,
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

it("retains a complete recent batch beyond the channel history limit", () => {
  const prepared = { kind: "coordination", action: "state_transition", entity: "batch",
    batchId: "batch", state: "PREPARED" };
  const failed = { ...assignment("FINAL_FAILED"), payload: { reportState: "missing", failureCategory: "policy" } };
  const file = log(projectKey(cwd), "long", "thread", [
    ...Array.from({ length: 2400 }, () => ({ kind: "message", text: "x".repeat(1024) })),
    prepared, assignment("QUEUED"), failed,
  ]);
  expect(fs.statSync(file).size).toBeGreaterThan(2 * 1024 * 1024);
  const result = readTeamworkActivity(cwd, "thread", 2);
  expect(result.coverage).toBe("partial");
  expect(result.history).toEqual([expect.objectContaining({
    channel: "long", report: "missing", failure: "policy", state: "settled_failed",
  })]);
  expect(result.rows).toContainEqual(expect.objectContaining({ batch: "batch", state: "queued" }));
});

it("does not hide a held batch whose start is older than the available tail", () => {
  const bucket = projectKey(cwd);
  log(bucket, "long", "thread", [
    { kind: "coordination", action: "state_transition", entity: "batch", batchId: "old", state: "PREPARED" },
    ...Array.from({ length: 2400 }, () => ({ kind: "message", text: "x".repeat(1024) })),
  ]);
  writeBatchReservation(path.join(directory, "teamwork", bucket), {
    schemaVersion: 1, sessionId: "long", batchId: "old", planHash: "a".repeat(64),
    ownerPid: process.pid, capacity: 1,
  });
  expect(readTeamworkActivity(cwd, "thread", 2)).toMatchObject({
    coverage: "partial",
    rows: [expect.objectContaining({ batch: "old", state: "needs_reconciliation" })],
  });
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
    { kind: "coordination", action: "reconciliation_required", entity: "batch", batchId: "batch", reason: "provider exit unknown" },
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
  const receipt = { kind: "coordination", action: "receipt_recorded", entity: "batch",
    batchId: "batch", receiptId: "batch:review:opaque", payload: { status: "SETTLED_WITH_FAILURE" } };
  log(bucket, "batch-lifecycle", "thread", [
    ...start, ...failed, batch("SETTLING"), batch("SETTLED_WITH_FAILURE"), receipt,
  ]);
  expect(
    readTeamworkActivity(cwd, "thread", 2).rows.map((row) => row.state),
  ).toEqual(["settled_failed"]);
});
