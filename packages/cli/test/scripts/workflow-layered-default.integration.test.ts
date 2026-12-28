/**
 * Integration tests for the layered workflow default resolution
 * (`common/workflow_selection.py`).
 *
 * A task's workflow is resolved through a precedence chain, highest to lowest,
 * each layer mapping an id to `.trellis/workflows/<id>.md` and falling through
 * only when unset; missing or rejected selected sources are diagnosed:
 *   1. Per-task pin  — active task's task.json `workflow`.
 *   2. Personal      — `.developer` `workflow=<id>` (gitignored, per-developer).
 *   3. Team default  — config.yaml `default_workflow` (git-tracked, shared).
 *   4. Global        — `.trellis/workflow.md`.
 *
 * With neither a pin nor the personal/team keys set, resolution is identical to
 * reading the global `.trellis/workflow.md` (the pre-feature behavior).
 *
 * Scripts are stamped into a fresh temp dir and exercised through the real
 * `python3` interpreter (no mocking of file I/O or config parsing).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const TEMPLATE_SCRIPTS = path.resolve(
  __dirname,
  "../../src/templates/trellis/scripts",
);

function hasPython(): boolean {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

interface RepoOpts {
  config?: string;
  developer?: string;
  /** task.json `workflow` value; "" writes a task with no field; undefined = no task. */
  taskWorkflow?: string;
  variants?: string[];
}

