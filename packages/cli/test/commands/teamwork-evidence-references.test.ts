import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inspectEvidenceReferences } from "../../src/commands/teamwork/evidence-references.js";

vi.mock("node:child_process", { spy: true });

let root: string;
let task: string;
let report: string;
let worklog: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-evidence-"));
  task = path.join(root, ".trellis/tasks/completed/2026-11/11-12-evidence");
  fs.mkdirSync(task, { recursive: true });
  report = path.join(task, "teammates/batch/work/attempts/attempt/report.json");
  worklog = path.join(path.dirname(report), "worklog.md");
  fs.mkdirSync(path.dirname(report), { recursive: true });
  fs.writeFileSync(report, "{}");
  fs.writeFileSync(worklog, "work log");
  fs.writeFileSync(
    path.join(task, "task.json"),
    JSON.stringify({ status: "completed" }),
  );
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function wideSources(): string {
  const directory = path.join(root, ".trellis", "spec");
  fs.mkdirSync(directory);
  for (let index = 0; index < 10_050; index++)
    fs.writeFileSync(
      path.join(directory, `${String(index).padStart(5, "0")}.md`),
      "source\n",
    );
  return directory;
}

it("finishes a native paged scan and binds confirmation to all previously read sources", async () => {
  const directory = wideSources();
  fs.writeFileSync(
    path.join(directory, "zz-reference.json"),
    JSON.stringify({ evidence_refs: [report] }),
  );
  const options = {
    operation: "artifacts" as const,
    input: { batch: "original" },
  };
  const first = await inspectEvidenceReferences(
    root,
    [report],
    undefined,
    options,
  );
  expect(first.complete).toBe(false);
  expect(first.scan?.complete).toBe(false);
  expect(first.issues).toContain(
    "Evidence scan is incomplete; continue the exact native scan cursor before confirmation",
  );
  const cursor = first.scan?.next_cursor;
  if (!cursor) throw new Error("missing original continuation");
  await expect(
    inspectEvidenceReferences(root, [report], undefined, {
      ...options,
      continue: cursor,
      stage: "confirm",
    }),
  ).rejects.toThrow("inputs or project changed");
  await expect(
    inspectEvidenceReferences(root, [worklog], undefined, {
      ...options,
      continue: cursor,
    }),
  ).rejects.toThrow("inputs or project changed");
  const completed = await inspectEvidenceReferences(root, [report], undefined, {
    ...options,
    continue: cursor,
  });
  expect(completed.complete).toBe(true);
  expect(completed.scan?.next_cursor).toBeNull();
  expect(completed.protected).toContainEqual(
    expect.objectContaining({
      source: path.join(".trellis", "spec", "zz-reference.json"),
      target: report,
    }),
  );
  await expect(
    inspectEvidenceReferences(root, [report], undefined, {
      ...options,
      continue: cursor,
    }),
  ).rejects.toThrow("missing or expired");
  let confirmation = await inspectEvidenceReferences(
    root,
    [report],
    undefined,
    { ...options, stage: "confirm" },
  );
  while (confirmation.scan?.next_cursor)
    confirmation = await inspectEvidenceReferences(root, [report], undefined, {
      ...options,
      stage: "confirm",
      continue: confirmation.scan.next_cursor,
    });
  expect(confirmation.complete).toBe(true);
  expect(confirmation.scopeFingerprint).toBe(completed.scopeFingerprint);
});

it.each(["changed-content", "added-member", "replaced-file"])(
  "rechecks the whole earlier scope before finishing confirmation: %s",
  async (condition) => {
    wideSources();
    const options = {
      operation: "artifacts" as const,
      stage: "confirm" as const,
      input: { batch: "original", confirmation: "original-confirmation" },
    };
    const first = await inspectEvidenceReferences(
      root,
      [report],
      undefined,
      options,
    );
    const cursor = first.scan?.next_cursor;
    if (!cursor)
      throw new Error("fixture did not reach a confirmation continuation");
    const original = path.join(task, "task.json");
    if (condition === "added-member")
      fs.writeFileSync(
        path.join(task, "new-reference.json"),
        JSON.stringify({ evidence_refs: [report] }),
      );
    else {
      if (condition === "replaced-file")
        fs.renameSync(original, original + ".original");
      fs.writeFileSync(
        original,
        JSON.stringify({ status: "completed", changed: true }),
      );
    }
    await expect(
      inspectEvidenceReferences(root, [report], undefined, {
        ...options,
        continue: cursor,
      }),
    ).rejects.toThrow(/confirmation/);
    expect(fs.existsSync(report)).toBe(true);
  },
);

