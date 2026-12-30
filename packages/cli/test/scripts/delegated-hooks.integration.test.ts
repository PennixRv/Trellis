import { afterEach, beforeEach, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";

const templates = path.resolve(__dirname, "../../src/templates");
let root: string;
let env: NodeJS.ProcessEnv;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-delegated-hooks-"));
  env = { ...process.env, HOME: root, TRELLIS_DEVELOPER: "fixture", TRELLIS_CONTEXT_ID: "codex_fixture",
    TRELLIS_DELEGATION_CONTEXT: "", PASEO_AGENT_ID: "", TRELLIS_HOOKS: "1",
    TRELLIS_DISABLE_HOOKS: "0", PYTHONDONTWRITEBYTECODE: "1" };
  fs.cpSync(path.join(templates, "trellis/scripts"), path.join(root, ".trellis/scripts"), {
    recursive: true, filter: (source) => !source.split(path.sep).includes("__pycache__"),
  });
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

it.each([
  { initialized: false, skipped: false },
  { initialized: true, skipped: false },
  { initialized: false, skipped: true },
])("validates a frozen node without controller pollution ($initialized, skipped design=$skipped)", ({ initialized, skipped }) => {
  const parent = task("create", "Controller fixture", "--slug", "controller", "--description", "Synthetic authorized package", "--no-start");
  const contract = "# Synthetic contract\n\n## Acceptance Criteria\n\n- [ ] T1: Bound node only.\n\n"
    + "## 决策覆盖\n\n| 接受条件 | 处置 | 证据 |\n| --- | --- | --- |\n| T1 | Existing node validation | prd.md |\n\n"
    + "## 验收覆盖\n\n| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |\n"
    + "| --- | --- | --- | --- | --- | --- |\n| T1 | Node | Fixture | Hooks | result.md | Wrong actor |\n"
    + "\n## 实施步骤\n\n- [ ] 1.1 Check node｜Fixture authorization｜result.md｜Wrong context\n";
  fs.writeFileSync(path.join(root, parent, "prd.md"), contract);
  task("phase", "init", parent, "--task-kind", "combined", "--complexity", skipped ? "simple" : "complex",
    "--project-context", "existing", "--phase-ids",
    skipped
      ? "goal_exploration_and_requirements,solution_design_and_convergence,task_implementation,delivery_review_and_closeout"
      : "goal_exploration_and_requirements,decision_space_construction_and_merging,solution_design_and_convergence,task_implementation,delivery_review_and_closeout",
    ...(skipped ? ["--route-reason", "bounded existing design", "--route-evidence-ref", "prd.md"] : []));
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
  const digest = (file: string) => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  fs.writeFileSync(path.join(root, parent, "packages.json"), JSON.stringify({
    version: 1, packages: [{
      id: "node", child_task_id: JSON.parse(fs.readFileSync(path.join(root, child, "task.json"), "utf8")).id,
      target_mode: "directory", target_repo: target, execution_branch: "main", integration_branch: "main",
      contract_sha256: digest(path.join(root, child, "prd.md")),
      requirements_sha256: digest(path.join(root, child, "requirements.json")), dependencies: [],
    }],
  }));
  for (const outcome of skipped ? ["accepted"] : ["accepted", "decision_space", "implementation_contract"]) {
    const artifact = JSON.parse(task("phase", "artifact", parent,
      "--expected-route-revision", "1", "--artifact-ref", "prd.md", "--artifact-ref", "packages.json"));
    task("phase", "accept", parent, "--expected-route-revision", "1",
      "--artifact-revision", artifact.artifact_revision, "--result-ref", "prd.md",
      "--outcome-kind", outcome, "--evidence-ref", "fixture:approval");
  }
  if (skipped) {
    fs.copyFileSync(path.join(root, parent, "packages.json"),
      path.join(root, parent, "unaccepted-packages.json"));
    task("phase", "artifact", parent, "--expected-route-revision", "1",
      "--artifact-ref", "unaccepted-packages.json");
    task("phase", "skip", parent, "--expected-route-revision", "1",
      "--reason", "reuse the accepted bounded requirements",
      "--contract-ref", "prd.md", "--evidence-ref", "prd.md");
  }
  task("phase", "authorize", parent, "--expected-route-revision", "1",
    "--contract-ref", "prd.md", "--approval-ref", "fixture:approval");
  task("phase", "admission", parent, "--expected-route-revision", "1", "--admission-state", "ready",
    "--dependency", "pennix-lifecycle", "--dependency", "paseo", "--dependency", "git",
    "--evidence-ref", "fixture:isolated-native-contract");
  task("start", parent);
  installHooks(root);
  if (initialized) {
    fs.cpSync(path.join(root, ".trellis/scripts"), path.join(target, ".trellis/scripts"), { recursive: true });
    installHooks(target);
    run("git", ["add", ".trellis/scripts", ".codex/hooks"], target);
    run("git", ["-c", "commit.gpgsign=false", "commit", "-m", "existing project assets"], target);
  }
  // Model the controller's saved native identity; no provider runs in this fixture.
  const locator = run("python3", ["-c", `
import sys
from pathlib import Path
sys.path.insert(0, '.trellis/scripts')
from common import worktree_delegation as d
from common.task_workflow import TaskWorkflowError
from unittest.mock import patch
import os
root, child, target = map(Path, sys.argv[1:])
r = d.freeze(root, child, target, 'main', 'main', 'settings.json', 'requirements.json', target_mode='directory')
if d.task_inputs(child)[2]['phases']['solution_design_and_convergence']['status'] == 'skipped':
    try:
        d.attach_package(child, r, 'unaccepted-packages.json')
    except TaskWorkflowError as error:
        assert 'accepted parent' in str(error)
    else:
        raise AssertionError('a skipped design must not authorize its draft attachment')
d.attach_package(child, r, 'packages.json')
r.update(attempt_id='a'*32, agent_id='11111111-1111-4111-8111-111111111111',
         workspace_id='fixture', worktree_path=str(target), status='running', execution_permission='preparation',
         control_project_id=d.digest(str(root).encode()), inputs=[])
p = d.runtime_path(root, child.name)
d.package_admission(root, child, r, p)
d.checkout_claim(r, p)
d.save(p, r)
startup = d.projection(root, child, r, p)
with patch.dict(os.environ, {'TRELLIS_DELEGATION_CONTEXT': str(startup), 'PASEO_AGENT_ID': r['agent_id']}), patch.object(Path, 'cwd', return_value=target):
    initial = d.node_context()
    assert initial['inputs'] == [] and 'ready_path' not in initial
r['inputs'] = [{'id': 'first', 'stage': 'prepare', 'delivery': 'consumed', 'turn_id': 'native-turn'}]
d.save(p, r)
d.projection(root, child, r, p)
assigned = d.read(p.with_name('context.json'))
assigned.update(input_id='first', stage='prepare', **d.contract.candidate_paths(r, 'first'))
directory = p.parent / 'inputs' / r['attempt_id'] / 'first'
d.save(directory / 'context.json', assigned)
(directory / 'prompt.txt').write_text('prepare: inspect the frozen fixture input')
r['inputs'][0].update(context_ref=str(directory / 'context.json'), prompt_ref=str(directory / 'prompt.txt'),
    context_sha256=d.digest((directory / 'context.json').read_bytes()),
    prompt_sha256=d.digest((directory / 'prompt.txt').read_bytes()))
d.save(p, r)
print(d.projection(root, child, r, p))
`, root, path.join(root, child), target]);
  const sessions = path.join(root, ".trellis/.runtime/sessions");
  const before = fs.readdirSync(sessions).map((file) => [file, fs.readFileSync(path.join(sessions, file), "utf8")]);
  env.TRELLIS_DELEGATION_CONTEXT = locator;
  env.PASEO_AGENT_ID = "11111111-1111-4111-8111-111111111111";
  const context = JSON.parse(fs.readFileSync(JSON.parse(fs.readFileSync(locator, "utf8")).context_ref, "utf8"));
  const record = JSON.parse(fs.readFileSync(context.record_ref, "utf8"));
  const nodeFixture = path.join(root, "node-native.json");
  const agent = { id: record.agent_id, workspaceId: record.workspace_id, cwd: target,
    status: "running", activeTurn: { id: "native-turn" }, labels: {
      "trellis.attempt": record.attempt_id, "trellis.control": record.control_project_id,
      "trellis.child": record.binding.child_task_id,
    } };
  fs.writeFileSync(nodeFixture, JSON.stringify({
    inspect: { agents: [agent], workspaces: [{ id: record.workspace_id, workspaceDirectory: target }],
      lifecycle: { autoArchiveAfterMerge: false } },
    observe: { agent }, queue: { held: false, items: [] },
    timeline: { epoch: "fixture", reset: false, gap: false, stale_cursor: false,
      has_older: false, has_newer: false, end_cursor: { epoch: "fixture", seq: 1 },
      entries: [{ kind: "user_message", message_ids: ["first"], turn_id: "native-turn", seq_start: 1 }] },
  }));
  const bin = path.join(root, "bin");
  fs.mkdirSync(bin);
  fs.writeFileSync(path.join(bin, "trellis-paseo-adapter"), `#!/usr/bin/env python3
import json, os, sys
from pathlib import Path
request = json.load(sys.stdin)
observations = json.loads(Path(os.environ["PASEO_NODE_FIXTURE"]).read_text())[request["operation"]]
print(json.dumps({**{key: request[key] for key in ("version", "operation", "attempt_id", "binding_revision")},
                  "ok": True, "observations": observations}))
`, { mode: 0o755 });
  env.PASEO_NODE_FIXTURE = nodeFixture;
  env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  run("python3", ["-c", `import sys
sys.path.insert(0, ${JSON.stringify(path.join(initialized ? target : root, ".trellis/scripts"))})
from common.worktree_delegation import node_context
assert node_context(input_boundary=True)["input_ids"] == ["first"]
`], target);
  const installed = initialized ? target : root;
  expect(hook(installed, "turn-guard.py", target)).toEqual({});
  expect(hook(installed, "turn-guard.py", target, undefined, "Stop")).toEqual({});
  expect(hook(installed, "inject-workflow-state.py", target)
    .hookSpecificOutput.additionalContext).toContain('"delegated_node"');
  expect(hook(installed, "inject-shell-session-context.py", target,
    "python3 .trellis/scripts/task.py current")).toEqual({});
  expect(hook(installed, "inject-shell-session-context.py", target,
    "python3 .trellis/scripts/task.py turn record --help")).toEqual({});
  const current = JSON.parse(run("python3", [path.join(root, ".trellis/scripts/task.py"),
    "current", "--json"], target));
  expect(current.source).toBe("delegated_node");
  expect(current.current_task.dir).toBe(child);
  expect(fs.readdirSync(sessions).map((file) => [file, fs.readFileSync(path.join(sessions, file), "utf8")])).toEqual(before);
  expect(fs.existsSync(path.join(target, ".trellis/.runtime"))).toBe(false);

  expect(JSON.parse(fs.readFileSync(context.record_ref, "utf8"))).toEqual(record);
  const originalSource = fs.readFileSync(path.join(target, "source.py"));
  fs.appendFileSync(path.join(target, "source.py"), "# unpreserved boundary\n");
  expect(hook(installed, "inject-workflow-state.py", target)
    .hookSpecificOutput.additionalContext).toContain("blocked");
  expect(JSON.parse(run("python3", [path.join(root, ".trellis/scripts/task.py"),
    "current", "--json"], target)).source).toBe("delegated_node");
  fs.writeFileSync(path.join(target, "source.py"), originalSource);
  const gitDir = run("git", ["rev-parse", "--absolute-git-dir"], target);
  const claimPath = path.join(gitDir, "trellis-delegation-owner.json");
  const originalClaim = fs.readFileSync(claimPath, "utf8");
  fs.writeFileSync(claimPath, JSON.stringify({ ...JSON.parse(originalClaim), control_project_id: "another-owner" }));
  expect(hook(installed, "inject-workflow-state.py", target)
    .hookSpecificOutput.additionalContext).toContain("blocked");
  fs.writeFileSync(claimPath, originalClaim);
  const taskFile = path.join(root, ".trellis/tasks/in_progress", path.basename(parent), "task.json");
  const originalTask = fs.readFileSync(taskFile, "utf8");
  for (const change of ["approval", "accepted-basis", "admission"]) {
    const data = JSON.parse(originalTask);
    const state = data.meta.task_workflow;
    if (change === "approval") state.implementation_authorization.approval_ref = "fixture:other-approval";
    else if (change === "accepted-basis") {
      const design = state.phases.goal_exploration_and_requirements;
      design.result_revision = String(Number(design.result_revision) + 1);
      design.acceptance.result_revision = design.result_revision;
    } else {
      state.route_dependencies = ["pennix-lifecycle", "paseo"];
      state.route_dependency_admission.dependencies = [...state.route_dependencies];
    }
    fs.writeFileSync(taskFile, JSON.stringify(data));
    expect(hook(installed, "inject-workflow-state.py", target)
      .hookSpecificOutput.additionalContext, change).toContain("blocked");
    fs.writeFileSync(taskFile, originalTask);
  }
  const promptPath = context.inputs[0].prompt_ref;
  const originalPrompt = fs.readFileSync(promptPath);
  fs.appendFileSync(promptPath, "\nChanged input after approval");
  expect(hook(installed, "inject-workflow-state.py", target)
    .hookSpecificOutput.additionalContext).toContain("blocked");
  fs.writeFileSync(promptPath, originalPrompt);
  const outside = path.join(root, "outside-candidate");
  fs.mkdirSync(outside);
  const redirected = path.join(target, ".trellis-delegation");
  fs.symlinkSync(outside, redirected, "dir");
  expect(hook(installed, "inject-workflow-state.py", target)
    .hookSpecificOutput.additionalContext).toContain("blocked");
  expect(fs.readdirSync(outside)).toEqual([]);
  fs.unlinkSync(redirected);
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
