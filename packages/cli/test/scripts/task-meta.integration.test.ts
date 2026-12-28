/**
 * Integration tests for `task.py create --meta` and `task.py set-meta`.
 *
 * The python code lives under
 * `src/templates/trellis/scripts/task.py` (subcommand wiring) and
 * `src/templates/trellis/scripts/common/task_store.py` (`cmd_create` /
 * `cmd_set_meta`); this test stamps the real templates into a fresh
 * `.trellis/` tree and exercises the actual CLI paths.
 */

import { describe, expect, it, beforeEach, afterEach } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { validateTaskDirName } from "@pennixrv/trellis-core/task";

const TEMPLATE_SCRIPTS = path.resolve(
  __dirname,
  "../../src/templates/trellis/scripts",
);

const DEVELOPER = "tester";

function hasPython(): boolean {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function setupRepo(tmp: string): void {
  fs.mkdirSync(tmp, { recursive: true });
  const scriptsDest = path.join(tmp, ".trellis", "scripts");
  fs.mkdirSync(scriptsDest, { recursive: true });
  fs.cpSync(TEMPLATE_SCRIPTS, scriptsDest, { recursive: true });

  const r = spawnSync(
    "python3",
    [".trellis/scripts/init_developer.py", DEVELOPER],
    { cwd: tmp, encoding: "utf-8" },
  );
  if (r.status !== 0) {
    throw new Error(`init_developer failed: ${r.stderr}`);
  }
}

function runTask(repo: string, ...args: string[]) {
  return spawnSync("python3", [".trellis/scripts/task.py", ...args], {
    cwd: repo,
    encoding: "utf-8",
  });
}

function readTaskJson(repo: string, dirName: string): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(
      path.join(repo, ".trellis", "tasks", "planning", dirName, "task.json"),
      "utf-8",
    ),
  );
}

function findTaskDir(repo: string, needle: string): string {
  const dir = fs
    .readdirSync(path.join(repo, ".trellis", "tasks", "planning"))
    .find((d) => d.includes(needle));
  if (!dir) {
    throw new Error(`no task dir matching ${needle}`);
  }
  return dir;
}