it.each(["omitted-scope", "removed-edge"])(
  "does not use an editable checkpoint as evidence of a completed safe graph: %s",
  async (condition) => {
    wideSources();
    fs.writeFileSync(
      path.join(task, "accepted.json"),
      JSON.stringify({ evidence_refs: [report] }),
    );
    const options = {
      operation: "artifacts" as const,
      stage: "confirm" as const,
      input: { confirmation: "original-confirmation" },
    };
    const first = await inspectEvidenceReferences(
      root,
      [report],
      undefined,
      options,
    );
    const cursor = first.scan?.next_cursor;
    if (!cursor)
      throw new Error("fixture did not create its native checkpoint");
    const file = path.join(
      root,
      ".trellis",
      ".runtime",
      "teamwork-evidence-scans",
      `${cursor.slice("refscan.".length)}.json`,
    );
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (condition === "omitted-scope")
      state.walk.inventory = state.walk.inventory.filter(
        (entry: { path: string }) =>
          entry.path !== path.join(".trellis", "tasks"),
      );
    else state.protected = [];
    fs.writeFileSync(file, JSON.stringify(state));
    if (condition === "omitted-scope")
      await expect(
        inspectEvidenceReferences(root, [report], undefined, {
          ...options,
          continue: cursor,
        }),
      ).rejects.toThrow("scope inventory");
    else {
      const completed = await inspectEvidenceReferences(
        root,
        [report],
        undefined,
        { ...options, continue: cursor },
      );
      expect(completed.complete).toBe(true);
      expect(completed.protected).toContainEqual(
        expect.objectContaining({
          source: path.relative(root, path.join(task, "accepted.json")),
          target: report,
        }),
      );
    }
  },
);

it("does not infer that an unrelated malformed document has no hard references", async () => {
  fs.writeFileSync(path.join(task, "unrelated.json"), '{"unrelated":');
  const checked = await inspectEvidenceReferences(root, [report]);
  expect(checked.complete).toBe(false);
  expect(checked.issues.some((issue) => issue.includes("unrelated.json"))).toBe(
    true,
  );
});

it("can page root Markdown in an ordinary project without invalidating its own native checkpoint", async () => {
  fs.rmSync(path.join(root, ".trellis"), { recursive: true });
  for (let index = 0; index < 10_050; index++)
    fs.writeFileSync(
      path.join(root, `${String(index).padStart(5, "0")}.md`),
      "source",
    );
  const first = await inspectEvidenceReferences(root, []);
  expect(first.scan?.complete).toBe(false);
  if (!first.scan?.next_cursor) throw new Error("missing native continuation");
  const complete = await inspectEvidenceReferences(root, [], undefined, {
    continue: first.scan.next_cursor,
  });
  expect(complete.complete).toBe(true);
  let confirmation = await inspectEvidenceReferences(root, [], undefined, {
    stage: "confirm",
  });
  while (confirmation.scan?.next_cursor)
    confirmation = await inspectEvidenceReferences(root, [], undefined, {
      stage: "confirm",
      continue: confirmation.scan.next_cursor,
    });
  expect(confirmation.complete).toBe(true);
  expect(confirmation.scopeFingerprint).toBe(complete.scopeFingerprint);
});

it("keeps invalid UTF-8 as a named document failure instead of binding replacement characters", async () => {
  fs.writeFileSync(
    path.join(task, "invalid.json"),
    Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125]),
  );
  const checked = await inspectEvidenceReferences(root, [report]);
  expect(checked.complete).toBe(false);
  expect(checked.issues.some((issue) => issue.includes("invalid.json"))).toBe(
    true,
  );
});

