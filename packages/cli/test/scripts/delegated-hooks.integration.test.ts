import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const templates = path.resolve(__dirname, "../../src/templates");
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-delegated-hooks-"));
  env = { ...process.env, HOME: root, TRELLIS_DEVELOPER: "fixture", TRELLIS_CONTEXT_ID: "codex_fixture",
    TRELLIS_DELEGATION_CONTEXT: "", PASEO_AGENT_ID: "", TRELLIS_HOOKS: "1",
    TRELLIS_DISABLE_HOOKS: "0" };
  fs.cpSync(path.join(templates, "trellis/scripts"), path.join(root, ".trellis/scripts"), { recursive: true });
  fs.cpSync(path.join(templates, "trellis/agents"), path.join(root, ".trellis/agents"), { recursive: true });
});

afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function run(command: string, args: string[], cwd = root) {
  const result = spawnSync(command, args, { cwd, env, encoding: "utf8" });
  expect(result.status, result.stdout + result.stderr).toBe(0);
  return result.stdout.trim();
}

function task(...args: string[]) {
  return run("python3", [".trellis/scripts/task.py", ...args]);
}

function installHooks(target: string) {
  const directory = path.join(target, ".codex/hooks");
  fs.mkdirSync(directory, { recursive: true });
  for (const source of ["codex/hooks/turn-guard.py",
    "shared-hooks/inject-workflow-state.py", "shared-hooks/inject-shell-session-context.py"]) {
    fs.copyFileSync(path.join(templates, source), path.join(directory, path.basename(source)));
  }
}

function hook(directory: string, name: string, cwd: string, command?: string, eventName?: string) {
  const result = spawnSync("python3", [path.join(directory, ".codex/hooks", name)], {
    cwd, env, encoding: "utf8", input: JSON.stringify({
      cwd, session_id: "node", turn_id: "node-turn",
      hook_event_name: eventName ?? (command ? "PreToolUse" : "UserPromptSubmit"),
      tool_name: "Bash", tool_use_id: "node-call", tool_input: { command },
    }),
  });
  expect(result.status, result.stderr).toBe(0);
  return result.stdout ? JSON.parse(result.stdout) : {};
}