describe.skipIf(!hasPython())("task.py meta (task.json.meta access)", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-task-meta-test-"));
    setupRepo(tmp);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each(["../escape", "/absolute", "bad\nname", " name ", "alias"])(
    "refuses unsafe developer %s before writing identity",
    (name) => {
      const identity = path.join(tmp, ".trellis/.developer");
      fs.unlinkSync(identity);
      fs.symlinkSync(tmp, path.join(tmp, ".trellis/workspace/alias"), "dir");
      const result = spawnSync(
        "python3",
        [".trellis/scripts/init_developer.py", name],
        { cwd: tmp },
      );
      expect(result.status).toBe(1);
      expect(fs.existsSync(identity)).toBe(false);
      expect(fs.existsSync(path.join(tmp, "index.md"))).toBe(false);
    },
  );

  it("create --meta (repeatable) populates task.json.meta", () => {
    const r = runTask(
      tmp,
      "create",
      "meta task",
      "--description",
      "regression fixture",
      "--slug",
      "meta-task",
      "--meta",
      "linear=ENG-123",
      "--meta",
      "epic=auth",
    );
    expect(r.status).toBe(0);

    const dir = findTaskDir(tmp, "meta-task");
    const data = readTaskJson(tmp, dir);
    expect(data.meta).toEqual({ linear: "ENG-123", epic: "auth" });
  });

  it("create --meta with a malformed value errors and names the bad value", () => {
    const r = runTask(
      tmp,
      "create",
      "bad meta task",
      "--description",
      "regression fixture",
      "--slug",
      "bad-meta-task",
      "--meta",
      "no-equals-sign",
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("no-equals-sign");

    // No task directory should have been created for the malformed call.
    const dirs = fs.existsSync(path.join(tmp, ".trellis", "tasks"))
      ? fs.readdirSync(path.join(tmp, ".trellis", "tasks"))
      : [];
    expect(dirs.find((d) => d.includes("bad-meta-task"))).toBeUndefined();
  });

  it("create --meta with an empty key errors", () => {
    const r = runTask(
      tmp,
      "create",
      "empty key task",
      "--description",
      "regression fixture",
      "--slug",
      "empty-key-task",
      "--meta",
      "=value",
    );
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("=value");
  });

  it("set-meta adds a new key and overwrites an existing one", () => {
    const createResult = runTask(
      tmp,
      "create",
      "set meta task",
      "--description",
      "regression fixture",
      "--slug",
      "set-meta-task",
    );
    expect(createResult.status).toBe(0);
    const dir = findTaskDir(tmp, "set-meta-task");
    const taskDir = `.trellis/tasks/planning/${dir}`;

    const r1 = runTask(tmp, "set-meta", taskDir, "priority-note", "urgent");
    expect(r1.status).toBe(0);
    expect(readTaskJson(tmp, dir).meta).toEqual({ "priority-note": "urgent" });

    const r2 = runTask(tmp, "set-meta", taskDir, "priority-note", "later");
    expect(r2.status).toBe(0);
    expect(readTaskJson(tmp, dir).meta).toEqual({ "priority-note": "later" });
  });

  it("set-meta cannot overwrite Trellis-managed lifecycle metadata", () => {
    const created = runTask(
      tmp,
      "create",
      "managed metadata task",
      "--description",
      "regression fixture",
      "--slug",
      "managed-meta-task",
    );
    expect(created.status).toBe(0);
    const dir = findTaskDir(tmp, "managed-meta-task");
    const taskDir = `.trellis/tasks/planning/${dir}`;
    for (const key of [
      "task_workflow",
      "task_cancellation",
      "task_lifecycle_recoveries",
    ]) {
      const before = readTaskJson(tmp, dir);
      const result = runTask(tmp, "set-meta", taskDir, key, "corrupt");
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("metadata key is managed by Trellis");
      expect(readTaskJson(tmp, dir)).toEqual(before);
    }
  });

  it("preserves the Core own-properties fixture through the native Python writer", () => {
    const fixture = JSON.parse(
      fs.readFileSync(
        path.resolve(
          __dirname,
          "../../../core/test/task/fixtures/own-properties.json",
        ),
        "utf8",
      ),
    ) as {
      unknown: Record<string, unknown>;
      meta: Record<string, unknown>;
    };
    const created = runTask(
      tmp,
      "create",
      "own properties",
      "--description",
      "shared fixture",
      "--slug",
      "own-properties",
    );
    expect(created.status).toBe(0);
    const dir = findTaskDir(tmp, "own-properties");
    const taskDir = `.trellis/tasks/planning/${dir}`;
    const original = {
      ...readTaskJson(tmp, dir),
      meta: fixture.meta,
      ...fixture.unknown,
    };
    fs.writeFileSync(
      path.join(tmp, taskDir, "task.json"),
      JSON.stringify(original),
    );
    const result = runTask(tmp, "set-meta", taskDir, "writer", "python");
    expect(result.status).toBe(0);
    const actual = readTaskJson(tmp, dir);
    expect(Object.keys(actual)).toEqual(Object.keys(original));
    expect(actual.meta).toEqual({ ...fixture.meta, writer: "python" });
    for (const key of Object.keys(fixture.unknown)) {
      expect(Object.hasOwn(actual, key)).toBe(true);
      expect(actual[key]).toEqual(fixture.unknown[key]);
    }
  });

  it.each(["中文任务", "spaced task", "x".repeat(180)])(
    "Core accepts the native created directory for %s",
    (slug) => {
      const created = runTask(
        tmp,
        "create",
        slug,
        "--description",
        "shared native identity fixture",
        "--slug",
        slug,
        "--no-start",
      );
      expect(created.status).toBe(0);
      const directory = path.basename(created.stdout.trim());
      expect(validateTaskDirName(directory)?.slug).toBe(slug);
    },
  );

  it("create --meta cannot seed Trellis-managed lifecycle metadata", () => {
    const result = runTask(
      tmp,
      "create",
      "reserved metadata task",
      "--description",
      "regression fixture",
      "--slug",
      "reserved-meta-task",
      "--meta",
      "task_workflow=corrupt",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("metadata key is managed by Trellis");
    expect(fs.existsSync(path.join(tmp, ".trellis/tasks/planning"))).toBe(
      false,
    );
  });
});
