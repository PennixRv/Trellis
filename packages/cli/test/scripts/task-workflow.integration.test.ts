import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { parseTaskWorkflowState } from "@pennixrv/trellis-core/task";
import { createHash } from "node:crypto";

const COVERAGE =
  "\n## 验收覆盖\n\n| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |\n| --- | --- | --- | --- | --- | --- |\n| scoped behavior | implement | cli | integration tests | test receipt | failed check |\n";

const TEMPLATE_SCRIPTS = path.resolve(
  __dirname,
  "../../src/templates/trellis/scripts",
);
const TASK = "10-31-phase-workflow-test";
const GOAL_EXPLORATION_AND_REQUIREMENTS = "goal_exploration_and_requirements";
const DECISION_SPACE_CONSTRUCTION_AND_MERGING =
  "decision_space_construction_and_merging";
const SOLUTION_DESIGN_AND_CONVERGENCE = "solution_design_and_convergence";
const TASK_IMPLEMENTATION = "task_implementation";
const DELIVERY_REVIEW_AND_CLOSEOUT = "delivery_review_and_closeout";
const BAD_STRONG = "**停在接纳边界：**未执行";
const FIXED_STRONG = "**停在接纳边界**：未执行";
const WEB_MARKER = "\uE200cite\uE202turn9view1\uE201";

function taskDirectory(root: string, name = TASK): string {
  const tasks = path.join(root, ".trellis", "tasks");
  const candidates = ["planning", "in_progress", "cancelled"].map((status) =>
    path.join(tasks, status, name),
  );
  const completed = path.join(tasks, "completed");
  if (fs.existsSync(completed)) {
    candidates.push(
      ...fs
        .readdirSync(completed)
        .map((month) => path.join(completed, month, name)),
    );
  }
  const existing = candidates.filter((directory) => fs.existsSync(directory));
  if (existing.length > 1) throw new Error(`Ambiguous fixture: ${name}`);
  return existing[0] ?? path.join(tasks, "in_progress", name);
}

function planFixture(root: string): string {
  const directory = taskDirectory(root);
  const planning = path.join(root, ".trellis", "tasks", "planning", TASK);
  fs.mkdirSync(path.dirname(planning), { recursive: true });
  fs.renameSync(directory, planning);
  return path.join(planning, "task.json");
}

