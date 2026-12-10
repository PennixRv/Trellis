import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const templates = path.resolve(__dirname, "../../src/templates");
const python = process.platform === "win32" ? "python" : "python3";

describe("session pointer diagnostics", () => {
  let root: string;
  let pointer: string;
  const env = (): NodeJS.ProcessEnv => ({
    ...process.env,
    TRELLIS_CONTEXT_ID: "pointer-fixture",
    PYTHONDONTWRITEBYTECODE: "1",
  });
  const run = (
    script: string,
    ...args: string[]
  ): ReturnType<typeof spawnSync<string>> =>
    spawnSync(python, [path.join(root, ".trellis/scripts", script), ...args], {
      cwd: root,
      env: env(),
      encoding: "utf8",
    });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-pointer-"));
    fs.cpSync(
      path.join(templates, "trellis/scripts"),
      path.join(root, ".trellis/scripts"),
      {
        recursive: true,
        filter: (source) => !source.includes("__pycache__"),
      },
    );
    fs.copyFileSync(
      path.join(templates, "trellis/workflow.md"),
      path.join(root, ".trellis/workflow.md"),
    );
    pointer = path.join(
      root,
      ".trellis/.runtime/sessions/pointer-fixture.json",
    );
    fs.mkdirSync(path.dirname(pointer), { recursive: true });
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it.each([undefined, "{}", '{"current_task":null}', '{"current_task":""}'])(
    "retains legitimate no-task semantics for %s",
    (contents) => {
      if (contents !== undefined) fs.writeFileSync(pointer, contents);
      const result = run("task.py", "current", "--json");
      expect(result.status, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        current_task: null,
        source: "none",
        stale: false,
      });
      expect(JSON.parse(result.stdout)).not.toHaveProperty("error");
      expect(run("get_context.py", "--mode", "phase").status).toBe(0);
    },
  );

  it.each([
    ["{broken", "invalid"],
    ["[]", "not-object"],
    ['{"current_task":12}', "invalid-current-task"],
    [Buffer.from([0xff]), "undecodable"],
  ])(
    "reports a corrupt pointer without clearing or replacing it: %s",
    (contents, reason) => {
      fs.writeFileSync(pointer, contents);
      const before = fs.readFileSync(pointer);
      const result = run("task.py", "current", "--json");
      expect(result.status, result.stderr).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        current_task: null,
        source: "session-error:pointer-fixture",
        stale: true,
        error: {
          file: pointer,
          reason,
          message: expect.stringContaining("Preserve the file"),
        },
      });
      for (const command of ["current", "finish", "start", "workflow"]) {
        const rejected = run(
          "task.py",
          command,
          ...(command === "start"
            ? ["some-task"]
            : command === "workflow"
              ? ["native"]
              : []),
        );
        expect(rejected.status).toBe(1);
        expect(rejected.stderr).toContain(pointer);
      }
      const context = run("get_context.py", "--mode", "phase");
      expect(context.status).toBe(1);
      expect(context.stderr).toContain(pointer);
      const hook = spawnSync(
        python,
        [path.join(templates, "shared-hooks/inject-workflow-state.py")],
        {
          cwd: root,
          env: env(),
          encoding: "utf8",
          input: JSON.stringify({
            cwd: root,
            platform: "codex",
            prompt: "continue",
          }),
        },
      );
      expect(hook.status, hook.stderr).toBe(0);
      const output = JSON.parse(hook.stdout).hookSpecificOutput
        .additionalContext as string;
      expect(output).toContain("task_error");
      expect(output).toContain(pointer);
      expect(output).toContain("Preserve the file");
      expect(output).not.toContain("Status: no_task");
      expect(fs.readFileSync(pointer)).toEqual(before);
    },
  );

  it("still resolves a valid direct task", () => {
    const task = ".trellis/tasks/planning/valid";
    fs.mkdirSync(path.join(root, task), { recursive: true });
    fs.writeFileSync(
      path.join(root, task, "task.json"),
      JSON.stringify({
        id: "valid",
        name: "valid",
        title: "Valid",
        status: "planning",
        meta: {},
      }),
    );
    fs.writeFileSync(pointer, JSON.stringify({ current_task: task }));
    const result = run("task.py", "current", "--json");
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout)).toMatchObject({
      current_task: { dir: task, id: "valid" },
      source: "session:pointer-fixture",
      stale: false,
    });
    expect(run("task.py", "finish").status).toBe(0);
    const cleared = JSON.parse(run("task.py", "current", "--json").stdout);
    expect(cleared).toMatchObject({
      current_task: null,
      source: "none",
      stale: false,
    });
    expect(cleared).not.toHaveProperty("error");
  });
});