it("protects persisted result artifacts and worklogs while retaining weak inventory mentions separately", async () => {
  fs.writeFileSync(
    path.join(task, "result.json"),
    JSON.stringify({
      kind: "trellis_result",
      association: { sessionId: "session" },
      reports: [
        {
          artifact: { path: report, sha256: "a".repeat(64) },
          worklogPath: worklog,
        },
      ],
    }),
  );
  fs.writeFileSync(
    path.join(root, "inventory.md"),
    `Files: ${report}, ${worklog}`,
  );
  const checked = await inspectEvidenceReferences(
    root,
    [report, worklog],
    "session",
  );
  expect(checked.complete).toBe(true);
  expect(new Set(checked.protected.map((item) => item.target))).toEqual(
    new Set([report, worklog, "session:session"]),
  );
  expect(checked.mentions.some((item) => item.source === "inventory.md")).toBe(
    true,
  );
});

it("resolves task-relative accepted evidence and preserves self edges for retirement cycle protection", async () => {
  fs.writeFileSync(
    path.join(task, "task.json"),
    JSON.stringify({
      meta: {
        phases: { accepted: { artifact_refs: [path.relative(task, report)] } },
      },
    }),
  );
  fs.writeFileSync(
    report,
    JSON.stringify({
      artifact: { path: report },
      worklogPath: path.relative(task, worklog),
    }),
  );
  const checked = await inspectEvidenceReferences(root, [report, worklog]);
  expect(checked.protected).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ target: report, role: "artifact_refs" }),
      expect.objectContaining({ target: worklog, role: "worklogPath" }),
    ]),
  );
  expect(
    checked.protected.some(
      (item) => item.target === report && item.source.endsWith("report.json"),
    ),
  ).toBe(true);
});

it("retains the task-relative original plan required by a derived recovery", async () => {
  const parent = path.join(task, "original-plan.json");
  fs.writeFileSync(parent, "{}");
  fs.writeFileSync(
    path.join(task, "derived.json"),
    JSON.stringify({
      retry_of: {
        batch_id: "old",
        plan_hash: "a".repeat(64),
        plan_path: "original-plan.json",
      },
    }),
  );
  const checked = await inspectEvidenceReferences(root, [parent]);
  expect(checked.complete).toBe(true);
  expect(checked.protected).toContainEqual(
    expect.objectContaining({
      target: parent,
      role: "plan_path",
    }),
  );
});

it("distinguishes evidence links from inventory links", async () => {
  fs.writeFileSync(path.join(root, "inventory.md"), `[inventory](${report})\n`);
  expect(
    (await inspectEvidenceReferences(root, [report])).protected,
  ).toHaveLength(0);
  fs.writeFileSync(path.join(root, "accepted.md"), `[报告证据](${report})\n`);
  expect((await inspectEvidenceReferences(root, [report])).protected).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ role: "document-link", target: report }),
    ]),
  );
});

it.each(["absolute", "project-relative"] as const)(
  "resolves an old %s evidence path through the archived task location",
  async (format) => {
    const taskName = "11-12-evidence";
    const archivedTask = path.join(
      root,
      ".trellis/tasks/completed/2026-11",
      taskName,
    );
    const oldTask = path.join(root, ".trellis/tasks/in_progress", taskName);
    fs.mkdirSync(archivedTask, { recursive: true });
    fs.writeFileSync(
      path.join(archivedTask, "task.json"),
      JSON.stringify({ status: "completed", id: taskName }),
    );
    const archivedReport = path.join(
      archivedTask,
      "teammates/batch/work/attempts/attempt/report.json",
    );
    fs.mkdirSync(path.dirname(archivedReport), { recursive: true });
    fs.writeFileSync(archivedReport, "{}");
    const oldReport = path.join(
      oldTask,
      "teammates/batch/work/attempts/attempt/report.json",
    );
    fs.writeFileSync(
      path.join(archivedTask, "result.json"),
      JSON.stringify({
        reports: [
          {
            artifact: {
              path:
                format === "absolute"
                  ? oldReport
                  : path.relative(root, oldReport),
            },
          },
        ],
      }),
    );

    const checked = await inspectEvidenceReferences(root, [archivedReport]);
    expect(checked.complete).toBe(true);
    expect(checked.protected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: archivedReport,
          role: "artifact",
        }),
      ]),
    );
  },
);

