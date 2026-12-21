import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const templates = path.resolve(__dirname, "../../src/templates");
describe.each(["shared-hooks", "codex/hooks", "copilot/hooks"])(
  "%s SessionStart safety",
  (owner) => {
    let repo: string;
    let environment: NodeJS.ProcessEnv;
    beforeEach(() => {
      repo = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-session-start-"));
      environment = { ...process.env, TRELLIS_CONTEXT_ID: "hook-test" };
      for (const key of Object.keys(environment)) {
        if (key.endsWith("_PROJECT_DIR"))
          Reflect.deleteProperty(environment, key);
      }
      delete environment.TRELLIS_DISABLE_HOOKS;
      delete environment.TRELLIS_HOOKS;
      delete environment.CLAUDE_ENV_FILE;
    });
    afterEach(() => fs.rmSync(repo, { recursive: true, force: true }));
    const hook = path.join(templates, owner, "session-start.py");
    function invoke(input: string, cwd = repo) {
      return spawnSync("python3", [hook], {
        cwd,
        input,
        encoding: "utf-8",
        env: environment,
      });
    }
    it("reports live guidance provenance and never substitutes global guidance for a missing or rejected source", () => {
      fs.cpSync(path.join(templates, "trellis/scripts"), path.join(repo, ".trellis/scripts"), { recursive: true });
      fs.mkdirSync(path.join(repo, ".trellis/workflows"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".trellis/config.yaml"), "default_workflow: selected\n");
      fs.writeFileSync(path.join(repo, ".trellis/workflow.md"), "## 阶段索引\nGLOBAL FALLBACK\n## 目标探索与需求核对阶段\n");
      const source = path.join(repo, ".trellis/workflows/selected.md");
      fs.writeFileSync(source, "## 阶段索引\nLIVE GUIDANCE\n## 目标探索与需求核对阶段\n");
      const loaded = invoke(JSON.stringify({ cwd: repo }));
      expect(loaded.status, loaded.stderr).toBe(0);
      expect(loaded.stdout).toContain("Guidance revision (sha256):");
      expect(loaded.stdout).toContain(source);
      expect(loaded.stdout).toContain("LIVE GUIDANCE");
      for (const rejected of [false, true]) {
        if (rejected) fs.writeFileSync(source, "<!-- planning-inline -->");
        else fs.unlinkSync(source);
        const result = invoke(JSON.stringify({ cwd: repo }));
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("Workflow source unavailable");
        expect(result.stderr).toContain(source);
        expect(result.stdout).not.toContain("GLOBAL FALLBACK");
      }
    });
    it("discovers root and legacy indexes and applies package scope before package indexes", () => {
      fs.cpSync(
        path.join(templates, "trellis/scripts"),
        path.join(repo, ".trellis/scripts"),
        { recursive: true },
      );
      fs.writeFileSync(
        path.join(repo, ".trellis/config.yaml"),
        "packages:\n  cli:\n    path: packages/cli\n  other:\n    path: packages/other\n  unset:\n    path: packages/unset\ndefault_package: cli\nsession:\n  spec_scope: active_task\n",
      );
      for (const relative of [
        "index.md",
        "guides/index.md",
        "cli/index.md",
        "cli/custom/index.md",
        "other/index.md",
        "other/custom/index.md",
        "legacy/index.md",
        "ops/deploy/index.md",
        "frontend/index.md",
      ]) {
        const file = path.join(repo, ".trellis/spec", relative);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, "# Confirmed guidelines\n");
      }
      const result = invoke(JSON.stringify({ cwd: repo }));
      expect(result.status, result.stderr).toBe(0);
      for (const index of [
        "index.md",
        "guides/index.md",
        "cli/index.md",
        "cli/custom/index.md",
        "legacy/index.md",
        "ops/deploy/index.md",
        "frontend/index.md",
      ])
        expect(result.stdout).toContain(`.trellis/spec/${index}`);
      expect(result.stdout).not.toContain(".trellis/spec/other/index.md");
      expect(result.stdout).not.toContain("Partial spec migration");
      if (owner === "shared-hooks") {
        execFileSync("python3", [".trellis/scripts/init_developer.py", "fixture"], { cwd: repo, env: environment });
        for (const args of [[], ["--mode", "packages"]]) {
          const pull = execFileSync("python3", [".trellis/scripts/get_context.py", ...args], { cwd: repo, env: environment, encoding: "utf-8" });
          expect(pull).toContain(".trellis/spec/ops/deploy/index.md");
          expect(pull).not.toContain(".trellis/spec/unset/index.md");
          expect(pull).not.toContain(".trellis/spec/other/index.md");
        }
      }
      expect(result.stdout).not.toContain(
        ".trellis/spec/other/custom/index.md",
      );
    });

    it("returns safely outside a project for absent or invalid input", () => {
      for (const input of [
        "",
        "{",
        "[]",
        JSON.stringify({ cwd: null }),
        JSON.stringify({ cwd: 3 }),
      ]) {
        const result = invoke(input);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toBe("");
      }
    });
    it("finds the project from a child cwd and preserves task errors", () => {
      const taskPath = ".trellis/tasks/planning/task-a";
      const taskJson = path.join(repo, taskPath, "task.json");
      fs.mkdirSync(path.dirname(taskJson), { recursive: true });
      fs.cpSync(
        path.join(templates, "trellis/scripts"),
        path.join(repo, ".trellis/scripts"),
        { recursive: true },
      );
      fs.writeFileSync(
        taskJson,
        JSON.stringify({ id: "task-a", status: "planning" }),
      );
      execFileSync(
        "python3",
        [
          "-c",
          "import sys; from pathlib import Path; sys.path.insert(0, '.trellis/scripts'); from common.active_task import set_active_task; assert set_active_task(sys.argv[1], Path.cwd())",
          taskPath,
        ],
        { cwd: repo, env: environment },
      );
      const child = path.join(repo, "nested");
      fs.mkdirSync(child);
      const good = invoke(JSON.stringify({ cwd: child }), child);
      expect(good.status, good.stderr).toBe(0);
      expect(good.stdout).toContain("Status: PLANNING");
      for (const content of [
        undefined,
        "{",
        "[]",
        '"string"',
        "{}",
        '{"status":null}',
        '{"status":"unknown"}',
        '{"status":{}}',
      ]) {
        if (content === undefined) fs.unlinkSync(taskJson);
        else fs.writeFileSync(taskJson, content);
        const result = invoke(JSON.stringify({ cwd: child }), child);
        expect(result.status, result.stderr).toBe(0);
        expect(result.stdout).toContain("Status: TASK_ERROR");
        expect(result.stdout).toContain("status=task_error");
        expect(result.stdout).not.toContain("Status: UNKNOWN");
      }
    });
  },
);