function setupRepo(
  tmp: string,
  {
    config,
    developer,
    taskWorkflow,
    variants = ["native", "tdd", "channel"],
  }: RepoOpts,
): string | null {
  const tr = path.join(tmp, ".trellis");
  fs.mkdirSync(path.join(tr, "scripts"), { recursive: true });
  fs.cpSync(TEMPLATE_SCRIPTS, path.join(tr, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(tr, "workflows"), { recursive: true });
  fs.writeFileSync(path.join(tr, "workflow.md"), "GLOBAL");
  for (const v of variants) {
    fs.writeFileSync(path.join(tr, "workflows", `${v}.md`), v.toUpperCase());
  }
  if (config !== undefined)
    fs.writeFileSync(path.join(tr, "config.yaml"), config);
  if (developer !== undefined)
    fs.writeFileSync(path.join(tr, ".developer"), developer);

  if (taskWorkflow === undefined) return null;
  const taskDir = path.join(tr, "tasks", "in_progress", "t1");
  fs.mkdirSync(taskDir, { recursive: true });
  const data: Record<string, string> = { id: "t1", status: "in_progress" };
  if (taskWorkflow) data.workflow = taskWorkflow;
  fs.writeFileSync(path.join(taskDir, "task.json"), JSON.stringify(data));
  return taskDir;
}

const DRIVER = [
  "import sys",
  "from pathlib import Path",
  "repo = sys.argv[1]",
  "task = sys.argv[2] if len(sys.argv) > 2 and sys.argv[2] else None",
  "sys.path.insert(0, repo + '/.trellis/scripts')",
  "from common.workflow_selection import workflow_md_for_task, resolve_workflow_md",
  "p = workflow_md_for_task(Path(repo), Path(task) if task else None)",
  "print(Path(p).relative_to(repo).as_posix())",
].join("\n");

function resolve(tmp: string, taskDir: string | null): string {
  const r = spawnSync("python3", ["-c", DRIVER, tmp, taskDir ?? ""], {
    cwd: tmp,
    encoding: "utf-8",
  });
  expect(r.status, r.stderr).toBe(0);
  return r.stdout.trim();
}

describe.skipIf(!hasPython())("layered workflow default resolution", () => {
  let tmp: string;
  beforeEach(() => {
    tmp = fs.mkdtempSync(
      path.join(fs.realpathSync(os.tmpdir()), "wf-layered-"),
    );
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("no config, no task -> global (byte-identical pre-feature behavior)", () => {
    setupRepo(tmp, {});
    expect(resolve(tmp, null)).toBe(".trellis/workflow.md");
  });

  it.each([
    "missing",
    "{",
    "[]",
    "null",
    '{"workflow":null}',
    '{"workflow":false}',
  ])(
    "does not treat damaged task metadata as an unset selection: %s",
    (body) => {
      const taskDir = setupRepo(tmp, {
        taskWorkflow: "",
        config: "default_workflow: native\n",
      });
      if (!taskDir) throw new Error("Missing fixture task");
      const file = path.join(taskDir, "task.json");
      if (body === "missing") fs.unlinkSync(file);
      else fs.writeFileSync(file, body);
      const result = spawnSync("python3", ["-c", DRIVER, tmp, taskDir], {
        encoding: "utf8",
      });
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("No fallback guidance was loaded");
      expect(result.stderr).toContain("task.json");
    },
  );

  it.each([".developer", "config.yaml"])(
    "diagnoses unreadable %s instead of loading global guidance",
    (name) => {
      setupRepo(tmp, {});
      fs.mkdirSync(path.join(tmp, ".trellis", name));
      const result = spawnSync("python3", ["-c", DRIVER, tmp], {
        encoding: "utf8",
      });
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("No fallback guidance was loaded");
      expect(result.stderr).toContain(name);
    },
  );

  it.each([".developer", "config.yaml", "workflow.md"])(
    "rejects invalid UTF-8 in %s",
    (name) => {
      setupRepo(tmp, {});
      fs.writeFileSync(path.join(tmp, ".trellis", name), Buffer.from([0xff]));
      const result = spawnSync("python3", ["-c", DRIVER, tmp], {
        encoding: "utf8",
      });
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("No fallback guidance was loaded");
      expect(result.stderr).toContain(name);
    },
  );

  it("does not treat a dangling optional source as absent", () => {
    setupRepo(tmp, {});
    fs.symlinkSync(
      path.join(tmp, "missing-config"),
      path.join(tmp, ".trellis/config.yaml"),
    );
    const result = spawnSync("python3", ["-c", DRIVER, tmp], {
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("config.yaml");
  });

  it.each(["{", '{"current_task":".trellis/tasks/in_progress/missing"}'])(
    "does not load defaults for a damaged or stale session pointer: %s",
    (body) => {
      setupRepo(tmp, {});
      const sessions = path.join(tmp, ".trellis/.runtime/sessions");
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(path.join(sessions, "workflow-source.json"), body);
      const driver = DRIVER.replace(
        "workflow_md_for_task(Path(repo), Path(task) if task else None)",
        "resolve_workflow_md(Path(repo))",
      );
      const result = spawnSync("python3", ["-c", driver, tmp], {
        cwd: tmp,
        encoding: "utf8",
        env: { ...process.env, TRELLIS_CONTEXT_ID: "workflow-source" },
      });
      expect(result.status).not.toBe(0);
      expect(result.stdout).toBe("");
      expect(result.stderr).toContain("No fallback guidance was loaded");
      const hook = path.resolve(
        __dirname,
        "../../src/templates/shared-hooks/inject-workflow-state.py",
      );
      const breadcrumb = spawnSync("python3", [hook], {
        cwd: tmp,
        encoding: "utf8",
        input: JSON.stringify({ cwd: tmp, prompt: "continue" }),
        env: { ...process.env, TRELLIS_CONTEXT_ID: "workflow-source" },
      });
      expect(breadcrumb.status, breadcrumb.stderr).toBe(0);
      expect(breadcrumb.stdout).toContain("No fallback guidance was loaded");
      expect(breadcrumb.stdout).not.toContain("Guidance source:");
    },
  );

  it.each([
    "|\n  native",
    "*default",
    "[native]",
    "{id: native}",
    "\n  id: native",
    "native\ndefault_workflow: tdd",
  ])("diagnoses an unsupported or ambiguous default_workflow: %s", (value) => {
    setupRepo(tmp, { config: `default_workflow: ${value}\n` });
    const result = spawnSync("python3", ["-c", DRIVER, tmp], {
      encoding: "utf8",
    });
    expect(result.status).not.toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("default_workflow");
    expect(result.stderr).toContain("No fallback guidance was loaded");
  });

  it.each(["", '""', "''", "# unset"])(
    "allows an explicitly blank team default: %s",
    (value) => {
      setupRepo(tmp, { config: `default_workflow: ${value}\n` });
      expect(resolve(tmp, null)).toBe(".trellis/workflow.md");
    },
  );

  it("does not read a broken lower-precedence source after selecting personal guidance", () => {
    setupRepo(tmp, { developer: "workflow=native\n" });
    fs.mkdirSync(path.join(tmp, ".trellis/config.yaml"));
    expect(resolve(tmp, null)).toBe(".trellis/workflows/native.md");
  });

  it("retains tolerant handling of unrelated YAML constructs", () => {
    setupRepo(tmp, {
      config: "notes: |\n  custom notes\ndefault_workflow: native\n",
    });
    expect(resolve(tmp, null)).toBe(".trellis/workflows/native.md");
  });

  it.each(["{", "[]", "null", '{"workflow":false}', "missing"])(
    "the real per-turn hook diagnoses damaged task metadata without erasing it: %s",
    (body) => {
      const taskDir = setupRepo(tmp, { taskWorkflow: "" });
      if (!taskDir) throw new Error("Missing fixture task");
      const file = path.join(taskDir, "task.json");
      if (body === "missing") fs.unlinkSync(file);
      else fs.writeFileSync(file, body);
      const sessions = path.join(tmp, ".trellis/.runtime/sessions");
      fs.mkdirSync(sessions, { recursive: true });
      fs.writeFileSync(
        path.join(sessions, "workflow-source.json"),
        JSON.stringify({ current_task: taskDir }),
      );
      const hook = path.resolve(
        __dirname,
        "../../src/templates/shared-hooks/inject-workflow-state.py",
      );
      const result = spawnSync("python3", [hook], {
        cwd: tmp,
        encoding: "utf8",
        input: JSON.stringify({ cwd: tmp, prompt: "continue" }),
        env: { ...process.env, TRELLIS_CONTEXT_ID: "workflow-source" },
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("Workflow source unavailable");
      expect(result.stdout).toContain("task.json");
      expect(result.stdout).not.toContain("Guidance source:");
    },
  );

  it("phase context identifies live content changes at the same workflow ID without writing task state", () => {
    const taskDir = setupRepo(tmp, { taskWorkflow: "channel" });
    if (!taskDir) throw new Error("Missing fixture task");
    const taskFile = path.join(taskDir, "task.json");
    const before = fs.readFileSync(taskFile);
    const source = path.join(tmp, ".trellis", "workflows", "channel.md");
    const sessionDir = path.join(tmp, ".trellis", ".runtime", "sessions");
    fs.mkdirSync(sessionDir, { recursive: true });
    fs.writeFileSync(path.join(sessionDir, "guidance.json"), JSON.stringify({
      current_task: ".trellis/tasks/in_progress/t1",
    }));
    const runPhase = () => spawnSync("python3", [".trellis/scripts/get_context.py", "--mode", "phase"], {
      cwd: tmp, encoding: "utf8", env: { ...process.env, TRELLIS_CONTEXT_ID: "guidance" },
    });
    fs.writeFileSync(source, "## Phase Index\r\nFirst guidance.\r\n");
    const first = runPhase();
    expect(first.status, first.stderr).toBe(0);
    expect(first.stdout).toContain(`Guidance source: ${source}`);
    expect(first.stdout).toContain(createHash("sha256").update(fs.readFileSync(source)).digest("hex"));
    fs.writeFileSync(source, "## Phase Index\nUpdated wording.\n");
    const second = runPhase();
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("Updated wording");
    expect(second.stdout).toContain("Accepted task artifacts and implementation authorization remain authoritative");
    expect(second.stdout.match(/Guidance revision \(sha256\): (\w+)/)?.[1])
      .not.toBe(first.stdout.match(/Guidance revision \(sha256\): (\w+)/)?.[1]);
    expect(fs.readFileSync(taskFile)).toEqual(before);
    fs.unlinkSync(source);
    const missing = runPhase();
    expect(missing.status).toBe(1);
    expect(missing.stderr).toContain(source);
    expect(missing.stderr).toContain("No fallback guidance was loaded");
    expect(missing.stdout).not.toContain("GLOBAL");
  });

  it("refuses retired workflow instructions in a selected library variant", () => {
    setupRepo(tmp, { config: "default_workflow: native\n" });
    fs.writeFileSync(path.join(tmp, ".trellis/workflows/native.md"), "<!-- planning-inline -->");
    const result = spawnSync("python3", ["-c", DRIVER, tmp], { cwd: tmp, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Retired native workflow cannot be activated");
  });

  it("does not silently substitute another policy for a rejected per-task pin", () => {
    const task = setupRepo(tmp, { config: "default_workflow: native\n", taskWorkflow: "channel" });
    fs.writeFileSync(path.join(tmp, ".trellis/workflows/channel.md"), "<!-- planning-inline -->");
    const result = spawnSync("python3", ["-c", DRIVER, tmp, task], { cwd: tmp, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("Retired native workflow cannot be activated");
  });

  it("team default only -> team variant", () => {
    setupRepo(tmp, { config: 'default_workflow: "tdd"  # team default\n' });
    expect(resolve(tmp, null)).toBe(".trellis/workflows/tdd.md");
  });

  it("personal override outranks team default", () => {
    const taskDir = setupRepo(tmp, {
      config: "default_workflow: tdd\n",
      developer: "name=x\nworkflow=native\n",
      taskWorkflow: "",
    });
    expect(resolve(tmp, taskDir)).toBe(".trellis/workflows/native.md");
  });

  it("per-task pin outranks personal and team", () => {
    const taskDir = setupRepo(tmp, {
      config: "default_workflow: tdd\n",
      developer: "name=x\nworkflow=native\n",
      taskWorkflow: "channel",
    });
    expect(resolve(tmp, taskDir)).toBe(".trellis/workflows/channel.md");
  });

  it("diagnoses a missing team default without loading global guidance", () => {
    setupRepo(tmp, { config: "default_workflow: nope\n" });
    const result = spawnSync("python3", ["-c", DRIVER, tmp], { cwd: tmp, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("No fallback guidance was loaded");
    expect(result.stderr).toContain("nope.md");
  });

  it("commented default_workflow is ignored -> global", () => {
    setupRepo(tmp, { config: "# default_workflow: tdd\n" });
    expect(resolve(tmp, null)).toBe(".trellis/workflow.md");
  });

  it("diagnoses a missing personal override without loading the team default", () => {
    setupRepo(tmp, {
      config: "default_workflow: tdd\n",
      developer: "name=x\nworkflow=nope\n",
    });
    const result = spawnSync("python3", ["-c", DRIVER, tmp], { cwd: tmp, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("No fallback guidance was loaded");
  });

  it("diagnoses a missing task pin without loading personal guidance", () => {
    const taskDir = setupRepo(tmp, {
      developer: "name=x\nworkflow=native\n",
      taskWorkflow: "ghost",
    });
    const result = spawnSync("python3", ["-c", DRIVER, tmp, taskDir ?? ""], { cwd: tmp, encoding: "utf8" });
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("ghost.md");
    expect(result.stderr).toContain("No fallback guidance was loaded");
  });

  it(".developer with only name= is backward-safe (no personal override)", () => {
    setupRepo(tmp, { developer: "name=tommy\n" });
    expect(resolve(tmp, null)).toBe(".trellis/workflow.md");
  });

  it("task with no workflow field uses the default chain", () => {
    const taskDir = setupRepo(tmp, {
      config: "default_workflow: tdd\n",
      taskWorkflow: "",
    });
    expect(resolve(tmp, taskDir)).toBe(".trellis/workflows/tdd.md");
  });

  it("diagnoses an invalid per-task id without loading fallback guidance", () => {
    const taskDir = setupRepo(tmp, {
      config: "default_workflow: tdd\n",
      taskWorkflow: "../../etc/passwd",
    });
    const r = spawnSync("python3", ["-c", DRIVER, tmp, taskDir ?? ""], {
      cwd: tmp,
      encoding: "utf-8",
    });
    expect(r.status).not.toBe(0);
    expect(r.stdout.trim()).toBe("");
    expect(r.stderr).toContain("invalid workflow id");
  });

  it("task commands create, change, and clear a per-task workflow", () => {
    setupRepo(tmp, {
      config: "default_workflow: tdd\n",
      developer: "name=x\nworkflow=native\n",
    });

    const env = { ...process.env, TRELLIS_CONTEXT_ID: "workflow-command-test" };
    const taskScript = path.join(tmp, ".trellis", "scripts", "task.py");
    const create = spawnSync(
      "python3",
      [
        taskScript,
        "create",
        "Workflow command",
        "--description",
        "per-task workflow flag",
        "--slug",
        "workflow-command",
        "--workflow",
        "channel",
      ],
      { cwd: tmp, encoding: "utf-8", env },
    );
    expect(create.status, create.stderr).toBe(0);

    const tasksDir = path.join(tmp, ".trellis", "tasks", "planning");
    const taskNames = fs
      .readdirSync(tasksDir)
      .filter((name) => fs.existsSync(path.join(tasksDir, name, "task.json")));
    expect(taskNames).toHaveLength(1);
    const taskJson = path.join(tasksDir, taskNames[0], "task.json");
    expect(JSON.parse(fs.readFileSync(taskJson, "utf-8")).workflow).toBe(
      "channel",
    );

    const change = spawnSync("python3", [taskScript, "workflow", "tdd"], {
      cwd: tmp,
      encoding: "utf-8",
      env,
    });
    expect(change.status, change.stderr).toBe(0);
    expect(JSON.parse(fs.readFileSync(taskJson, "utf-8")).workflow).toBe("tdd");

    const clear = spawnSync("python3", [taskScript, "workflow", "--clear"], {
      cwd: tmp,
      encoding: "utf-8",
      env,
    });
    expect(clear.status, clear.stderr).toBe(0);
    expect(
      JSON.parse(fs.readFileSync(taskJson, "utf-8")).workflow,
    ).toBeUndefined();
    expect(clear.stdout).toContain(
      "Effective workflow: .trellis/workflows/native.md",
    );
  });
});
