/**
 * Integration test for the Kiro output branch of the shared per-turn and
 * session-start hooks.
 *
 * Kiro adds a hook's stdout directly to the conversation context (no JSON
 * envelope). `inject-workflow-state.py` and `session-start.py` therefore have
 * a `platform == "kiro"` branch that prints bare text instead of the
 * Claude-style `{"hookSpecificOutput": ...}` JSON used by every other
 * platform. This test stamps the real templates and runs the actual scripts to
 * verify the branch is plain text for Kiro and that non-Kiro platforms keep the
 * JSON envelope (isolation guard).
 */

import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const TEMPLATE_SCRIPTS = path.resolve(
  __dirname,
  "../../src/templates/trellis/scripts",
);
const SHARED_HOOKS = path.resolve(
  __dirname,
  "../../src/templates/shared-hooks",
);

function hasPython(): boolean {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function setupRepo(tmp: string): void {
  fs.mkdirSync(path.join(tmp, ".trellis", "scripts"), { recursive: true });
  fs.cpSync(TEMPLATE_SCRIPTS, path.join(tmp, ".trellis", "scripts"), {
    recursive: true,
  });
  // workflow.md with a no_task breadcrumb so the body is deterministic.
  fs.writeFileSync(
    path.join(tmp, ".trellis", "workflow.md"),
    [
      "# Workflow",
      "",
      "## 阶段索引",
      "",
      "[workflow-state:no_task]",
      "No active task. Classify the turn before creating a Trellis task.",
      "[/workflow-state:no_task]",
      "",
      "### 目标探索与需求核对阶段",
      "",
    ].join("\n"),
  );
}

function runHook(
  tmp: string,
  script: string,
  platformEnvVar: string,
): { stdout: string; status: number | null } {
  const r = spawnSync("python3", [path.join(SHARED_HOOKS, script)], {
    cwd: tmp,
    encoding: "utf-8",
    input: JSON.stringify({
      hook_event_name: "userPromptSubmit",
      cwd: tmp,
      session_id: "test-session",
      prompt: "hi",
    }),
    env: { ...process.env, [platformEnvVar]: tmp },
  });
  return { stdout: r.stdout, status: r.status };
}

const describeFn = hasPython() ? describe : describe.skip;

describeFn("Kiro hook output branch", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-kiro-hook-"));
    setupRepo(tmp);
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("inject-workflow-state.py emits plain-text breadcrumb for Kiro", () => {
    const { stdout, status } = runHook(
      tmp,
      "inject-workflow-state.py",
      "KIRO_PROJECT_DIR",
    );
    expect(status).toBe(0);
    expect(stdout).toContain("<workflow-state>");
    expect(stdout).toContain("Status: no_task");
    // Plain text — NOT the Claude-style JSON envelope.
    expect(stdout).not.toContain("hookSpecificOutput");
    expect(stdout).not.toContain("additionalContext");
  });

  it("does not re-read a workflow rejected by the native selector", () => {
    fs.writeFileSync(path.join(tmp, ".trellis", "workflow.md"),
      "[workflow-state:no_task]\nRetired planning-inline sample.\n[/workflow-state:no_task]\n");
    const { stdout, status } = runHook(tmp, "inject-workflow-state.py", "KIRO_PROJECT_DIR");
    expect(status).toBe(0);
    expect(stdout).not.toContain("Retired planning-inline sample.");
    expect(stdout).toContain("Retired native workflow cannot be activated");
    expect(stdout).toContain("task.py phase show");
  });

  it("reports malformed native workflow records instead of falling back to lifecycle", () => {
    const directory = path.join(tmp, ".trellis/tasks/in_progress/task");
    fs.mkdirSync(directory, { recursive: true });
    const script = `import importlib.util,json,types\nfrom pathlib import Path\nspec=importlib.util.spec_from_file_location('workflow_hook',${JSON.stringify(path.join(SHARED_HOOKS, "inject-workflow-state.py"))})\nm=importlib.util.module_from_spec(spec)\nspec.loader.exec_module(m)\nactive=types.SimpleNamespace(task_path=${JSON.stringify(directory)},stale=False,source='fixture',error=None)\n_,record=m._task_record(Path(${JSON.stringify(tmp)}),active)\nprint(json.dumps(m._describe_active_task(active,record)))`;
    for (const workflow of [
      null,
      {},
      { current_phase_id: "task_implementation", phases: {} },
    ]) {
      fs.writeFileSync(
        path.join(directory, "task.json"),
        JSON.stringify({
          id: "task",
          status: "in_progress",
          meta: { task_workflow: workflow },
        }),
      );
      const result = spawnSync("python3", ["-c", script], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)[1]).toBe("task_error");
    }
    fs.writeFileSync(
      path.join(directory, "task.json"),
      JSON.stringify({ id: "task", status: "in_progress", meta: {} }),
    );
    expect(
      JSON.parse(
        spawnSync("python3", ["-c", script], { encoding: "utf8" }).stdout,
      )[1],
    ).toBe("in_progress");
  });

  it("reads the task and its validated workflow once, and sees the next turn's change", () => {
    const directory = path.join(tmp, ".trellis/tasks/in_progress/task");
    fs.mkdirSync(directory, { recursive: true });
    fs.mkdirSync(path.join(tmp, ".trellis/workflows"));
    fs.mkdirSync(path.join(tmp, ".trellis/.runtime/sessions"), { recursive: true });
    const pointer = path.join(tmp, ".trellis/.runtime/sessions/kiro_test-session.json");
    fs.writeFileSync(
      pointer,
      JSON.stringify({
        current_task: ".trellis/tasks/in_progress/task",
        platform: "kiro",
        session_id: "test-session",
      }),
    );
    const code = [
      "import json, runpy, sys",
      "from pathlib import Path",
      "original = Path.read_text",
      "original_bytes = Path.read_bytes",
      "def observe(path, *args, **kwargs):",
      "    if path.name in {'task.json', 'kiro_test-session.json'} or path.parent.name == 'workflows': print(path.name, file=sys.stderr)",
      "    return original(path, *args, **kwargs)",
      "def observe_bytes(path):",
      "    if path.parent.name == 'workflows': print(path.name, file=sys.stderr)",
      "    return original_bytes(path)",
      "Path.read_text = observe",
      "Path.read_bytes = observe_bytes",
      "runpy.run_path(sys.argv[1], run_name='__main__')",
    ].join("\n");
    for (const [pin, phase] of [
      ["fixture-plan", "solution_design_and_convergence"],
      ["fixture-work", "task_implementation"],
    ]) {
      fs.writeFileSync(path.join(tmp, `.trellis/workflows/${pin}.md`),
        `[workflow-state:${phase}]\nGuidance from ${pin}.\n[/workflow-state:${phase}]\n`);
      fs.writeFileSync(path.join(directory, "task.json"), JSON.stringify({
        id: "task", status: "in_progress", workflow: pin,
        meta: { task_workflow: { current_phase_id: phase, phases: { [phase]: { status: "active" } } } },
      }));
      const result = spawnSync("python3", ["-c", code, path.join(SHARED_HOOKS, "inject-workflow-state.py")], {
        cwd: tmp, encoding: "utf-8",
        env: { ...process.env, KIRO_PROJECT_DIR: tmp, TRELLIS_CONTEXT_ID: "" },
        input: JSON.stringify({ hook_event_name: "userPromptSubmit", cwd: tmp, session_id: "test-session", prompt: "hi" }),
      });
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain(`Guidance from ${pin}.`);
      expect(result.stderr.trim().split("\n")).toEqual(["kiro_test-session.json", "task.json", `${pin}.md`]);
    }
  });

  it("inject-workflow-state.py keeps JSON envelope for non-Kiro (isolation)", () => {
    const { stdout, status } = runHook(
      tmp,
      "inject-workflow-state.py",
      "CLAUDE_PROJECT_DIR",
    );
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    expect(parsed.hookSpecificOutput?.additionalContext).toContain(
      "<workflow-state>",
    );
  });

  it("session-start.py emits plain-text overview for Kiro", () => {
    const { stdout, status } = runHook(
      tmp,
      "session-start.py",
      "KIRO_PROJECT_DIR",
    );
    expect(status).toBe(0);
    expect(stdout).toContain("<session-context>");
    expect(stdout).not.toContain("hookSpecificOutput");
    expect(stdout).not.toContain("additional_context");
  });

  it("session-start.py keeps JSON envelope for non-Kiro (isolation)", () => {
    const { stdout, status } = runHook(
      tmp,
      "session-start.py",
      "CLAUDE_PROJECT_DIR",
    );
    expect(status).toBe(0);
    const parsed = JSON.parse(stdout) as {
      hookSpecificOutput?: { additionalContext?: string };
    };
    expect(parsed.hookSpecificOutput?.additionalContext).toContain(
      "<session-context>",
    );
  });
});