function hasPython(): boolean {
  try {
    execFileSync("python3", ["--version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function setupRepo(root: string): void {
  fs.writeFileSync(
    path.join(root, ".gitignore"),
    ".trellis/.runtime/\n__pycache__/\n",
  );
  const scriptsDir = path.join(root, ".trellis", "scripts");
  fs.mkdirSync(scriptsDir, { recursive: true });
  fs.cpSync(TEMPLATE_SCRIPTS, scriptsDir, { recursive: true });
  const taskDir = taskDirectory(root, TASK);
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, "prd.md"), "# Requirements\n" + COVERAGE);
  fs.writeFileSync(
    path.join(taskDir, "task.json"),
    JSON.stringify({
      id: TASK,
      name: TASK,
      title: "Phase workflow test",
      description: "Integration fixture",
      status: "in_progress",
      dev_type: null,
      scope: null,
      package: null,
      priority: "P2",
      creator: "tester",
      assignee: "tester",
      createdAt: "2026-10-31",
      completedAt: null,
      branch: null,
      base_branch: null,
      worktree_path: null,
      commit: null,
      pr_url: null,
      subtasks: [],
      children: [],
      parent: null,
      relatedFiles: [],
      notes: "",
      meta: {},
    }) + "\n",
  );
}

function runTask(root: string, ...args: string[]) {
  return spawnSync("python3", [".trellis/scripts/task.py", ...args], {
    cwd: root,
    encoding: "utf-8",
  });
}

function runTaskAs(root: string, sessionId: string, ...args: string[]) {
  return spawnSync("python3", [".trellis/scripts/task.py", ...args], {
    cwd: root,
    encoding: "utf-8",
    env: { ...process.env, TRELLIS_CONTEXT_ID: sessionId },
  });
}

function runOkAs(root: string, sessionId: string, ...args: string[]): string {
  const result = runTaskAs(root, sessionId, ...args);
  if (result.status !== 0) {
    throw new Error(
      `task.py ${args.join(" ")} failed: ${result.stdout} ${result.stderr}`,
    );
  }
  return result.stdout;
}

interface TaskWorkflowState {
  task_route_revision: string;
  task_kind: string;
  complexity: string;
  project_context: string;
  current_phase_id: string;
  phase_ids: string[];
  phases: Record<
    string,
    {
      artifact_revision?: string;
      input_revision?: string;
      result_revision?: string;
      status?: string;
      outcome_kind?: string;
      acceptance?: {
        artifact_revision?: string;
        result_revision?: string;
        input_revision?: string;
        task_route_revision?: string;
        evidence_refs?: string[];
      };
    }
  >;
  implementation_authorization: {
    contract_ref: string;
    contract_revision: string;
    approval_ref: string;
    task_route_revision: string;
  } | null;
  skip_records: Record<string, { reason: string }>;
  return_record: { evidence_refs?: string[] } | null;
}

function readState(root: string): TaskWorkflowState {
  const task = JSON.parse(
    fs.readFileSync(path.join(taskDirectory(root, TASK), "task.json"), "utf-8"),
  ) as { meta: { task_workflow: TaskWorkflowState } };
  return task.meta.task_workflow;
}

function runOk(root: string, ...args: string[]): string {
  const result = runTask(root, ...args);
  if (result.status !== 0) {
    throw new Error(`task.py ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout;
}

function setArtifact(
  root: string,
  phase: string,
  artifactRef = "prd.md",
): string {
  const output = runOk(
    root,
    "phase",
    "artifact",
    TASK,
    "--expected-route-revision",
    readState(root).task_route_revision,
    "--artifact-ref",
    artifactRef,
  );
  const revision = JSON.parse(output).artifact_revision as string;
  expect(readState(root).phases[phase].artifact_revision).toBe(revision);
  return revision;
}

function accept(
  root: string,
  phase: string,
  outcome: string,
  options: string[] = [],
  artifactRef = "prd.md",
): void {
  const state = readState(root);
  const revision = setArtifact(root, phase, artifactRef);
  runOk(
    root,
    "phase",
    "accept",
    TASK,
    "--expected-route-revision",
    state.task_route_revision,
    "--artifact-revision",
    revision,
    "--result-ref",
    artifactRef,
    "--outcome-kind",
    outcome,
    "--evidence-ref",
    artifactRef,
    ...options,
  );
}

function prepareImplementationContract(root: string, appendix = ""): string {
  runOk(
    root,
    "phase",
    "init",
    TASK,
    "--task-kind",
    "combined",
    "--complexity",
    "standard",
    "--project-context",
    "existing",
    "--phase-ids",
    [
      GOAL_EXPLORATION_AND_REQUIREMENTS,
      DECISION_SPACE_CONSTRUCTION_AND_MERGING,
      SOLUTION_DESIGN_AND_CONVERGENCE,
      TASK_IMPLEMENTATION,
      DELIVERY_REVIEW_AND_CLOSEOUT,
    ].join(","),
  );
  accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted", [
    "--evidence-ref",
    "user-message:requirements-approved",
  ]);
  runOk(
    root,
    "phase",
    "skip",
    TASK,
    "--expected-route-revision",
    readState(root).task_route_revision,
    "--reason",
    "No unresolved alternatives remain",
    "--evidence-ref",
    "prd.md",
  );
  const designPath = path.join(taskDirectory(root, TASK), "design.md");
  fs.writeFileSync(
    designPath,
    "# Accepted implementation contract\n" + COVERAGE + appendix,
  );
  accept(
    root,
    SOLUTION_DESIGN_AND_CONVERGENCE,
    "implementation_contract",
    [],
    "design.md",
  );
  return designPath;
}

function authorizeImplementation(
  root: string,
  contractRef: string,
  approvalRef = "user-message:implementation-approved",
): void {
  runOk(
    root,
    "phase",
    "authorize",
    TASK,
    "--expected-route-revision",
    readState(root).task_route_revision,
    "--contract-ref",
    contractRef,
    "--approval-ref",
    approvalRef,
  );
}

function approveDelegationPackage(root: string, child: string): void {
  const childDir = taskDirectory(root, child);
  const childTask = JSON.parse(
    fs.readFileSync(path.join(childDir, "task.json"), "utf8"),
  );
  const revision = (name: string) =>
    createHash("sha256")
      .update(fs.readFileSync(path.join(childDir, name)))
      .digest("hex");
  fs.writeFileSync(
    path.join(taskDirectory(root), "delegation-packages.json"),
    JSON.stringify({
      version: 1,
      packages: [
        {
          id: "fixture-package",
          child_task_id: childTask.id,
          target_mode: "worktree",
          target_repo: root,
          execution_branch: childTask.branch,
          integration_branch: "main",
          contract_sha256: revision("prd.md"),
          requirements_sha256: revision("requirements.json"),
          dependencies: [],
        },
      ],
    }),
  );
  runOk(
    root,
    "phase",
    "return",
    TASK,
    "--expected-route-revision",
    readState(root).task_route_revision,
    "--target-phase",
    SOLUTION_DESIGN_AND_CONVERGENCE,
    "--reason",
    "bind the approved child attachment",
    "--evidence-ref",
    "design.md",
  );
  const artifact = JSON.parse(
    runOk(
      root,
      "phase",
      "artifact",
      TASK,
      "--expected-route-revision",
      readState(root).task_route_revision,
      "--artifact-ref",
      "design.md",
      "--artifact-ref",
      "delegation-packages.json",
    ),
  );
  runOk(
    root,
    "phase",
    "accept",
    TASK,
    "--expected-route-revision",
    readState(root).task_route_revision,
    "--artifact-revision",
    artifact.artifact_revision,
    "--result-ref",
    "design.md",
    "--outcome-kind",
    "implementation_contract",
    "--evidence-ref",
    "design.md",
  );
  authorizeImplementation(root, "design.md");
  linkChildTask(root);
}

function createGitBaseline(root: string): string {
  execFileSync("git", ["init", "--initial-branch=main"], {
    cwd: root,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "user.name", "Trellis test"], { cwd: root });
  execFileSync(
    "git",
    ["config", "user.email", "trellis-test@example.invalid"],
    { cwd: root },
  );
  execFileSync("git", ["add", "."], { cwd: root });
  execFileSync("git", ["commit", "-m", "test baseline"], {
    cwd: root,
    stdio: "ignore",
  });
  return execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf-8",
  }).trim();
}

function linkChildTask(root: string, admissionState = "ready"): string {
  const childId = "10-31-delegated-child";
  const childDir = taskDirectory(root, childId);
  fs.mkdirSync(childDir, { recursive: true });
  fs.writeFileSync(
    path.join(childDir, "prd.md"),
    "# Child implementation contract\nImplement the scoped change.\n" +
      COVERAGE,
  );
  const childTask = JSON.parse(
    fs.readFileSync(path.join(taskDirectory(root), "task.json"), "utf-8"),
  ) as Record<string, unknown>;
  Object.assign(childTask, {
    id: childId,
    name: childId,
    title: "Delegated child",
    branch: "test/delegated-child",
    base_branch: "main",
    parent: TASK,
    children: [],
    meta: {},
  });
  fs.writeFileSync(
    path.join(childDir, "task.json"),
    `${JSON.stringify(childTask, null, 2)}\n`,
  );
  const parentPath = path.join(taskDirectory(root), "task.json");
  const parentTask = JSON.parse(fs.readFileSync(parentPath, "utf-8")) as {
    children: string[];
    meta: Record<string, unknown>;
  };
  parentTask.children = [childId];
  fs.writeFileSync(parentPath, `${JSON.stringify(parentTask, null, 2)}\n`);
  runOk(
    root,
    "phase",
    "admission",
    TASK,
    "--expected-route-revision",
    readState(root).task_route_revision,
    "--dependency",
    "pennix-lifecycle",
    "--dependency",
    "paseo",
    "--dependency",
    "git",
    "--admission-state",
    admissionState,
    "--evidence-ref",
    "prd.md",
  );
  return childId;
}

function installPaseoStub(root: string): { binDir: string; callsFile: string } {
  const binDir = path.join(root, "test-bin");
  fs.mkdirSync(binDir, { recursive: true });
  const callsFile = path.join(root, "paseo-calls.jsonl");
  const script = `#!/usr/bin/env node
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const args = process.argv.slice(2);
const repo = process.env.PASEO_TEST_REPO;
const calls = process.env.PASEO_TEST_CALLS;
fs.appendFileSync(calls, JSON.stringify({ args }) + "\\n");
if (args[0] === "--version") { console.log("paseo test"); process.exit(0); }
if (args[0] === "workspace" && args[1] === "ls") {
  const worktree = path.join(repo, ".paseo-worktrees", "10-31-delegated-child");
  const rows = process.env.PASEO_TEST_WORKSPACE_ACTIVE === "0" ? [] : [{ workspaceId: "workspace-test-id", cwd: worktree }];
  console.log(JSON.stringify(rows));
  process.exit(0);
}
if (args[0] === "agent" && args[1] === "ls") {
  const status = process.env.PASEO_TEST_AGENT_STATUS || "closed";
  const rows = status === "none" ? [] : [{ id: process.env.PASEO_TEST_AGENT_ID || "agent-test-id", status, cwd: path.join(repo, ".paseo-worktrees", "10-31-delegated-child") }];
  console.log(JSON.stringify(rows));
  process.exit(0);
}
if (args[0] === "workspace" && args[1] === "create") {
  const value = (name) => args[args.indexOf(name) + 1];
  const worktree = path.join(repo, ".paseo-worktrees", value("--worktree-slug"));
  fs.mkdirSync(path.dirname(worktree), { recursive: true });
  const result = spawnSync("git", ["-C", repo, "worktree", "add", "-b", value("--new-branch"), worktree, value("--base")], { encoding: "utf8" });
  if (result.status !== 0) { process.stderr.write(result.stderr); process.exit(result.status || 1); }
  console.log(JSON.stringify({ workspaceId: "workspace-test-id", cwd: worktree }));
  process.exit(0);
}
if (args[0] === "run") {
  if (process.env.PASEO_TEST_FAIL_RUN === "1") { process.stderr.write("injected run failure"); process.exit(1); }
  console.log(JSON.stringify({ agentId: process.env.PASEO_TEST_RUN_AGENT_ID || "agent-test-id" }));
  process.exit(0);
}
process.stderr.write("unexpected Paseo arguments");
process.exit(2);
`;
  const executable = path.join(binDir, "paseo");
  fs.writeFileSync(executable, script, { mode: 0o755 });
  return { binDir, callsFile };
}

function runTaskWithEnv(
  root: string,
  env: NodeJS.ProcessEnv,
  ...args: string[]
) {
  return spawnSync("python3", [".trellis/scripts/task.py", ...args], {
    cwd: root,
    encoding: "utf-8",
    env: { ...process.env, ...env },
  });
}

describe.skipIf(!hasPython())("task.py phase workflow", () => {
  let root: string;

  it("checks the exact bound bytes on preflight and accept; preview never writes", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const config = path.join(root, ".trellis", "config.yaml");
    const directory = taskDirectory(root);
    const artifact = path.join(directory, "execution.md");
    const protectedText = [
      `> ${BAD_STRONG} ${WEB_MARKER}`,
      `"${BAD_STRONG} ${WEB_MARKER}"`,
      `“${BAD_STRONG} ${WEB_MARKER}”`,
      `\\${BAD_STRONG} \\${WEB_MARKER}`,
      `\`\` literal\n${BAD_STRONG} ${WEB_MARKER} \` \`\``,
      `    ${BAD_STRONG} ${WEB_MARKER}`,
      `- \`\`\`md\n  ${BAD_STRONG} ${WEB_MARKER}\n  \`\`\``,
      `**甲**然后：**乙**`,
      `**这是完整句子。**`,
    ].join("\n\n");
    const broken = `${BAD_STRONG}\n${WEB_MARKER}\n\n${protectedText}\n`;
    const fixed = `${FIXED_STRONG}\n[Source](https://example.com/)\n\n${protectedText}\n`;
    fs.writeFileSync(config, "markdown_format_gate: true\n");
    fs.writeFileSync(artifact, broken);
    const revision = setArtifact(root, TASK_IMPLEMENTATION, "execution.md");
    const preflight = (value: string) =>
      runTask(
        root,
        "phase",
        "preflight",
        TASK,
        "--result-ref",
        "execution.md",
        "--outcome-kind",
        "accepted",
        "--artifact-revision",
        value,
      );
    const acceptExecution = (value: string) =>
      runTask(
        root,
        "phase",
        "accept",
        TASK,
        "--expected-route-revision",
        "1",
        "--artifact-revision",
        value,
        "--result-ref",
        "execution.md",
        "--outcome-kind",
        "accepted",
        "--evidence-ref",
        "execution.md",
      );
    const check = () =>
      spawnSync(
        "python3",
        [".trellis/scripts/markdown_format.py", "--preview", artifact],
        { cwd: root, encoding: "utf-8" },
      );

    expect(preflight(revision).stderr).toContain(
      "TASK_PHASE_MARKDOWN_FORMAT: execution.md:1:",
    );
    const rejection = acceptExecution(revision);
    expect(rejection.status).toBe(1);
    expect(rejection.stderr).toContain(
      "execution.md:2:1: unresolved web citation marker",
    );
    expect(readState(root).current_phase_id).toBe(TASK_IMPLEMENTATION);
    const preview = check();
    expect(preview.status).toBe(1);
    expect(preview.stdout).toContain(`-${BAD_STRONG}\n+${FIXED_STRONG}`);
    expect(preview.stderr.trim().split("\n")).toHaveLength(2);
    expect(fs.readFileSync(artifact, "utf8")).toBe(broken);

    fs.writeFileSync(artifact, fixed);
    expect(acceptExecution(revision).stderr).toContain(
      "TASK_PHASE_STALE_ARTIFACT",
    );
    const fixedRevision = setArtifact(
      root,
      TASK_IMPLEMENTATION,
      "execution.md",
    );
    expect(preflight(fixedRevision).status).toBe(0);
    expect(check().status).toBe(0);
    expect(acceptExecution(fixedRevision).stderr).toBe("");
    expect(readState(root).current_phase_id).toBe(DELIVERY_REVIEW_AND_CLOSEOUT);
    expect(fs.readFileSync(artifact, "utf8")).toBe(fixed);
  });

  it("leaves a legacy phase result alone, rejects unreadable new artifacts, and keeps acceptance read-only", () => {
    const directory = taskDirectory(root);
    const prd = path.join(directory, "prd.md");
    fs.appendFileSync(prd, `\n${BAD_STRONG}\n`);
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    fs.writeFileSync(
      path.join(root, ".trellis", "config.yaml"),
      "markdown_format_gate: true\n",
    );
    const artifact = path.join(directory, "execution.md");
    fs.writeFileSync(artifact, Buffer.from([0xff]));
    const revision = setArtifact(root, TASK_IMPLEMENTATION, "execution.md");
    const preflight = () =>
      runTask(root, "phase", "preflight", TASK, "--result-ref", "execution.md");
    expect(preflight().stderr).toContain("cannot decode Markdown as UTF-8");
    fs.unlinkSync(artifact);
    expect(preflight().stderr).toContain("TASK_PHASE_ARTIFACT_INVALID");
    fs.writeFileSync(artifact, FIXED_STRONG);
    const readyRevision = setArtifact(
      root,
      TASK_IMPLEMENTATION,
      "execution.md",
    );
    expect(readyRevision).not.toBe(revision);
    expect(preflight().status).toBe(0);
    expect(fs.readFileSync(prd, "utf8")).toContain(BAD_STRONG);
  });

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-task-phase-"));
    setupRepo(root);
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("does not bypass required implementation or delivery with skip", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const skip = () =>
      runTask(
        root,
        "phase",
        "skip",
        TASK,
        "--expected-route-revision",
        "1",
        "--reason",
        "fixture",
        "--evidence-ref",
        "prd.md",
      );
    expect(skip().stderr).toContain("TASK_PHASE_INVALID_TRANSITION");
    expect(readState(root).current_phase_id).toBe(TASK_IMPLEMENTATION);
    accept(root, TASK_IMPLEMENTATION, "verified");
    expect(skip().stderr).toContain("TASK_PHASE_INVALID_TRANSITION");
    expect(readState(root).current_phase_id).toBe(DELIVERY_REVIEW_AND_CLOSEOUT);
  });

  it("reopens only the legacy nonterminal closeout that was skipped", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "simple",
      "--project-context",
      "existing",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--route-reason",
      "analysis needs only closeout",
      "--route-evidence-ref",
      "prd.md",
    );
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
    const file = path.join(taskDirectory(root), "task.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const state = data.meta.task_workflow;
    state.current_phase_id = null;
    const phase = state.phases[DELIVERY_REVIEW_AND_CLOSEOUT];
    phase.status = "skipped";
    state.skip_records[DELIVERY_REVIEW_AND_CLOSEOUT] = {
      reason: "legacy skip",
      evidence_refs: ["prd.md"],
      task_route_revision: "1",
      input_revision: phase.input_revision,
      artifact_revision: phase.artifact_revision,
    };
    fs.writeFileSync(file, JSON.stringify(data));
    expect(runTask(root, "complete", TASK).stderr).toContain(
      "TASK_PHASE_CLOSEOUT_REQUIRED",
    );
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--reason",
      "repair legacy skip",
      "--evidence-ref",
      "prd.md",
    );
    expect(readState(root).current_phase_id).toBe(DELIVERY_REVIEW_AND_CLOSEOUT);
    accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "delivery_ready", [
      "--closeout-disposition",
      "delivery_ready",
    ]);
    expect(JSON.parse(runOk(root, "complete", TASK)).status).toBe("completed");
  });

  it.each([false, true])(
    "calls the installed scratch owner after archival with custom XDG data=%s",
    (custom) => {
      const home = path.join(root, "home");
      const bin = path.join(home, ".local/bin");
      const data = path.join(home, custom ? "custom-data" : ".local/share");
      const release = path.join(data, "pennix-lifecycle/releases/0.3.93");
      const receipt = path.join(home, "scratch-call");
      const launcher = path.join(release, "pennix");
      fs.mkdirSync(bin, { recursive: true });
      fs.mkdirSync(release, { recursive: true });
      fs.writeFileSync(
        launcher,
        '#!/bin/sh\n[ -f "$3/task.json" ] || exit 1\nprintf "%s\\n" "$@" > "$HOME/scratch-call"\n',
        { mode: 0o755 },
      );
      fs.symlinkSync(launcher, path.join(bin, "pennix"));
      const complete = () =>
        runTaskWithEnv(
          root,
          { HOME: home, XDG_DATA_HOME: data },
          "complete",
          TASK,
        );

      runOk(
        root,
        "phase",
        "init",
        TASK,
        "--task-kind",
        "analysis",
        "--complexity",
        "simple",
        "--project-context",
        "existing",
        "--phase-ids",
        [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
          ",",
        ),
        "--route-reason",
        "analysis needs only closeout",
        "--route-evidence-ref",
        "prd.md",
      );
      accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
      expect(complete().stderr).toContain("TASK_PHASE_CLOSEOUT_REQUIRED");
      expect(fs.existsSync(receipt)).toBe(false);
      accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "delivery_ready", [
        "--closeout-disposition",
        "delivery_ready",
      ]);
      const result = complete();
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toMatchObject({
        status: "completed",
        runtime_records_cleared: true,
      });
      expect(fs.readFileSync(receipt, "utf8").trim().split("\n")).toEqual([
        "scratch",
        "trellis-complete",
        taskDirectory(root),
      ]);
      expect(taskDirectory(root)).toContain(path.join("tasks", "completed"));
    },
  );

  it("does not accept implementation before the lifecycle starts", () => {
    const file = planFixture(root);
    fs.writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(fs.readFileSync(file, "utf8")),
        status: "planning",
      }),
    );
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const revision = setArtifact(root, TASK_IMPLEMENTATION);
    const args = [
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      revision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "verified",
      "--evidence-ref",
      "prd.md",
    ];
    expect(runTask(root, ...args).stderr).toContain(
      "TASK_PHASE_IMPLEMENTATION_NOT_STARTED",
    );
    expect(readState(root).current_phase_id).toBe(TASK_IMPLEMENTATION);
    runOk(root, "start", TASK);
    runOk(root, ...args);
    expect(readState(root).current_phase_id).toBe(DELIVERY_REVIEW_AND_CLOSEOUT);
  });

  it.each(["simple", "standard"])(
    "keeps %s requirements preflight compatible with unnumbered legacy criteria",
    (complexity) => {
      runOk(
        root,
        "phase",
        "init",
        TASK,
        "--task-kind",
        "analysis",
        "--complexity",
        complexity,
        "--project-context",
        "existing",
        "--phase-ids",
        [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
          ",",
        ),
        "--route-reason",
        "bounded existing analysis",
        "--route-evidence-ref",
        "prd.md",
      );
      const revision = setArtifact(root, GOAL_EXPLORATION_AND_REQUIREMENTS);
      const file = path.join(taskDirectory(root), "task.json");
      const before = fs.readFileSync(file, "utf8");
      expect(
        JSON.parse(
          runOk(root, "phase", "preflight", TASK, "--result-ref", "prd.md"),
        ),
      ).toMatchObject({ status: "ready", artifact_revision: revision });
      expect(fs.readFileSync(file, "utf8")).toBe(before);
      expect(readState(root).implementation_authorization).toBeNull();
    },
  );

  it("treats artifact references as a set while preserving content-change invalidation", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--route-reason",
      "bounded analysis",
      "--route-evidence-ref",
      "prd.md",
    );
    fs.writeFileSync(
      path.join(taskDirectory(root), "evidence.md"),
      "Supporting evidence.\n",
    );
    const bind = (refs: string[]) =>
      JSON.parse(
        runOk(
          root,
          "phase",
          "artifact",
          TASK,
          "--expected-route-revision",
          "1",
          ...refs.flatMap((ref) => ["--artifact-ref", ref]),
        ),
      );
    const first = bind(["prd.md", "evidence.md"]);
    const before = fs.readFileSync(
      path.join(taskDirectory(root), "task.json"),
      "utf8",
    );
    expect(bind(["evidence.md", "prd.md"])).toEqual(first);
    expect(
      fs.readFileSync(path.join(taskDirectory(root), "task.json"), "utf8"),
    ).toBe(before);
    fs.appendFileSync(
      path.join(taskDirectory(root), "evidence.md"),
      "Changed actual evidence.\n",
    );
    const changed = bind(["evidence.md", "prd.md"]);
    expect(changed.artifact_revision).not.toBe(first.artifact_revision);
    expect(readState(root).input_revision).not.toBe(
      JSON.parse(before).meta.task_workflow.input_revision,
    );
  });

  it("checks requirements and decision candidates before the first confirmation without mutation", () => {
    const file = (name: string) => path.join(taskDirectory(root), name);
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "implementation",
      "--complexity",
      "complex",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    const inspect = (ref: string) =>
      runTask(root, "phase", "preflight", TASK, "--result-ref", ref);
    for (const criteria of [
      "- [ ] first\n",
      "- [ ] A1: first\n- [ ] A1: repeated\n",
    ]) {
      fs.writeFileSync(file("prd.md"), "## Acceptance Criteria\n\n" + criteria);
      setArtifact(root, GOAL_EXPLORATION_AND_REQUIREMENTS);
      const before = fs.readFileSync(file("task.json"), "utf8");
      expect(inspect("prd.md").stderr).toContain(
        "TASK_PHASE_COVERAGE_IDS_REQUIRED",
      );
      expect(fs.readFileSync(file("task.json"), "utf8")).toBe(before);
    }
    fs.writeFileSync(
      file("prd.md"),
      "## Acceptance Criteria\n\n- [ ] A1: first\n",
    );
    setArtifact(root, GOAL_EXPLORATION_AND_REQUIREMENTS);
    const before = fs.readFileSync(file("task.json"), "utf8");
    expect(JSON.parse(inspect("prd.md").stdout)).toMatchObject({
      status: "ready",
    });
    expect(fs.readFileSync(file("task.json"), "utf8")).toBe(before);
    fs.appendFileSync(file("prd.md"), "\nSupplement before confirmation.\n");
    expect(inspect("prd.md").stderr).toContain("TASK_PHASE_STALE_ARTIFACT");
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
    fs.writeFileSync(
      file("decision.md"),
      "## 决策覆盖\n\n| 接受条件 | 处置 | 证据 |\n| --- | --- | --- |\n| A1 | reuse | evidence.md |\n",
    );
    fs.writeFileSync(file("evidence.md"), "Supporting source.\n");
    setArtifact(root, DECISION_SPACE_CONSTRUCTION_AND_MERGING, "decision.md");
    expect(inspect("decision.md").stderr).toContain(
      "TASK_PHASE_COVERAGE_EVIDENCE_REQUIRED",
    );
    runOk(
      root,
      "phase",
      "artifact",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-ref",
      "decision.md",
      "--artifact-ref",
      "evidence.md",
    );
    const decisionBefore = fs.readFileSync(file("task.json"), "utf8");
    expect(JSON.parse(inspect("decision.md").stdout)).toMatchObject({
      status: "ready",
    });
    expect(fs.readFileSync(file("task.json"), "utf8")).toBe(decisionBefore);
    fs.rmSync(file("evidence.md"));
    expect(inspect("decision.md").status).not.toBe(0);
    expect(fs.readFileSync(file("task.json"), "utf8")).toBe(decisionBefore);
  });

  it("excludes fenced examples from requirement IDs, headings, coverage and progression tables", () => {
    const requirements = [
      "```markdown",
      "## Acceptance Criteria",
      "- [ ] X9: example",
      "```",
      "## Acceptance Criteria",
      "- [ ] A1: actual criterion",
      "~~~markdown",
      "- [ ] A2: example inside the real section",
      "~~~",
      "```",
      "## Another heading",
      "```",
    ].join("\n");
    fs.writeFileSync(path.join(taskDirectory(root), "prd.md"), requirements);
    const result = spawnSync(
      "python3",
      [
        "-c",
        `
import sys
from pathlib import Path
sys.path.insert(0, ".trellis/scripts")
from common.task_workflow import _requirements_ids, _table, _progression_steps, TaskWorkflowError
task = Path(sys.argv[1])
assert _requirements_ids(task, "prd.md") == {"A1"}
table = "## 验收覆盖\\n| 接受条件 | 结论 | 证据 |\\n| --- | --- | --- |\\n| A1 | actual | result.md |\\n"
example = "\\n~~~markdown\\n" + table.replace("A1", "X9") + "~~~\\n"
assert _table(example + table + example, "验收覆盖", ["接受条件", "结论", "证据"]) == [["A1", "actual", "result.md"]]
try:
    _table(example, "验收覆盖", ["接受条件", "结论", "证据"])
except TaskWorkflowError as error:
    assert error.code == "TASK_PHASE_COVERAGE_REQUIRED"
else:
    raise AssertionError("example-only coverage was accepted")
(task / "contract.md").write_text("~~~\\n## 推进边界\\n~~~\\n", encoding="utf8")
assert _progression_steps(task, "contract.md") == {}
`,
        taskDirectory(root),
      ],
      { cwd: root, encoding: "utf8" },
    );
    expect(result.status, result.stderr).toBe(0);
  });

  it("withholds the first requirements confirmation until omitted phases have valid evidence", () => {
    const prd = path.join(taskDirectory(root), "prd.md");
    const file = path.join(taskDirectory(root), "task.json");
    fs.writeFileSync(
      prd,
      "## Acceptance Criteria\n\n- [ ] A1: scoped analysis\n",
    );
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "complex",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--route-reason",
      "reuse an evidenced decision",
      "--route-evidence-ref",
      "prd.md",
    );
    const preflight = () =>
      runTask(root, "phase", "preflight", TASK, "--result-ref", "prd.md");
    const acceptCandidate = (revision: string) =>
      runTask(
        root,
        "phase",
        "accept",
        TASK,
        "--expected-route-revision",
        "1",
        "--artifact-revision",
        revision,
        "--result-ref",
        "prd.md",
        "--outcome-kind",
        "accepted",
        "--evidence-ref",
        "fixture:confirmation",
      );
    const missingBasisRevision = setArtifact(
      root,
      GOAL_EXPLORATION_AND_REQUIREMENTS,
    );
    const before = fs.readFileSync(file, "utf8");
    expect(preflight().stderr).toContain(
      "TASK_PHASE_OMISSION_EVIDENCE_REQUIRED",
    );
    expect(acceptCandidate(missingBasisRevision).stderr).toContain(
      "TASK_PHASE_OMISSION_EVIDENCE_REQUIRED",
    );
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    fs.appendFileSync(
      prd,
      "\n## 省略依据\n\n| 适用对象 | 省略理由 | 依据 | 重入条件 |\n| --- | --- | --- | --- |\n" +
        `| ${DECISION_SPACE_CONSTRUCTION_AND_MERGING} | 已有决定 | prd.md | 决定变化 |\n`,
    );
    const currentRevision = setArtifact(
      root,
      GOAL_EXPLORATION_AND_REQUIREMENTS,
    );
    const bound = fs.readFileSync(file, "utf8");
    expect(JSON.parse(preflight().stdout)).toMatchObject({
      status: "ready",
      artifact_revision: currentRevision,
    });
    expect(fs.readFileSync(file, "utf8")).toBe(bound);
    expect(acceptCandidate(currentRevision).status).toBe(0);
  });

  it("validates coverage against the accepted requirement IDs before approval or mutation", () => {
    const file = (name: string) => path.join(taskDirectory(root), name);
    fs.writeFileSync(
      file("prd.md"),
      "# Requirements\n\n## Acceptance Criteria\n\n- [ ] **A1: first**\n- [ ] **A2: second**\n",
    );
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "implementation",
      "--complexity",
      "complex",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
    fs.writeFileSync(
      file("decision.md"),
      "## 决策覆盖\n\n| 接受条件 | 处置 | 证据 |\n| --- | --- | --- |\n| A1 | reuse | prd.md |\n| A2 | compare | prd.md |\n",
    );
    accept(
      root,
      DECISION_SPACE_CONSTRUCTION_AND_MERGING,
      "decision_space",
      [],
      "decision.md",
    );
    const inspect = () =>
      runTask(
        root,
        "phase",
        "preflight",
        TASK,
        "--expected-route-revision",
        "1",
        "--result-ref",
        "design.md",
      );
    const design = COVERAGE.replace("scoped behavior", "A1: first");
    for (const row of [
      "",
      "| A1 | work | owner | test | receipt | stop |\n",
      "| A3 | work | owner | test | receipt | stop |\n",
    ]) {
      fs.writeFileSync(file("design.md"), design + row);
      setArtifact(root, SOLUTION_DESIGN_AND_CONVERGENCE, "design.md");
      const before = fs.readFileSync(file("task.json"), "utf8");
      expect(inspect().stderr).toContain("TASK_PHASE_COVERAGE_MISMATCH");
      expect(fs.readFileSync(file("task.json"), "utf8")).toBe(before);
    }
    fs.writeFileSync(
      file("design.md"),
      design + "| A2 | work | owner | test | receipt | stop |\n",
    );
    const revision = setArtifact(
      root,
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "design.md",
    );
    const before = fs.readFileSync(file("task.json"), "utf8");
    expect(JSON.parse(inspect().stdout)).toMatchObject({
      status: "ready",
      artifact_revision: revision,
    });
    expect(fs.readFileSync(file("task.json"), "utf8")).toBe(before);
    accept(
      root,
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "implementation_contract",
      [],
      "design.md",
    );
    fs.appendFileSync(file("decision.md"), "\nStale upstream content.\n");
    expect(
      runTask(
        root,
        "phase",
        "authorize",
        TASK,
        "--expected-route-revision",
        "1",
        "--contract-ref",
        "design.md",
        "--approval-ref",
        "fixture:acceptance",
      ).stderr,
    ).toContain("TASK_PHASE_STALE_ARTIFACT");
    expect(readState(root).implementation_authorization).toBeNull();
  });

  it("requires delivery coverage when a complex analysis omits both middle phases", () => {
    const file = (name: string) => path.join(taskDirectory(root), name);
    const omissions = [
      DECISION_SPACE_CONSTRUCTION_AND_MERGING,
      SOLUTION_DESIGN_AND_CONVERGENCE,
    ];
    fs.writeFileSync(
      file("prd.md"),
      "## Acceptance Criteria\n\n- [ ] A1: first\n- [ ] A2: second\n" +
        "\n## 省略依据\n\n| 适用对象 | 省略理由 | 依据 | 重入条件 |\n| --- | --- | --- | --- |\n" +
        omissions
          .map(
            (phase) =>
              `| ${phase} | existing analysis | prd.md | scope change |\n`,
          )
          .join(""),
    );
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "complex",
      "--project-context",
      "existing",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--route-reason",
      "use existing evidence",
      "--route-evidence-ref",
      "prd.md",
    );
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
    fs.writeFileSync(
      file("review.md"),
      "## 验收覆盖\n\n| 接受条件 | 结论 | 证据 |\n| --- | --- | --- |\n| A1 | first result | review.md |\n",
    );
    const revision = setArtifact(
      root,
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "review.md",
    );
    const before = fs.readFileSync(file("task.json"), "utf8");
    const preflight = () =>
      runTask(
        root,
        "phase",
        "preflight",
        TASK,
        "--result-ref",
        "review.md",
        "--outcome-kind",
        "delivery_ready",
      );
    expect(preflight().stderr).toContain("TASK_PHASE_COVERAGE_MISMATCH");
    expect(
      runTask(
        root,
        "phase",
        "accept",
        TASK,
        "--expected-route-revision",
        "1",
        "--artifact-revision",
        revision,
        "--result-ref",
        "review.md",
        "--outcome-kind",
        "delivery_ready",
        "--closeout-disposition",
        "delivery_ready",
        "--evidence-ref",
        "review.md",
      ).stderr,
    ).toContain("TASK_PHASE_COVERAGE_MISMATCH");
    expect(fs.readFileSync(file("task.json"), "utf8")).toBe(before);
    fs.appendFileSync(
      file("review.md"),
      "| A2 | second result | review.md |\n",
    );
    setArtifact(root, DELIVERY_REVIEW_AND_CLOSEOUT, "review.md");
    expect(preflight().status).toBe(0);
    accept(
      root,
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "delivery_ready",
      ["--closeout-disposition", "delivery_ready"],
      "review.md",
    );
  });

  it("preserves a live wait when only a later part of the route changes", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "implementation",
      "--complexity",
      "simple",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
    runOk(
      root,
      "phase",
      "wait",
      TASK,
      "--expected-route-revision",
      "1",
      "--reason",
      "await the actual decision",
    );
    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "--reason",
      "reuse later work",
      "--evidence-ref",
      "prd.md",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    expect(
      readState(root).phases[DECISION_SPACE_CONSTRUCTION_AND_MERGING],
    ).toMatchObject({
      status: "waiting_user",
      reason: "await the actual decision",
    });
  });

  it("authorizes an explicitly bound contract when design is skipped in place", () => {
    const file = path.join(taskDirectory(root), "design.md");
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "implementation",
      "--complexity",
      "simple",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--route-reason",
      "no divergent choices",
      "--route-evidence-ref",
      "prd.md",
    );
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
    fs.writeFileSync(file, COVERAGE);
    runOk(
      root,
      "phase",
      "skip",
      TASK,
      "--expected-route-revision",
      "1",
      "--reason",
      "reuse bounded contract",
      "--contract-ref",
      "design.md",
      "--evidence-ref",
      "design.md",
    );
    fs.appendFileSync(file, "\nChanged after omission.\n");
    const authorize = () =>
      runTask(
        root,
        "phase",
        "authorize",
        TASK,
        "--expected-route-revision",
        "1",
        "--contract-ref",
        "design.md",
        "--approval-ref",
        "fixture:approval",
      );
    expect(authorize().stderr).toContain("TASK_PHASE_STALE_OMISSION");
    fs.writeFileSync(file, COVERAGE);
    authorizeImplementation(root, "design.md");
    expect(readState(root).implementation_authorization?.contract_ref).toBe(
      "design.md",
    );
  });

  it("holds a short standard route when its separate omission evidence changes", () => {
    const directory = taskDirectory(root);
    const reasons = path.join(directory, "reasons.md");
    fs.writeFileSync(path.join(directory, "design.md"), COVERAGE);
    fs.writeFileSync(reasons, "Existing decision and evidence.\n");
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "implementation",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--route-reason",
      "reuse a bounded contract",
      "--route-evidence-ref",
      "design.md",
      "--route-evidence-ref",
      "reasons.md",
    );
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
    const preview = () =>
      runTask(root, "phase", "preflight", TASK, "--contract-ref", "design.md");
    expect(preview().status).toBe(0);
    const stateFile = path.join(directory, "task.json");
    const before = fs.readFileSync(stateFile, "utf8");
    const verify = () => runTask(root, "phase", "verify", TASK);
    expect(JSON.parse(verify().stdout)).toMatchObject({
      status: "ready",
      task_id: JSON.parse(before).id,
    });
    expect(fs.readFileSync(stateFile, "utf8")).toBe(before);
    fs.appendFileSync(
      reasons,
      "Changed after the requirements were accepted.\n",
    );
    expect(preview().stderr).toContain("TASK_PHASE_STALE_OMISSION");
    expect(verify().stderr).toContain("TASK_PHASE_STALE_OMISSION");
    expect(fs.readFileSync(stateFile, "utf8")).toBe(before);
  });

  it("binds complex omission to confirmed requirements but does not require reopening full design", () => {
    const file = (name: string) => path.join(taskDirectory(root), name);
    const p1 = GOAL_EXPLORATION_AND_REQUIREMENTS;
    const p3 = SOLUTION_DESIGN_AND_CONVERGENCE;
    const route = [p1, TASK_IMPLEMENTATION, DELIVERY_REVIEW_AND_CLOSEOUT].join(
      ",",
    );
    const requirement = "## Acceptance Criteria\n\n- [ ] A1: first\n";
    fs.writeFileSync(file("prd.md"), requirement);
    fs.writeFileSync(
      file("design.md"),
      COVERAGE.replace("scoped behavior", "A1"),
    );
    fs.writeFileSync(
      file("reasons.md"),
      `## 省略依据\n\n| 适用对象 | 省略理由 | 依据 | 重入条件 |\n| --- | --- | --- | --- |\n| ${p3} | reuse | design.md | scope changes |\n`,
    );
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "implementation",
      "--complexity",
      "complex",
      "--project-context",
      "existing",
      "--phase-ids",
      route,
      "--route-reason",
      "reuse local contract",
      "--route-evidence-ref",
      "design.md",
      "--route-evidence-ref",
      "reasons.md",
    );
    const first = setArtifact(root, p1);
    const apply = [
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      first,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "accepted",
      "--evidence-ref",
      "fixture:approved",
    ];
    expect(runTask(root, ...apply).stderr).toContain(
      DECISION_SPACE_CONSTRUCTION_AND_MERGING,
    );
    fs.appendFileSync(
      file("reasons.md"),
      `| ${DECISION_SPACE_CONSTRUCTION_AND_MERGING} | no divergent choice | design.md | new alternative |\n`,
    );
    runOk(root, ...apply);
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      p1,
      "--reason",
      "goal changed",
      "--evidence-ref",
      "fixture:change",
    );
    fs.writeFileSync(file("prd.md"), requirement.replace("first", "different"));
    accept(root, p1, "accepted");
    const attempt = runTask(
      root,
      "phase",
      "authorize",
      TASK,
      "--expected-route-revision",
      "1",
      "--contract-ref",
      "design.md",
      "--approval-ref",
      "fixture:approval",
    );
    expect(attempt.stderr).toContain("TASK_PHASE_STALE_OMISSION");
    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      DECISION_SPACE_CONSTRUCTION_AND_MERGING,
      "--phase-ids",
      route,
      "--reason",
      "revalidated both actual reasons",
      "--evidence-ref",
      "design.md",
      "--evidence-ref",
      "reasons.md",
    );
    authorizeImplementation(root, "design.md");
    expect(readState(root).current_phase_id).toBe(TASK_IMPLEMENTATION);
  });

  it("retains authorization for execution rework and invalidates it for contract change", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const authorization = readState(root).implementation_authorization;
    accept(root, TASK_IMPLEMENTATION, "verified");
    accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "delivery_ready", [
      "--closeout-disposition",
      "delivery_ready",
    ]);
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--return-kind",
      "execution_rework",
      "--target-phase",
      TASK_IMPLEMENTATION,
      "--reason",
      "Repair behavior within the unchanged contract",
      "--evidence-ref",
      "review:local-defect",
    );
    expect(readState(root).implementation_authorization).toEqual(authorization);
    expect(readState(root).current_phase_id).toBe(TASK_IMPLEMENTATION);
    expect(
      readState(root).phases[DELIVERY_REVIEW_AND_CLOSEOUT].acceptance,
    ).toBeNull();
    expect(readState(root).return_record).toMatchObject({
      return_kind: "execution_rework",
      authorization_retained: true,
    });
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "--reason",
      "Contract needs a new behavior",
      "--evidence-ref",
      "review:contract-change",
    );
    expect(readState(root).implementation_authorization).toBeNull();
  });

  it.each(["requirements", "contract", "authorization", "target"])(
    "rejects execution rework with invalid %s without changing state",
    (invalid) => {
      prepareImplementationContract(root);
      authorizeImplementation(root, "design.md");
      if (invalid === "requirements")
        fs.appendFileSync(
          path.join(taskDirectory(root), "prd.md"),
          "Changed goal\n",
        );
      if (invalid === "contract")
        fs.appendFileSync(
          path.join(taskDirectory(root), "design.md"),
          "Changed contract\n",
        );
      if (invalid === "authorization") {
        const taskPath = path.join(taskDirectory(root), "task.json");
        const task = JSON.parse(fs.readFileSync(taskPath, "utf-8"));
        task.meta.task_workflow.implementation_authorization = null;
        fs.writeFileSync(taskPath, JSON.stringify(task));
      }
      const before = readState(root);
      const result = runTask(
        root,
        "phase",
        "return",
        TASK,
        "--expected-route-revision",
        "1",
        "--return-kind",
        "execution_rework",
        "--target-phase",
        invalid === "target"
          ? SOLUTION_DESIGN_AND_CONVERGENCE
          : TASK_IMPLEMENTATION,
        "--reason",
        "Attempt rework",
        "--evidence-ref",
        "review:defect",
      );
      expect(result.status).toBe(1);
      expect(readState(root)).toEqual(before);
    },
  );

  it("requires nonempty acceptance coverage before accepting an implementation contract", () => {
    const contract = prepareImplementationContract(root);
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "--reason",
      "Review coverage",
      "--evidence-ref",
      "review:coverage",
    );
    for (const content of [
      "# Contract\n",
      COVERAGE.replace("| scoped behavior |", "|  |"),
    ]) {
      fs.writeFileSync(contract, content);
      const revision = setArtifact(
        root,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        "design.md",
      );
      const result = runTask(
        root,
        "phase",
        "accept",
        TASK,
        "--expected-route-revision",
        "1",
        "--artifact-revision",
        revision,
        "--result-ref",
        "design.md",
        "--outcome-kind",
        "implementation_contract",
        "--evidence-ref",
        "review:coverage",
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain("TASK_PHASE_COVERAGE_REQUIRED");
    }
    fs.writeFileSync(contract, "# Contract\n" + COVERAGE);
    accept(
      root,
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "implementation_contract",
      [],
      "design.md",
    );
  });

  it.each(["completed", "cancelled"])(
    "reopens %s into planning, preserving history and discarding old runtime and authorization",
    (status) => {
      prepareImplementationContract(root);
      authorizeImplementation(root, "design.md");
      const original = taskDirectory(root);
      const terminal =
        status === "completed"
          ? path.join(root, ".trellis/tasks/completed/2026-11", TASK)
          : path.join(root, ".trellis/tasks/cancelled", TASK);
      const task = JSON.parse(
        fs.readFileSync(path.join(original, "task.json"), "utf-8"),
      );
      task.status = status;
      task.completedAt = status === "completed" ? "2026-11-05" : null;
      task.meta.task_cancellation = {
        reason: "Temporary withdrawal",
        evidence_refs: ["user:withdraw"],
      };
      const cancellation = task.meta.task_cancellation;
      fs.writeFileSync(path.join(original, "task.json"), JSON.stringify(task));
      fs.mkdirSync(path.dirname(terminal), { recursive: true });
      fs.renameSync(original, terminal);
      const oldRef = path.relative(root, terminal);
      const key = createHash("sha256").update(oldRef).digest("hex");
      const runtimeFiles = [
        path.join(root, ".trellis/.runtime/sessions/stale.json"),
        ...["continuity", "task-ownership", "task-ownership-fences"].map(
          (folder) =>
            path.join(root, ".trellis/.runtime", folder, key + ".json"),
        ),
      ];
      for (const file of runtimeFiles) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify({ current_task: oldRef }));
      }
      expect(
        runTask(
          root,
          "phase",
          "return",
          TASK,
          "--expected-route-revision",
          "1",
          "--target-phase",
          SOLUTION_DESIGN_AND_CONVERGENCE,
          "--reason",
          "Review again",
          "--evidence-ref",
          "user:reopen",
        ).stderr,
      ).toContain("TASK_PHASE_TASK_TERMINAL");
      runOk(
        root,
        "reopen",
        TASK,
        "--reason",
        "Continue the same review",
        "--evidence-ref",
        "user:reopen",
      );
      const reopened = JSON.parse(
        fs.readFileSync(path.join(taskDirectory(root), "task.json"), "utf-8"),
      );
      expect(reopened.status).toBe("planning");
      expect(reopened.id).toBe(task.id);
      expect(reopened.completedAt).toBeNull();
      expect(reopened.meta.task_cancellation).toEqual(cancellation);
      expect(reopened.meta.task_lifecycle_recoveries).toEqual([
        expect.objectContaining({
          from_status: status,
          to_status: "planning",
          reason: "Continue the same review",
          terminal_cancellation: cancellation,
        }),
      ]);
      expect(reopened.meta.task_workflow.current_phase_id).toBe(
        TASK_IMPLEMENTATION,
      );
      expect(
        reopened.meta.task_workflow.implementation_authorization,
      ).toBeNull();
      expect(runtimeFiles.every((file) => !fs.existsSync(file))).toBe(true);
      expect(fs.existsSync(terminal)).toBe(false);
      runOk(root, "start", TASK);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(taskDirectory(root), "task.json"), "utf-8"),
        ).status,
      ).toBe("planning");
      expect(
        runTask(
          root,
          "reopen",
          TASK,
          "--reason",
          "Repeat",
          "--evidence-ref",
          "user:reopen",
        ).stderr,
      ).toContain("TASK_PHASE_REOPEN_INVALID_STATUS");
      runOk(
        root,
        "phase",
        "return",
        TASK,
        "--expected-route-revision",
        "1",
        "--target-phase",
        SOLUTION_DESIGN_AND_CONVERGENCE,
        "--reason",
        "Review new implementation contract",
        "--evidence-ref",
        "user:reopen",
      );
      accept(
        root,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        "implementation_contract",
        [],
        "design.md",
      );
      authorizeImplementation(root, "design.md", "user:new-approval");
      runOk(root, "start", TASK);
      expect(
        JSON.parse(
          fs.readFileSync(path.join(taskDirectory(root), "task.json"), "utf-8"),
        ).status,
      ).toBe("in_progress");
    },
  );

  it("retains current route admission through unrelated implementation and delivery artifacts", () => {
    const designPath = prepareImplementationContract(root);
    authorizeImplementation(
      root,
      path.relative(taskDirectory(root, TASK), designPath),
    );
    const childId = linkChildTask(root);
    expect(childId).toBe("10-31-delegated-child");
    expect(readState(root)).toMatchObject({
      route_dependency_admission: {
        task_route_revision: "1",
        dependencies: ["pennix-lifecycle", "paseo", "git"],
        admission_state: "ready",
        evidence_refs: ["prd.md"],
      },
    });

    setArtifact(root, TASK_IMPLEMENTATION);
    const admission = readState(root).route_dependency_admission;
    expect(admission).toMatchObject({
      admission_state: "ready",
      evidence_refs: ["prd.md"],
    });
    accept(root, TASK_IMPLEMENTATION, "verified");
    expect(readState(root).route_dependency_admission).toEqual(admission);
    setArtifact(root, DELIVERY_REVIEW_AND_CLOSEOUT);
    expect(readState(root).route_dependency_admission).toEqual(admission);
  });

  it("does not release dependency admission when evidence is stale or blocked", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const evidence = path.join(taskDirectory(root), "dependency.md");
    fs.writeFileSync(evidence, "Probe current.");
    const admit = (status: string) =>
      runOk(
        root,
        "phase",
        "admission",
        TASK,
        "--expected-route-revision",
        "1",
        "--admission-state",
        status,
        "--dependency",
        "paseo",
        "--evidence-ref",
        "dependency.md",
      );
    admit("ready");
    fs.appendFileSync(evidence, "\nProbe topology changed.");
    setArtifact(root, TASK_IMPLEMENTATION);
    expect(runTask(root, "start", TASK).stderr).toContain(
      "dependency evidence changed",
    );
    admit("blocked");
    setArtifact(root, TASK_IMPLEMENTATION);
    expect(runTask(root, "start", TASK).stderr).toContain(
      "current ready dependency admission is required",
    );
  });

  it("refreshes the same dependency admission in active delivery without reauthorizing implementation", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const originalAuthorization = readState(root).implementation_authorization;
    const evidence = path.join(taskDirectory(root), "dependency.md");
    fs.writeFileSync(evidence, "Original native probe.");
    const admit = (dependency: string) =>
      runTask(
        root,
        "phase",
        "admission",
        TASK,
        "--expected-route-revision",
        "1",
        "--admission-state",
        "ready",
        "--dependency",
        dependency,
        "--evidence-ref",
        "dependency.md",
      );
    expect(admit("paseo").status).toBe(0);
    accept(root, TASK_IMPLEMENTATION, "verified");
    const revision = setArtifact(root, DELIVERY_REVIEW_AND_CLOSEOUT);
    const closeout = () =>
      runTask(
        root,
        "phase",
        "accept",
        TASK,
        "--expected-route-revision",
        "1",
        "--artifact-revision",
        revision,
        "--result-ref",
        "prd.md",
        "--outcome-kind",
        "delivery_ready",
        "--evidence-ref",
        "fixture:review",
        "--closeout-disposition",
        "delivery_ready",
      );
    fs.appendFileSync(evidence, "\nRefreshed native probe.");
    expect(closeout().stderr).toContain("dependency evidence changed");
    expect(admit("git").stderr).toContain("refresh the same dependencies");
    expect(admit("paseo").status).toBe(0);
    expect(closeout().status).toBe(0);
    expect(readState(root).implementation_authorization).toEqual(
      originalAuthorization,
    );
  });

  it.each(["blocked", "stale"])(
    "permits admission-only execution rework but withholds business progress until refresh (%s)",
    (problem) => {
      prepareImplementationContract(root);
      authorizeImplementation(root, "design.md");
      const authorization = readState(root).implementation_authorization;
      const file = path.join(taskDirectory(root), "dependency.md");
      fs.writeFileSync(file, "Original native dependency check.");
      runOk(
        root,
        "phase",
        "admission",
        TASK,
        "--expected-route-revision",
        "1",
        "--dependency",
        "paseo",
        "--admission-state",
        problem === "blocked" ? "blocked" : "ready",
        "--evidence-ref",
        "dependency.md",
      );
      if (problem === "stale")
        fs.appendFileSync(file, " Changed native state.");
      runOk(
        root,
        "phase",
        "return",
        TASK,
        "--expected-route-revision",
        "1",
        "--return-kind",
        "execution_rework",
        "--target-phase",
        TASK_IMPLEMENTATION,
        "--reason",
        "Recheck the same dependency only",
        "--evidence-ref",
        "review:dependency",
      );
      expect(readState(root).implementation_authorization).toEqual(
        authorization,
      );
      expect(readState(root)).toHaveProperty("route_dependencies", ["paseo"]);
      expect(runTask(root, "start", TASK).stderr).toContain("dependency");
      const revision = setArtifact(root, TASK_IMPLEMENTATION);
      expect(
        runTask(
          root,
          "phase",
          "accept",
          TASK,
          "--expected-route-revision",
          "1",
          "--artifact-revision",
          revision,
          "--result-ref",
          "prd.md",
          "--outcome-kind",
          "verified",
          "--evidence-ref",
          "fixture:review",
        ).status,
      ).toBe(1);
      runOk(
        root,
        "phase",
        "admission",
        TASK,
        "--expected-route-revision",
        "1",
        "--dependency",
        "paseo",
        "--admission-state",
        "ready",
        "--evidence-ref",
        "dependency.md",
      );
      accept(root, TASK_IMPLEMENTATION, "verified");
      expect(readState(root).implementation_authorization).toEqual(
        authorization,
      );
    },
  );

  it.each([false, true])(
    "preserves declared dependencies when contract return clears their previous admission (legacy=%s)",
    (legacy) => {
      prepareImplementationContract(root);
      authorizeImplementation(root, "design.md");
      fs.writeFileSync(
        path.join(taskDirectory(root), "dependency.md"),
        "Native dependency check.",
      );
      runOk(
        root,
        "phase",
        "admission",
        TASK,
        "--expected-route-revision",
        "1",
        "--dependency",
        "paseo",
        "--admission-state",
        "ready",
        "--evidence-ref",
        "dependency.md",
      );
      if (legacy) {
        const file = path.join(taskDirectory(root), "task.json");
        const data = JSON.parse(fs.readFileSync(file, "utf8"));
        delete data.meta.task_workflow.route_dependencies;
        const original = JSON.stringify(data);
        fs.writeFileSync(file, original);
        runOk(root, "phase", "show", TASK);
        expect(fs.readFileSync(file, "utf8")).toBe(original);
      }
      runOk(
        root,
        "phase",
        "return",
        TASK,
        "--expected-route-revision",
        "1",
        "--target-phase",
        SOLUTION_DESIGN_AND_CONVERGENCE,
        "--reason",
        "Review a changed contract",
        "--evidence-ref",
        "fixture:change",
      );
      expect(readState(root)).toHaveProperty("route_dependencies", ["paseo"]);
      expect(readState(root)).toHaveProperty(
        "route_dependency_admission",
        null,
      );
      accept(
        root,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        "implementation_contract",
        [],
        "design.md",
      );
      authorizeImplementation(root, "design.md");
      expect(runTask(root, "start", TASK).stderr).toContain(
        "dependency admission",
      );
      const revision = setArtifact(root, TASK_IMPLEMENTATION);
      expect(
        runTask(
          root,
          "phase",
          "accept",
          TASK,
          "--expected-route-revision",
          "1",
          "--artifact-revision",
          revision,
          "--result-ref",
          "prd.md",
          "--outcome-kind",
          "verified",
          "--evidence-ref",
          "fixture:review",
        ).status,
      ).toBe(1);
    },
  );

  it("rechecks dependency evidence at complete and refreshes it in delivery rework", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const authorization = readState(root).implementation_authorization;
    const evidence = path.join(taskDirectory(root), "dependency.md");
    fs.writeFileSync(evidence, "Original native check.");
    const admit = () =>
      runOk(
        root,
        "phase",
        "admission",
        TASK,
        "--expected-route-revision",
        "1",
        "--dependency",
        "paseo",
        "--admission-state",
        "ready",
        "--evidence-ref",
        "dependency.md",
      );
    admit();
    accept(root, TASK_IMPLEMENTATION, "verified");
    accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "delivery_ready", [
      "--closeout-disposition",
      "delivery_ready",
    ]);
    fs.appendFileSync(evidence, " External state changed.");
    const file = path.join(taskDirectory(root), "task.json");
    const before = fs.readFileSync(file, "utf8");
    const completed = runTask(root, "complete", TASK);
    expect(completed.status).toBe(1);
    expect(completed.stderr).toContain("dependency evidence changed");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--return-kind",
      "execution_rework",
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--reason",
      "Refresh the same live dependency",
      "--evidence-ref",
      "review:dependency",
    );
    admit();
    expect(readState(root).implementation_authorization).toEqual(authorization);
    accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "delivery_ready", [
      "--closeout-disposition",
      "delivery_ready",
    ]);
    expect(runTask(root, "complete", TASK).status).toBe(0);
  });

  it.each(["missing.md", ".", "../../../../outside.md"])(
    "does not call a missing, non-file or escaping local probe opaque and ready: %s",
    (ref) => {
      prepareImplementationContract(root);
      authorizeImplementation(root, "design.md");
      fs.writeFileSync(path.join(root, "outside.md"), "outside the task");
      const file = path.join(taskDirectory(root), "task.json");
      const before = fs.readFileSync(file, "utf8");
      const result = runTask(
        root,
        "phase",
        "admission",
        TASK,
        "--expected-route-revision",
        "1",
        "--dependency",
        "paseo",
        "--admission-state",
        "ready",
        "--evidence-ref",
        ref,
      );
      expect(result.status).toBe(1);
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    },
  );

  it("retains the dependency declaration without requiring a fabricated ready check for cancellation", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    runOk(
      root,
      "phase",
      "admission",
      TASK,
      "--expected-route-revision",
      "1",
      "--dependency",
      "paseo",
      "--admission-state",
      "blocked",
      "--evidence-ref",
      "probe:unavailable",
    );
    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--task-kind",
      "analysis",
      "--return-kind",
      "withdrawal",
      "--reason",
      "User withdrew the work",
      "--evidence-ref",
      "user-message:withdrawn",
    );
    expect(readState(root)).toHaveProperty("route_dependencies", ["paseo"]);
    expect(readState(root)).toHaveProperty("route_dependency_admission", null);
    accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "cancelled", [
      "--closeout-disposition",
      "cancelled",
    ]);
    expect(
      runTask(
        root,
        "cancel",
        TASK,
        "--reason",
        "User withdrew the work",
        "--evidence-ref",
        "user-message:withdrawn",
      ).status,
    ).toBe(0);
  });

  it("refuses a ready dependency replaced with an outside symlink even when bytes still match", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const evidence = path.join(taskDirectory(root), "dependency.md");
    fs.writeFileSync(evidence, "Same bytes.");
    runOk(
      root,
      "phase",
      "admission",
      TASK,
      "--expected-route-revision",
      "1",
      "--dependency",
      "paseo",
      "--admission-state",
      "ready",
      "--evidence-ref",
      "dependency.md",
    );
    accept(root, TASK_IMPLEMENTATION, "verified");
    accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "delivery_ready", [
      "--closeout-disposition",
      "delivery_ready",
    ]);
    const outside = path.join(root, "outside.md");
    fs.writeFileSync(outside, "Same bytes.");
    fs.unlinkSync(evidence);
    fs.symlinkSync(outside, evidence);
    const file = path.join(taskDirectory(root), "task.json");
    const before = fs.readFileSync(file, "utf8");
    const result = runTask(root, "complete", TASK);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("dependency evidence changed");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(fs.readFileSync(outside, "utf8")).toBe("Same bytes.");
  });

  it.each([false, true])(
    "requires the declared final proof and respects final reservations (%s)",
    (reserved) => {
      const final = "现场回执.md";
      prepareImplementationContract(
        root,
        "\n## 推进边界\n\n| 步骤 | 业务边界 | 目标与原生前提 | 终点证据 |\n| --- | --- | --- | --- |\n" +
          `| sync | 范围内 | Existing repository | - |\n| field-check | ${reserved ? "保留" : "范围内"} | Confirm field behavior | ${final} |\n`,
      );
      authorizeImplementation(root, "design.md");
      accept(root, TASK_IMPLEMENTATION, "verified");
      const phaseArgs = [
        "--result-ref",
        "prd.md",
        "--outcome-kind",
        "delivery_ready",
      ];
      const preflight = () =>
        runTask(root, "phase", "preflight", TASK, ...phaseArgs);
      const closeout = (rev: string) =>
        runTask(
          root,
          "phase",
          "accept",
          TASK,
          ...phaseArgs,
          "--expected-route-revision",
          "1",
          "--artifact-revision",
          rev,
          "--evidence-ref",
          final,
          "--closeout-disposition",
          "delivery_ready",
        );
      const interim = setArtifact(root, DELIVERY_REVIEW_AND_CLOSEOUT);
      expect(preflight().stderr).toContain(
        reserved ? "remains reserved" : "bind a nonempty final proof",
      );
      expect(closeout(interim).status).toBe(1);
      const dir = taskDirectory(root);
      fs.writeFileSync(path.join(dir, final), " \n");
      const bindProof = () =>
        JSON.parse(
          runOk(
            root,
            "phase",
            "artifact",
            TASK,
            "--expected-route-revision",
            "1",
            "--artifact-ref",
            "prd.md",
            "--artifact-ref",
            final,
          ),
        ).artifact_revision;
      bindProof();
      expect(preflight().status).toBe(1);
      fs.writeFileSync(
        path.join(dir, final),
        "Actual fixture terminal result.\n",
      );
      const rev = bindProof();
      if (reserved) {
        expect(closeout(rev).stderr).toContain("remains reserved");
        expect(runTask(root, "complete", TASK).status).toBe(1);
        return;
      }
      expect(preflight().status).toBe(0);
      expect(closeout(rev).status).toBe(0);
      fs.appendFileSync(path.join(dir, final), "Unreviewed change.\n");
      expect(runTask(root, "complete", TASK).stderr).toContain(
        "TASK_PHASE_STALE_ARTIFACT",
      );
      fs.writeFileSync(
        path.join(dir, final),
        "Actual fixture terminal result.\n",
      );
      expect(runTask(root, "complete", TASK).status).toBe(0);
    },
  );

  it("does not invoke Paseo when the selected route dependency admission is blocked", () => {
    const designPath = prepareImplementationContract(root);
    authorizeImplementation(
      root,
      path.relative(taskDirectory(root, TASK), designPath),
    );
    const childId = linkChildTask(root, "blocked");
    const roleDir = path.join(root, ".trellis", "agents");
    fs.mkdirSync(roleDir, { recursive: true });
    fs.copyFileSync(
      path.resolve(
        __dirname,
        "../../src/templates/trellis/agents/delegated-worktree-primary-agent.md",
      ),
      path.join(roleDir, "delegated-worktree-primary-agent.md"),
    );
    createGitBaseline(root);
    const paseo = installPaseoStub(root);
    const result = runTaskWithEnv(
      root,
      {
        PATH: `${paseo.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        PASEO_TEST_REPO: root,
        PASEO_TEST_CALLS: paseo.callsFile,
      },
      "delegate-start",
      childId,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("TASK_DELEGATE_ADMISSION_REQUIRED");
    expect(fs.existsSync(paseo.callsFile)).toBe(false);
    const child = JSON.parse(
      fs.readFileSync(
        path.join(taskDirectory(root, childId), "task.json"),
        "utf-8",
      ),
    ) as { meta: Record<string, unknown> };
    expect(child.meta.delegated_worktree_execution_record).toBeUndefined();
    expect(fs.existsSync(path.join(root, ".paseo-worktrees", childId))).toBe(
      false,
    );
  });

  it.each([GOAL_EXPLORATION_AND_REQUIREMENTS, SOLUTION_DESIGN_AND_CONVERGENCE])(
    "returns an accepted implementation contract to %s before authorization",
    (target) => {
      const designPath = prepareImplementationContract(root);
      fs.writeFileSync(
        designPath,
        "# Revised implementation contract\n" + COVERAGE,
      );
      runOk(
        root,
        "phase",
        "return",
        TASK,
        "--expected-route-revision",
        "1",
        "--target-phase",
        target,
        "--reason",
        "Contract needs revision",
        "--evidence-ref",
        "user-message:revision",
      );
      const state = readState(root);
      expect(state.current_phase_id).toBe(target);
      expect(state.phases[target].status).toBe("active");
      expect(
        state.phases[SOLUTION_DESIGN_AND_CONVERGENCE].acceptance,
      ).toBeNull();
      expect(state.implementation_authorization).toBeNull();
      expect(parseTaskWorkflowState(state)).toEqual(state);
      if (target === SOLUTION_DESIGN_AND_CONVERGENCE) {
        accept(root, target, "implementation_contract", [], "design.md");
        authorizeImplementation(root, "design.md");
        expect(readState(root).current_phase_id).toBe(TASK_IMPLEMENTATION);
      }
    },
  );

  it.each(["block", "wait", "completed", "cancelled", "transfer"])(
    "does not dispatch a child when its parent or child is %s",
    (condition) => {
      prepareImplementationContract(root);
      authorizeImplementation(root, "design.md");
      const childId = linkChildTask(root);
      const childDir = taskDirectory(root, childId);
      if (condition === "block" || condition === "wait") {
        runOk(
          root,
          "phase",
          condition,
          TASK,
          "--expected-route-revision",
          "1",
          "--reason",
          "Implementation paused",
          "--evidence-ref",
          "user-message:pause",
        );
      } else if (condition === "completed" || condition === "cancelled") {
        const taskPath = path.join(childDir, "task.json");
        const child = JSON.parse(fs.readFileSync(taskPath, "utf-8"));
        child.status = condition;
        fs.writeFileSync(taskPath, JSON.stringify(child));
        const destination = path.join(
          root,
          ".trellis",
          "tasks",
          condition,
          ...(condition === "completed" ? ["2026-11"] : []),
          childId,
        );
        fs.mkdirSync(path.dirname(destination), { recursive: true });
        fs.renameSync(childDir, destination);
      }
      const roleDir = path.join(root, ".trellis", "agents");
      fs.mkdirSync(roleDir, { recursive: true });
      fs.copyFileSync(
        path.resolve(
          __dirname,
          "../../src/templates/trellis/agents/delegated-worktree-primary-agent.md",
        ),
        path.join(roleDir, "delegated-worktree-primary-agent.md"),
      );
      createGitBaseline(root);
      if (condition === "transfer") {
        runOkAs(root, "source", "start", TASK);
        runOkAs(
          root,
          "source",
          "transfer",
          "quiesce",
          "--task-id",
          TASK,
          "--task-path",
          `.trellis/tasks/in_progress/${TASK}`,
          "--package-id",
          "package-delegate-fence",
          "--expected-generation",
          "0",
          "--package-digest",
          "a".repeat(64),
          "--explicit-user-request",
        );
      }
      const paseo = installPaseoStub(root);
      const childPath = path.join(taskDirectory(root, childId), "task.json");
      const before = fs.readFileSync(childPath, "utf-8");
      const result = runTaskWithEnv(
        root,
        {
          TRELLIS_CONTEXT_ID: "source",
          PATH: `${paseo.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
          PASEO_TEST_REPO: root,
          PASEO_TEST_CALLS: paseo.callsFile,
        },
        "delegate-start",
        childId,
      );
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        condition === "transfer"
          ? "TASK_TRANSFER_ACTIVE"
          : condition === "completed" || condition === "cancelled"
            ? "TASK_DELEGATE_CHILD_TERMINAL"
            : "TASK_DELEGATE_IMPLEMENTATION_NOT_AUTHORIZED",
      );
      expect(fs.existsSync(paseo.callsFile)).toBe(false);
      expect(fs.readFileSync(childPath, "utf-8")).toBe(before);
      expect(fs.existsSync(path.join(root, ".paseo-worktrees", childId))).toBe(
        false,
      );
    },
  );

  it.each(["block", "wait"])(
    "requires explicit resume before accepting every phase after %s",
    (action) => {
      const phases = [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ];
      runOk(
        root,
        "phase",
        "init",
        TASK,
        "--task-kind",
        "combined",
        "--complexity",
        "standard",
        "--project-context",
        "existing",
        "--phase-ids",
        phases.join(","),
      );
      for (const phase of phases) {
        const revision = setArtifact(root, phase);
        runOk(
          root,
          "phase",
          action,
          TASK,
          "--expected-route-revision",
          "1",
          "--reason",
          "Synthetic input pending",
          "--evidence-ref",
          "fixture:pending",
        );
        const outcome =
          phase === SOLUTION_DESIGN_AND_CONVERGENCE
            ? "implementation_contract"
            : phase === DELIVERY_REVIEW_AND_CLOSEOUT
              ? "delivery_ready"
              : "accepted";
        const args = [
          "phase",
          "accept",
          TASK,
          "--expected-route-revision",
          "1",
          "--artifact-revision",
          revision,
          "--result-ref",
          "prd.md",
          "--outcome-kind",
          outcome,
          "--evidence-ref",
          "fixture:actual-answer",
          ...(phase === DELIVERY_REVIEW_AND_CLOSEOUT
            ? ["--closeout-disposition", "delivery_ready"]
            : []),
        ];
        const taskPath = path.join(taskDirectory(root), "task.json");
        const before = fs.readFileSync(taskPath, "utf-8");
        const rejected = runTask(root, ...args);
        expect(rejected.status).toBe(1);
        expect(rejected.stderr).toContain("TASK_PHASE_INVALID_TRANSITION");
        expect(fs.readFileSync(taskPath, "utf-8")).toBe(before);
        runOk(root, "phase", "resume", TASK, "--expected-route-revision", "1");
        runOk(root, ...args);
        if (phase === SOLUTION_DESIGN_AND_CONVERGENCE) {
          authorizeImplementation(
            root,
            "prd.md",
            "fixture:implementation-approved",
          );
        }
      }
      expect(readState(root).current_phase_id).toBeNull();
    },
  );

  it.each(["block", "wait"])(
    "withholds implementation start during %s",
    (action) => {
      const taskPath = planFixture(root);
      const task = JSON.parse(fs.readFileSync(taskPath, "utf-8"));
      task.status = "planning";
      fs.writeFileSync(taskPath, JSON.stringify(task));
      prepareImplementationContract(root);
      authorizeImplementation(root, "design.md");
      runOk(
        root,
        "phase",
        action,
        TASK,
        "--expected-route-revision",
        "1",
        "--reason",
        "Implementation paused",
        "--evidence-ref",
        "user-message:pause",
      );
      const before = fs.readFileSync(taskPath, "utf-8");
      runOk(root, "start", TASK);
      expect(fs.readFileSync(taskPath, "utf-8")).toBe(before);
      expect(taskDirectory(root)).toContain(`${path.sep}planning${path.sep}`);
      runOk(root, "phase", "resume", TASK, "--expected-route-revision", "1");
      runOk(root, "start", TASK);
      expect(taskDirectory(root)).toContain(
        `${path.sep}in_progress${path.sep}`,
      );
    },
  );

  it("runs protocol v1 through native controller CLI and recovers unknown agent creation without replay", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const childId = linkChildTask(root);
    const childDir = taskDirectory(root, childId);
    const roleDir = path.join(root, ".trellis/agents");
    fs.mkdirSync(roleDir, { recursive: true });
    fs.copyFileSync(
      path.resolve(
        __dirname,
        "../../src/templates/trellis/agents/worktree-delegation-node.md",
      ),
      path.join(roleDir, "worktree-delegation-node.md"),
    );
    fs.copyFileSync(
      path.resolve(
        __dirname,
        "../../src/templates/trellis/agents/delegated-worktree-primary-agent.md",
      ),
      path.join(roleDir, "delegated-worktree-primary-agent.md"),
    );
    fs.writeFileSync(
      path.join(childDir, "settings.json"),
      JSON.stringify({
        version: 1,
        provider: "codex",
        model: "fixture-model",
        effort: "high",
        mode: "full-access",
      }),
    );
    fs.writeFileSync(
      path.join(childDir, "requirements.json"),
      JSON.stringify({ version: 1, allowed_paths: ["source.txt"] }),
    );
    approveDelegationPackage(root, childId);
    createGitBaseline(root);
    const branch = execFileSync("git", ["branch", "--show-current"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const bind = () =>
      runTask(
        root,
        "delegate-bind",
        childId,
        "--target-repo",
        root,
        "--integration-branch",
        branch,
        "--settings-ref",
        "settings.json",
        "--requirements-ref",
        "requirements.json",
      );
    const binding = bind();
    expect(binding.status, binding.stderr).toBe(0);
    const bin = path.join(root, "fixture-bin");
    fs.mkdirSync(bin);
    fs.copyFileSync(
      path.join(__dirname, "fixtures/fake_paseo_adapter.py"),
      path.join(bin, "trellis-paseo-adapter"),
    );
    fs.chmodSync(path.join(bin, "trellis-paseo-adapter"), 0o755);
    const callsFile = path.join(root, "adapter-calls.jsonl");
    const env = {
      PATH: bin + path.delimiter + process.env.PATH,
      PASEO_TEST_REPO: root,
      PASEO_TEST_CALLS: callsFile,
    };
    const run = (...args: string[]) => runTaskWithEnv(root, env, ...args);
    const failed = runTaskWithEnv(
      root,
      { ...env, PASEO_TEST_FAIL_OPERATION: "prepare-agent" },
      "delegate-start",
      childId,
    );
    expect(failed.status).toBe(1);
    const recordPath = path.join(
      root,
      ".trellis/.runtime/delegation",
      childId,
      "record.json",
    );
    const pending = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    expect(pending.intent).toBe("prepare-agent");
    expect(run("delegate-start", childId).status).toBe(1);
    expect(bind().status).toBe(1);
    const recovered = run(
      "delegate-reconcile",
      childId,
      "--recover",
      "--workspace-id",
      pending.workspace_id,
      "--agent-id",
      pending.agent_id,
      "--execute",
      "--reason",
      "exact native resource mapping",
      "--approval-ref",
      "user:existing",
    );
    expect(recovered.status, recovered.stderr).toBe(0);
    expect(run("delegate-start", childId).status).toBe(0);
    let record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    const preparationInput = record.inputs[0].id;
    const reportDir = path.join(
      record.worktree_path,
      ".trellis-delegation",
      record.attempt_id,
      preparationInput,
    );
    fs.mkdirSync(reportDir, { recursive: true });
    const base = {
      version: 2,
      attempt_id: record.attempt_id,
      binding_revision: record.binding.binding_revision,
      base_commit: record.binding.base_commit,
      head_commit: record.binding.base_commit,
      workspace_id: record.workspace_id,
      agent_id: record.agent_id,
      observations: {},
      limitations: [],
      input_ids: [preparationInput],
    };
    fs.writeFileSync(
      path.join(reportDir, "ready.json"),
      JSON.stringify({ ...base, kind: "ready", missing: [] }),
    );
    const unproved = run("delegate-wait", childId, "--timeout-ms", "1000");
    expect(unproved.status).toBe(1);
    expect(unproved.stderr).toContain("preparation Git evidence");
    expect(JSON.parse(fs.readFileSync(recordPath, "utf8")).inputs).toHaveLength(
      1,
    );
    const ready = {
      ...base,
      kind: "ready",
      missing: [],
      observations: {
        git: {
          checkout: fs.realpathSync(record.worktree_path),
          head_commit: record.binding.base_commit,
        },
        settings: Object.fromEntries(
          ["provider", "model", "effort", "mode"].map((key) => [
            key,
            record.settings[key],
          ]),
        ),
      },
    };
    fs.writeFileSync(path.join(reportDir, "ready.json"), JSON.stringify(ready));
    const prepared = run("delegate-wait", childId, "--timeout-ms", "1000");
    expect(prepared.status, prepared.stderr).toBe(0);
    record = JSON.parse(fs.readFileSync(recordPath, "utf8"));
    const businessInput = record.inputs.at(-1).id;
    const resultDir = path.join(
      record.worktree_path,
      ".trellis-delegation",
      record.attempt_id,
      businessInput,
    );
    fs.mkdirSync(resultDir, { recursive: true });
    fs.writeFileSync(
      path.join(record.worktree_path, "source.txt"),
      "real source result\n",
    );
    execFileSync("git", ["add", "source.txt"], { cwd: record.worktree_path });
    execFileSync(
      "git",
      ["-c", "commit.gpgsign=false", "commit", "-m", "fixture result"],
      { cwd: record.worktree_path },
    );
    const head = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: record.worktree_path,
      encoding: "utf8",
    }).trim();
    fs.writeFileSync(
      path.join(resultDir, "result.json"),
      JSON.stringify({
        ...base,
        kind: "result",
        input_ids: [businessInput],
        head_commit: head,
        changed_paths: ["source.txt"],
        source_commits: [head],
        checks: ["fixture check passed"],
        remaining: [],
      }),
    );
    expect(run("delegate-reconcile", childId).status).toBe(1);
    execFileSync("git", ["merge", "--ff-only", head], { cwd: root });
    const idle = run("delegate-reconcile", childId);
    expect(idle.status).toBe(1);
    expect(idle.stderr).toContain("reconciliation does not stop it");
    expect(fs.readFileSync(callsFile, "utf8")).not.toContain(
      '"operation": "close-agent"',
    );
    const delivered = run("delegate-observe", childId);
    expect(delivered.status, delivered.stderr).toBe(0);
    expect(
      JSON.parse(delivered.stdout).record.inputs.every(
        (input: { delivery: string }) => input.delivery === "consumed",
      ),
    ).toBe(true);
    const observedRecord = JSON.parse(delivered.stdout).record;
    const projectCandidate = () =>
      JSON.parse(
        execFileSync(
          "python3",
          [
            "-c",
            `
import json, sys
from pathlib import Path
sys.path.insert(0, '.trellis/scripts')
from common import worktree_delegation_capsule as capsule
root, child, record_path = map(Path, sys.argv[1:])
record = json.loads(record_path.read_text())
data = json.loads((child / 'task.json').read_text())
print(json.dumps(capsule._project(root, child, data, record, record['daemon_identity']['server_id'])))
`,
            root,
            childDir,
            recordPath,
          ],
          { cwd: root, encoding: "utf8", env: { ...process.env, ...env } },
        ),
      );
    expect(projectCandidate().stage).toBe("candidate");
    const childPrd = path.join(childDir, "prd.md");
    const originalChildPrd = fs.readFileSync(childPrd);
    fs.appendFileSync(childPrd, "\nChanged after execution\n");
    expect(projectCandidate().stage).toBe("blocked");
    fs.writeFileSync(childPrd, originalChildPrd);
    const stopTarget = [
      "--expected-agent",
      observedRecord.agent_id,
      "--expected-attempt",
      observedRecord.attempt_id,
      "--expected-binding",
      observedRecord.binding.binding_revision,
    ];
    const rebound = run(
      "delegate-interrupt",
      childId,
      ...stopTarget.slice(0, -1),
      "b".repeat(64),
    );
    expect(rebound.status).toBe(1);
    expect(rebound.stderr).toContain("approved stop target changed");
    const stopped = run("delegate-interrupt", childId, ...stopTarget);
    expect(stopped.status).toBe(1);
    expect(stopped.stderr).toContain("confirm runtime closure in Paseo");
    expect(
      JSON.parse(fs.readFileSync(recordPath, "utf8")).cancel_requested,
    ).toBe(true);
    fs.writeFileSync(`${callsFile}.closed`, "");
    const preview = run("delegate-reconcile", childId);
    expect(preview.status, preview.stderr).toBe(0);
    fs.writeFileSync(
      path.join(childDir, "writers.md"),
      "Controller checked native process and resources; no background writer.",
    );
    fs.writeFileSync(
      path.join(childDir, "accepted-result.json"),
      JSON.stringify(JSON.parse(preview.stdout).evidence.acceptance_candidate),
    );
    const close = () =>
      run(
        "delegate-reconcile",
        childId,
        "--execute",
        "--reason",
        "reviewed and integrated",
        "--approval-ref",
        "user:existing",
        "--writer-evidence-ref",
        "writers.md",
        "--acceptance-ref",
        "accepted-result.json",
      );
    fs.writeFileSync(
      path.join(root, "source.txt"),
      "partially reverted integration\n",
    );
    execFileSync("git", ["add", "source.txt"], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "partial integration revert",
      ],
      { cwd: root },
    );
    const revertedPreview = run("delegate-reconcile", childId);
    expect(revertedPreview.status, revertedPreview.stderr).toBe(0);
    expect(JSON.parse(revertedPreview.stdout).status).toBe("review_required");
    expect(
      JSON.parse(revertedPreview.stdout).evidence.acceptance_candidate
        .integration.different_source_paths,
    ).toEqual(["source.txt"]);
    const incompleteIntegration = close();
    expect(incompleteIntegration.status).toBe(1);
    expect(incompleteIntegration.stderr).toContain(
      "integration tree differs from the tested source",
    );
    expect(JSON.parse(fs.readFileSync(recordPath, "utf8")).status).not.toBe(
      "retired",
    );
    fs.writeFileSync(path.join(root, "source.txt"), "real source result\n");
    execFileSync("git", ["add", "source.txt"], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "commit.gpgsign=false",
        "commit",
        "-m",
        "restore reviewed integration",
      ],
      { cwd: root },
    );
    const restoredPreview = run("delegate-reconcile", childId);
    expect(restoredPreview.status, restoredPreview.stderr).toBe(0);
    expect(JSON.parse(restoredPreview.stdout).status).toBe("ready");
    fs.writeFileSync(
      path.join(childDir, "accepted-result.json"),
      JSON.stringify(
        JSON.parse(restoredPreview.stdout).evidence.acceptance_candidate,
      ),
    );
    const resultPath = path.join(resultDir, "result.json");
    const originalResult = fs.readFileSync(resultPath, "utf8");
    const changed = JSON.parse(originalResult);
    changed.checks.push("candidate changed after owner review");
    fs.writeFileSync(resultPath, JSON.stringify(changed));
    const staleAcceptance = close();
    expect(staleAcceptance.status).toBe(1);
    expect(staleAcceptance.stderr).toContain("exact current result candidate");
    fs.writeFileSync(resultPath, originalResult);
    fs.writeFileSync(
      path.join(reportDir, "ready.json"),
      JSON.stringify({
        ...ready,
        limitations: ["Preparation evidence changed after owner review"],
      }),
    );
    const stalePreparation = close();
    expect(stalePreparation.status).toBe(1);
    expect(stalePreparation.stderr).toContain("exact current result candidate");
    fs.writeFileSync(path.join(reportDir, "ready.json"), JSON.stringify(ready));
    const closed = close();
    expect(closed.status, closed.stderr).toBe(0);
    expect(JSON.parse(closed.stdout).status).toBe("retired");
    const calls = fs
      .readFileSync(callsFile, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(
      calls.filter((call) => call.operation === "prepare-workspace"),
    ).toHaveLength(1);
    expect(
      calls.filter((call) => call.operation === "prepare-agent"),
    ).toHaveLength(1);
    expect(
      calls.filter((call) =>
        ["interrupt", "close-agent"].includes(call.operation),
      ),
    ).toHaveLength(0);
    expect(calls.filter((call) => call.operation === "execute")).toHaveLength(
      2,
    );
    expect(fs.existsSync(record.worktree_path)).toBe(true);
    expect(
      JSON.parse(fs.readFileSync(path.join(childDir, "task.json"), "utf8")).meta
        .delegated_worktree_execution_record,
    ).toBeUndefined();
    // The complete native CLI/Git lifecycle exceeds the unit-test ceiling on CI.
  }, 30_000);

  it.each(["prd", "role"])(
    "refuses protocol v1 frozen %s drift before calling the adapter",
    (kind) => {
      prepareImplementationContract(root);
      authorizeImplementation(root, "design.md");
      const child = linkChildTask(root);
      const dir = taskDirectory(root, child),
        role = path.join(
          root,
          ".trellis/agents/delegated-worktree-primary-agent.md",
        );
      fs.mkdirSync(path.dirname(role), { recursive: true });
      fs.writeFileSync(role, "stable role");
      fs.writeFileSync(
        path.join(path.dirname(role), "worktree-delegation-node.md"),
        "stable node method",
      );
      fs.writeFileSync(
        path.join(dir, "settings.json"),
        JSON.stringify({
          version: 1,
          provider: "codex",
          model: "fixture-model",
          effort: "high",
          mode: "full-access",
        }),
      );
      fs.writeFileSync(
        path.join(dir, "requirements.json"),
        JSON.stringify({ version: 1, allowed_paths: ["source.txt"] }),
      );
      approveDelegationPackage(root, child);
      createGitBaseline(root);
      const branch = execFileSync("git", ["branch", "--show-current"], {
        cwd: root,
        encoding: "utf8",
      }).trim();
      runOk(
        root,
        "delegate-bind",
        child,
        "--target-repo",
        root,
        "--integration-branch",
        branch,
        "--settings-ref",
        "settings.json",
        "--requirements-ref",
        "requirements.json",
      );
      fs.appendFileSync(
        kind === "prd" ? path.join(dir, "prd.md") : role,
        " changed",
      );
      const result = runTask(root, "delegate-start", child);
      expect(result.status).toBe(1);
      expect(result.stderr).toContain(
        kind === "prd" ? "child revisions do not match" : "frozen input",
      );
      expect(fs.existsSync(path.join(root, ".paseo-worktrees"))).toBe(false);
    },
  );

  it("rejects task routes without Delivery Review and On-Site Closeout Phase", () => {
    const routeWithoutCloseout = runTask(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "implementation",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, SOLUTION_DESIGN_AND_CONVERGENCE].join(
        ",",
      ),
    );
    expect(routeWithoutCloseout.status).toBe(1);
    expect(routeWithoutCloseout.stderr).toContain(
      "--phase-ids must include Delivery Review and On-Site Closeout Phase",
    );
  });

  it("keeps task classification consistent with the route and refreshes it when rerouting", () => {
    const inconsistentInit = runTask(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    expect(inconsistentInit.status).toBe(1);
    expect(inconsistentInit.stderr).toContain(
      "analysis tasks cannot include the Task Implementation and Test Verification Phase",
    );

    for (const taskKind of ["implementation", "combined"] as const) {
      const missingImplementationPhase = runTask(
        root,
        "phase",
        "init",
        TASK,
        "--task-kind",
        taskKind,
        "--complexity",
        "standard",
        "--project-context",
        "existing",
        "--phase-ids",
        [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
          ",",
        ),
        "--route-reason",
        "This route omits implementation",
        "--route-evidence-ref",
        "prd.md",
      );
      expect(missingImplementationPhase.status).toBe(1);
      expect(missingImplementationPhase.stderr).toContain(
        "implementation and combined tasks must include the Task Implementation and Test Verification Phase",
      );
    }

    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--route-reason",
      "The initial request is analysis only",
      "--route-evidence-ref",
      "prd.md",
    );

    const inconsistentRouteArgs = [
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--target-phase",
      TASK_IMPLEMENTATION,
      "--reason",
      "The accepted scope now includes implementation",
      "--evidence-ref",
      "prd.md",
    ];
    const inconsistentRoute = runTask(root, ...inconsistentRouteArgs);
    expect(inconsistentRoute.status).toBe(1);
    expect(inconsistentRoute.stderr).toContain(
      "analysis tasks cannot include the Task Implementation and Test Verification Phase",
    );
    expect(readState(root).task_route_revision).toBe("1");

    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--target-phase",
      GOAL_EXPLORATION_AND_REQUIREMENTS,
      "--reason",
      "The task scope needs a deeper risk assessment",
      "--evidence-ref",
      "prd.md",
      "--complexity",
      "complex",
    );
    expect(readState(root)).toMatchObject({
      complexity: "complex",
      task_route_revision: "2",
    });

    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "2",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--target-phase",
      TASK_IMPLEMENTATION,
      "--reason",
      "The accepted scope now includes implementation",
      "--evidence-ref",
      "prd.md",
      "--task-kind",
      "implementation",
    );
    expect(readState(root)).toMatchObject({
      task_kind: "implementation",
      complexity: "complex",
      project_context: "existing",
      phase_ids: [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ],
      task_route_revision: "3",
    });
  });

  it("agrees across Core and Python on accepted later-phase provenance", () => {
    prepareImplementationContract(root);
    const file = path.join(taskDirectory(root), "task.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const state = data.meta.task_workflow;
    expect(() => parseTaskWorkflowState(state)).not.toThrow();
    expect(runTask(root, "phase", "show", TASK).status).toBe(0);
    const record = state.phases[SOLUTION_DESIGN_AND_CONVERGENCE];
    expect(record.status).toBe("accepted");
    for (const acceptance of [
      null,
      { ...record.acceptance, artifact_revision: "f".repeat(64) },
      { ...record.acceptance, result_revision: "99" },
      { ...record.acceptance, evidence_refs: [" "] },
    ]) {
      const variant = {
        ...state,
        phases: {
          ...state.phases,
          [SOLUTION_DESIGN_AND_CONVERGENCE]: { ...record, acceptance },
        },
      };
      expect(() => parseTaskWorkflowState(variant)).toThrow();
      const before = JSON.stringify({
        ...data,
        meta: { ...data.meta, task_workflow: variant },
      });
      fs.writeFileSync(file, before);
      expect(runTask(root, "phase", "show", TASK).status).toBe(1);
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    }
  });

  it("rejects the same malformed persisted scalar types in Core and the native Python reader", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "combined",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    const file = path.join(taskDirectory(root), "task.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const state = data.meta.task_workflow;
    const admission = {
      task_route_revision: "1",
      dependencies: ["fixture"],
      admission_state: "ready",
      evidence_refs: ["fixture.json"],
    };
    const variants = [
      { ...state, schema_version: true },
      { ...state, task_route_revision: 1 },
      { ...state, input_revision: 1 },
      { ...state, task_kind: ["combined"] },
      { ...state, complexity: ["standard"] },
      { ...state, project_context: ["existing"] },
      {
        ...state,
        route_dependency_admission: { ...admission, task_route_revision: 1 },
      },
      {
        ...state,
        route_dependency_admission: {
          ...admission,
          admission_state: ["ready"],
        },
      },
      {
        ...state,
        phases: {
          ...state.phases,
          [GOAL_EXPLORATION_AND_REQUIREMENTS]: {
            ...state.phases[GOAL_EXPLORATION_AND_REQUIREMENTS],
            status: ["active"],
          },
        },
      },
      {
        ...state,
        phases: {
          ...state.phases,
          [GOAL_EXPLORATION_AND_REQUIREMENTS]: {
            ...state.phases[GOAL_EXPLORATION_AND_REQUIREMENTS],
            input_revision: 1,
          },
        },
      },
    ];
    for (const variant of variants) {
      expect(() => parseTaskWorkflowState(variant)).toThrow();
      const before = JSON.stringify({
        ...data,
        meta: { ...data.meta, task_workflow: variant },
      });
      fs.writeFileSync(file, before);
      const result = runTask(root, "phase", "show", TASK);
      expect(result.status).toBe(1);
      expect(result.stderr).toMatch(
        /TASK_PHASE_(TASK_INVALID|NOT_INITIALIZED)/,
      );
      expect(result.stderr).not.toContain("Traceback");
      expect(fs.readFileSync(file, "utf8")).toBe(before);
    }
  });

  it.each(["missing", "covered", "stale"])(
    "rechecks retained decisions on a complexity upgrade without reapproving sufficient coverage (%s)",
    (mode) => {
      const covered = mode === "covered";
      const file = (name: string) => path.join(taskDirectory(root), name);
      fs.writeFileSync(
        file("prd.md"),
        "# Requirements\n\n## Acceptance Criteria\n\n- [ ] A1: scoped behavior\n",
      );
      runOk(
        root,
        "phase",
        "init",
        TASK,
        "--task-kind",
        "combined",
        "--complexity",
        "standard",
        "--project-context",
        "existing",
        "--phase-ids",
        [
          GOAL_EXPLORATION_AND_REQUIREMENTS,
          DECISION_SPACE_CONSTRUCTION_AND_MERGING,
          SOLUTION_DESIGN_AND_CONVERGENCE,
          TASK_IMPLEMENTATION,
          DELIVERY_REVIEW_AND_CLOSEOUT,
        ].join(","),
      );
      accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
      fs.writeFileSync(
        file("decision.md"),
        covered
          ? "## 决策覆盖\n\n| 接受条件 | 处置 | 证据 |\n| --- | --- | --- |\n| A1 | reuse existing owner | prd.md |\n"
          : "# Decision\n\nReuse the existing owner.\n",
      );
      accept(
        root,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        "decision_space",
        [],
        "decision.md",
      );
      if (mode === "stale") {
        fs.writeFileSync(
          file("decision.md"),
          "## 决策覆盖\n\n| 接受条件 | 处置 | 证据 |\n| --- | --- | --- |\n| A1 | newly edited content | prd.md |\n",
        );
      }
      const decision =
        readState(root).phases[DECISION_SPACE_CONSTRUCTION_AND_MERGING]
          .acceptance;
      const before = fs.readFileSync(file("task.json"), "utf8");
      const route = (target: string) =>
        runTask(
          root,
          "phase",
          "route",
          TASK,
          "--expected-route-revision",
          "1",
          "--phase-ids",
          readState(root).phase_ids.join(","),
          "--target-phase",
          target,
          "--complexity",
          "complex",
          "--reason",
          "The same scope needs full coverage",
          "--evidence-ref",
          "prd.md",
        );
      const result = route(SOLUTION_DESIGN_AND_CONVERGENCE);
      if (covered) {
        expect(result.status).toBe(0);
        expect(
          readState(root).phases[DECISION_SPACE_CONSTRUCTION_AND_MERGING]
            .acceptance,
        ).toEqual(decision);
      } else {
        expect(result.status).toBe(1);
        expect(result.stderr).toContain(
          DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        );
        expect(fs.readFileSync(file("task.json"), "utf8")).toBe(before);
        const retry = route(DECISION_SPACE_CONSTRUCTION_AND_MERGING);
        expect(retry.status).toBe(0);
        expect(readState(root).current_phase_id).toBe(
          DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        );
        expect(
          readState(root).phases[DECISION_SPACE_CONSTRUCTION_AND_MERGING]
            .acceptance,
        ).toBeNull();
      }
    },
  );

  it.each([false, true])(
    "revalidates a retained omission under newly enabled complex coverage (%s)",
    (sufficient) => {
      const directory = taskDirectory(root);
      const goal =
        "# Requirements\n\n## Acceptance Criteria\n\n- [ ] A1: scoped behavior\n";
      const omission =
        "\n## 省略依据\n\n| 适用对象 | 省略理由 | 依据 | 重入条件 |\n| --- | --- | --- | --- |\n" +
        `| ${DECISION_SPACE_CONSTRUCTION_AND_MERGING} | reuse the existing conclusion | prd.md | changed scope |\n`;
      fs.writeFileSync(
        path.join(directory, "prd.md"),
        goal + (sufficient ? omission : ""),
      );
      const route = [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(",");
      runOk(
        root,
        "phase",
        "init",
        TASK,
        "--task-kind",
        "combined",
        "--complexity",
        "standard",
        "--project-context",
        "existing",
        "--phase-ids",
        route,
        "--route-reason",
        "No competing choice",
        "--route-evidence-ref",
        "prd.md",
      );
      accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
      const file = path.join(directory, "task.json");
      const before = fs.readFileSync(file, "utf8");
      const result = runTask(
        root,
        "phase",
        "route",
        TASK,
        "--expected-route-revision",
        "1",
        "--phase-ids",
        route,
        "--target-phase",
        SOLUTION_DESIGN_AND_CONVERGENCE,
        "--complexity",
        "complex",
        "--reason",
        "Review the new coverage requirement",
        "--evidence-ref",
        "prd.md",
      );
      expect(result.status).toBe(sufficient ? 0 : 1);
      if (sufficient) {
        expect(
          readState(root).skip_records[DECISION_SPACE_CONSTRUCTION_AND_MERGING],
        ).toHaveProperty("basis");
        expect(
          readState(root).phases[GOAL_EXPLORATION_AND_REQUIREMENTS].status,
        ).toBe("accepted");
      } else {
        expect(result.stderr).toContain(
          DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        );
        expect(fs.readFileSync(file, "utf8")).toBe(before);
      }
    },
  );

  it("requires Goal Exploration and Requirements Confirmation Phase, rejects stale routes, and completes an authorized delivery", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "combined",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    const goalRequirementsRevision = setArtifact(
      root,
      GOAL_EXPLORATION_AND_REQUIREMENTS,
    );
    const wrongPhase1Result = runTask(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      goalRequirementsRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "needs_user_input",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:requirements-approved",
    );
    expect(wrongPhase1Result.status).toBe(1);
    expect(wrongPhase1Result.stderr).toContain("phase_result=accepted");
    runOk(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      goalRequirementsRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "accepted",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:requirements-approved",
    );

    const droppedFirstPhase = runTask(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--reason",
      "The user withdrew the task",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:task-withdrawn",
    );
    expect(droppedFirstPhase.status).toBe(1);
    expect(droppedFirstPhase.stderr).toContain(
      "Goal Exploration and Requirements Confirmation Phase must remain first",
    );
    expect(readState(root).phase_ids).toEqual([
      GOAL_EXPLORATION_AND_REQUIREMENTS,
      DECISION_SPACE_CONSTRUCTION_AND_MERGING,
      SOLUTION_DESIGN_AND_CONVERGENCE,
      TASK_IMPLEMENTATION,
      DELIVERY_REVIEW_AND_CLOSEOUT,
    ]);
    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--target-phase",
      DECISION_SPACE_CONSTRUCTION_AND_MERGING,
      "--reason",
      "No unresolved alternatives or decision branches remain",
      "--evidence-ref",
      "prd.md",
    );
    expect(
      readState(root).skip_records[DECISION_SPACE_CONSTRUCTION_AND_MERGING]
        .reason,
    ).toMatch(/No unresolved/);
    const stale = runTask(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--target-phase",
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "--reason",
      "stale update",
      "--evidence-ref",
      "prd.md",
    );
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("TASK_PHASE_STALE_ROUTE");

    accept(root, SOLUTION_DESIGN_AND_CONVERGENCE, "implementation_contract");
    runOk(
      root,
      "phase",
      "authorize",
      TASK,
      "--expected-route-revision",
      "2",
      "--contract-ref",
      "prd.md",
      "--approval-ref",
      "user-message:implementation-approved",
    );
    accept(root, TASK_IMPLEMENTATION, "implementation_complete");
    accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "delivery_ready", [
      "--closeout-disposition",
      "delivery_ready",
    ]);

    const task = JSON.parse(
      fs.readFileSync(
        path.join(taskDirectory(root, TASK), "task.json"),
        "utf-8",
      ),
    );
    expect(task.status).toBe("in_progress");
    expect(
      task.meta.task_workflow.phases[GOAL_EXPLORATION_AND_REQUIREMENTS]
        .acceptance.evidence_refs,
    ).toContain("user-message:requirements-approved");
    task.meta.delegated_worktree_execution_record = {
      agent_id: "agent-test-id",
    };
    fs.writeFileSync(
      path.join(taskDirectory(root, TASK), "task.json"),
      `${JSON.stringify(task)}\n`,
    );
    const paseo = installPaseoStub(root);
    const completeWithActiveAgent = runTaskWithEnv(
      root,
      {
        PATH: `${paseo.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        PASEO_TEST_REPO: root,
        PASEO_TEST_CALLS: paseo.callsFile,
        PASEO_TEST_AGENT_STATUS: "running",
      },
      "complete",
      TASK,
    );
    expect(completeWithActiveAgent.status).toBe(1);
    expect(completeWithActiveAgent.stderr).toContain(
      "TASK_PHASE_RESOURCE_ACTIVE",
    );
    const completeWithClosedAgent = runTaskWithEnv(
      root,
      {
        PATH: `${paseo.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        PASEO_TEST_REPO: root,
        PASEO_TEST_CALLS: paseo.callsFile,
        PASEO_TEST_AGENT_STATUS: "closed",
      },
      "complete",
      TASK,
    );
    expect(completeWithClosedAgent.status).toBe(0);
    const completed = JSON.parse(
      fs.readFileSync(
        path.join(taskDirectory(root, TASK), "task.json"),
        "utf-8",
      ),
    );
    expect(completed.status).toBe("completed");
    expect(fs.existsSync(path.join(root, ".trellis", "tasks", "archive"))).toBe(
      false,
    );
  });

  it("withholds authorization and implementation start when the accepted contract changes", () => {
    const designPath = prepareImplementationContract(root);
    fs.appendFileSync(designPath, "\nChanged after acceptance.\n");

    const staleAuthorization = runTask(
      root,
      "phase",
      "authorize",
      TASK,
      "--expected-route-revision",
      readState(root).task_route_revision,
      "--contract-ref",
      "design.md",
      "--approval-ref",
      "user-message:implementation-approved",
    );
    expect(staleAuthorization.status).toBe(1);
    expect(staleAuthorization.stderr).toContain("TASK_PHASE_STALE_ARTIFACT");
    expect(readState(root).implementation_authorization).toBeNull();
  });

  it("keeps accepted authority across guidance updates and requires native return for contract changes", () => {
    const designPath = prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const before = readState(root);
    fs.mkdirSync(path.join(root, ".trellis/workflows"), { recursive: true });
    const source = path.join(root, ".trellis/workflows/live.md");
    fs.writeFileSync(source, "## Phase Index\nCurrent guidance.\n");
    runOkAs(root, "guidance", "start", TASK);
    runOkAs(root, "guidance", "workflow", "live");
    const phaseContext = () =>
      spawnSync(
        "python3",
        [".trellis/scripts/get_context.py", "--mode", "phase"],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, TRELLIS_CONTEXT_ID: "guidance" },
        },
      );
    const first = phaseContext();
    fs.writeFileSync(
      source,
      "## Phase Index\nNew wording, same authorized contract.\n",
    );
    const second = phaseContext();
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).not.toBe(first.stdout);
    expect(readState(root)).toEqual(before);
    expect(readState(root).implementation_authorization).not.toBeNull();

    fs.appendFileSync(designPath, "\nDifferent acceptance and scope.\n");
    const stale = runTask(
      root,
      "phase",
      "authorize",
      TASK,
      "--expected-route-revision",
      "1",
      "--contract-ref",
      "design.md",
      "--approval-ref",
      "user-message:old-approval",
    );
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("TASK_PHASE_STALE_ARTIFACT");
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "--reason",
      "Contract changed, not merely guidance",
      "--evidence-ref",
      "design.md",
    );
    expect(readState(root).current_phase_id).toBe(
      SOLUTION_DESIGN_AND_CONVERGENCE,
    );
    expect(readState(root).implementation_authorization).toBeNull();
  });

  it("keeps task status in planning when the authorized contract changes before start", () => {
    const designPath = prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const taskPath = planFixture(root);
    const task = JSON.parse(fs.readFileSync(taskPath, "utf-8"));
    task.status = "planning";
    fs.writeFileSync(taskPath, `${JSON.stringify(task)}\n`);
    fs.appendFileSync(
      path.join(taskDirectory(root), path.basename(designPath)),
      "\nChanged after authorization.\n",
    );

    const start = runTask(root, "start", TASK);
    expect(start.status).toBe(0);
    expect(start.stderr).toContain("TASK_PHASE_STALE_ARTIFACT");
    expect(JSON.parse(fs.readFileSync(taskPath, "utf-8")).status).toBe(
      "planning",
    );
  });

  it("keeps task status in planning when implementation authorization has no approval reference", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const taskPath = planFixture(root);
    const task = JSON.parse(fs.readFileSync(taskPath, "utf-8"));
    task.status = "planning";
    task.meta.task_workflow.implementation_authorization.approval_ref = "  ";
    fs.writeFileSync(taskPath, `${JSON.stringify(task)}\n`);

    const start = runTask(root, "start", TASK);
    expect(start.status).toBe(0);
    expect(JSON.parse(fs.readFileSync(taskPath, "utf-8")).status).toBe(
      "planning",
    );
  });

  it("keeps task status in planning when confirmed requirements change before start", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const taskPath = planFixture(root);
    const task = JSON.parse(fs.readFileSync(taskPath, "utf-8"));
    task.status = "planning";
    fs.writeFileSync(taskPath, `${JSON.stringify(task)}\n`);
    fs.appendFileSync(
      path.join(taskDirectory(root, TASK), "prd.md"),
      "\nChanged requirements.\n",
    );

    const start = runTask(root, "start", TASK);
    expect(start.status).toBe(0);
    expect(start.stderr).toContain("TASK_PHASE_STALE_ARTIFACT");
    expect(JSON.parse(fs.readFileSync(taskPath, "utf-8")).status).toBe(
      "planning",
    );
  });

  it("keeps a deferred Solution Design and Convergence Phase result active until its trigger is resolved", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "simple",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--route-reason",
      "Decision and design phases are not needed for this bounded review",
      "--route-evidence-ref",
      "prd.md",
    );
    const goalRequirementsRevision = setArtifact(
      root,
      GOAL_EXPLORATION_AND_REQUIREMENTS,
    );
    runOk(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      goalRequirementsRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "accepted",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:requirements-approved",
    );
    accept(root, DECISION_SPACE_CONSTRUCTION_AND_MERGING, "accepted");
    const revision = setArtifact(root, SOLUTION_DESIGN_AND_CONVERGENCE);
    const prematureAccept = runTask(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      revision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "deferred",
      "--evidence-ref",
      "prd.md",
    );
    expect(prematureAccept.status).toBe(1);
    expect(prematureAccept.stderr).toContain(
      "Solution Design and Convergence Phase must remain active",
    );
    runOk(
      root,
      "phase",
      "block",
      "10-31-phase-workflow-test",
      "--expected-route-revision",
      "1",
      "--reason",
      "Waiting for the deferred trigger",
      "--outcome-kind",
      "deferred",
      "--evidence-ref",
      "prd.md",
    );
    expect(readState(root).current_phase_id).toBe(
      SOLUTION_DESIGN_AND_CONVERGENCE,
    );
    expect(readState(root).phases[SOLUTION_DESIGN_AND_CONVERGENCE].status).toBe(
      "blocked",
    );
    expect(
      readState(root).phases[SOLUTION_DESIGN_AND_CONVERGENCE].outcome_kind,
    ).toBe("deferred");
  });

  it("records a phase skip using its existing reason and evidence without an acceptance record", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "simple",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--route-reason",
      "The bounded task does not need the omitted phases",
      "--route-evidence-ref",
      "prd.md",
    );
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
    runOk(
      root,
      "phase",
      "skip",
      TASK,
      "--expected-route-revision",
      "1",
      "--reason",
      "No unresolved decision branch remains",
      "--evidence-ref",
      "prd.md",
    );

    const skipped =
      readState(root).phases[DECISION_SPACE_CONSTRUCTION_AND_MERGING];
    expect(skipped.status).toBe("skipped");
    expect(skipped.result_revision).toBe("0");
    expect(skipped.acceptance).toBeNull();
  });

  it("starts implementation when Solution Design and Convergence Phase is omitted with its contract as route evidence", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "combined",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--route-reason",
      "The supplied contract resolves the omitted decision and design work",
      "--route-evidence-ref",
      "prd.md",
    );
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted", [
      "--evidence-ref",
      "user-message:requirements-approved",
    ]);
    runOk(
      root,
      "phase",
      "authorize",
      TASK,
      "--expected-route-revision",
      "1",
      "--contract-ref",
      "prd.md",
      "--approval-ref",
      "user-message:implementation-approved",
    );

    const taskPath = planFixture(root);
    const task = JSON.parse(fs.readFileSync(taskPath, "utf-8"));
    task.status = "planning";
    fs.writeFileSync(taskPath, `${JSON.stringify(task)}\n`);
    runOk(root, "start", TASK);

    expect(
      JSON.parse(
        fs.readFileSync(path.join(taskDirectory(root), "task.json"), "utf-8"),
      ).status,
    ).toBe("in_progress");
  });

  it("discards invalidated skip decisions when returning to requirements", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      GOAL_EXPLORATION_AND_REQUIREMENTS,
      "--reason",
      "The requirements changed",
      "--evidence-ref",
      "user-message:change",
    );

    const state = readState(root);
    expect(
      state.skip_records[DECISION_SPACE_CONSTRUCTION_AND_MERGING],
    ).toBeUndefined();
    expect(parseTaskWorkflowState(state)).toEqual(state);
  });

  it.each(["start", "accept"])(
    "rejects %s when an authorized contract changes on a route without design",
    (action) => {
      const contractPath = path.join(taskDirectory(root, TASK), "contract.md");
      fs.writeFileSync(contractPath, "# Authorized scope\n" + COVERAGE);
      runOk(
        root,
        "phase",
        "init",
        TASK,
        "--task-kind",
        "implementation",
        "--complexity",
        "simple",
        "--project-context",
        "existing",
        "--phase-ids",
        [
          GOAL_EXPLORATION_AND_REQUIREMENTS,
          TASK_IMPLEMENTATION,
          DELIVERY_REVIEW_AND_CLOSEOUT,
        ].join(","),
        "--route-reason",
        "The supplied contract resolves design",
        "--route-evidence-ref",
        "contract.md",
      );
      accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted", [
        "--evidence-ref",
        "user-message:requirements-approved",
      ]);
      authorizeImplementation(root, "contract.md");
      expect(parseTaskWorkflowState(readState(root))).toEqual(readState(root));
      fs.writeFileSync(contractPath, "# Changed scope without new approval\n");
      const revision = setArtifact(root, TASK_IMPLEMENTATION);
      const taskPath = path.join(taskDirectory(root, TASK), "task.json");
      const before = fs.readFileSync(taskPath, "utf-8");
      const result =
        action === "start"
          ? runTask(root, "start", TASK)
          : runTask(
              root,
              "phase",
              "accept",
              TASK,
              "--expected-route-revision",
              "1",
              "--artifact-revision",
              revision,
              "--result-ref",
              "prd.md",
              "--outcome-kind",
              "implemented",
              "--evidence-ref",
              "prd.md",
            );
      expect(result.status).toBe(action === "start" ? 0 : 1);
      expect(result.stderr).toContain("TASK_PHASE_STALE_ARTIFACT");
      if (action === "start") {
        expect(result.stderr).toContain("Implementation start withheld");
      }
      expect(fs.readFileSync(taskPath, "utf-8")).toBe(before);
    },
  );

  it("rejects implementation acceptance when its accepted design changes", () => {
    const designPath = prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    fs.writeFileSync(designPath, "# Changed implementation scope\n");
    const revision = setArtifact(root, TASK_IMPLEMENTATION);
    const taskPath = path.join(taskDirectory(root, TASK), "task.json");
    const before = fs.readFileSync(taskPath, "utf-8");
    const result = runTask(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      revision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "implemented",
      "--evidence-ref",
      "prd.md",
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("TASK_PHASE_STALE_ARTIFACT");
    expect(fs.readFileSync(taskPath, "utf-8")).toBe(before);
  });

  it.each([
    ["return", TASK_IMPLEMENTATION],
    ["route", TASK_IMPLEMENTATION],
    ["return", DELIVERY_REVIEW_AND_CLOSEOUT],
    ["route", DELIVERY_REVIEW_AND_CLOSEOUT],
  ])(
    "allows %s to %s after delivery acceptance until task completion",
    (action, target) => {
      prepareImplementationContract(root);
      authorizeImplementation(root, "design.md");
      accept(root, TASK_IMPLEMENTATION, "implemented");
      accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "delivery_ready", [
        "--closeout-disposition",
        "delivery_ready",
      ]);

      runOk(
        root,
        "phase",
        action,
        TASK,
        "--expected-route-revision",
        "1",
        "--target-phase",
        target,
        "--reason",
        "Review found a defect",
        "--evidence-ref",
        "user-message:defect",
        ...(action === "route"
          ? ["--phase-ids", readState(root).phase_ids.join(",")]
          : []),
      );

      const state = readState(root);
      expect(state.current_phase_id).toBe(target);
      expect(state.implementation_authorization).toBeNull();
      expect(state.phases[DELIVERY_REVIEW_AND_CLOSEOUT].acceptance).toBeNull();
      expect(parseTaskWorkflowState(state)).toEqual(state);
      expect(runTask(root, "complete", TASK).status).toBe(1);
    },
  );

  it("rejects completion when an accepted implementation artifact changes after review", () => {
    prepareImplementationContract(root);
    authorizeImplementation(root, "design.md");
    const implementationPath = path.join(
      taskDirectory(root, TASK),
      "implementation.md",
    );
    fs.writeFileSync(implementationPath, "# Verified implementation\n");
    accept(root, TASK_IMPLEMENTATION, "implemented", [], "implementation.md");
    accept(root, DELIVERY_REVIEW_AND_CLOSEOUT, "delivery_ready", [
      "--closeout-disposition",
      "delivery_ready",
    ]);
    fs.writeFileSync(
      implementationPath,
      "# Changed implementation candidate\n",
    );
    const taskPath = path.join(taskDirectory(root, TASK), "task.json");
    const before = fs.readFileSync(taskPath, "utf-8");

    const result = runTask(root, "complete", TASK);
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("TASK_PHASE_STALE_ARTIFACT");
    expect(fs.readFileSync(taskPath, "utf-8")).toBe(before);
  });

  it("rejects cancellation when the accepted cancellation review changes", () => {
    prepareImplementationContract(root);
    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--reason",
      "User withdrew the task",
      "--return-kind",
      "withdrawal",
      "--task-kind",
      "analysis",
      "--evidence-ref",
      "user-message:withdrawn",
    );
    const reviewPath = path.join(taskDirectory(root, TASK), "review.md");
    fs.writeFileSync(reviewPath, "# Cancellation review\n");
    accept(
      root,
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "cancelled",
      ["--closeout-disposition", "cancelled"],
      "review.md",
    );
    fs.writeFileSync(reviewPath, "# Resource disposal is now uncertain\n");
    const taskPath = path.join(taskDirectory(root, TASK), "task.json");
    const before = fs.readFileSync(taskPath, "utf-8");

    const result = runTask(
      root,
      "cancel",
      TASK,
      "--reason",
      "User withdrew the task",
      "--evidence-ref",
      "user-message:withdrawn",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("TASK_PHASE_STALE_ARTIFACT");
    expect(fs.readFileSync(taskPath, "utf-8")).toBe(before);
  });

  it("keeps withdrawal authority through cancellation-review rework", () => {
    prepareImplementationContract(root);
    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--reason",
      "User withdrew the task",
      "--return-kind",
      "withdrawal",
      "--task-kind",
      "analysis",
      "--evidence-ref",
      "user-message:withdrawn",
    );
    const review = path.join(taskDirectory(root), "review.md");
    fs.writeFileSync(review, "# Cancellation review\n");
    accept(
      root,
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "cancelled",
      ["--closeout-disposition", "cancelled"],
      "review.md",
    );
    const withdrawal = readState(root).return_record;
    const ordinary = runTask(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      readState(root).task_route_revision,
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--reason",
      "Revisit",
      "--task-kind",
      "analysis",
      "--evidence-ref",
      "review.md",
    );
    expect(ordinary.status).toBe(1);
    expect(readState(root).return_record).toEqual(withdrawal);
    fs.writeFileSync(review, "# Corrected cancellation review\n");
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      readState(root).task_route_revision,
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--reason",
      "Review the changed cancellation evidence",
      "--evidence-ref",
      "review.md",
    );
    expect(readState(root).return_record).toEqual(withdrawal);
    const revision = setArtifact(
      root,
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "review.md",
    );
    const wrongCloseout = runTask(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      readState(root).task_route_revision,
      "--artifact-revision",
      revision,
      "--result-ref",
      "review.md",
      "--outcome-kind",
      "delivery_ready",
      "--closeout-disposition",
      "delivery_ready",
      "--evidence-ref",
      "review.md",
    );
    expect(wrongCloseout.status).toBe(1);
    expect(wrongCloseout.stderr).toContain(
      "withdrawal route permits only cancellation",
    );
    accept(
      root,
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "cancelled",
      ["--closeout-disposition", "cancelled"],
      "review.md",
    );
    const cancelled = runTask(
      root,
      "cancel",
      TASK,
      "--reason",
      "User withdrew the task",
      "--evidence-ref",
      "user-message:withdrawn",
    );
    expect(cancelled.status).toBe(0);
  });

  it("rejects execution rework on an analysis route without an implementation phase", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "simple",
      "--project-context",
      "existing",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--route-reason",
      "Bounded analysis",
      "--route-evidence-ref",
      "prd.md",
    );
    accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted", [
      "--evidence-ref",
      "user-message:confirmed",
    ]);
    const before = fs.readFileSync(
      path.join(taskDirectory(root), "task.json"),
      "utf8",
    );
    const result = runTask(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--return-kind",
      "execution_rework",
      "--reason",
      "Repeat analysis",
      "--evidence-ref",
      "prd.md",
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("TASK_PHASE_INVALID_TRANSITION");
    expect(result.stderr).not.toContain("Traceback");
    expect(
      fs.readFileSync(path.join(taskDirectory(root), "task.json"), "utf8"),
    ).toBe(before);
  });

  it("invalidates Goal Exploration and Requirements Confirmation Phase when its bound artifact changes", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "analysis",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--route-reason",
      "Verify Goal Exploration and Requirements Confirmation Phase artifact revision binding",
      "--route-evidence-ref",
      "prd.md",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    const firstRevision = setArtifact(root, GOAL_EXPLORATION_AND_REQUIREMENTS);
    runOk(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      firstRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "accepted",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:requirements-v1",
    );
    fs.writeFileSync(
      path.join(taskDirectory(root, TASK), "prd.md"),
      "# Revised requirements\n",
    );
    const stale = runTask(
      root,
      "phase",
      "artifact",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-ref",
      "prd.md",
    );
    expect(stale.status).toBe(1);
    expect(stale.stderr).toContain("TASK_PHASE_STALE_ARTIFACT");

    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "1",
      "--target-phase",
      GOAL_EXPLORATION_AND_REQUIREMENTS,
      "--reason",
      "The confirmed requirement artifact changed",
      "--evidence-ref",
      "prd.md",
    );
    const revisedRevision = setArtifact(
      root,
      GOAL_EXPLORATION_AND_REQUIREMENTS,
    );
    runOk(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      revisedRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "accepted",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:requirements-v2",
    );
    expect(
      readState(root).phases[GOAL_EXPLORATION_AND_REQUIREMENTS].acceptance
        .evidence_refs,
    ).toContain("user-message:requirements-v2");
  });

  it("reclassifies an implementation-intent no-go to analysis before completion", () => {
    const taskPath = planFixture(root);
    const task = JSON.parse(fs.readFileSync(taskPath, "utf-8"));
    task.status = "planning";
    fs.writeFileSync(taskPath, `${JSON.stringify(task)}\n`);
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "combined",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    const goalRequirementsRevision = setArtifact(
      root,
      GOAL_EXPLORATION_AND_REQUIREMENTS,
    );
    runOk(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      goalRequirementsRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "accepted",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:requirements-approved",
    );
    accept(root, DECISION_SPACE_CONSTRUCTION_AND_MERGING, "accepted");
    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
      "--target-phase",
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "--reason",
      "The no-go conclusion means no implementation work remains",
      "--evidence-ref",
      "prd.md",
      "--task-kind",
      "analysis",
    );
    accept(root, SOLUTION_DESIGN_AND_CONVERGENCE, "no_go", [
      "--result-ref",
      "prd.md",
    ]);
    const deliveryCloseoutRevision = setArtifact(
      root,
      DELIVERY_REVIEW_AND_CLOSEOUT,
    );
    runOk(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "2",
      "--artifact-revision",
      deliveryCloseoutRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "no_go",
      "--closeout-disposition",
      "no_go",
      "--evidence-ref",
      "prd.md",
    );
    expect(JSON.parse(fs.readFileSync(taskPath, "utf-8")).status).toBe(
      "planning",
    );
    runOk(root, "complete", TASK);
    const completedTask = JSON.parse(
      fs.readFileSync(path.join(taskDirectory(root), "task.json"), "utf-8"),
    );
    expect(completedTask.status).toBe("completed");
    expect(completedTask.meta.task_workflow.closeout_disposition).toBe("no_go");
    const completedStart = runTask(root, "start", TASK);
    expect(completedStart.status).toBe(1);
    expect(completedStart.stderr).toContain("TASK_PHASE_TASK_TERMINAL");
    runOk(
      root,
      "reopen",
      TASK,
      "--reason",
      "Review conclusion was incomplete",
      "--evidence-ref",
      "user:reopen",
    );
    expect(readState(root).current_phase_id).toBeNull();
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "2",
      "--target-phase",
      SOLUTION_DESIGN_AND_CONVERGENCE,
      "--reason",
      "Complete the analysis",
      "--evidence-ref",
      "user:reopen",
    );
    expect(readState(root).current_phase_id).toBe(
      SOLUTION_DESIGN_AND_CONVERGENCE,
    );
  });

  it("requires confirmed Delivery Review and On-Site Closeout Phase before cancellation", () => {
    const childId = "10-31-cancel-child";
    const childDir = path.join(root, ".trellis", "tasks", "planning", childId);
    fs.mkdirSync(childDir, { recursive: true });
    const parentPath = path.join(taskDirectory(root, TASK), "task.json");
    const parentTask = JSON.parse(fs.readFileSync(parentPath, "utf-8"));
    parentTask.children = [childId];
    fs.writeFileSync(parentPath, `${JSON.stringify(parentTask)}\n`);
    fs.writeFileSync(
      path.join(childDir, "task.json"),
      `${JSON.stringify({ id: childId, name: childId, status: "planning", parent: TASK, children: [], meta: {} })}\n`,
    );
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "combined",
      "--complexity",
      "simple",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    const goalRequirementsRevision = setArtifact(
      root,
      GOAL_EXPLORATION_AND_REQUIREMENTS,
    );
    runOk(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-revision",
      goalRequirementsRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "accepted",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:requirements-approved",
    );
    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--reason",
      "The user withdrew the task after requirements review",
      "--return-kind",
      "withdrawal",
      "--task-kind",
      "analysis",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:task-withdrawn",
    );
    expect(readState(root).phase_ids).toEqual([
      GOAL_EXPLORATION_AND_REQUIREMENTS,
      DELIVERY_REVIEW_AND_CLOSEOUT,
    ]);
    expect(readState(root).return_record?.evidence_refs).toContain(
      "user-message:task-withdrawn",
    );
    const deliveryCloseoutRevision = setArtifact(
      root,
      DELIVERY_REVIEW_AND_CLOSEOUT,
    );
    runOk(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "2",
      "--artifact-revision",
      deliveryCloseoutRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "cancelled",
      "--closeout-disposition",
      "cancelled",
      "--evidence-ref",
      "prd.md",
      "--child-disposition",
      `${childId}=continue`,
    );
    const childTask = JSON.parse(
      fs.readFileSync(path.join(childDir, "task.json"), "utf-8"),
    );
    childTask.meta.delegated_worktree_execution_record = {
      agent_id: "agent-test-id",
    };
    fs.writeFileSync(
      path.join(childDir, "task.json"),
      `${JSON.stringify(childTask)}\n`,
    );
    const paseo = installPaseoStub(root);
    const cancelWithActiveAgent = runTaskWithEnv(
      root,
      {
        PATH: `${paseo.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        PASEO_TEST_REPO: root,
        PASEO_TEST_CALLS: paseo.callsFile,
        PASEO_TEST_AGENT_STATUS: "running",
      },
      "cancel",
      TASK,
      "--reason",
      "The proposed change is not needed",
      "--evidence-ref",
      "prd.md",
    );
    expect(cancelWithActiveAgent.status).toBe(1);
    expect(cancelWithActiveAgent.stderr).toContain(
      "TASK_PHASE_RESOURCE_ACTIVE",
    );
    runTaskWithEnv(
      root,
      {
        PATH: `${paseo.binDir}${path.delimiter}${process.env.PATH ?? ""}`,
        PASEO_TEST_REPO: root,
        PASEO_TEST_CALLS: paseo.callsFile,
        PASEO_TEST_AGENT_STATUS: "closed",
      },
      "cancel",
      TASK,
      "--reason",
      "The proposed change is not needed",
      "--evidence-ref",
      "prd.md",
    );
    const task = JSON.parse(
      fs.readFileSync(
        path.join(taskDirectory(root, TASK), "task.json"),
        "utf-8",
      ),
    );
    expect(task.status).toBe("cancelled");
    const cancelledStart = runTask(root, "start", TASK);
    expect(cancelledStart.status).toBe(1);
    expect(cancelledStart.stderr).toContain("TASK_PHASE_TASK_TERMINAL");
    expect(task.meta.task_cancellation.reason).toBe(
      "The proposed change is not needed",
    );
    const unlink = runTask(root, "remove-subtask", TASK, childId);
    expect(unlink.status).toBe(1);
    expect(unlink.stderr).toContain("independently continuing");
    expect(
      JSON.parse(fs.readFileSync(path.join(childDir, "task.json"), "utf-8"))
        .parent,
    ).toBe(TASK);
  });

  it.each([false, true])(
    "closes a complex withdrawal without implementation omission approval (implementation=%s)",
    (implementation) => {
      const contract =
        "# Fixture\n\n## Acceptance Criteria\n\n- [ ] A1: Authorized source.\n\n" +
        "## 决策覆盖\n\n| 接受条件 | 处置 | 证据 |\n| --- | --- | --- |\n| A1 | Existing path | prd.md |\n\n" +
        "## 验收覆盖\n\n| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |\n" +
        "| --- | --- | --- | --- | --- | --- |\n| A1 | Source | Owner | Fixture | result | Missing authority |\n";
      fs.writeFileSync(path.join(taskDirectory(root), "prd.md"), contract);
      runOk(
        root,
        "phase",
        "init",
        TASK,
        "--task-kind",
        "combined",
        "--complexity",
        "complex",
        "--project-context",
        "existing",
        "--phase-ids",
        [
          GOAL_EXPLORATION_AND_REQUIREMENTS,
          DECISION_SPACE_CONSTRUCTION_AND_MERGING,
          SOLUTION_DESIGN_AND_CONVERGENCE,
          TASK_IMPLEMENTATION,
          DELIVERY_REVIEW_AND_CLOSEOUT,
        ].join(","),
      );
      accept(root, GOAL_EXPLORATION_AND_REQUIREMENTS, "accepted");
      if (implementation) {
        accept(root, DECISION_SPACE_CONSTRUCTION_AND_MERGING, "decision_space");
        accept(
          root,
          SOLUTION_DESIGN_AND_CONVERGENCE,
          "implementation_contract",
        );
        runOk(
          root,
          "phase",
          "authorize",
          TASK,
          "--expected-route-revision",
          "1",
          "--contract-ref",
          "prd.md",
          "--approval-ref",
          "user:fixture-approved",
        );
        fs.appendFileSync(
          path.join(taskDirectory(root), "prd.md"),
          "\nRequirements edited after approval.\n",
        );
      }
      fs.writeFileSync(
        path.join(taskDirectory(root), "withdrawal.md"),
        "# User withdrew duplicate control\n\n## 验收覆盖\n\n" +
          "| 接受条件 | 结论 | 证据 |\n| --- | --- | --- |\n| A1 | Withdrawn; source retained, no agent resources | withdrawal.md |\n",
      );
      runOk(
        root,
        "phase",
        "route",
        TASK,
        "--expected-route-revision",
        "1",
        "--task-kind",
        "analysis",
        "--phase-ids",
        [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
          ",",
        ),
        "--target-phase",
        DELIVERY_REVIEW_AND_CLOSEOUT,
        "--return-kind",
        "withdrawal",
        "--reason",
        "User withdrew this control task",
        "--evidence-ref",
        "withdrawal.md",
      );
      const revision = setArtifact(
        root,
        DELIVERY_REVIEW_AND_CLOSEOUT,
        "withdrawal.md",
      );
      expect(
        runTask(
          root,
          "phase",
          "accept",
          TASK,
          "--expected-route-revision",
          "2",
          "--artifact-revision",
          revision,
          "--result-ref",
          "withdrawal.md",
          "--outcome-kind",
          "delivery_ready",
          "--closeout-disposition",
          "delivery_ready",
          "--evidence-ref",
          "withdrawal.md",
        ).stderr,
      ).toContain("withdrawal route permits only cancellation");
      accept(
        root,
        DELIVERY_REVIEW_AND_CLOSEOUT,
        "cancelled",
        ["--closeout-disposition", "cancelled"],
        "withdrawal.md",
      );
      runOk(
        root,
        "cancel",
        TASK,
        "--reason",
        "User withdrew this control task",
        "--evidence-ref",
        "withdrawal.md",
      );
      const data = JSON.parse(
        fs.readFileSync(path.join(taskDirectory(root), "task.json"), "utf8"),
      );
      expect(data.status).toBe("cancelled");
      expect(data.meta.task_workflow.implementation_authorization).toBeNull();
      expect(
        data.meta.task_workflow.phases.goal_exploration_and_requirements.status,
      ).toBe("accepted");
    },
  );

  it("routes withdrawal from Goal Exploration and Requirements Confirmation Phase through cancellation review", () => {
    runOk(
      root,
      "phase",
      "init",
      TASK,
      "--task-kind",
      "combined",
      "--complexity",
      "simple",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    runOk(
      root,
      "phase",
      "route",
      TASK,
      "--expected-route-revision",
      "1",
      "--phase-ids",
      [GOAL_EXPLORATION_AND_REQUIREMENTS, DELIVERY_REVIEW_AND_CLOSEOUT].join(
        ",",
      ),
      "--target-phase",
      DELIVERY_REVIEW_AND_CLOSEOUT,
      "--reason",
      "The user withdrew the task during requirements alignment",
      "--return-kind",
      "withdrawal",
      "--task-kind",
      "analysis",
      "--evidence-ref",
      "prd.md",
      "--evidence-ref",
      "user-message:task-withdrawn",
    );

    const state = readState(root);
    expect(state.current_phase_id).toBe(DELIVERY_REVIEW_AND_CLOSEOUT);
    expect(state.phases[GOAL_EXPLORATION_AND_REQUIREMENTS].status).toBe(
      "skipped",
    );
    expect(
      state.skip_records[GOAL_EXPLORATION_AND_REQUIREMENTS].reason,
    ).toMatch(/withdrew/);
    expect(state.return_record?.evidence_refs).toContain(
      "user-message:task-withdrawn",
    );
    expect(parseTaskWorkflowState(state)).toEqual(state);

    const deliveryCloseoutRevision = setArtifact(
      root,
      DELIVERY_REVIEW_AND_CLOSEOUT,
    );
    runOk(
      root,
      "phase",
      "accept",
      TASK,
      "--expected-route-revision",
      "2",
      "--artifact-revision",
      deliveryCloseoutRevision,
      "--result-ref",
      "prd.md",
      "--outcome-kind",
      "cancelled",
      "--closeout-disposition",
      "cancelled",
      "--evidence-ref",
      "prd.md",
    );
    runOk(
      root,
      "cancel",
      TASK,
      "--reason",
      "The user withdrew the task",
      "--evidence-ref",
      "prd.md",
    );
    runOk(
      root,
      "reopen",
      TASK,
      "--reason",
      "The user resumed the task",
      "--evidence-ref",
      "user:resume",
    );
    runOk(
      root,
      "phase",
      "return",
      TASK,
      "--expected-route-revision",
      "2",
      "--target-phase",
      GOAL_EXPLORATION_AND_REQUIREMENTS,
      "--reason",
      "Confirm requirements again",
      "--evidence-ref",
      "user:resume",
    );
    expect(readState(root).current_phase_id).toBe(
      GOAL_EXPLORATION_AND_REQUIREMENTS,
    );
  });

  it("includes initialized submodule worktree changes in continuity digests", () => {
    const origin = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-continuity-submodule-origin-"),
    );
    const nestedOrigin = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-continuity-nested-origin-"),
    );
    const git = (cwd: string, ...args: string[]) =>
      execFileSync("git", args, { cwd, stdio: "ignore" });
    try {
      git(origin, "init", "--quiet", "--initial-branch=main");
      git(origin, "config", "user.email", "test@example.invalid");
      git(origin, "config", "user.name", "Trellis test");
      fs.writeFileSync(path.join(origin, "tracked.txt"), "base\n");
      git(origin, "add", ".");
      git(origin, "commit", "--quiet", "-m", "submodule baseline");

      git(nestedOrigin, "init", "--quiet", "--initial-branch=main");
      git(nestedOrigin, "config", "user.email", "test@example.invalid");
      git(nestedOrigin, "config", "user.name", "Trellis test");
      fs.writeFileSync(path.join(nestedOrigin, "nested.txt"), "nested base\n");
      git(nestedOrigin, "add", ".");
      git(nestedOrigin, "commit", "--quiet", "-m", "nested baseline");
      execFileSync(
        "git",
        [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          "--quiet",
          nestedOrigin,
          "nested",
        ],
        { cwd: origin, stdio: "ignore" },
      );
      git(origin, "commit", "--quiet", "-am", "add nested submodule");

      git(root, "init", "--quiet", "--initial-branch=main");
      git(root, "config", "user.email", "test@example.invalid");
      git(root, "config", "user.name", "Trellis test");
      execFileSync(
        "git",
        [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "add",
          "--quiet",
          origin,
          "module",
        ],
        { cwd: root, stdio: "ignore" },
      );
      execFileSync(
        "git",
        [
          "-c",
          "protocol.file.allow=always",
          "submodule",
          "update",
          "--init",
          "--recursive",
        ],
        { cwd: root, stdio: "ignore" },
      );
      git(root, "add", ".");
      git(root, "commit", "--quiet", "-m", "root baseline");
      runOkAs(root, "submodule-session", "start", TASK);

      const baseline = JSON.parse(
        runOkAs(root, "submodule-session", "continuity", "show"),
      );
      fs.writeFileSync(path.join(root, "module", "tracked.txt"), "changed\n");
      const changed = JSON.parse(
        runOkAs(root, "submodule-session", "continuity", "show"),
      );
      expect(changed.current.git.content_digest).not.toBe(
        baseline.current.git.content_digest,
      );
      expect(changed.current.git.submodules[0].status_digest).not.toBe(
        baseline.current.git.submodules[0].status_digest,
      );

      fs.writeFileSync(
        path.join(root, "module", "untracked.txt"),
        "new evidence\n",
      );
      const withUntracked = JSON.parse(
        runOkAs(root, "submodule-session", "continuity", "show"),
      );
      expect(withUntracked.current.git.content_digest).not.toBe(
        changed.current.git.content_digest,
      );
      fs.writeFileSync(
        path.join(root, "module", "nested", "nested.txt"),
        "nested changed\n",
      );
      const nestedChanged = JSON.parse(
        runOkAs(root, "submodule-session", "continuity", "show"),
      );
      expect(nestedChanged.current.git.content_digest).not.toBe(
        withUntracked.current.git.content_digest,
      );
    } finally {
      fs.rmSync(origin, { recursive: true, force: true });
      fs.rmSync(nestedOrigin, { recursive: true, force: true });
    }
  });

  it("keeps continuity and ownership records distinct for repeated task slugs", () => {
    const otherPath = path.join(
      root,
      ".trellis",
      "tasks",
      "in_progress",
      "10-30-phase-workflow-test",
    );
    fs.mkdirSync(otherPath, { recursive: true });
    fs.writeFileSync(path.join(otherPath, "prd.md"), "# Separate task\n");
    fs.writeFileSync(
      path.join(otherPath, "task.json"),
      JSON.stringify({
        id: TASK,
        name: TASK,
        status: "in_progress",
        meta: {},
      }) + "\n",
    );
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: root,
    });
    execFileSync("git", ["config", "user.name", "Trellis test"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "fixture"], { cwd: root });

    runOkAs(root, "first-session", "start", TASK);
    const first = JSON.parse(
      runOkAs(root, "first-session", "continuity", "show"),
    );
    expect(first.status).toBe("absent");
    const args = [
      "--task-id",
      TASK,
      "--task-path",
      `.trellis/tasks/in_progress/${TASK}`,
      "--package-id",
      "package-a",
      "--package-digest",
      "a".repeat(64),
      "--expected-continuity-digest",
      first.source_digest,
      "--expected-generation",
      "0",
      "--explicit-user-request",
    ];
    expect(
      JSON.parse(runOkAs(root, "first-session", "transfer", "quiesce", ...args))
        .status,
    ).toBe("quiescing");

    runOkAs(root, "second-session", "start", otherPath);
    const second = JSON.parse(
      runOkAs(root, "second-session", "continuity", "show"),
    );
    expect(second.status).toBe("absent");
    const secondStatus = JSON.parse(
      runOkAs(
        root,
        "second-session",
        "transfer",
        "status",
        "--task-id",
        TASK,
        "--task-path",
        ".trellis/tasks/in_progress/10-30-phase-workflow-test",
        "--package-id",
        "package-b",
        "--package-digest",
        "b".repeat(64),
      ),
    );
    expect(secondStatus.status).toBe("absent");
  });

  it.each([
    ["quiescing", "new-session"],
    ["retiring", "new-session"],
    ["retiring", "source-session"],
  ])(
    "recovers interrupted %s as %s without inventing an unsealed handoff",
    (state, caller) => {
      createGitBaseline(root);
      runOkAs(root, "source-session", "start", TASK);
      const taskPath = `.trellis/tasks/in_progress/${TASK}`;
      const packageArgs = [
        "--task-id",
        TASK,
        "--task-path",
        taskPath,
        "--package-id",
        "interrupted-package",
        "--package-digest",
        "a".repeat(64),
      ];
      const transfer = (
        session: string,
        action: string,
        generation: number,
        ...extra: string[]
      ) =>
        runTaskAs(
          root,
          session,
          "transfer",
          action,
          ...packageArgs,
          "--expected-generation",
          String(generation),
          "--explicit-user-request",
          ...extra,
        );
      expect(transfer("source-session", "quiesce", 0).status).toBe(0);
      if (state === "retiring") {
        expect(transfer("source-session", "seal", 1).status).toBe(0);
        const code = `
import runpy, sys
sys.path.insert(0, ".trellis/scripts")
from common import task_continuity
original = task_continuity._write_owner
def fail_after_retiring(path, record):
    saved = original(path, record)
    return False if record["status"] == "retiring" else saved
task_continuity._write_owner = fail_after_retiring
sys.argv = [".trellis/scripts/task.py"] + sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;
        const failed = spawnSync(
          "python3",
          [
            "-c",
            code,
            "transfer",
            "retire",
            ...packageArgs,
            "--expected-generation",
            "2",
            "--explicit-user-request",
          ],
          {
            cwd: root,
            encoding: "utf8",
            env: { ...process.env, TRELLIS_CONTEXT_ID: "source-session" },
          },
        );
        expect(failed.status).toBe(1);
        expect(failed.stdout).toContain("TASK_TRANSFER_WRITE_FAILED");
      }
      const before = JSON.parse(
        runOkAs(
          root,
          caller,
          "transfer",
          "status",
          ...packageArgs,
          "--include-current",
        ),
      );
      expect(before.status).toBe(state);
      const recovery = [
        "--expected-continuity-digest",
        before.current_continuity_digest,
        "--reason",
        "Recover the interrupted source transition",
      ];
      expect(
        transfer(caller, "recover", before.generation + 1, ...recovery).stdout,
      ).toContain("TASK_TRANSFER_STALE_GENERATION");
      const recovered = transfer(
        caller,
        "recover",
        before.generation,
        ...recovery,
      );
      expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
      expect(JSON.parse(recovered.stdout).status).toBe(
        state === "quiescing" ? "released" : "ready",
      );
      expect(
        JSON.parse(runTaskAs(root, "new-session", "current", "--json").stdout)
          .current_task,
      ).toBeNull();
      const source = JSON.parse(
        runTaskAs(root, "source-session", "current", "--json").stdout,
      ).current_task;
      if (state === "quiescing") {
        expect(source.dir).toBe(taskPath);
        expect(
          runTaskAs(
            root,
            "source-session",
            "set-meta",
            TASK,
            "restored",
            "true",
          ).status,
        ).toBe(0);
        expect(
          transfer("new-session", "claim", before.generation).stdout,
        ).toContain("TASK_TRANSFER_ABSENT");
      } else {
        expect(source).toBeNull();
        const after = JSON.parse(
          runOkAs(root, "new-session", "transfer", "status", ...packageArgs),
        );
        expect(after.recovery_history.at(-1)).toMatchObject({
          status: "retiring",
          requested_by: caller,
        });
        expect(
          transfer("source-session", "retire", before.generation).stdout,
        ).toContain("TASK_TRANSFER_STALE_GENERATION");
      }
    },
  );

  it("preserves an unknown source pointer when recovering an unsealed transfer", () => {
    createGitBaseline(root);
    runOkAs(root, "source-session", "start", TASK);
    const args = [
      "--task-id",
      TASK,
      "--task-path",
      `.trellis/tasks/in_progress/${TASK}`,
      "--package-id",
      "unsealed-package",
      "--package-digest",
      "a".repeat(64),
    ];
    runOkAs(
      root,
      "source-session",
      "transfer",
      "quiesce",
      ...args,
      "--expected-generation",
      "0",
      "--explicit-user-request",
    );
    const before = JSON.parse(
      runOkAs(
        root,
        "new-session",
        "transfer",
        "status",
        ...args,
        "--include-current",
      ),
    );
    const source = path.join(
      root,
      ".trellis/.runtime/sessions/source-session.json",
    );
    fs.writeFileSync(source, "{ unknown source");
    const recovered = runTaskAs(
      root,
      "new-session",
      "transfer",
      "recover",
      ...args,
      "--expected-generation",
      "1",
      "--explicit-user-request",
      "--reason",
      "Recover source",
      "--expected-continuity-digest",
      before.current_continuity_digest,
    );
    expect(recovered.status).toBe(1);
    expect(recovered.stdout).toContain("TASK_TRANSFER_RECOVERY_REQUIRED");
    expect(fs.readFileSync(source, "utf8")).toBe("{ unknown source");
    expect(
      JSON.parse(runOkAs(root, "new-session", "transfer", "status", ...args))
        .status,
    ).toBe("quiescing");
  });

  it.each(["sealed", "ready"])("recovers a %s transfer", (state) => {
    const current = runTaskAs(root, "target-session", "current", "--json");
    expect(JSON.parse(current.stdout)).toMatchObject({
      current_task: null,
      session_source: "session:target-session",
      source: "none",
    });
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: root,
    });
    execFileSync("git", ["config", "user.name", "Trellis test"], { cwd: root });
    runOkAs(root, "source-session", "start", TASK);
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "fixture"], { cwd: root });
    const taskPath = `.trellis/tasks/in_progress/${TASK}`;
    const taskBefore = fs.readFileSync(
      path.join(root, taskPath, "task.json"),
      "utf-8",
    );
    const sourceDigest = JSON.parse(
      runOkAs(root, "source-session", "continuity", "show"),
    ).source_digest as string;
    const packageArgs = [
      "--task-id",
      TASK,
      "--task-path",
      taskPath,
      "--package-id",
      "sealed-package",
      "--package-digest",
      "a".repeat(64),
    ];
    const transfer = (
      session: string,
      action: string,
      generation: number,
      ...extra: string[]
    ) =>
      runTaskAs(
        root,
        session,
        "transfer",
        action,
        ...packageArgs,
        "--expected-generation",
        String(generation),
        "--explicit-user-request",
        ...extra,
      );
    expect(
      JSON.parse(transfer("source-session", "quiesce", 0).stdout).status,
    ).toBe("quiescing");
    expect(
      JSON.parse(transfer("source-session", "seal", 1).stdout).status,
    ).toBe("sealed");
    if (state === "ready") {
      expect(
        JSON.parse(transfer("source-session", "retire", 2).stdout).status,
      ).toBe("ready");
    }
    const generation = state === "ready" ? 3 : 2;
    fs.writeFileSync(
      path.join(root, "authorized-repair.md"),
      "Explicitly reviewed local repair\n",
    );
    const inspected = JSON.parse(
      transfer("target-session", "status", generation, "--include-current")
        .stdout,
    );
    const targetDigest = inspected.current_continuity_digest as string;
    expect(inspected.current_projection.task).toMatchObject({
      id: TASK,
      path: taskPath,
    });
    expect(inspected).toMatchObject({
      status: state,
      generation,
      target_session_id: null,
    });
    expect(inspected.continuity_digest).toBe(sourceDigest);
    expect(
      JSON.parse(runTaskAs(root, "target-session", "current", "--json").stdout)
        .current_task,
    ).toBeNull();
    expect(targetDigest).not.toBe(sourceDigest);
    expect(
      JSON.parse(transfer("target-session", "claim", generation).stdout).code,
    ).toBe("TASK_TRANSFER_STALE_CONTINUITY");
    expect(
      JSON.parse(
        transfer(
          "target-session",
          "claim",
          generation,
          "--expected-continuity-digest",
          sourceDigest,
        ).stdout,
      ).code,
    ).toBe("TASK_TRANSFER_STALE_CONTINUITY");
    expect(
      JSON.parse(
        transfer(
          "target-session",
          "claim",
          generation - 1,
          "--expected-continuity-digest",
          targetDigest,
        ).stdout,
      ).code,
    ).toBe("TASK_TRANSFER_STALE_GENERATION");
    expect(
      JSON.parse(
        transfer(
          "source-session",
          "claim",
          generation,
          "--expected-continuity-digest",
          targetDigest,
        ).stdout,
      ).code,
    ).toBe("TASK_TRANSFER_WITHHELD");
    const unauthorized = runTaskAs(
      root,
      "target-session",
      "transfer",
      "claim",
      ...packageArgs,
      "--expected-generation",
      String(generation),
      "--expected-continuity-digest",
      targetDigest,
    );
    expect(JSON.parse(unauthorized.stdout).code).toBe(
      "TASK_TRANSFER_NOT_AUTHORIZED",
    );

    const sourcePointer = path.join(
      root,
      ".trellis",
      ".runtime",
      "sessions",
      "source-session.json",
    );
    const pointerBefore =
      state === "sealed" ? fs.readFileSync(sourcePointer, "utf-8") : null;
    fs.writeFileSync(sourcePointer, "{ not json");
    const interrupted = transfer(
      "target-session",
      "claim",
      generation,
      "--expected-continuity-digest",
      targetDigest,
    );
    expect(JSON.parse(interrupted.stdout).code).toBe(
      "TASK_TRANSFER_RECOVERY_REQUIRED",
    );
    expect(
      JSON.parse(transfer("other-session", "claim", generation + 1).stdout)
        .code,
    ).toBe("TASK_TRANSFER_WITHHELD");
    const ownershipDir = path.join(
      root,
      ".trellis",
      ".runtime",
      "task-ownership",
    );
    const ownershipPath = path.join(
      ownershipDir,
      fs
        .readdirSync(ownershipDir)
        .find((name) => name.endsWith(".json")) as string,
    );
    const recovering = JSON.parse(fs.readFileSync(ownershipPath, "utf-8"));
    fs.writeFileSync(
      ownershipPath,
      JSON.stringify({ ...recovering, status: "claiming" }),
    );
    expect(
      JSON.parse(transfer("other-session", "claim", generation + 1).stdout)
        .code,
    ).toBe("TASK_TRANSFER_WITHHELD");
    if (pointerBefore === null) {
      fs.unlinkSync(sourcePointer);
    } else {
      fs.writeFileSync(sourcePointer, pointerBefore);
    }
    const claimed = transfer("target-session", "claim", generation + 1);
    expect(claimed.status).toBe(0);
    expect(JSON.parse(claimed.stdout)).toMatchObject({
      status: "claimed",
      generation: generation + 1,
      source_session_id: "source-session",
      target_session_id: "target-session",
      continuity_digest: sourceDigest,
      target_continuity_digest: targetDigest,
    });
    expect(
      JSON.parse(runTaskAs(root, "source-session", "current", "--json").stdout)
        .current_task,
    ).toBeNull();
    expect(
      JSON.parse(runOkAs(root, "target-session", "current", "--json"))
        .current_task.dir,
    ).toBe(taskPath);
    expect(
      runTaskAs(root, "target-session", "set-meta", TASK, "owner", "premature")
        .status,
    ).toBe(1);
    expect(
      JSON.parse(transfer("other-session", "consume", generation + 1).stdout)
        .code,
    ).toBe("TASK_TRANSFER_WITHHELD");
    expect(
      JSON.parse(transfer("target-session", "consume", generation + 1).stdout)
        .status,
    ).toBe("consumed");
    fs.appendFileSync(
      path.join(root, "authorized-repair.md"),
      "A later reviewed repair\n",
    );
    const afterConsume = JSON.parse(
      transfer("target-session", "status", generation + 2, "--include-current")
        .stdout,
    );
    expect(afterConsume).toMatchObject({
      status: "consumed",
      generation: generation + 2,
      continuity_digest: sourceDigest,
      target_continuity_digest: targetDigest,
    });
    expect(afterConsume.current_continuity_digest).not.toBe(targetDigest);
    expect(
      fs.readFileSync(path.join(root, taskPath, "task.json"), "utf-8"),
    ).toBe(taskBefore);
  });

  function prepareConsumedRecovery(
    options: {
      delegation?: boolean;
      pending?: boolean;
      approved?: boolean;
      planning?: boolean;
    } = {},
  ) {
    if (options.planning) {
      const file = path.join(taskDirectory(root), "task.json");
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      fs.writeFileSync(
        file,
        JSON.stringify({ ...data, status: "planning", branch: null }),
      );
      runOkAs(root, "source-session", "start", TASK);
    }
    prepareImplementationContract(root);
    if (options.approved !== false) authorizeImplementation(root, "design.md");
    let delegatedChild: string | undefined;
    if (options.delegation) {
      delegatedChild = linkChildTask(root);
      const childDir = taskDirectory(root, delegatedChild);
      const roleDir = path.join(root, ".trellis/agents");
      fs.mkdirSync(roleDir, { recursive: true });
      for (const name of [
        "worktree-delegation-node.md",
        "delegated-worktree-primary-agent.md",
      ]) {
        fs.copyFileSync(
          path.resolve(__dirname, "../../src/templates/trellis/agents", name),
          path.join(roleDir, name),
        );
      }
      fs.writeFileSync(
        path.join(childDir, "settings.json"),
        JSON.stringify({
          version: 1,
          provider: "codex",
          model: "fixture-model",
          effort: "high",
          mode: "full-access",
        }),
      );
      fs.writeFileSync(
        path.join(childDir, "requirements.json"),
        JSON.stringify({
          version: 1,
          allowed_paths: ["source.txt"],
        }),
      );
      approveDelegationPackage(root, delegatedChild);
      createGitBaseline(root);
      runOk(
        root,
        "delegate-bind",
        delegatedChild,
        "--target-repo",
        root,
        "--integration-branch",
        "main",
        "--settings-ref",
        "settings.json",
        "--requirements-ref",
        "requirements.json",
      );
    }
    if (!options.planning)
      runOk(
        root,
        "phase",
        "block",
        TASK,
        "--expected-route-revision",
        readState(root).task_route_revision,
        "--reason",
        "User paused logging",
        "--evidence-ref",
        "prd.md",
      );
    const taskPath = `.trellis/tasks/in_progress/${TASK}`;
    const companion = "10-31-companion-task";
    const companionPath = `.trellis/tasks/in_progress/${companion}`;
    const companionDir = path.join(root, companionPath);
    fs.mkdirSync(companionDir);
    const original = JSON.parse(
      fs.readFileSync(path.join(root, taskPath, "task.json"), "utf8"),
    );
    fs.writeFileSync(
      path.join(companionDir, "task.json"),
      JSON.stringify({
        ...original,
        id: companion,
        name: companion,
        meta: {},
      }),
    );
    fs.writeFileSync(path.join(companionDir, "prd.md"), "# Companion\n");
    createGitBaseline(root);
    const packageArgs = (id: string, directory: string) => [
      "--task-id",
      id,
      "--task-path",
      directory,
      "--package-id",
      `${id}-package`,
      "--package-digest",
      "a".repeat(64),
    ];
    const consume = (
      id: string,
      directory: string,
      source: string,
      target: string,
    ) => {
      if (!options.planning || id !== TASK)
        runOkAs(root, source, "start", directory);
      for (const [action, generation, session] of [
        ["quiesce", 0, source],
        ["seal", 1, source],
        ["retire", 2, source],
        ["claim", 3, target],
        ["consume", 4, target],
      ] as const) {
        if (options.pending && id === TASK && action === "consume") continue;
        runOkAs(
          root,
          session,
          "transfer",
          action,
          ...packageArgs(id, directory),
          "--expected-generation",
          String(generation),
          "--explicit-user-request",
        );
      }
    };
    consume(TASK, taskPath, "source-session", "old-target");
    consume(companion, companionPath, "companion-source", "new-target");
    const inspect = () =>
      JSON.parse(
        runOkAs(
          root,
          "new-target",
          "transfer",
          "status",
          ...packageArgs(TASK, taskPath),
          "--include-current",
        ),
      );
    const recoverArgs = (generation = options.pending ? 4 : 5) => [
      "transfer",
      "recover",
      ...packageArgs(TASK, taskPath),
      "--expected-generation",
      String(generation),
      "--expected-continuity-digest",
      inspect().current_continuity_digest as string,
      "--reason",
      "Explicitly resume an unavailable consumed owner",
      "--explicit-user-request",
    ];
    return { taskPath, companionPath, inspect, recoverArgs, delegatedChild };
  }

  it.each([false, true])(
    "grants only bounded safety recovery before delegated closure (pending=%s)",
    (pending) => {
      const fixture = prepareConsumedRecovery({ delegation: true, pending });
      const taskBefore = fs.readFileSync(
        path.join(root, fixture.taskPath, "task.json"),
        "utf8",
      );
      const child = fixture.delegatedChild;
      if (!child) throw new Error("fixture must have a delegated child");
      const failed = runTaskAs(
        root,
        "recovery-target",
        ...fixture.recoverArgs(),
      );
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain("bound safety controls only");
      const fenced = fixture.inspect();
      expect(fenced).toMatchObject({
        status: "recovery_required",
        generation: pending ? 5 : 6,
        target_session_id: "recovery-target",
      });
      const retry = runTaskAs(
        root,
        "recovery-target",
        ...fixture.recoverArgs(fenced.generation),
      );
      expect(retry.status).toBe(1);
      expect(fixture.inspect().generation).toBe(fenced.generation);
      expect(fixture.inspect().recovery_history).toHaveLength(1);
      for (const session of ["old-target", "recovery-target"]) {
        expect(
          runTaskAs(root, session, "set-meta", TASK, "premature", "true")
            .status,
        ).toBe(1);
      }
      for (const action of ["claim", "consume"]) {
        const args = fixture.recoverArgs(fenced.generation);
        args[1] = action;
        expect(runTaskAs(root, "recovery-target", ...args).stdout).toContain(
          "TASK_TRANSFER_INVALID_TRANSITION",
        );
      }
      const close = [
        "delegate-reconcile",
        child,
        "--disposition",
        "retained",
        "--execute",
        "--reason",
        "preserve the original unstarted binding",
        "--approval-ref",
        "fixture:approved",
      ];
      for (const session of ["old-target", "foreign-target"]) {
        expect(runTaskAs(root, session, ...close).status).toBe(1);
      }
      runOkAs(root, "recovery-target", ...close);
      const finished = JSON.parse(
        runOkAs(
          root,
          "recovery-target",
          ...fixture.recoverArgs(fenced.generation),
        ),
      );
      expect(finished.status).toBe(pending ? "ready" : "consumed");
      expect(finished.generation).toBe(fenced.generation + 1);
      expect(
        fs.readFileSync(path.join(root, fixture.taskPath, "task.json"), "utf8"),
      ).toBe(taskBefore);
      expect(readState(root).phases[TASK_IMPLEMENTATION].status).toBe(
        "blocked",
      );
    },
  );

  it.each([false, true])(
    "enters the lifecycle on the first start after consumed recovery only when approved (%s)",
    (approved) => {
      const fixture = prepareConsumedRecovery({ approved, planning: true });
      runOkAs(root, "new-target", ...fixture.recoverArgs());
      const started = runTaskAs(root, "new-target", "start", fixture.taskPath);
      expect(started.status, started.stdout + started.stderr).toBe(0);
      const current = JSON.parse(
        runOkAs(root, "new-target", "current", "--json"),
      ).current_task;
      const updated = JSON.parse(
        fs.readFileSync(path.join(root, current.dir, "task.json"), "utf8"),
      );
      expect(updated.status).toBe(approved ? "in_progress" : "planning");
      expect(
        updated.meta.task_workflow.implementation_authorization === null,
      ).toBe(!approved);
    },
  );

  it("directly recovers consumed ownership without another handoff or changing the current task", () => {
    const fixture = prepareConsumedRecovery();
    const taskBefore = fs.readFileSync(
      path.join(root, fixture.taskPath, "task.json"),
      "utf8",
    );
    const companionBefore = runOkAs(
      root,
      "new-target",
      "transfer",
      "status",
      "--task-id",
      "10-31-companion-task",
      "--task-path",
      fixture.companionPath,
    );
    const before = fixture.inspect();
    const recovered = runTaskAs(root, "new-target", ...fixture.recoverArgs());
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      status: "consumed",
      generation: 6,
      target_session_id: "new-target",
      package_id: before.package_id,
      continuity_digest: before.continuity_digest,
    });
    expect(fixture.inspect().recovery_history.at(-1)).toMatchObject({
      status: "consumed",
      generation: 5,
      target_session_id: "old-target",
      requested_by: "new-target",
    });
    expect(
      JSON.parse(runOkAs(root, "new-target", "current", "--json")).current_task
        .dir,
    ).toBe(fixture.companionPath);
    expect(
      runOkAs(
        root,
        "new-target",
        "transfer",
        "status",
        "--task-id",
        "10-31-companion-task",
        "--task-path",
        fixture.companionPath,
      ),
    ).toBe(companionBefore);
    expect(
      JSON.parse(runTaskAs(root, "old-target", "current", "--json").stdout)
        .current_task,
    ).toBeNull();
    expect(
      runTaskAs(root, "old-target", "set-meta", TASK, "stale", "true").status,
    ).toBe(1);
    runOkAs(root, "new-target", "start", TASK);
    expect(readState(root).phases[TASK_IMPLEMENTATION].status).toBe("blocked");
    expect(
      fs.readFileSync(path.join(root, fixture.taskPath, "task.json"), "utf8"),
    ).toBe(taskBefore);
    runOkAs(root, "new-target", "start", fixture.companionPath);
  });

  it("fences a failed consumed recovery and retries without another generation", () => {
    const fixture = prepareConsumedRecovery();
    const oldPointer = path.join(
      root,
      ".trellis/.runtime/sessions/old-target.json",
    );
    const original = fs.readFileSync(oldPointer, "utf8");
    fs.writeFileSync(oldPointer, "{ invalid");
    const failed = runTaskAs(root, "new-target", ...fixture.recoverArgs());
    expect(failed.status).toBe(1);
    expect(failed.stdout).toContain("TASK_TRANSFER_RECOVERY_REQUIRED");
    expect(fixture.inspect()).toMatchObject({
      status: "recovery_required",
      generation: 6,
      target_session_id: "new-target",
    });
    for (const action of ["claim", "consume"]) {
      const args = fixture.recoverArgs(6);
      args[1] = action;
      expect(runTaskAs(root, "new-target", ...args).stdout).toContain(
        "TASK_TRANSFER_INVALID_TRANSITION",
      );
    }
    fs.writeFileSync(oldPointer, original);
    expect(
      runTaskAs(root, "old-target", "set-meta", TASK, "stale", "true").status,
    ).toBe(1);
    const retried = JSON.parse(
      runOkAs(root, "new-target", ...fixture.recoverArgs(6)),
    );
    expect(retried).toMatchObject({ status: "consumed", generation: 6 });
    expect(retried.recovery_history).toHaveLength(1);
    expect(
      JSON.parse(runOkAs(root, "new-target", "current", "--json")).current_task
        .dir,
    ).toBe(fixture.companionPath);
  });

  it("rejects stale consumed recovery inputs and acknowledges post-consume evolution", () => {
    const fixture = prepareConsumedRecovery();
    const staleArgs = fixture.recoverArgs();
    runOkAs(root, "old-target", "set-meta", TASK, "progress", "after-consume");
    runOkAs(
      root,
      "old-target",
      "phase",
      "resume",
      TASK,
      "--expected-route-revision",
      "1",
    );
    runOkAs(
      root,
      "old-target",
      "phase",
      "artifact",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-ref",
      "prd.md",
    );
    runOkAs(
      root,
      "old-target",
      "phase",
      "block",
      TASK,
      "--expected-route-revision",
      "1",
      "--reason",
      "User paused logging",
      "--evidence-ref",
      "prd.md",
    );
    expect(runTaskAs(root, "new-target", ...staleArgs).stdout).toContain(
      "TASK_TRANSFER_STALE_CONTINUITY",
    );
    const freshArgs = fixture.recoverArgs();
    expect(
      runTaskAs(
        root,
        "new-target",
        ...freshArgs.filter((x) => x !== "--explicit-user-request"),
      ).stdout,
    ).toContain("TASK_TRANSFER_NOT_AUTHORIZED");
    const wrongGeneration = fixture.recoverArgs(4);
    expect(runTaskAs(root, "new-target", ...wrongGeneration).stdout).toContain(
      "TASK_TRANSFER_STALE_GENERATION",
    );
    const recovered = JSON.parse(runOkAs(root, "new-target", ...freshArgs));
    expect(recovered).toMatchObject({ status: "consumed", generation: 6 });
    expect(recovered.route.input_revision).not.toBe(
      recovered.recovery_history.at(-1).route.input_revision,
    );
    expect(recovered.target_continuity_digest).not.toBe(
      recovered.continuity_digest,
    );
    expect(runTaskAs(root, "third-target", ...freshArgs).stdout).toContain(
      "TASK_TRANSFER_STALE_GENERATION",
    );
    expect(
      runTaskAs(root, "new-target", ...fixture.recoverArgs(6)).stdout,
    ).toContain("TASK_TRANSFER_INVALID_TRANSITION");
  });

  it("lets a new explicit target finish a failed consumed recovery", () => {
    const fixture = prepareConsumedRecovery();
    const oldPointer = path.join(
      root,
      ".trellis/.runtime/sessions/old-target.json",
    );
    const original = fs.readFileSync(oldPointer, "utf8");
    fs.writeFileSync(oldPointer, "{ invalid");
    expect(runTaskAs(root, "new-target", ...fixture.recoverArgs()).status).toBe(
      1,
    );
    fs.writeFileSync(oldPointer, original);
    const recovered = JSON.parse(
      runOkAs(root, "third-target", ...fixture.recoverArgs(6)),
    );
    expect(recovered).toMatchObject({
      status: "consumed",
      generation: 7,
      target_session_id: "third-target",
      current_task_preserved: null,
    });
    expect(recovered.recovery_history).toHaveLength(2);
    expect(
      JSON.parse(runOkAs(root, "new-target", "current", "--json")).current_task
        .dir,
    ).toBe(fixture.companionPath);
    expect(
      JSON.parse(runTaskAs(root, "old-target", "current", "--json").stdout)
        .current_task,
    ).toBeNull();
  });

  it.each([1, 2])(
    "recovers deterministically when consumed ownership write %i fails",
    (failedWrite) => {
      const fixture = prepareConsumedRecovery();
      const code = `
import runpy, sys
sys.path.insert(0, ".trellis/scripts")
from common import task_continuity
original = task_continuity._write_owner
calls = 0
def fail_write(path, record):
    global calls
    calls += 1
    return False if calls == ${failedWrite} else original(path, record)
task_continuity._write_owner = fail_write
sys.argv = [".trellis/scripts/task.py"] + sys.argv[1:]
runpy.run_path(sys.argv[0], run_name="__main__")
`;
      const failed = spawnSync(
        "python3",
        ["-c", code, ...fixture.recoverArgs()],
        {
          cwd: root,
          encoding: "utf8",
          env: { ...process.env, TRELLIS_CONTEXT_ID: "new-target" },
        },
      );
      expect(failed.status).toBe(1);
      expect(failed.stdout).toContain("TASK_TRANSFER_WRITE_FAILED");
      expect(fixture.inspect()).toMatchObject({
        status: failedWrite === 1 ? "consumed" : "recovery_required",
        generation: failedWrite === 1 ? 5 : 6,
      });
      const recovered = JSON.parse(
        runOkAs(
          root,
          "new-target",
          ...fixture.recoverArgs(failedWrite === 1 ? 5 : 6),
        ),
      );
      expect(recovered).toMatchObject({ status: "consumed", generation: 6 });
      expect(recovered.recovery_history).toHaveLength(1);
    },
  );

  it("serializes competing consumed recovery targets at the expected generation", async () => {
    const fixture = prepareConsumedRecovery();
    const args = fixture.recoverArgs();
    const compete = (session: string) =>
      new Promise<{ status: number | null; stdout: string }>(
        (resolve, reject) => {
          const child = spawn(
            "python3",
            [".trellis/scripts/task.py", ...args],
            {
              cwd: root,
              env: { ...process.env, TRELLIS_CONTEXT_ID: session },
            },
          );
          let stdout = "";
          child.stdout.on("data", (data) => {
            stdout += data;
          });
          child.on("error", reject);
          child.on("close", (status) => resolve({ status, stdout }));
        },
      );
    const results = await Promise.all([
      compete("new-target"),
      compete("third-target"),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([0, 1]);
    expect(results.find((result) => result.status === 1)?.stdout).toContain(
      "TASK_TRANSFER_STALE_GENERATION",
    );
    expect(fixture.inspect().generation).toBe(6);
    expect(
      JSON.parse(runOkAs(root, "new-target", "current", "--json")).current_task
        .dir,
    ).toBe(fixture.companionPath);
  });

  it("allows a consumed target to hand the task to a new session with a new package", () => {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["add", "."], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "user.email=test@example.com",
        "-c",
        "user.name=Test",
        "commit",
        "--quiet",
        "-m",
        "fixture",
      ],
      { cwd: root },
    );
    const taskArgs = [
      "--task-id",
      TASK,
      "--task-path",
      `.trellis/tasks/in_progress/${TASK}`,
    ];
    const packageArgs = (id: string) => [
      "--package-id",
      id,
      "--package-digest",
      "a".repeat(64),
    ];
    const transfer = (
      session: string,
      action: string,
      id: string,
      generation: number,
    ) =>
      runTaskAs(
        root,
        session,
        "transfer",
        action,
        ...taskArgs,
        ...packageArgs(id),
        "--expected-generation",
        String(generation),
        "--explicit-user-request",
      );
    const step = (
      session: string,
      action: string,
      id: string,
      generation: number,
    ) => {
      const result = transfer(session, action, id, generation);
      expect(result.status, result.stdout + result.stderr).toBe(0);
      return JSON.parse(result.stdout);
    };
    runOkAs(root, "source-session", "start", TASK);
    step("source-session", "quiesce", "first-package", 0);
    step("source-session", "seal", "first-package", 1);
    step("source-session", "retire", "first-package", 2);
    step("target-session", "claim", "first-package", 3);
    expect(step("target-session", "consume", "first-package", 4)).toMatchObject(
      { status: "consumed", generation: 5 },
    );

    runOkAs(root, "target-session", "set-meta", TASK, "continued_work", "true");
    const status = () =>
      JSON.parse(
        runOkAs(
          root,
          "target-session",
          "transfer",
          "status",
          ...taskArgs,
          "--include-current",
        ),
      );
    expect(status()).toMatchObject({
      status: "consumed",
      generation: 5,
      target_session_id: "target-session",
    });
    expect(
      transfer("target-session", "quiesce", "second-package", 0).stdout,
    ).toContain("TASK_TRANSFER_STALE_GENERATION");
    expect(
      transfer("target-session", "quiesce", "first-package", 5).stdout,
    ).toContain("TASK_TRANSFER_STALE_PACKAGE");
    expect(
      transfer("source-session", "quiesce", "second-package", 5).status,
    ).toBe(1);
    const unauthorized = runTaskAs(
      root,
      "target-session",
      "transfer",
      "quiesce",
      ...taskArgs,
      ...packageArgs("second-package"),
      "--expected-generation",
      "5",
    );
    expect(unauthorized.stdout).toContain("TASK_TRANSFER_NOT_AUTHORIZED");
    expect(status().generation).toBe(5);

    expect(
      step("target-session", "quiesce", "second-package", 5),
    ).toMatchObject({
      status: "quiescing",
      generation: 6,
      source_session_id: "target-session",
      target_session_id: null,
    });
    const oldPackage = runTaskAs(
      root,
      "target-session",
      "transfer",
      "status",
      ...taskArgs,
      ...packageArgs("first-package"),
    );
    expect(oldPackage.stdout).toContain("TASK_TRANSFER_STALE_PACKAGE");
    expect(runTaskAs(root, "source-session", "start", TASK).status).toBe(1);
    step("target-session", "seal", "second-package", 6);
    step("target-session", "retire", "second-package", 7);
    step("third-session", "claim", "second-package", 8);
    expect(step("third-session", "consume", "second-package", 9)).toMatchObject(
      {
        status: "consumed",
        generation: 10,
        target_session_id: "third-session",
      },
    );
    expect(
      runTaskAs(root, "target-session", "set-meta", TASK, "old_owner", "true")
        .status,
    ).toBe(1);
    runOkAs(root, "third-session", "set-meta", TASK, "new_owner", "true");
    expect(status().generation).toBe(10);
    for (const action of ["status", "quiesce"]) {
      const missingDigest = runTaskAs(
        root,
        "third-session",
        "transfer",
        action,
        ...taskArgs,
        "--package-id",
        "third-package",
      );
      expect(missingDigest.status).toBe(1);
      expect(missingDigest.stdout).toContain("TASK_TRANSFER_INVALID_INPUT");
    }
  });

  it.each(["quiescing", "sealed", "ready", "claimed", "consumed"])(
    "withholds missing ownership in %s without changing the task or granting a new owner",
    (state) => {
      execFileSync("git", ["init", "--quiet"], { cwd: root });
      execFileSync(
        "git",
        [
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "--allow-empty",
          "--quiet",
          "-m",
          "fixture",
        ],
        { cwd: root },
      );
      runOkAs(root, "source-session", "start", TASK);
      const taskPath = `.trellis/tasks/in_progress/${TASK}`;
      const taskJson = path.join(root, taskPath, "task.json");
      const originalTask = fs.readFileSync(taskJson, "utf-8");
      const packageArgs = [
        "--task-id",
        TASK,
        "--task-path",
        taskPath,
        "--package-id",
        "handoff-package",
        "--package-digest",
        "a".repeat(64),
      ];
      const transfer = (session: string, action: string, generation: number) =>
        runTaskAs(
          root,
          session,
          "transfer",
          action,
          ...packageArgs,
          "--expected-generation",
          String(generation),
          "--explicit-user-request",
        );
      expect(
        JSON.parse(transfer("source-session", "status", 0).stdout).status,
      ).toBe("absent");
      const steps = [
        ["source-session", "quiesce", "quiescing"],
        ["source-session", "seal", "sealed"],
        ["source-session", "retire", "ready"],
        ["target-session", "claim", "claimed"],
        ["target-session", "consume", "consumed"],
      ];
      let generation = 0;
      for (const [session, action, expected] of steps) {
        const result = transfer(session, action, generation++);
        expect(result.status, result.stdout + result.stderr).toBe(0);
        expect(JSON.parse(result.stdout).status).toBe(expected);
        if (expected === state) break;
      }
      const key = createHash("sha256").update(taskPath).digest("hex") + ".json";
      const owners = path.join(root, ".trellis/.runtime/task-ownership");
      const owner = path.join(owners, key);
      const fence = path.join(
        root,
        ".trellis/.runtime/task-ownership-fences",
        key,
      );
      const ownerBefore = fs.readFileSync(owner, "utf-8");
      const fenceBefore = fs.readFileSync(fence, "utf-8");
      fs.rmSync(owners, { recursive: true });

      const status = transfer("target-session", "status", generation);
      expect(status.status).toBe(1);
      expect(JSON.parse(status.stdout)).toMatchObject({
        status: "withheld",
        code: "TASK_TRANSFER_WITHHELD",
      });
      expect(status.stdout).toContain(owner);
      expect(status.stdout).toContain(fence);
      for (const session of [
        "source-session",
        "target-session",
        "foreign-session",
      ]) {
        const write = runTaskAs(
          root,
          session,
          "set-meta",
          TASK,
          "owner",
          session,
        );
        expect(write.status).toBe(1);
        expect(write.stdout + write.stderr).toContain("TASK_TRANSFER_ACTIVE");
        expect(runTaskAs(root, session, "start", TASK).status).toBe(1);
      }
      expect(transfer("source-session", "quiesce", 0).status).toBe(1);
      expect(transfer("target-session", "consume", generation).status).toBe(1);
      expect(
        runTaskAs(root, "source-session", "rename", TASK, "renamed").status,
      ).toBe(1);
      const currentSession = ["claimed", "consumed"].includes(state)
        ? "target-session"
        : "source-session";
      if (state !== "ready") {
        const continuity = runTaskAs(
          root,
          currentSession,
          "continuity",
          "show",
        );
        expect(continuity.status).toBe(1);
        expect(JSON.parse(continuity.stdout).status).toBe("withheld");
      }
      expect(fs.readFileSync(taskJson, "utf-8")).toBe(originalTask);
      expect(fs.readFileSync(fence, "utf-8")).toBe(fenceBefore);
      expect(fs.existsSync(owners)).toBe(false);

      fs.mkdirSync(owners);
      fs.writeFileSync(owner, ownerBefore);
      const restored = transfer("target-session", "status", generation);
      expect(restored.status).toBe(0);
      expect(JSON.parse(restored.stdout)).toMatchObject({
        status: state,
        generation,
      });
    },
  );

  it("rejects corrupt ownership and fence records while preserving normal release and consume", () => {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.com",
        "commit",
        "--allow-empty",
        "--quiet",
        "-m",
        "fixture",
      ],
      { cwd: root },
    );
    runOkAs(root, "source-session", "start", TASK);
    const taskPath = `.trellis/tasks/in_progress/${TASK}`;
    const packageArgs = [
      "--task-id",
      TASK,
      "--task-path",
      taskPath,
      "--package-id",
      "handoff-package",
      "--package-digest",
      "a".repeat(64),
    ];
    const transfer = (session: string, action: string, generation: number) =>
      runTaskAs(
        root,
        session,
        "transfer",
        action,
        ...packageArgs,
        "--expected-generation",
        String(generation),
        "--explicit-user-request",
      );
    const key = createHash("sha256").update(taskPath).digest("hex") + ".json";
    const owner = path.join(root, ".trellis/.runtime/task-ownership", key);
    const fence = path.join(
      root,
      ".trellis/.runtime/task-ownership-fences",
      key,
    );
    expect(transfer("source-session", "quiesce", 0).status).toBe(0);
    const ownerBefore = fs.readFileSync(owner, "utf-8");
    const fenceBefore = fs.readFileSync(fence, "utf-8");
    for (const file of [owner, fence]) {
      fs.writeFileSync(file, "{ damaged");
      expect(transfer("target-session", "status", 1).status).toBe(1);
      expect(
        runTaskAs(root, "source-session", "set-meta", TASK, "owner", "unsafe")
          .status,
      ).toBe(1);
      expect(fs.readFileSync(file, "utf-8")).toBe("{ damaged");
      fs.writeFileSync(file, file === owner ? ownerBefore : fenceBefore);
    }
    fs.writeFileSync(
      fence,
      JSON.stringify({ ...JSON.parse(fenceBefore), task_id: "wrong-task" }),
    );
    expect(transfer("target-session", "status", 1).stdout).toContain(
      "TASK_TRANSFER_WITHHELD",
    );
    fs.writeFileSync(fence, fenceBefore);
    expect(transfer("target-session", "claim", 1).stdout).toContain(
      "TASK_TRANSFER_INVALID_TRANSITION",
    );
    expect(transfer("source-session", "release", 1).status).toBe(0);
    expect(fs.existsSync(owner)).toBe(false);
    expect(fs.existsSync(fence)).toBe(false);
    expect(
      JSON.parse(transfer("source-session", "status", 0).stdout).status,
    ).toBe("absent");
    runOkAs(root, "source-session", "set-meta", TASK, "owner", "released");

    expect(transfer("source-session", "quiesce", 0).status).toBe(0);
    expect(transfer("source-session", "seal", 1).status).toBe(0);
    fs.unlinkSync(fence); // An existing legacy owner has no witness yet.
    const legacy = transfer("target-session", "status", 2);
    expect(JSON.parse(legacy.stdout).status).toBe("sealed");
    expect(fs.existsSync(fence)).toBe(false);
    expect(transfer("target-session", "claim", 2).stdout).toContain(
      "TASK_TRANSFER_INVALID_TRANSITION",
    );
    expect(transfer("source-session", "retire", 2).status).toBe(0);
    expect(fs.existsSync(fence)).toBe(true);
    expect(transfer("target-session", "claim", 3).status).toBe(0);
    expect(transfer("target-session", "consume", 4).status).toBe(0);
    const consumed = fs.readFileSync(owner, "utf-8");
    expect(transfer("target-session", "consume", 5).stdout).toContain(
      "TASK_TRANSFER_INVALID_TRANSITION",
    );
    expect(fs.readFileSync(owner, "utf-8")).toBe(consumed);
    expect(
      runTaskAs(root, "source-session", "set-meta", TASK, "owner", "old-source")
        .status,
    ).toBe(1);
    runOkAs(root, "target-session", "set-meta", TASK, "owner", "target");
    const retained = JSON.parse(
      runOkAs(root, "target-session", "runtime", TASK),
    ).items as { path: string; eligible: boolean }[];
    expect(
      retained.find((item) =>
        item.path.endsWith(`task-ownership-fences/${key}`),
      )?.eligible,
    ).toBe(false);
  });

  it("captures fresh continuity and fences explicit ownership transfer by generation", () => {
    execFileSync("git", ["init", "--quiet"], { cwd: root });
    execFileSync("git", ["config", "user.email", "test@example.com"], {
      cwd: root,
    });
    execFileSync("git", ["config", "user.name", "Trellis test"], { cwd: root });
    fs.writeFileSync(path.join(root, "evidence.md"), "continuity evidence\n");
    execFileSync("git", ["add", ".gitignore", ".trellis"], { cwd: root });
    execFileSync("git", ["add", "evidence.md"], { cwd: root });
    execFileSync("git", ["commit", "--quiet", "-m", "fixture"], { cwd: root });

    runOkAs(root, "source-session", "start", TASK);
    runOkAs(
      root,
      "source-session",
      "phase",
      "init",
      TASK,
      "--task-kind",
      "combined",
      "--complexity",
      "standard",
      "--project-context",
      "existing",
      "--phase-ids",
      [
        GOAL_EXPLORATION_AND_REQUIREMENTS,
        DECISION_SPACE_CONSTRUCTION_AND_MERGING,
        SOLUTION_DESIGN_AND_CONVERGENCE,
        TASK_IMPLEMENTATION,
        DELIVERY_REVIEW_AND_CLOSEOUT,
      ].join(","),
    );
    const beforeCapture = fs.readFileSync(
      path.join(taskDirectory(root, TASK), "task.json"),
      "utf-8",
    );
    const captured = JSON.parse(
      runOkAs(
        root,
        "source-session",
        "continuity",
        "capture",
        "--expected-source-digest",
        "absent",
      ),
    ) as { status: string; source_digest: string };
    expect(captured.status).toBe("ready");
    expect(
      JSON.parse(
        fs.readFileSync(
          path.join(taskDirectory(root, TASK), "task.json"),
          "utf-8",
        ),
      ),
    ).toEqual(JSON.parse(beforeCapture));
    expect(
      JSON.parse(runOkAs(root, "source-session", "continuity", "show")).status,
    ).toBe("ready");

    fs.appendFileSync(
      path.join(taskDirectory(root, TASK), "prd.md"),
      "changed\n",
    );
    const staleContinuity = JSON.parse(
      runOkAs(root, "source-session", "continuity", "show"),
    );
    expect(staleContinuity.status).toBe("stale");
    const staleCapture = runTaskAs(
      root,
      "source-session",
      "transfer",
      "quiesce",
      "--task-id",
      TASK,
      "--task-path",
      `.trellis/tasks/in_progress/${TASK}`,
      "--package-id",
      "package-1",
      "--package-digest",
      "a".repeat(64),
      "--expected-continuity-digest",
      captured.source_digest,
      "--expected-generation",
      "0",
      "--explicit-user-request",
    );
    expect(staleCapture.status).toBe(1);
    expect(staleCapture.stdout).toContain("TASK_TRANSFER_STALE_CONTINUITY");
    const refreshed = JSON.parse(
      runOkAs(
        root,
        "source-session",
        "continuity",
        "capture",
        "--expected-source-digest",
        staleContinuity.captured_source_digest,
      ),
    );
    expect(refreshed.status).toBe("ready");

    const scriptPath = path.join(root, ".trellis", "scripts", "task.py");
    fs.appendFileSync(scriptPath, "\n# continuity content change\n");
    let changedContent = JSON.parse(
      runOkAs(root, "source-session", "continuity", "show"),
    );
    expect(changedContent.status).toBe("stale");
    let recaptured = JSON.parse(
      runOkAs(
        root,
        "source-session",
        "continuity",
        "capture",
        "--expected-source-digest",
        changedContent.captured_source_digest,
      ),
    );
    expect(recaptured.status).toBe("ready");
    fs.appendFileSync(
      scriptPath,
      "# another change with the same Git status\n",
    );
    changedContent = JSON.parse(
      runOkAs(root, "source-session", "continuity", "show"),
    );
    expect(changedContent.status).toBe("stale");
    recaptured = JSON.parse(
      runOkAs(
        root,
        "source-session",
        "continuity",
        "capture",
        "--expected-source-digest",
        changedContent.captured_source_digest,
      ),
    );
    expect(recaptured.status).toBe("ready");

    const untrackedPath = path.join(root, "new-evidence.md");
    fs.writeFileSync(untrackedPath, "first version\n");
    changedContent = JSON.parse(
      runOkAs(root, "source-session", "continuity", "show"),
    );
    expect(changedContent.status).toBe("stale");
    recaptured = JSON.parse(
      runOkAs(
        root,
        "source-session",
        "continuity",
        "capture",
        "--expected-source-digest",
        changedContent.captured_source_digest,
      ),
    );
    expect(recaptured.status).toBe("ready");
    fs.writeFileSync(untrackedPath, "second version\n");
    changedContent = JSON.parse(
      runOkAs(root, "source-session", "continuity", "show"),
    );
    expect(changedContent.status).toBe("stale");
    recaptured = JSON.parse(
      runOkAs(
        root,
        "source-session",
        "continuity",
        "capture",
        "--expected-source-digest",
        changedContent.captured_source_digest,
      ),
    );
    expect(recaptured.status).toBe("ready");

    const packageArgs = [
      "--task-id",
      TASK,
      "--task-path",
      `.trellis/tasks/in_progress/${TASK}`,
      "--package-id",
      "package-1",
      "--package-digest",
      "a".repeat(64),
    ];
    const currentDigest = JSON.parse(
      runOkAs(root, "source-session", "continuity", "show"),
    ).source_digest as string;
    const transfer = (session: string, action: string, generation: number) =>
      runOkAs(
        root,
        session,
        "transfer",
        action,
        ...packageArgs,
        ...(action === "quiesce"
          ? ["--expected-continuity-digest", currentDigest]
          : []),
        "--expected-generation",
        String(generation),
        "--explicit-user-request",
      );
    expect(JSON.parse(transfer("source-session", "quiesce", 0)).status).toBe(
      "quiescing",
    );
    const taskJsonPath = path.join(taskDirectory(root, TASK), "task.json");
    const taskJson = fs.readFileSync(taskJsonPath, "utf-8");
    fs.writeFileSync(taskJsonPath, "{ not json");
    expect(runTaskAs(root, "other-session", "start", TASK).status).toBe(1);
    fs.writeFileSync(taskJsonPath, taskJson);
    const fencedWrite = runTaskAs(
      root,
      "source-session",
      "phase",
      "artifact",
      TASK,
      "--expected-route-revision",
      "1",
      "--artifact-ref",
      "prd.md",
    );
    expect(fencedWrite.status).toBe(1);
    expect(fencedWrite.stderr).toContain("TASK_TRANSFER_ACTIVE");
    const fencedMetadata = runTaskAs(
      root,
      "source-session",
      "set-meta",
      TASK,
      "owner",
      "source",
    );
    expect(fencedMetadata.status).toBe(1);
    expect(fencedMetadata.stderr).toContain("TASK_TRANSFER_ACTIVE");
    const fencedContext = runTaskAs(
      root,
      "source-session",
      "add-context",
      TASK,
      "implement",
      "evidence.md",
    );
    expect(fencedContext.status).toBe(1);
    expect(fencedContext.stdout + fencedContext.stderr).toContain(
      "TASK_TRANSFER_ACTIVE",
    );
    const released = transfer("source-session", "release", 1);
    expect(JSON.parse(released).status).toBe("released");
    expect(
      JSON.parse(runOkAs(root, "source-session", "current", "--json"))
        .current_task.dir,
    ).toBe(`.trellis/tasks/in_progress/${TASK}`);
    expect(JSON.parse(transfer("source-session", "quiesce", 0)).status).toBe(
      "quiescing",
    );
    expect(JSON.parse(transfer("source-session", "seal", 1)).status).toBe(
      "sealed",
    );
    expect(JSON.parse(transfer("source-session", "retire", 2)).status).toBe(
      "ready",
    );
    expect(
      JSON.parse(runTaskAs(root, "source-session", "current", "--json").stdout)
        .current_task,
    ).toBeNull();
    const retiredSourceStart = runTaskAs(root, "source-session", "start", TASK);
    expect(retiredSourceStart.status).toBe(1);

    runOkAs(root, "target-session", "start", TASK);
    expect(JSON.parse(transfer("target-session", "claim", 3)).status).toBe(
      "claimed",
    );
    const targetWriteBeforeConsume = runTaskAs(
      root,
      "target-session",
      "set-meta",
      TASK,
      "owner",
      "premature",
    );
    expect(targetWriteBeforeConsume.status).toBe(1);
    expect(targetWriteBeforeConsume.stderr).toContain("TASK_TRANSFER_ACTIVE");

    const targetContextPath = path.join(
      root,
      ".trellis",
      ".runtime",
      "sessions",
      "target-session.json",
    );
    const targetContext = fs.readFileSync(targetContextPath, "utf-8");
    fs.writeFileSync(targetContextPath, "{ not json");
    const failedTakeover = runTaskAs(
      root,
      "replacement-session",
      "transfer",
      "claim",
      ...packageArgs,
      "--expected-generation",
      "4",
      "--explicit-user-request",
    );
    expect(failedTakeover.status).toBe(1);
    expect(failedTakeover.stdout).toContain("TASK_TRANSFER_RECOVERY_REQUIRED");
    expect(
      JSON.parse(transfer("replacement-session", "status", 4)),
    ).toMatchObject({
      status: "claimed",
      generation: 4,
      target_session_id: "target-session",
    });
    fs.writeFileSync(targetContextPath, targetContext);

    const takeover = JSON.parse(transfer("replacement-session", "claim", 4));
    expect(takeover).toMatchObject({
      status: "claimed",
      generation: 5,
      target_session_id: "replacement-session",
    });
    expect(
      JSON.parse(runTaskAs(root, "target-session", "current", "--json").stdout)
        .current_task,
    ).toBeNull();
    const staleTargetClaim = runTaskAs(
      root,
      "target-session",
      "transfer",
      "claim",
      ...packageArgs,
      "--expected-generation",
      "4",
      "--explicit-user-request",
    );
    expect(staleTargetClaim.status).toBe(1);
    expect(staleTargetClaim.stdout).toContain("TASK_TRANSFER_STALE_GENERATION");
    const previousTargetConsume = runTaskAs(
      root,
      "target-session",
      "transfer",
      "consume",
      ...packageArgs,
      "--expected-generation",
      "5",
      "--explicit-user-request",
    );
    expect(previousTargetConsume.status).toBe(1);
    expect(previousTargetConsume.stdout).toContain("TASK_TRANSFER_WITHHELD");
    const replacementWriteBeforeConsume = runTaskAs(
      root,
      "replacement-session",
      "set-meta",
      TASK,
      "owner",
      "premature",
    );
    expect(replacementWriteBeforeConsume.status).toBe(1);
    expect(replacementWriteBeforeConsume.stderr).toContain(
      "TASK_TRANSFER_ACTIVE",
    );
    const digest = JSON.parse(
      runOkAs(root, "replacement-session", "continuity", "show"),
    ).source_digest;
    const recovered = runTaskAs(
      root,
      "recovery-session",
      "transfer",
      "recover",
      ...packageArgs,
      "--expected-generation",
      "5",
      "--expected-continuity-digest",
      digest,
      "--explicit-user-request",
      "--reason",
      "target unavailable before consume",
    );
    expect(recovered.status, recovered.stdout + recovered.stderr).toBe(0);
    expect(JSON.parse(recovered.stdout)).toMatchObject({
      status: "ready",
      generation: 6,
      target_session_id: null,
    });
    expect(
      runTaskAs(
        root,
        "replacement-session",
        "transfer",
        "consume",
        ...packageArgs,
        "--expected-generation",
        "5",
        "--explicit-user-request",
      ).stdout,
    ).toContain("TASK_TRANSFER_STALE_GENERATION");
    expect(JSON.parse(transfer("replacement-session", "claim", 6)).status).toBe(
      "claimed",
    );
    expect(
      JSON.parse(transfer("replacement-session", "consume", 7)).status,
    ).toBe("consumed");
    expect(
      JSON.parse(runOkAs(root, "replacement-session", "current", "--json"))
        .current_task.dir,
    ).toBe(`.trellis/tasks/in_progress/${TASK}`);
    const sourceRestart = runTaskAs(root, "source-session", "start", TASK);
    expect(sourceRestart.status).toBe(1);
    const activeRename = runTaskAs(
      root,
      "replacement-session",
      "rename",
      TASK,
      "renamed-phase-workflow-test",
    );
    expect(activeRename.status).toBe(1);
    expect(activeRename.stderr).toContain("TASK_TRANSFER_TASK_ID_LOCKED");
    runOkAs(
      root,
      "replacement-session",
      "set-meta",
      TASK,
      "owner",
      "replacement",
    );

    const staleGeneration = runTaskAs(
      root,
      "replacement-session",
      "transfer",
      "consume",
      ...packageArgs,
      "--expected-generation",
      "5",
      "--explicit-user-request",
    );
    expect(staleGeneration.status).toBe(1);
    expect(staleGeneration.stdout).toContain("TASK_TRANSFER_STALE_GENERATION");

    const nextPackage = packageArgs.map((arg, index) =>
      packageArgs[index - 1] === "--package-id" ? "second-handoff" : arg,
    );
    const nextTransfer = (action: string, generation: number) =>
      JSON.parse(
        runOkAs(
          root,
          "replacement-session",
          "transfer",
          action,
          ...nextPackage,
          "--expected-generation",
          String(generation),
          "--explicit-user-request",
        ),
      );
    expect(nextTransfer("quiesce", 8)).toMatchObject({
      generation: 9,
      status: "quiescing",
    });
    expect(nextTransfer("release", 9)).toMatchObject({
      generation: 10,
      status: "released",
    });
    expect(
      JSON.parse(transfer("replacement-session", "status", 10)),
    ).toMatchObject({
      generation: 10,
      status: "consumed",
      target_session_id: "replacement-session",
    });
    expect(
      runTaskAs(root, "source-session", "set-meta", TASK, "owner", "stale")
        .status,
    ).toBe(1);
    runOkAs(
      root,
      "replacement-session",
      "set-meta",
      TASK,
      "owner",
      "released-to-current-owner",
    );
  });
});