it.each([false, true])("validates a frozen node without controller pollution (target initialized=%s)", (initialized) => {
  const parent = task("create", "Controller fixture", "--slug", "controller", "--description", "Synthetic authorized package", "--no-start");
  const contract = "# Synthetic contract\n\n## Acceptance Criteria\n\n- [ ] T1: Bound node only.\n\n"
    + "## 决策覆盖\n\n| 接受条件 | 处置 | 证据 |\n| --- | --- | --- |\n| T1 | Existing node validation | prd.md |\n\n"
    + "## 验收覆盖\n\n| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |\n"
    + "| --- | --- | --- | --- | --- | --- |\n| T1 | Node | Fixture | Hooks | result.md | Wrong actor |\n"
    + "\n## 实施步骤\n\n- [ ] 1.1 Check node｜Fixture authorization｜result.md｜Wrong context\n";
  fs.writeFileSync(path.join(root, parent, "prd.md"), contract);
  task("phase", "init", parent, "--task-kind", "combined", "--complexity", "complex",
    "--project-context", "existing", "--phase-ids",
    "goal_exploration_and_requirements,decision_space_construction_and_merging,solution_design_and_convergence,task_implementation,delivery_review_and_closeout");
  for (const outcome of ["accepted", "decision_space", "implementation_contract"]) {
    const artifact = JSON.parse(task("phase", "artifact", parent,
      "--expected-route-revision", "1", "--artifact-ref", "prd.md"));
    task("phase", "accept", parent, "--expected-route-revision", "1",
      "--artifact-revision", artifact.artifact_revision, "--result-ref", "prd.md",
      "--outcome-kind", outcome, "--evidence-ref", "fixture:approval");
  }
  task("phase", "authorize", parent, "--expected-route-revision", "1",
    "--contract-ref", "prd.md", "--approval-ref", "fixture:approval");
  task("start", parent);
  const child = task("create", "Node fixture", "--slug", "node", "--description", "Bound source",
    "--parent", path.basename(parent), "--no-start");
  fs.writeFileSync(path.join(root, child, "settings.json"), JSON.stringify({
    version: 1, provider: "codex", model: "fixture", effort: "high", mode: "full-access",
  }));
  fs.writeFileSync(path.join(root, child, "requirements.json"), JSON.stringify({
    version: 1, allowed_paths: ["source.py"],
  }));
  const target = path.join(root, "target");
  fs.mkdirSync(target);
  run("git", ["init", "-b", "main"], target);
  run("git", ["config", "user.name", "Fixture"], target);
  run("git", ["config", "user.email", "fixture@example.com"], target);
  fs.writeFileSync(path.join(target, "source.py"), "value = 1\n");
  run("git", ["add", "source.py"], target);
  run("git", ["-c", "commit.gpgsign=false", "commit", "-m", "fixture"], target);
  installHooks(root);
  if (initialized) {
    fs.cpSync(path.join(root, ".trellis/scripts"), path.join(target, ".trellis/scripts"), { recursive: true });
    installHooks(target);
  }
  // Model the controller's saved native identity; no provider runs in this fixture.
  const locator = run("python3", ["-c", `
import sys
from pathlib import Path
sys.path.insert(0, '.trellis/scripts')
from common import worktree_delegation as d
root, child, target = map(Path, sys.argv[1:])
r = d.freeze(root, child, target, 'main', 'main', 'settings.json', 'requirements.json', target_mode='directory')
r.update(attempt_id='a'*32, agent_id='11111111-1111-4111-8111-111111111111',
         workspace_id='fixture', worktree_path=str(target), status='running', execution_permission='preparation')
p = d.runtime_path(root, child.name)
d.save(p, r)
print(d.projection(root, child, r, p))
`, root, path.join(root, child), target]);
  const sessions = path.join(root, ".trellis/.runtime/sessions");
  const before = fs.readdirSync(sessions).map((file) => [file, fs.readFileSync(path.join(sessions, file), "utf8")]);
  env.TRELLIS_DELEGATION_CONTEXT = locator;
  env.PASEO_AGENT_ID = "11111111-1111-4111-8111-111111111111";
  const installed = initialized ? target : root;
  expect(hook(installed, "turn-guard.py", target)).toEqual({});
  expect(hook(installed, "turn-guard.py", target, undefined, "Stop")).toEqual({});
  expect(hook(installed, "inject-workflow-state.py", target)
    .hookSpecificOutput.additionalContext).toContain('"delegated_node"');
  expect(hook(installed, "inject-shell-session-context.py", target,
    "python3 .trellis/scripts/task.py current")).toEqual({});
  expect(hook(installed, "inject-shell-session-context.py", target,
    "python3 .trellis/scripts/task.py turn record --help")).toEqual({});
  expect(fs.readdirSync(sessions).map((file) => [file, fs.readFileSync(path.join(sessions, file), "utf8")])).toEqual(before);
  expect(fs.existsSync(path.join(target, ".trellis/.runtime"))).toBe(false);

  const context = JSON.parse(fs.readFileSync(JSON.parse(fs.readFileSync(locator, "utf8")).context_ref, "utf8"));
  const original = fs.readFileSync(context.record_ref, "utf8");
  for (const invalid of [{ status: "retired" }, { cancel_requested: true },
    { quarantined: true }, { execution_permission: "revoked" }]) {
    fs.writeFileSync(context.record_ref, JSON.stringify({ ...JSON.parse(original), ...invalid }));
    const stopped = hook(installed, "turn-guard.py", target, undefined, "Stop");
    expect(stopped.continue).toBe(false);
    expect(stopped.decision).toBeUndefined();
    expect(hook(installed, "inject-workflow-state.py", target)
      .hookSpecificOutput.additionalContext).toContain("blocked");
    expect(fs.existsSync(path.join(sessions, "codex_node.json"))).toBe(false);
  }
  fs.writeFileSync(context.record_ref, original);
  env.PASEO_AGENT_ID = "wrong-agent";
  expect(hook(installed, "turn-guard.py", target).systemMessage).toContain("PROTECTION_FAILED");
  expect(hook(installed, "inject-workflow-state.py", target)
    .hookSpecificOutput.additionalContext).toContain("blocked");
  expect(hook(installed, "inject-shell-session-context.py", target,
    "python3 .trellis/scripts/task.py current").hookSpecificOutput.permissionDecision).toBe("deny");
  expect(fs.existsSync(path.join(sessions, "codex_node.json"))).toBe(false);
}, 15000);