it("blocks cleanup when an old task path matches two retained task folders", async () => {
  const oldReport = path.join(
    root,
    ".trellis/tasks/in_progress/11-12-evidence",
    path.relative(task, report),
  );
  const secondTask = path.join(
    root,
    ".trellis/tasks/completed/2027-11/11-12-evidence",
  );
  const secondReport = path.join(secondTask, path.relative(task, report));
  fs.mkdirSync(path.dirname(secondReport), { recursive: true });
  fs.writeFileSync(path.join(secondTask, "task.json"), "{}");
  fs.writeFileSync(secondReport, "{}");
  fs.writeFileSync(
    path.join(task, "result.json"),
    JSON.stringify({
      reports: [{ artifact: { path: oldReport } }],
    }),
  );

  const checked = await inspectEvidenceReferences(root, [report, secondReport]);
  expect(checked.complete).toBe(false);
  expect(checked.issues).toContain(
    `Ambiguous archived evidence reference: ${path.relative(root, oldReport)}`,
  );
});

it("retains session events while native attempt evidence still needs replay, without making a plan locator permanent", async () => {
  fs.writeFileSync(
    path.join(task, "plan.json"),
    JSON.stringify({
      schema_version: 2,
      session_id: "session",
      batch_id: "batch",
      plan_hash: "a".repeat(64),
      assignments: [{ brief_path: "teammates/batch/work/brief.json" }],
    }),
  );
  expect(
    (await inspectEvidenceReferences(root, [], "session")).protected,
  ).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ role: "retained-attempt-evidence" }),
    ]),
  );
  fs.unlinkSync(report);
  fs.unlinkSync(worklog);
  const checked = await inspectEvidenceReferences(root, [], "session");
  expect(checked.protected).toHaveLength(0);
  expect(checked.mentions).toEqual(
    expect.arrayContaining([expect.objectContaining({ role: "plan-locator" })]),
  );
});

it("preserves a matching malformed dependency and reports redirected evidence scope", async () => {
  fs.writeFileSync(path.join(task, "broken.json"), `{ "artifact": "${report}"`);
  expect((await inspectEvidenceReferences(root, [report])).complete).toBe(
    false,
  );
  fs.unlinkSync(path.join(task, "broken.json"));
  fs.symlinkSync(task, path.join(root, "docs"), "dir");
  const checked = await inspectEvidenceReferences(root, [report]);
  expect(checked.complete).toBe(false);
  expect(checked.issues.join(" ")).toMatch(/Redirected|symlink/);
});

it("protects references from the handoff owner and fails closed on missing, mismatched or damaged input", async () => {
  const directory = path.join(root, ".trellis/session-handoffs");
  fs.mkdirSync(directory, { recursive: true });
  const identifier = "20261112T034906500836Z";
  const archive = path.join(directory, `${identifier}.zip`);
  fs.writeFileSync(archive, "");
  const handoff = path.join(
    path.relative(root, directory),
    identifier,
    "session-handoff.json",
  );
  const receipt = {
    operation: "references",
    status: "ready",
    handoff_id: identifier,
    projection_version: 1,
    core: {
      handoff_id: identifier,
      kind: "pennix-session-handoff",
      project: { name: path.basename(root) },
      references: [report],
    },
  };
  const read = vi.mocked(spawnSync);
  try {
    const output = {
      status: 0,
      pid: 1,
      signal: null,
      output: [],
      stderr: Buffer.alloc(0),
      stdout: JSON.stringify(receipt),
    };
    read.mockReturnValueOnce(output);
    const checked = await inspectEvidenceReferences(root, [report]);
    expect(checked.complete).toBe(true);
    expect(read).toHaveBeenCalledWith(
      "python3",
      [
        expect.stringMatching(/pennix-session-handoff\/scripts\/handoff\.py$/),
        "--project-root",
        root,
        "references",
        "--handoff",
        handoff,
      ],
      expect.any(Object),
    );
    expect(checked.protected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          target: report,
          source: path.relative(root, archive),
        }),
      ]),
    );
    for (const invalid of [
      { ...output, status: 2 },
      { ...output, stdout: "not a receipt" },
      {
        ...output,
        stdout: JSON.stringify({ ...receipt, handoff_id: "different" }),
      },
      {
        ...output,
        stdout: JSON.stringify({ ...receipt, projection_version: 2 }),
      },
    ]) {
      read.mockReturnValueOnce(invalid);
      expect((await inspectEvidenceReferences(root, [report])).complete).toBe(
        false,
      );
    }
  } finally {
    read.mockRestore();
  }
});
