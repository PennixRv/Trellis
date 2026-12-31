import { afterEach, beforeEach, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  clearForegroundWait,
  recordForegroundWait,
  foregroundWaitFile,
  MAX_FOREGROUND_WAIT_BYTES,
} from "../../src/commands/teamwork/foreground-wait.js";
import type { TeamworkPlan } from "../../src/commands/teamwork/artifact.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-wait-"));
});
const original = process.env.CODEX_THREAD_ID;
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  if (original) process.env.CODEX_THREAD_ID = original;
  else delete process.env.CODEX_THREAD_ID;
});

it("keeps tools reachable while the native CLI owns foreground settlement", () => {
  process.env.CODEX_THREAD_ID = "owner";
  const plan = {
    sessionId: "review",
    batchId: "batch",
    planHash: "a".repeat(64),
  } as TeamworkPlan;
  recordForegroundWait(root, plan);
  const task = path.join(root, ".trellis", "tasks", "task");
  const file = path.join(task, "plan.json");
  fs.mkdirSync(task, { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      session_id: plan.sessionId,
      batch_id: plan.batchId,
      plan_hash: plan.planHash,
    }),
  );
  const hook = path.resolve(
    __dirname,
    "../../src/templates/shared-hooks/guard-teamwork-wait.py",
  );
  const invoke = (session: string, tool: string, command = "", hooks = "1") => {
    const result = spawnSync("python3", [hook], {
      encoding: "utf8",
      input: JSON.stringify({
        cwd: root,
        session_id: session,
        tool_name: tool,
        tool_input: { command },
      }),
      env: { ...process.env, TRELLIS_HOOKS: hooks },
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout
      ? JSON.parse(result.stdout).hookSpecificOutput.permissionDecision
      : undefined;
  };
  expect(invoke("owner", "Bash", "trellis teamwork batch another.json")).toBe(
    undefined,
  );
  expect(invoke("owner", "Edit")).toBeUndefined();
  expect(invoke("owner", "Bash", "trellis teamwork --help")).toBeUndefined();
  expect(invoke("owner", "Edit", "", "0")).toBeUndefined();
  expect(invoke("other", "Bash")).toBeUndefined();
  expect(invoke("owner", "write_stdin")).toBeUndefined();
  expect(invoke("owner", "request_user_input")).toBeUndefined();
  expect(
    invoke(
      "owner",
      "Bash",
      `trellis teamwork reconcile ${file} --task ${task}`,
    ),
  ).toBeUndefined();
  expect(
    invoke(
      "owner",
      "Bash",
      "trellis teamwork reconcile plan.json; echo bypass",
    ),
  ).toBeUndefined();
  clearForegroundWait(root, plan);
  expect(invoke("owner", "Bash")).toBeUndefined();
});

it("provides a native locator without duplicating CLI parsing or changing evidence", () => {
  process.env.CODEX_THREAD_ID = "owner";
  const task = path.join(root, ".trellis", "tasks", "task with spaces");
  const file = path.join(task, "plan.json");
  fs.mkdirSync(task, { recursive: true });
  const plan = {
    sessionId: "s",
    batchId: "b",
    planHash: "a".repeat(64),
    deadline: new Date().toISOString(),
  } as TeamworkPlan;
  fs.writeFileSync(
    file,
    JSON.stringify({
      session_id: plan.sessionId,
      batch_id: plan.batchId,
      plan_hash: plan.planHash,
    }),
  );
  recordForegroundWait(root, plan, { planPath: file, taskRoot: task });
  const hook = path.resolve(
    __dirname,
    "../../src/templates/shared-hooks/guard-teamwork-wait.py",
  );
  const invoke = (command: string) => {
    const result = spawnSync("python3", [hook], {
      encoding: "utf8",
      env: { ...process.env, TRELLIS_HOOKS: "1" },
      input: JSON.stringify({
        cwd: root,
        session_id: "owner",
        tool_name: "Bash",
        tool_input: { command },
      }),
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout
      ? (JSON.parse(result.stdout).hookSpecificOutput as {
          permissionDecision: string;
          additionalContext: string;
        })
      : undefined;
  };
  const command = `trellis teamwork reconcile '${file}' --task '${task}'`;
  expect(invoke("echo unrelated")?.additionalContext).toContain(
    `${command} --wait 30`,
  );
  expect(invoke(`${command} --wait 1`)?.permissionDecision).toBeUndefined();
  expect(invoke(`${command} --execute`)?.additionalContext).toContain("native CLI checks");
  expect(
    invoke(`${command} --execute --reason 'verified exit'`)?.permissionDecision,
  ).toBeUndefined();
  for (const suffix of [
    "--wait 0",
    "--wait 61",
    "--wait 1.5",
    "--wait 1 --execute",
    "--execute",
    "--confirm-unknown-process-exit",
    "--task other",
    "--wait 1; echo bypass",
    "--wait 1 $(echo bypass)",
  ])
    expect(invoke(`${command} ${suffix}`)?.permissionDecision, suffix).toBeUndefined();
  const before = fs.readFileSync(file);
  fs.writeFileSync(
    file,
    JSON.stringify({
      session_id: "other",
      batch_id: plan.batchId,
      plan_hash: plan.planHash,
    }),
  );
  expect(invoke(`${command} --wait 1`)?.permissionDecision).toBeUndefined();
  fs.writeFileSync(file, before);
  const changedPlan = JSON.parse(before.toString("utf8"));
  changedPlan.plan_hash = "b".repeat(64);
  fs.writeFileSync(file, JSON.stringify(changedPlan));
  expect(invoke(`${command} --wait 1`)?.permissionDecision).toBeUndefined();
  fs.writeFileSync(file, before);
  const copy = path.join(task, "copy.json");
  fs.copyFileSync(file, copy);
  expect(
    invoke(`trellis teamwork reconcile '${copy}' --task '${task}' --wait 1`)
      ?.permissionDecision,
  ).toBeUndefined();
  const projection = foregroundWaitFile(root, plan);
  if (!projection) throw new Error("missing test projection");
  fs.writeFileSync(projection, "{}");
  const damaged = fs.readFileSync(projection);
  expect(invoke(`${command} --wait 1`)?.permissionDecision).toBeUndefined();
  expect(invoke(`${command} --execute --reason recovery`)?.permissionDecision).toBeUndefined();
  expect(
    invoke(
      `${command} --execute --reason recovery --confirm-unknown-process-exit`,
    )?.permissionDecision,
  ).toBeUndefined();
  expect(fs.readFileSync(projection)).toEqual(damaged);
  clearForegroundWait(root, plan, true);
  expect(fs.existsSync(projection)).toBe(false);
  recordForegroundWait(root, plan, { planPath: file, taskRoot: task });
  const alternate = path.join(task, "original.json");
  fs.renameSync(file, alternate);
  fs.symlinkSync(alternate, file);
  expect(invoke(`${command} --wait 1`)?.permissionDecision).toBeUndefined();
});

it("uses the same UTF-8 byte bound for publication and cleanup, retaining conflicting evidence", () => {
  process.env.CODEX_THREAD_ID = "owner";
  const plan = {
    sessionId: "s",
    batchId: "b",
    planHash: "a".repeat(64),
    deadline: new Date().toISOString(),
  } as TeamworkPlan;
  recordForegroundWait(root, plan, {
    planPath: "中".repeat(1600),
    taskRoot: ".trellis/tasks/in_progress/task",
  });
  const file = foregroundWaitFile(root, plan);
  if (!file) throw new Error("missing fixture locator");
  const original = fs.readFileSync(file, "utf8");
  expect(Buffer.byteLength(original)).toBeGreaterThan(4096);
  fs.writeFileSync(
    file,
    original +
      " ".repeat(MAX_FOREGROUND_WAIT_BYTES - Buffer.byteLength(original)),
  );
  clearForegroundWait(root, plan);
  expect(fs.existsSync(file)).toBe(false);
  expect(() =>
    recordForegroundWait(root, plan, {
      planPath: "中".repeat(MAX_FOREGROUND_WAIT_BYTES),
      taskRoot: ".trellis/tasks/in_progress/task",
    }),
  ).toThrow(/exceeds 65536 bytes/);
  expect(fs.existsSync(file)).toBe(false);
  recordForegroundWait(root, plan);
  const conflict = JSON.parse(fs.readFileSync(file, "utf8"));
  conflict.planHash = "b".repeat(64);
  fs.writeFileSync(file, JSON.stringify(conflict));
  expect(() => clearForegroundWait(root, plan, true)).toThrow(
    /cleanup is incomplete/,
  );
  expect(JSON.parse(fs.readFileSync(file, "utf8")).planHash).toBe(
    "b".repeat(64),
  );
  fs.writeFileSync(file, "x".repeat(MAX_FOREGROUND_WAIT_BYTES + 1));
  expect(() => clearForegroundWait(root, plan, true)).toThrow(
    /cleanup is incomplete/,
  );
  fs.writeFileSync(file, "{}" + " ".repeat(5000));
  clearForegroundWait(root, plan, true);
  expect(fs.existsSync(file)).toBe(false);
});

it("quotes special characters in recovery hints without granting shell permission", () => {
  process.env.CODEX_THREAD_ID = "owner";
  const task = path.join(root, ".trellis/tasks/in_progress/task;$literal");
  const file = path.join(task, "plan.json");
  const plan = {
    sessionId: "s",
    batchId: "b",
    planHash: "a".repeat(64),
  } as TeamworkPlan;
  fs.mkdirSync(task, { recursive: true });
  fs.writeFileSync(
    file,
    JSON.stringify({
      session_id: plan.sessionId,
      batch_id: plan.batchId,
      plan_hash: plan.planHash,
    }),
  );
  recordForegroundWait(root, plan, { planPath: file, taskRoot: task });
  const hook = path.resolve(
    __dirname,
    "../../src/templates/shared-hooks/guard-teamwork-wait.py",
  );
  const invoke = (command: string): Record<string, unknown> => {
    const result = spawnSync("python3", [hook], {
      encoding: "utf8",
      env: { ...process.env, TRELLIS_HOOKS: "1" },
      input: JSON.stringify({
        cwd: root,
        session_id: "owner",
        tool_name: "Bash",
        tool_input: { command },
      }),
    });
    expect(result.status, result.stderr).toBe(0);
    return result.stdout ? JSON.parse(result.stdout).hookSpecificOutput : {};
  };
  const reason = String(invoke("echo unrelated").additionalContext);
  const command = reason.split(" Recovery: ")[1];
  expect(command).toContain("'");
  expect(invoke(command).permissionDecision).toBeUndefined();
  expect(invoke(command + "; echo bypass").permissionDecision).toBeUndefined();
  expect(
    invoke(command.replace("'" + file + "'", `"${file}$(echo bypass)"`))
      .permissionDecision,
  ).toBeUndefined();
});
