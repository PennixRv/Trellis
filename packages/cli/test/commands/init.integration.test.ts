/**
 * Integration tests for the init() command.
 *
 * Tests the full init flow in real temp directories with minimal mocking.
 * Only external dependencies are mocked: figlet, inquirer, child_process.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import inquirer from "inquirer";
import { downloadTemplate } from "giget";

// === External dependency mocks (hoisted by vitest) ===

vi.mock("figlet", () => ({
  default: { textSync: vi.fn(() => "TRELLIS") },
}));

vi.mock("inquirer", () => ({
  default: { prompt: vi.fn().mockResolvedValue({}) },
}));

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn((_command: string, args: readonly string[]) =>
    args.includes("--version") ? "Python 3.11.12" : "",
  ),
  execSync: vi.fn().mockReturnValue(""),
}));

const registryDownload = vi.hoisted(() => ({
  files: new Map<string, string>(),
}));

vi.mock("giget", async () => {
  const fs = await import("node:fs");
  const path = await import("node:path");
  return {
    downloadTemplate: vi.fn(
      async (_source: string, options: { dir: string }) => {
        for (const [relativePath, content] of registryDownload.files) {
          const targetPath = path.join(options.dir, relativePath);
          fs.mkdirSync(path.dirname(targetPath), { recursive: true });
          fs.writeFileSync(targetPath, content, "utf-8");
        }
      },
    ),
  };
});

// === Imports ===

import { init } from "../../src/commands/init.js";
import { VERSION } from "../../src/constants/version.js";
import { DIR_NAMES, FILE_NAMES, PATHS } from "../../src/constants/paths.js";
import { collectPlatformTemplates } from "../../src/configurators/index.js";
import { computeHash, loadHashes } from "../../src/utils/template-hash.js";
import {
  COPILOT_INSTRUCTIONS_PATH,
  getCopilotInstructions,
} from "../../src/templates/copilot/index.js";
import { execFileSync, execSync } from "node:child_process";
import { emptyTaskJson } from "../../src/utils/task-json.js";
import { resetResolvedPythonCommand } from "../../src/configurators/shared.js";
import * as projectInit from "../../src/utils/project-init.js";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = () => {};

describe("init() integration", () => {
  let tmpDir: string;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    originalExitCode = process.exitCode;
    process.exitCode = undefined;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-init-int-"));
    vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
    registryDownload.files.clear();
    vi.mocked(execSync).mockClear();
    vi.mocked(execSync).mockImplementation(((cmd: string) => {
      const expectedPythonCmd =
        process.platform === "win32" ? "python" : "python3";
      if (cmd === `${expectedPythonCmd} --version`) {
        return "Python 3.11.12";
      }
      return "";
    }) as typeof execSync);
  });

  it.each([{}, { claude: true }, { cursor: true }])(
    "does not query unrelated Codex policy before selecting non-Codex platforms: %j", async (selection) => {
      const policy = vi.spyOn(projectInit, "resolveProjectPolicy").mockImplementation(() => {
        throw new Error("Declared Lifecycle policy is unavailable");
      });
      await init({ yes: true, user: "fixture", ...selection });
      expect(policy).not.toHaveBeenCalled();
      expect(fs.existsSync(path.join(tmpDir, ".trellis/.version"))).toBe(true);
      expect(fs.existsSync(path.join(tmpDir, ".codex/config.toml"))).toBe(false);
    },
  );

  it.each([{ codex: true }, { codex: true, claude: true }])(
    "still checks actual Codex selection before writing its assets: %j", async (selection) => {
      vi.spyOn(projectInit, "resolveProjectPolicy").mockImplementation(() => {
        throw new Error("Declared Lifecycle policy is unavailable");
      });
      await expect(init({ yes: true, user: "fixture", ...selection }))
        .rejects.toThrow("Declared Lifecycle policy is unavailable");
      expect(fs.readdirSync(tmpDir)).toEqual([]);
    },
  );

  it("preflights an interactively added Codex platform before reinit writes shared assets", async () => {
    await init({ yes: true, cursor: true, user: "fixture" });
    const index = path.join(tmpDir, ".trellis/spec/index.md");
    fs.rmSync(index);
    const agents = path.join(tmpDir, "AGENTS.md");
    fs.writeFileSync(agents, "Existing project instructions\n");
    const hashes = path.join(tmpDir, ".trellis/.template-hashes.json");
    const before = fs.readFileSync(hashes, "utf8");
    vi.mocked(inquirer.prompt).mockResolvedValue({ action: "add-platform", tools: ["codex"] });
    vi.spyOn(projectInit, "resolveProjectPolicy").mockImplementation(() => {
      throw new Error("Declared Lifecycle policy is unavailable");
    });
    await expect(init({})).rejects.toThrow("Declared Lifecycle policy is unavailable");
    expect(fs.existsSync(index)).toBe(false);
    expect(fs.readFileSync(agents, "utf8")).toBe("Existing project instructions\n");
    expect(fs.readFileSync(hashes, "utf8")).toBe(before);
    expect(fs.existsSync(path.join(tmpDir, ".codex/config.toml"))).toBe(false);
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("reuses a persisted interpreter when adding a platform with --skip-existing", async () => {
    await init({ yes: true, codex: true });
    const configPath = path.join(tmpDir, ".trellis/config.yaml");
    const config =
      fs
        .readFileSync(configPath, "utf8")
        .replace(
          /^python_command:.*$/m,
          "python_command: python3.12 # project choice",
        ) + "\n# python3 is user text\nunknown_setting: keep\n";
    fs.writeFileSync(configPath, config);
    const codexHooks = fs.readFileSync(
      path.join(tmpDir, ".codex/hooks.json"),
      "utf8",
    );
    const previousHash = loadHashes(tmpDir)[".codex/hooks.json"];
    resetResolvedPythonCommand();
    await init({ yes: true, skipExisting: true, claude: true });
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude/settings.json"), "utf8"),
    );
    expect(settings.hooks.SessionStart[0].hooks[0].command).toBe(
      "python3.12 .claude/hooks/session-start.py",
    );
    expect(fs.readFileSync(configPath, "utf8")).toBe(config);
    expect(
      fs.readFileSync(path.join(tmpDir, ".codex/hooks.json"), "utf8"),
    ).toBe(codexHooks);
    expect(loadHashes(tmpDir)[".codex/hooks.json"]).toBe(previousHash);
  });

  it.each([".cursor/commands", ".gitattributes"])(
    "does not write through an existing %s alias",
    async (relative) => {
      const target = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-foreign-"));
      try {
        const alias = path.join(tmpDir, relative);
        fs.mkdirSync(path.dirname(alias), { recursive: true });
        const file = path.join(target, "user");
        fs.writeFileSync(file, "foreign");
        fs.symlinkSync(relative === ".gitattributes" ? file : target, alias);
        await expect(init({ yes: true, cursor: true })).rejects.toThrow();
        expect(fs.readdirSync(target)).toEqual(["user"]);
        expect(fs.readFileSync(file, "utf8")).toBe("foreign");
      } finally {
        fs.rmSync(target, { recursive: true, force: true });
      }
    },
  );

  it("#1 creates expected directory structure with defaults", async () => {
    await init({ yes: true });

    // Core workflow structure
    expect(fs.existsSync(path.join(tmpDir, DIR_NAMES.WORKFLOW))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, PATHS.SCRIPTS))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, PATHS.WORKSPACE))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, PATHS.TASKS))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, PATHS.SPEC))).toBe(true);

    // Default platforms: cursor + claude
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".codex"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".agents", "skills"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".agent", "workflows"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".kiro", "skills"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".gemini"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".qoder"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".codebuddy"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".devin", "workflows"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".github", "copilot"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".factory"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".pi"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".kimi-code"))).toBe(false);

    // Root files
    expect(fs.existsSync(path.join(tmpDir, "AGENTS.md"))).toBe(true);

    // Built-in multi-file skills are installed for default platforms.
    expect(
      fs.existsSync(
        path.join(tmpDir, ".claude", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".claude",
          "skills",
          "trellis-spec-bootstrap",
          "SKILL.md",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".cursor",
          "skills",
          "trellis-meta",
          "references",
          "local-architecture",
          "overview.md",
        ),
      ),
    ).toBe(true);
  });

  it.each(["in_progress", "cancelled", "completed/2026-11"])(
    "reinit preserves bootstrap task and custom specs under %s",
    async (status) => {
      const fetch = vi.fn().mockRejectedValue(new Error("offline"));
      vi.stubGlobal("fetch", fetch);
      await init({ yes: true, codex: true, user: "tester" });
      const tasks = path.join(tmpDir, PATHS.TASKS);
      const original = path.join(tasks, "planning/00-bootstrap-guidelines");
      const moved = path.join(tasks, status, "00-bootstrap-guidelines");
      fs.mkdirSync(path.dirname(moved), { recursive: true });
      fs.renameSync(original, moved);
      fs.writeFileSync(path.join(moved, "prd.md"), "existing task evidence");
      const index = path.join(tmpDir, ".trellis/spec/backend/index.md");
      fs.mkdirSync(path.dirname(index), { recursive: true });
      fs.writeFileSync(index, "custom source-backed conventions");
      await init({ yes: true, codex: true, user: "tester", force: true });
      expect(fs.existsSync(original)).toBe(false);
      expect(fs.readFileSync(path.join(moved, "prd.md"), "utf8")).toBe(
        "existing task evidence",
      );
      expect(fs.readFileSync(index, "utf8")).toBe(
        "custom source-backed conventions",
      );
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  it("repairs only the missing root spec index on ordinary legacy reinit", async () => {
    await init({ yes: true, codex: true });
    const legacyTask = path.join(tmpDir, PATHS.TASKS, "planning/legacy-task");
    fs.mkdirSync(legacyTask, { recursive: true });
    fs.writeFileSync(
      path.join(legacyTask, "task.json"),
      JSON.stringify(
        emptyTaskJson({
          id: "legacy-task",
          name: "legacy-task",
          title: "Legacy",
          description: "Existing task",
          status: "planning",
        }),
      ),
    );
    const spec = path.join(tmpDir, PATHS.SPEC);
    fs.rmSync(spec, { recursive: true });
    fs.mkdirSync(path.join(spec, "backend"), { recursive: true });
    fs.writeFileSync(
      path.join(spec, "backend/index.md"),
      "legacy real rules\r\n",
    );
    const config = path.join(tmpDir, ".trellis/config.yaml");
    fs.appendFileSync(
      config,
      "\npackages:\n  custom_key:\n    path: src/custom\ndefault_package: custom_key\nsession:\n  spec_scope:\n    - custom_key\n",
    );
    const configBefore = fs.readFileSync(config);
    const tasksBefore = fs.readdirSync(path.join(tmpDir, PATHS.TASKS));
    await init({ yes: true });
    expect(fs.readFileSync(path.join(spec, "index.md"), "utf8")).toContain(
      "Pre-Development Checklist",
    );
    expect(fs.readFileSync(path.join(spec, "backend/index.md"), "utf8")).toBe(
      "legacy real rules\r\n",
    );
    expect(fs.existsSync(path.join(spec, "guides"))).toBe(false);
    expect(fs.existsSync(path.join(spec, "frontend"))).toBe(false);
    expect(fs.readFileSync(config)).toEqual(configBefore);
    expect(fs.readdirSync(path.join(tmpDir, PATHS.TASKS))).toEqual(tasksBefore);
    const indexBefore = fs.readFileSync(path.join(spec, "index.md"));
    await init({ yes: true });
    expect(fs.readFileSync(path.join(spec, "index.md"))).toEqual(indexBefore);
    const hashes = fs.readFileSync(
      path.join(tmpDir, ".trellis/.template-hashes.json"),
      "utf8",
    );
    expect(hashes).not.toContain('".trellis/spec/');
  });

  it("does not synthesize a local root for persisted or unrecognized registry sources", async () => {
    await init({ yes: true, codex: true });
    const legacyTask = path.join(tmpDir, PATHS.TASKS, "planning/legacy-task");
    fs.mkdirSync(legacyTask, { recursive: true });
    fs.writeFileSync(
      path.join(legacyTask, "task.json"),
      JSON.stringify(
        emptyTaskJson({
          id: "legacy-task",
          name: "legacy-task",
          title: "Legacy",
          description: "Existing task",
          status: "planning",
        }),
      ),
    );
    const index = path.join(tmpDir, ".trellis/spec/index.md");
    const config = path.join(tmpDir, ".trellis/config.yaml");
    const original = fs.readFileSync(config, "utf8");
    for (const declaration of [
      "registry:\n  spec:\n    source: gh:example/spec\n",
      "registry: {spec: {source: remote}}\n",
    ]) {
      fs.rmSync(index, { force: true });
      fs.writeFileSync(config, original + "\n" + declaration);
      await init({ yes: true });
      expect(fs.existsSync(index)).toBe(false);
      expect(fs.readFileSync(config, "utf8")).toBe(
        original + "\n" + declaration,
      );
    }
  });

  it.each([{ force: true }, { skipExisting: true }])(
    "keeps custom root bytes during full init: %j",
    async (mode) => {
      await init({ yes: true, codex: true });
      const index = path.join(tmpDir, ".trellis/spec/index.md");
      fs.writeFileSync(index, "自定义导航\r\n");
      await init({ yes: true, codex: true, ...mode });
      expect(fs.readFileSync(index, "utf8")).toBe("自定义导航\r\n");
    },
  );

  it("#1a writes .gitattributes with the journal merge=union rule (#415)", async () => {
    await init({ yes: true });

    const gitattributes = fs.readFileSync(
      path.join(tmpDir, ".gitattributes"),
      "utf-8",
    );
    expect(gitattributes).toContain(
      ".trellis/workspace/*/journal-*.md merge=union",
    );
    expect(gitattributes).not.toContain("index.md merge=union");
  });

  it("#1b does not print the promotional pain-point block", async () => {
    await init({ yes: true });

    const logOutput = vi
      .mocked(console.log)
      .mock.calls.flat()
      .filter((part): part is string => typeof part === "string")
      .join("\n");

    expect(logOutput).not.toContain("Sound familiar?");
    expect(logOutput).not.toContain("You'll never say these again!!");
    expect(logOutput).not.toContain("Wrote CLAUDE.md, AI ignored it");
  });

  it("#2 single platform creates only that platform directory", async () => {
    await init({ yes: true, claude: true });

    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".opencode"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".codex"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".agents", "skills"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".agent", "workflows"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".kiro", "skills"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".gemini"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".qoder"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".codebuddy"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".devin", "workflows"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".github", "copilot"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".factory"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".pi"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".kimi-code"))).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".claude", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(true);
  });

  it("#3 multi platform creates all selected platform directories", async () => {
    await init({ yes: true, claude: true, cursor: true, opencode: true });

    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".opencode"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".codex"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".agents", "skills"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".agent", "workflows"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".kiro", "skills"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".gemini"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".qoder"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".codebuddy"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".devin", "workflows"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".github", "copilot"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".pi"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".kimi-code"))).toBe(false);
  });

  it("#3b codex platform creates skills plus .codex assets", async () => {
    await init({ yes: true, codex: true });

    expect(fs.existsSync(path.join(tmpDir, ".agents", "skills"))).toBe(true);
    // Codex SessionStart hook was removed (de-recursion fix); the
    // <trellis-bootstrap> notice in inject-workflow-state.py invokes
    // `$trellis-start` to load workflow context, so the skill is emitted.
    const startSkill = fs.readFileSync(
      path.join(tmpDir, ".agents", "skills", "trellis-start", "SKILL.md"),
      "utf8",
    );
    expect(startSkill.match(/get_context\.py --mode packages/g)).toHaveLength(
      1,
    );
    expect(startSkill).toContain("Reload only the part that is missing");
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".agents",
          "skills",
          "trellis-finish-work",
          "SKILL.md",
        ),
      ),
    ).toBe(true);
    const continueSkill = fs.readFileSync(
      path.join(tmpDir, ".agents", "skills", "trellis-continue", "SKILL.md"),
      "utf8",
    );
    expect(continueSkill).toContain("Reuse the project and active task");
    expect(continueSkill).toContain(
      "or the task, phase, or workflow source changed",
    );
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".agents",
          "skills",
          "trellis-meta",
          "references",
          "local-architecture",
          "overview.md",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".codex", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".codex", "config.toml"))).toBe(
      true,
    );
    expect(
      fs.existsSync(
        path.join(tmpDir, ".codex", "agents", "trellis-check.toml"),
      ),
    ).toBe(false);
    // parallel skill removed — platform-native worktree features used instead
    expect(fs.existsSync(path.join(tmpDir, ".codex", "hooks.json"))).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".codex", "hooks", "session-start.py")),
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".gemini"))).toBe(false);

    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashesFile = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as {
      __version?: number;
      hashes?: Record<string, string>;
    };
    const hashes = hashesFile.hashes ?? {};
    const trackedPaths = Object.keys(hashes).map((p) => p.replace(/\\/g, "/"));
    expect(trackedPaths).toContain(".agents/skills/trellis-meta/SKILL.md");
    expect(trackedPaths).toContain(
      ".agents/skills/trellis-meta/references/local-architecture/overview.md",
    );
    expect(trackedPaths).toContain(
      ".agents/skills/trellis-spec-bootstrap/SKILL.md",
    );
    expect(trackedPaths).toContain(
      ".agents/skills/trellis-spec-bootstrap/references/spec-writing.md",
    );
  });

  it("#3c kiro platform creates .kiro/skills", async () => {
    await init({ yes: true, kiro: true });

    expect(fs.existsSync(path.join(tmpDir, ".kiro", "skills"))).toBe(true);
    // Kiro is agent-capable → trellis-start skill not emitted.
    expect(
      fs.existsSync(
        path.join(tmpDir, ".kiro", "skills", "trellis-start", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".kiro", "skills", "trellis-finish-work", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".kiro", "skills", "trellis-continue", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".kiro", "skills", "trellis-check", "SKILL.md"),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
  });

  it("#3d antigravity platform creates .agent/workflows", async () => {
    await init({ yes: true, antigravity: true });

    expect(fs.existsSync(path.join(tmpDir, ".agent", "workflows"))).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".agent", "workflows", "start.md")),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".gemini"))).toBe(false);
  });

  it("#3f devin platform creates .devin/workflows", async () => {
    await init({ yes: true, devin: true });

    expect(fs.existsSync(path.join(tmpDir, ".devin", "workflows"))).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".devin", "workflows", "trellis-start.md"),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
  });

  it("#3f-alias deprecated --windsurf still configures Devin (.devin/workflows)", async () => {
    // Windsurf was renamed to Devin; --windsurf remains a deprecated alias.
    await init({ yes: true, windsurf: true });

    expect(fs.existsSync(path.join(tmpDir, ".devin", "workflows"))).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".devin", "workflows", "trellis-start.md"),
      ),
    ).toBe(true);
    // Should NOT write the old .windsurf/ directory.
    expect(fs.existsSync(path.join(tmpDir, ".windsurf", "workflows"))).toBe(
      false,
    );
  });

  it("#3g qoder platform creates .qoder/commands + .qoder/skills", async () => {
    await init({ yes: true, qoder: true });

    expect(
      fs.existsSync(
        path.join(tmpDir, ".qoder", "commands", "trellis-finish-work.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".qoder",
          "skills",
          "trellis-request-intake",
          "SKILL.md",
        ),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
  });

  it("#3h codebuddy platform creates .codebuddy/commands/trellis", async () => {
    await init({ yes: true, codebuddy: true });

    expect(
      fs.existsSync(path.join(tmpDir, ".codebuddy", "commands", "trellis")),
    ).toBe(true);
    // CodeBuddy is agent-capable → start.md not emitted.
    expect(
      fs.existsSync(
        path.join(tmpDir, ".codebuddy", "commands", "trellis", "start.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".codebuddy",
          "commands",
          "trellis",
          "finish-work.md",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".codebuddy", "commands", "trellis", "continue.md"),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
  });

  it("#3i copilot platform creates .github/copilot hooks and discovery config", async () => {
    await init({ yes: true, copilot: true });

    expect(fs.existsSync(path.join(tmpDir, ".github", "prompts"))).toBe(true);
    // Copilot is agent-capable → start.prompt.md not emitted.
    expect(
      fs.existsSync(path.join(tmpDir, ".github", "prompts", "start.prompt.md")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".github", "prompts", "finish-work.prompt.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".github", "prompts", "continue.prompt.md"),
      ),
    ).toBe(true);

    expect(
      fs.existsSync(path.join(tmpDir, ".github", "copilot", "hooks")),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".github", "copilot", "hooks", "session-start.py"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".github", "copilot", "hooks.json")),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".github", "hooks", "trellis.json")),
    ).toBe(true);
    const copilotInstructionsPath = path.join(
      tmpDir,
      ...COPILOT_INSTRUCTIONS_PATH.split("/"),
    );
    expect(fs.existsSync(copilotInstructionsPath)).toBe(true);
    expect(fs.readFileSync(copilotInstructionsPath, "utf-8")).toBe(
      getCopilotInstructions(),
    );

    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashesFile = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as {
      __version?: number;
      hashes?: Record<string, string>;
    };
    const hashes = hashesFile.hashes ?? {};
    const trackedPaths = Object.keys(hashes).map((p) => p.replace(/\\/g, "/"));
    expect(trackedPaths).not.toContain(".github/prompts/start.prompt.md");
    expect(trackedPaths).toContain(".github/prompts/finish-work.prompt.md");
    expect(trackedPaths).toContain(".github/prompts/continue.prompt.md");
    expect(trackedPaths).toContain(COPILOT_INSTRUCTIONS_PATH);
    expect(trackedPaths).toContain(".github/copilot/hooks.json");
    expect(trackedPaths).toContain(".github/hooks/trellis.json");

    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
  });

  it("#3e gemini platform creates .gemini/commands/trellis", async () => {
    await init({ yes: true, gemini: true });
    expect(
      fs.existsSync(path.join(tmpDir, ".gemini", "commands", "trellis")),
    ).toBe(true);
    // Gemini is agent-capable → start.toml not emitted.
    expect(
      fs.existsSync(
        path.join(tmpDir, ".gemini", "commands", "trellis", "start.toml"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".gemini", "commands", "trellis", "finish-work.toml"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".gemini", "commands", "trellis", "continue.toml"),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
  });

  it("#3j droid platform creates commands + skills", async () => {
    await init({ yes: true, droid: true });
    // Droid is agent-capable → start.md not emitted.
    expect(
      fs.existsSync(
        path.join(tmpDir, ".factory", "commands", "trellis", "start.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".factory", "commands", "trellis", "finish-work.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".factory", "commands", "trellis", "continue.md"),
      ),
    ).toBe(true);
    // Skills (trellis- prefix)
    expect(
      fs.existsSync(
        path.join(tmpDir, ".factory", "skills", "trellis-check", "SKILL.md"),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);
  });

  it("#3k pi platform creates extension-backed prompts, skills, and agents", async () => {
    await init({ yes: true, pi: true });

    expect(fs.existsSync(path.join(tmpDir, ".pi", "settings.json"))).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".pi", "prompts", "trellis-start.md")),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".pi", "prompts", "trellis-finish-work.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".pi", "prompts", "trellis-continue.md")),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-check", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".pi", "agents", "trellis-implement.md")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".pi", "extensions", "trellis", "index.ts"),
      ),
    ).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".pi", "hooks"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);

    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashesFile = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as {
      __version?: number;
      hashes?: Record<string, string>;
    };
    const hashes = hashesFile.hashes ?? {};
    const trackedPaths = Object.keys(hashes).map((p) => p.replace(/\\/g, "/"));
    const piTemplates = collectPlatformTemplates("pi");
    expect(piTemplates).toBeInstanceOf(Map);
    if (!piTemplates) {
      throw new Error("Expected Pi templates to be collectable");
    }
    const expectedPiPaths = [...piTemplates.keys()];
    expect(trackedPaths).toEqual(expect.arrayContaining(expectedPiPaths));
  });

  it("#3m kimi platform creates shared skills and .kimi-code skills", async () => {
    await init({ yes: true, kimi: true });

    // Shared workflow + bundled skills → .agents/skills/
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-check", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(true);

    // Kimi-private skills: commands-as-skills + agent prompts
    expect(
      fs.existsSync(
        path.join(tmpDir, ".kimi-code", "skills", "trellis-start", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".kimi-code",
          "skills",
          "trellis-continue",
          "SKILL.md",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".kimi-code",
          "skills",
          "trellis-finish-work",
          "SKILL.md",
        ),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".kimi-code",
          "skills",
          "trellis-implement",
          "SKILL.md",
        ),
      ),
    ).toBe(false);

    // Custom sub-agent definitions → .kimi-code/agents/
    for (const name of [
      "trellis-implement",
      "trellis-check",
      "trellis-research",
    ]) {
      expect(
        fs.existsSync(path.join(tmpDir, ".kimi-code", "agents", `${name}.md`)),
      ).toBe(false);
    }

    // Kimi has no project-level hooks/settings surface.
    expect(fs.existsSync(path.join(tmpDir, ".kimi-code", "hooks"))).toBe(false);
    expect(
      fs.existsSync(path.join(tmpDir, ".kimi-code", "settings.json")),
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);

    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashesFile = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as {
      __version?: number;
      hashes?: Record<string, string>;
    };
    const hashes = hashesFile.hashes ?? {};
    const trackedPaths = Object.keys(hashes).map((p) => p.replace(/\\/g, "/"));
    const kimiTemplates = collectPlatformTemplates("kimi");
    expect(kimiTemplates).toBeInstanceOf(Map);
    if (!kimiTemplates) {
      throw new Error("Expected Kimi templates to be collectable");
    }
    const expectedKimiPaths = [...kimiTemplates.keys()];
    expect(trackedPaths).toEqual(expect.arrayContaining(expectedKimiPaths));
  });

  it("#3m-dsh dsh platform creates shared skills and .dsh skills", async () => {
    await init({ yes: true, dsh: true });

    // Shared workflow + bundled skills → .agents/skills/
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-check", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(true);

    // dsh-private skills: commands-as-skills + collision-free role prompts
    expect(
      fs.existsSync(
        path.join(tmpDir, ".dsh", "skills", "trellis-start", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".dsh", "skills", "trellis-finish-work", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".dsh",
          "skills",
          "trellis-agent-implement",
          "SKILL.md",
        ),
      ),
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".dsh", "DSH.md"))).toBe(true);

    // dsh has no project-level hooks/settings surface.
    expect(fs.existsSync(path.join(tmpDir, ".dsh", "hooks"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".dsh", "settings.json"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(false);

    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashesFile = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as {
      __version?: number;
      hashes?: Record<string, string>;
    };
    const hashes = hashesFile.hashes ?? {};
    const trackedPaths = Object.keys(hashes).map((p) => p.replace(/\\/g, "/"));
    const dshTemplates = collectPlatformTemplates("dsh");
    expect(dshTemplates).toBeInstanceOf(Map);
    if (!dshTemplates) {
      throw new Error("Expected dsh templates to be collectable");
    }
    const expectedDshPaths = [...dshTemplates.keys()];
    expect(trackedPaths).toEqual(expect.arrayContaining(expectedDshPaths));
  });

  it("#3l trae platform writes hooks, commands, agents, and tracked templates", async () => {
    await init({ yes: true, trae: true });

    // Trae is agentCapable && hasHooks, so trellis-start is filtered like other
    // SessionStart-backed platforms. The generated agents are still pull-based
    // for sub-agent task context because Trae hooks cannot mutate sub-agent prompts.
    expect(fs.existsSync(path.join(tmpDir, ".trae", "hooks.json"))).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".trae", "hooks", "session-start.py")),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".trae", "hooks", "inject-workflow-state.py"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".trae", "commands", "trellis-finish-work.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(path.join(tmpDir, ".trae", "commands", "trellis-start.md")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".trae", "agents", "trellis-implement.md"),
      ),
    ).toBe(false);

    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashesFile = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as {
      hashes?: Record<string, string>;
    };
    const trackedPaths = Object.keys(hashesFile.hashes ?? {}).map((p) =>
      p.replace(/\\/g, "/"),
    );
    const traeTemplates = collectPlatformTemplates("trae");
    expect(traeTemplates).toBeInstanceOf(Map);
    if (!traeTemplates) {
      throw new Error("Expected Trae templates to be collectable");
    }
    expect(trackedPaths).toEqual(
      expect.arrayContaining([...traeTemplates.keys()]),
    );
  });

  it("#3m zcode platform filters start command and writes hooks (hasHooks=true)", async () => {
    await init({ yes: true, zcode: true });

    // ZCode owns its private .zcode surface. Commands remain commands, while
    // .zcode/skills contains workflow/bundled skills only. Since ZCode is
    // agentCapable && hasHooks, the start command is filtered out (SessionStart
    // hook injects equivalent context) and hook assets are written.
    expect(fs.existsSync(path.join(tmpDir, ".agents", "skills"))).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".agents", "skills", "trellis-start", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".zcode", "commands", "trellis", "start.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".zcode", "skills", "trellis-start", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".zcode", "skills", "trellis-continue", "SKILL.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(
          tmpDir,
          ".zcode",
          "skills",
          "trellis-finish-work",
          "SKILL.md",
        ),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".zcode", "skills", "trellis-check", "SKILL.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".zcode", "agents", "trellis-implement.md"),
      ),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(tmpDir, ".zcode", "agents", "trellis-check.md")),
    ).toBe(false);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".zcode", "agents", "trellis-research.md"),
      ),
    ).toBe(false);
  });

  it("[issue-zcode-plugin-hint] zcode init prints a concise bilingual plugin hint", async () => {
    const originalVitest = process.env.VITEST;
    const originalQuiet = process.env.TRELLIS_QUIET;
    const originalWrite = process.stderr.write.bind(process.stderr);
    const stderr: string[] = [];
    process.stderr.write = ((chunk: string) => {
      stderr.push(String(chunk));
      return true;
    }) as typeof process.stderr.write;
    delete process.env.VITEST;
    delete process.env.TRELLIS_QUIET;

    try {
      await init({ yes: true, zcode: true });
    } finally {
      process.stderr.write = originalWrite;
      if (originalVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = originalVitest;
      if (originalQuiet === undefined) delete process.env.TRELLIS_QUIET;
      else process.env.TRELLIS_QUIET = originalQuiet;
    }

    expect(stderr.join("")).toBe(
      "ℹ️  ZCode: if project Hooks are disabled, install trellis-bridge, then start a new session.\n" +
        "   ZCode：若项目 Hooks 被禁用，请安装 trellis-bridge，然后新建会话。\n" +
        "   请手动在 ZCode 插件市场中添加 https://github.com/CNHLAIA/ZCode-Trellis-Plugin.git，并手动安装 ZCode 补丁插件 trellis-bridge\n",
    );
  });

  it("#3n opencode platform emits start slash command", async () => {
    await init({ yes: true, opencode: true });

    // OpenCode is agentCapable && !hasHooks per registry (plugins/session-start.js
    // provides equivalent injection, but the user-invocable /trellis:start is
    // still emitted as fallback for plugin failures / manual reload).
    expect(
      fs.existsSync(
        path.join(tmpDir, ".opencode", "commands", "trellis", "start.md"),
      ),
    ).toBe(true);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".opencode", "commands", "trellis", "finish-work.md"),
      ),
    ).toBe(true);
  });

  it("#3o reasonix platform emits trellis-start skill without runAs:subagent", async () => {
    await init({ yes: true, reasonix: true });

    // Reasonix is agentCapable && !hasHooks → trellis-start ships as a plain
    // user-invocable skill. It must NOT carry the `runAs: subagent` frontmatter
    // — that field is reserved for trellis-implement / trellis-check which run
    // as isolated subagent loops.
    const startSkill = path.join(
      tmpDir,
      ".reasonix",
      "skills",
      "trellis-start",
      "SKILL.md",
    );
    expect(fs.existsSync(startSkill)).toBe(true);
    expect(fs.readFileSync(startSkill, "utf-8")).not.toContain(
      "runAs: subagent",
    );
  });

  it("#4 force mode overwrites previously modified files", async () => {
    await init({ yes: true, force: true });

    const workflowMd = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const original = fs.readFileSync(workflowMd, "utf-8");
    fs.writeFileSync(workflowMd, "user modified content");

    await init({ yes: true, force: true });

    expect(fs.readFileSync(workflowMd, "utf-8")).toBe(original);
  });

  it("#5 skip mode preserves previously modified files", async () => {
    await init({ yes: true, force: true });

    const workflowMd = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    fs.writeFileSync(workflowMd, "user modified content");

    await init({ yes: true, skipExisting: true });

    expect(fs.readFileSync(workflowMd, "utf-8")).toBe("user modified content");
  });

  it("#6 re-init with force produces identical file set", async () => {
    await init({ yes: true, force: true });

    const collectFiles = (dir: string): string[] => {
      const files: string[] = [];
      const walk = (d: string) => {
        for (const entry of fs.readdirSync(d, { withFileTypes: true })) {
          const full = path.join(d, entry.name);
          if (entry.isDirectory()) walk(full);
          else files.push(path.relative(tmpDir, full));
        }
      };
      walk(dir);
      return files.sort();
    };

    const first = collectFiles(tmpDir);
    await init({ yes: true, force: true });
    const second = collectFiles(tmpDir);

    expect(second).toEqual(first);
  });

  it("#7 passes developer name to init_developer script", async () => {
    await init({ yes: true, user: "testdev" });

    const expectedPythonCmd =
      process.platform === "win32" ? "python" : "python3";
    expect(execFileSync).toHaveBeenCalledWith(
      expectedPythonCmd,
      [path.join(tmpDir, ".trellis/scripts/init_developer.py"), "testdev"],
      { cwd: tmpDir, stdio: "pipe" },
    );
  });

  it("#7b throws when the selected Python command is below 3.9", async () => {
    // v0.5.7: init now tries a fallback chain (#236). Mock every candidate to
    // return the same too-old version so all candidates fail uniformly.
    vi.mocked(execSync).mockImplementation(
      (() => "Python 3.8.18") as typeof execSync,
    );

    await expect(init({ yes: true, claude: true })).rejects.toThrow(
      /No supported Python command found.*Python 3\.8\.18 \(< 3\.9\)/s,
    );
    expect(fs.existsSync(path.join(tmpDir, DIR_NAMES.WORKFLOW))).toBe(false);
  });

  it("#7c throws when the selected Python command is missing", async () => {
    // v0.5.7: init now tries a fallback chain (#236). Mock every candidate to
    // throw "not found" so all candidates fail.
    vi.mocked(execSync).mockImplementation((() => {
      throw new Error("not found");
    }) as typeof execSync);

    await expect(init({ yes: true, claude: true })).rejects.toThrow(
      /No supported Python command found.*not found/s,
    );
    expect(fs.existsSync(path.join(tmpDir, DIR_NAMES.WORKFLOW))).toBe(false);
  });

  it("#7d renders the platform Python command into generated config and logs the adaptation", async () => {
    const expectedPythonCmd =
      process.platform === "win32" ? "python" : "python3";

    await init({ yes: true, claude: true });

    const settings = fs.readFileSync(
      path.join(tmpDir, ".claude", "settings.json"),
      "utf-8",
    );
    expect(settings).toContain(
      `"${expectedPythonCmd} .claude/hooks/session-start.py"`,
    );
    expect(console.log).toHaveBeenCalledWith(
      expect.stringContaining(
        `Trellis rendered Python commands as "${expectedPythonCmd}" in generated hooks, settings, and help text`,
      ),
    );
  });

  it("#8 writes correct version file", async () => {
    await init({ yes: true });

    const content = fs.readFileSync(
      path.join(tmpDir, DIR_NAMES.WORKFLOW, ".version"),
      "utf-8",
    );
    expect(content).toBe(VERSION);
  });

  it("does not stamp successful initialization before root-file publication", async () => {
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === path.join(tmpDir, "AGENTS.md"))
        throw new Error("root publish failed");
      return rename(from, to);
    });
    await expect(init({ yes: true, claude: true })).rejects.toThrow(
      "root publish failed",
    );
    expect(fs.existsSync(path.join(tmpDir, ".trellis/.version"))).toBe(false);
  });

  it("completes a missing version stamp and repairs an explicitly selected Codex config", async () => {
    const options = { yes: true, codex: true, user: "tester" };
    const version = path.join(tmpDir, ".trellis/.version");
    const config = path.join(tmpDir, ".codex/config.toml");
    await init(options);
    fs.unlinkSync(version);
    await init(options);
    expect(fs.readFileSync(version, "utf8")).toBe(VERSION);
    fs.unlinkSync(config);
    await init(options);
    expect(fs.existsSync(config)).toBe(true);
  });

  it("does not publish a half bootstrap or successful version when the PRD write fails", async () => {
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation((file, data, options) => {
      if (
        String(file).includes("00-bootstrap-guidelines") &&
        String(file).endsWith("prd.md")
      ) {
        throw new Error("PRD write failed");
      }
      return write(file, data, options);
    });
    await expect(
      init({ yes: true, claude: true, user: "tester" }),
    ).rejects.toThrow(/Bootstrap task creation failed/);
    expect(
      fs.existsSync(
        path.join(tmpDir, ".trellis/tasks/planning/00-bootstrap-guidelines"),
      ),
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".trellis/.version"))).toBe(false);
  });

  it("refuses an incomplete existing bootstrap instead of reporting successful reinit", async () => {
    await init({ yes: true, claude: true, user: "tester" });
    const prd = path.join(
      tmpDir,
      ".trellis/tasks/planning/00-bootstrap-guidelines/prd.md",
    );
    fs.unlinkSync(prd);
    await expect(
      init({ yes: true, claude: true, user: "tester" }),
    ).rejects.toThrow(/Incomplete or invalid task skeleton/);
    expect(fs.existsSync(prd)).toBe(false);
  });

  it("preserves untouched baselines and user files during a full skip-existing reinit", async () => {
    await init({ yes: true, claude: true, codex: true });
    const previous = loadHashes(tmpDir);
    fs.appendFileSync(
      path.join(tmpDir, ".trellis/workflow.md"),
      "\ncustom instructions\n",
    );
    fs.writeFileSync(path.join(tmpDir, ".trellis/local.md"), "local notes");
    await init({ yes: true, claude: true, skipExisting: true });
    const hashes = loadHashes(tmpDir);
    expect(hashes[".trellis/workflow.md"]).toBe(
      previous[".trellis/workflow.md"],
    );
    expect(hashes).not.toHaveProperty(".trellis/local.md");
    for (const [file, hash] of Object.entries(previous)) {
      if (file.startsWith(".codex/")) expect(hashes[file]).toBe(hash);
    }
  });

  it("#9 initializes template hash tracking file", async () => {
    await init({ yes: true });

    const hashPath = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    expect(fs.existsSync(hashPath)).toBe(true);
    const hashesFile = JSON.parse(fs.readFileSync(hashPath, "utf-8")) as {
      hashes?: Record<string, string>;
    };
    const hashes = hashesFile.hashes ?? {};
    const agentsContent = fs.readFileSync(
      path.join(tmpDir, FILE_NAMES.AGENTS),
      "utf-8",
    );
    expect(hashes[FILE_NAMES.AGENTS]).toBe(computeHash(agentsContent));
    expect(Object.keys(hashes).length).toBeGreaterThan(0);
  });

  it.each([
    {},
    { "go.mod": "module example.com/app\n" },
    { "vite.config.ts": "export default {}\n" },
  ])("creates neutral specs regardless of detected type: %j", async (files) => {
    for (const [name, data] of Object.entries(files))
      fs.writeFileSync(path.join(tmpDir, name), data);
    await init({ yes: true });
    const specDir = path.join(tmpDir, PATHS.SPEC);
    expect(fs.existsSync(path.join(specDir, "index.md"))).toBe(true);
    expect(fs.existsSync(path.join(specDir, "guides", "index.md"))).toBe(true);
    expect(fs.existsSync(path.join(specDir, "backend"))).toBe(false);
    expect(fs.existsSync(path.join(specDir, "frontend"))).toBe(false);
  });

  // ===========================================================================
  // Monorepo integration tests
  // ===========================================================================

  /** Helper: set up a pnpm workspace with two packages */
  function setupPnpmWorkspace(
    dir: string,
    packages: { rel: string; name: string; files?: Record<string, string> }[],
  ): void {
    fs.writeFileSync(
      path.join(dir, "pnpm-workspace.yaml"),
      "packages:\n  - 'packages/*'\n",
    );
    for (const pkg of packages) {
      const pkgDir = path.join(dir, pkg.rel);
      fs.mkdirSync(pkgDir, { recursive: true });
      fs.writeFileSync(
        path.join(pkgDir, "package.json"),
        JSON.stringify({ name: pkg.name }),
      );
      if (pkg.files) {
        for (const [name, content] of Object.entries(pkg.files)) {
          fs.writeFileSync(path.join(pkgDir, name), content);
        }
      }
    }
  }

  it("#13 monorepo: creates per-package spec directories", async () => {
    // @app/web: vite.config.ts → frontend (package.json also present → still frontend)
    // @app/api: package.json + go.mod → fullstack (both indicators present)
    setupPnpmWorkspace(tmpDir, [
      {
        rel: "packages/web",
        name: "@app/web",
        files: { "vite.config.ts": "" },
      },
      { rel: "packages/api", name: "@app/api", files: { "go.mod": "" } },
    ]);

    await init({ yes: true });

    const specDir = path.join(tmpDir, PATHS.SPEC);
    // Per-package spec dirs created with sanitized names (scope stripped)
    expect(fs.existsSync(path.join(specDir, "web"))).toBe(true);
    expect(fs.existsSync(path.join(specDir, "api"))).toBe(true);

    for (const pkg of ["web", "api"]) {
      expect(fs.existsSync(path.join(specDir, pkg, "index.md"))).toBe(true);
      expect(fs.existsSync(path.join(specDir, pkg, "backend"))).toBe(false);
      expect(fs.existsSync(path.join(specDir, pkg, "frontend"))).toBe(false);
    }
    const rootIndex = fs.readFileSync(path.join(specDir, "index.md"), "utf-8");
    expect(rootIndex).toContain("./web/index.md");
    expect(rootIndex).toContain("./api/index.md");

    // Guides still created (shared)
    expect(fs.existsSync(path.join(specDir, "guides", "index.md"))).toBe(true);

    // Global backend/frontend should NOT exist (monorepo mode)
    expect(fs.existsSync(path.join(specDir, "backend"))).toBe(false);
    expect(fs.existsSync(path.join(specDir, "frontend"))).toBe(false);
  });

  it.each([
    ["@org/guides", "@org/cli"],
    ["@first/cli", "@second/cli"],
  ])(
    "rejects colliding spec paths for %s and %s before creating specs",
    async (first, second) => {
      setupPnpmWorkspace(tmpDir, [
        { rel: "packages/first", name: first },
        { rel: "packages/second", name: second },
      ]);
      await expect(init({ yes: true })).rejects.toThrow(
        "Spec location conflict",
      );
      expect(fs.existsSync(path.join(tmpDir, PATHS.SPEC))).toBe(false);
    },
  );

  it("#14 monorepo: writes packages section to config.yaml", async () => {
    setupPnpmWorkspace(tmpDir, [
      { rel: "packages/cli", name: "@trellis/cli" },
      { rel: "packages/docs", name: "@trellis/docs" },
    ]);

    await init({ yes: true });

    const configPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml");
    expect(fs.existsSync(configPath)).toBe(true);

    const configContent = fs.readFileSync(configPath, "utf-8");
    expect(configContent).toContain("packages:");
    expect(configContent).toContain("cli:");
    expect(configContent).toContain("path: packages/cli");
    expect(configContent).toContain("docs:");
    expect(configContent).toContain("path: packages/docs");
    expect(configContent).toContain("default_package:");
    expect(configContent).toContain("default_package: cli");
  });

  it("#15 monorepo: bootstrap task references per-package spec paths", async () => {
    setupPnpmWorkspace(tmpDir, [
      { rel: "packages/core", name: "core" },
      { rel: "packages/ui", name: "ui" },
    ]);

    await init({ yes: true, user: "dev" });

    const taskDir = path.join(
      tmpDir,
      PATHS.TASKS,
      "planning",
      "00-bootstrap-guidelines",
    );
    expect(fs.existsSync(taskDir)).toBe(true);

    const taskJson = JSON.parse(
      fs.readFileSync(path.join(taskDir, "task.json"), "utf-8"),
    );

    // task.json.subtasks is canonical string[] (child task dir names);
    // per-package checklist items now live in prd.md as markdown checkboxes.
    expect(Array.isArray(taskJson.subtasks)).toBe(true);
    expect(taskJson.subtasks).toEqual([]);

    // Canonical shape: legacy current_phase / next_action must NOT appear
    expect(taskJson.current_phase).toBeUndefined();
    expect(taskJson.next_action).toBeUndefined();

    // relatedFiles point to spec/<name>/
    expect(taskJson.relatedFiles).toContain(".trellis/spec/core/");
    expect(taskJson.relatedFiles).toContain(".trellis/spec/ui/");

    // prd.md mentions packages + renders per-package checklist items
    const prd = fs.readFileSync(path.join(taskDir, "prd.md"), "utf-8");
    const expectedPythonCmd =
      process.platform === "win32" ? "python" : "python3";
    expect(prd).toContain("core");
    expect(prd).toContain("ui");
    expect(prd).toContain("spec/");
    expect(prd).toContain("- [ ] Fill guidelines for core");
    expect(prd).toContain("- [ ] Fill guidelines for ui");
    expect(prd).toContain(
      `${expectedPythonCmd} ./.trellis/scripts/task.py complete 00-bootstrap-guidelines`,
    );
    expect(prd).not.toContain("task.py archive");
  });

  it("#16 --no-monorepo skips detection even with workspace config", async () => {
    setupPnpmWorkspace(tmpDir, [{ rel: "packages/a", name: "a" }]);

    await init({ yes: true, monorepo: false });

    const specDir = path.join(tmpDir, PATHS.SPEC);
    expect(fs.existsSync(path.join(specDir, "index.md"))).toBe(true);
    expect(fs.existsSync(path.join(specDir, "backend"))).toBe(false);
    expect(fs.existsSync(path.join(specDir, "frontend"))).toBe(false);
    expect(fs.existsSync(path.join(specDir, "a"))).toBe(false);

    // config.yaml should NOT have packages: section
    const configContent = fs.readFileSync(
      path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml"),
      "utf-8",
    );
    expect(configContent).not.toMatch(/^packages\s*:/m);
  });

  it("#17 --monorepo without workspace config exits with error", async () => {
    // Empty directory — no workspace configs
    const logSpy = vi.mocked(console.log);

    await init({ yes: true, monorepo: true });
    expect(process.exitCode).toBe(1);

    // Should log error about missing multi-package layout
    const errorCall = logSpy.mock.calls.find(
      ([msg]) =>
        typeof msg === "string" &&
        msg.includes("no multi-package layout detected"),
    );
    expect(errorCall).toBeDefined();

    // Should also print the manual config.yaml example as guidance
    const guideCall = logSpy.mock.calls.find(
      ([msg]) => typeof msg === "string" && msg.includes("git: true"),
    );
    expect(guideCall).toBeDefined();

    // Should NOT create .trellis/ (early return)
    expect(fs.existsSync(path.join(tmpDir, DIR_NAMES.WORKFLOW))).toBe(false);
  });

  it("#20 -y --registry aborts on probe failure instead of direct download fallback", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));

    await init({
      yes: true,
      registry: "bitbucket:myorg/registry/spec",
    });

    const logOutput = vi
      .mocked(console.log)
      .mock.calls.flat()
      .filter((part): part is string => typeof part === "string")
      .join("\n");

    expect(logOutput).toContain("Error: Could not reach registry index");
    expect(process.exitCode).toBe(1);
    expect(fs.existsSync(path.join(tmpDir, DIR_NAMES.WORKFLOW))).toBe(false);
  });

  it.each(["download", "publication", "interrupted rollback", "success"])(
    "keeps the multi-package spec set consistent: %s",
    async (scenario) => {
      setupPnpmWorkspace(tmpDir, [
        { rel: "packages/web", name: "@app/web" },
        { rel: "packages/api", name: "@app/api" },
      ]);
      const spec = path.join(tmpDir, ".trellis/spec");
      for (const name of ["api", "web"]) {
        fs.mkdirSync(path.join(spec, name), { recursive: true });
        fs.writeFileSync(path.join(spec, name, "local.md"), name);
      }
      const index = JSON.stringify({
        version: 1,
        templates: [
          { id: "backend", type: "spec", name: "Backend", path: "backend" },
        ],
      });
      vi.stubGlobal(
        "fetch",
        vi.fn().mockResolvedValue({ ok: true, text: async () => index }),
      );
      registryDownload.files.set("index.md", "new template");
      const options = {
        yes: true,
        claude: true,
        monorepo: true,
        overwrite: true,
        registry: "gh:example/specs",
        template: "backend",
      };
      const pending = path.join(tmpDir, ".trellis/.runtime/template-pending");
      if (scenario === "success") {
        await init(options);
        for (const name of ["api", "web"]) {
          expect(
            fs.readFileSync(path.join(spec, name, "index.md"), "utf8"),
          ).toBe("new template");
          expect(loadHashes(tmpDir)[`.trellis/spec/${name}/index.md`]).toBe(
            computeHash("new template"),
          );
        }
        expect(fs.existsSync(pending)).toBe(false);
        return;
      }
      if (scenario === "download") {
        vi.mocked(downloadTemplate)
          .mockImplementationOnce(async (_source, opts) => {
            fs.mkdirSync(opts.dir, { recursive: true });
            fs.writeFileSync(path.join(opts.dir, "index.md"), "new template");
          })
          .mockRejectedValueOnce(new Error("second package unavailable"));
        await expect(init(options)).rejects.toThrow(
          "second package unavailable",
        );
      } else {
        const rename = fs.renameSync;
        const fault = vi
          .spyOn(fs, "renameSync")
          .mockImplementation((from, to) => {
            if (String(from) === path.join(pending, "candidate-1"))
              throw new Error("second publication failed");
            if (
              scenario === "interrupted rollback" &&
              String(from) === path.join(pending, "previous-1")
            )
              throw new Error("rollback interrupted");
            rename(from, to);
          });
        await expect(init(options)).rejects.toThrow(
          scenario === "publication"
            ? "second publication failed"
            : "rollback interrupted",
        );
        fault.mockRestore();
        if (scenario === "interrupted rollback") {
          expect(fs.existsSync(path.join(pending, "manifest.json"))).toBe(true);
          await expect(init(options)).rejects.toThrow(
            "Recovered the previous package template publication",
          );
        }
      }
      expect(fs.existsSync(pending)).toBe(false);
      for (const name of ["api", "web"]) {
        expect(fs.readdirSync(path.join(spec, name))).toEqual(["local.md"]);
        expect(fs.readFileSync(path.join(spec, name, "local.md"), "utf8")).toBe(
          name,
        );
      }
      expect(fs.existsSync(path.join(tmpDir, ".trellis/.version"))).toBe(false);
    },
  );

  it("does not write monorepo specs before the user selects tools", async () => {
    setupPnpmWorkspace(tmpDir, [
      { rel: "packages/web", name: "@app/web" },
      { rel: "packages/api", name: "@app/api" },
    ]);
    vi.mocked(inquirer.prompt).mockResolvedValueOnce({ tools: [] });
    const downloadCount = vi.mocked(downloadTemplate).mock.calls.length;
    await init({
      user: "tester",
      monorepo: true,
      registry: "gh:example/specs",
      template: "backend",
    });
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(downloadTemplate).mock.calls).toHaveLength(downloadCount);
    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(false);
  });

  it("does not claim existing user specs when appending remote files", async () => {
    const spec = path.join(tmpDir, ".trellis/spec");
    fs.mkdirSync(spec, { recursive: true });
    fs.writeFileSync(path.join(spec, "user.md"), "local rules");
    registryDownload.files.set("user.md", "remote rules");
    registryDownload.files.set("new.md", "new remote rules");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 404, ok: false }),
    );
    await init({
      yes: true,
      claude: true,
      registry: "gh:example/specs/spec",
      append: true,
    });
    expect(fs.readFileSync(path.join(spec, "user.md"), "utf-8")).toBe(
      "local rules",
    );
    const hashes = loadHashes(tmpDir);
    expect(hashes).not.toHaveProperty(".trellis/spec/user.md");
    expect(hashes[".trellis/spec/new.md"]).toBe(
      computeHash("new remote rules"),
    );
  });

  it("rejects an explicit remote download failure without creating blank defaults", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({ status: 404, ok: false }),
    );
    vi.mocked(downloadTemplate).mockRejectedValueOnce(
      new Error("download denied"),
    );
    await expect(
      init({ yes: true, claude: true, registry: "gh:example/specs/spec" }),
    ).rejects.toThrow(/Remote spec initialization failed.*download denied/);
    expect(fs.existsSync(path.join(tmpDir, ".trellis/.version"))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".trellis/spec/index.md"))).toBe(
      false,
    );
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);
  });

  it("#21 -y --registry records direct spec registry source and tracks downloaded spec files", async () => {
    registryDownload.files.set("index.md", "# remote spec\n");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 404,
        ok: false,
      }),
    );

    await init({
      yes: true,
      registry: `gitlab:local/registry/spec`,
      overwrite: true,
    });

    const config = fs.readFileSync(
      path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml"),
      "utf-8",
    );
    expect(config).toContain("registry:");
    expect(config).toContain("spec:");
    expect(config).toContain("source: gitlab:local/registry/spec");

    const hashFile = JSON.parse(
      fs.readFileSync(
        path.join(tmpDir, DIR_NAMES.WORKFLOW, ".template-hashes.json"),
        "utf-8",
      ),
    ) as { hashes?: Record<string, string> };
    expect(hashFile.hashes?.[".trellis/spec/index.md"]).toBe(
      computeHash("# remote spec\n"),
    );
  });

  it("#22 -y --registry --template records marketplace template source and tracks downloaded spec files", async () => {
    registryDownload.files.set("index.md", "# golang spec\n");
    const index = JSON.stringify({
      version: 1,
      templates: [
        {
          id: "golang-spec",
          type: "spec",
          name: "Golang",
          path: "backend",
        },
      ],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(index),
      }),
    );

    await init({
      yes: true,
      registry: "gitlab:local/registry/marketplace",
      template: "golang-spec",
      overwrite: true,
    });

    const config = fs.readFileSync(
      path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml"),
      "utf-8",
    );
    expect(config).toContain("registry:");
    expect(config).toContain("spec:");
    expect(config).toContain("source: gitlab:local/registry/marketplace");
    expect(config).toContain("template: golang-spec");

    const hashFile = JSON.parse(
      fs.readFileSync(
        path.join(tmpDir, DIR_NAMES.WORKFLOW, ".template-hashes.json"),
        "utf-8",
      ),
    ) as { hashes?: Record<string, string> };
    expect(hashFile.hashes?.[".trellis/spec/index.md"]).toBe(
      computeHash("# golang spec\n"),
    );
  });

  it("#23 existing project --registry --template still refreshes spec and records source", async () => {
    await init({ yes: true, user: "alice" });

    registryDownload.files.set("index.md", "# refreshed golang spec\n");
    const index = JSON.stringify({
      version: 1,
      templates: [
        {
          id: "golang-spec",
          type: "spec",
          name: "Golang",
          path: "backend",
        },
      ],
    });
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        text: () => Promise.resolve(index),
      }),
    );

    await init({
      yes: true,
      user: "alice",
      registry: "gitlab:local/registry/marketplace",
      template: "golang-spec",
      overwrite: true,
    });

    const config = fs.readFileSync(
      path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml"),
      "utf-8",
    );
    expect(config).toContain("source: gitlab:local/registry/marketplace");
    expect(config).toContain("template: golang-spec");
    expect(
      fs.readFileSync(path.join(tmpDir, PATHS.SPEC, "index.md"), "utf-8"),
    ).toBe("# refreshed golang spec\n");

    const hashFile = JSON.parse(
      fs.readFileSync(
        path.join(tmpDir, DIR_NAMES.WORKFLOW, ".template-hashes.json"),
        "utf-8",
      ),
    ) as { hashes?: Record<string, string> };
    expect(hashFile.hashes?.[".trellis/spec/index.md"]).toBe(
      computeHash("# refreshed golang spec\n"),
    );
  });

  it("#19 polyrepo: writes git: true for sibling .git packages", async () => {
    // Two sibling .git directories — polyrepo fallback should pick them up
    fs.mkdirSync(path.join(tmpDir, "frontend", ".git"), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, "backend", ".git"), { recursive: true });

    await init({ yes: true });

    const configPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml");
    expect(fs.existsSync(configPath)).toBe(true);

    const configContent = fs.readFileSync(configPath, "utf-8");
    // Slice off only the auto-generated section so commented-out template
    // examples (which legitimately mention `type: submodule`) do not pollute
    // the assertion.
    const generatedIdx = configContent.indexOf(
      "# Auto-detected monorepo packages",
    );
    expect(generatedIdx).toBeGreaterThanOrEqual(0);
    const generated = configContent.slice(generatedIdx);

    expect(generated).toContain("packages:");
    expect(generated).toContain("frontend:");
    expect(generated).toContain("backend:");
    expect(generated).toContain("path: frontend");
    expect(generated).toContain("path: backend");
    // Polyrepo packages should be marked git: true, NOT type: submodule
    expect(generated).toContain("git: true");
    expect(generated).not.toContain("type: submodule");
  });

  it("#18 monorepo: re-init does not duplicate packages in config.yaml", async () => {
    setupPnpmWorkspace(tmpDir, [{ rel: "packages/lib", name: "lib" }]);

    await init({ yes: true, force: true });
    await init({ yes: true, force: true });

    const configContent = fs.readFileSync(
      path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml"),
      "utf-8",
    );
    // packages: should appear exactly once
    const matches = configContent.match(/^packages\s*:/gm);
    expect(matches).toHaveLength(1);
  });

  // GitHub issue #267 — Windows users silently lose SessionStart injection
  // because Python cold start exceeds the historical 10s timeout. Defaults
  // were bumped to 30s (SessionStart) / 15s (UserPromptSubmit). This guards
  // against future drift on the most common install path.
  it("#19 init writes bumped hook timeouts (issue #267)", async () => {
    await init({ yes: true, claude: true });

    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.json"), "utf-8"),
    ) as {
      hooks: {
        SessionStart: { hooks: { timeout: number }[] }[];
        UserPromptSubmit: { hooks: { timeout: number }[] }[];
      };
    };

    for (const entry of settings.hooks.SessionStart) {
      for (const hook of entry.hooks) {
        expect(hook.timeout).toBeGreaterThanOrEqual(30);
      }
    }
    for (const entry of settings.hooks.UserPromptSubmit) {
      for (const hook of entry.hooks) {
        expect(hook.timeout).toBeGreaterThanOrEqual(15);
      }
    }
  });

  // ===========================================================================
  // Claude Code statusLine interactive opt-in (--with-statusline)
  // ===========================================================================

  /** Install an inquirer mock that answers the tools checkbox with claude and
   *  the statusLine confirm with the given answer. Records every statusLine
   *  confirm question so tests can assert it fired (or not) and its default. */
  async function installStatuslinePromptMock(
    withStatusline: boolean,
  ): Promise<{ confirms: { name?: string; default?: boolean }[] }> {
    const inquirer = (await import("inquirer")).default;
    const confirms: { name?: string; default?: boolean }[] = [];
    vi.mocked(inquirer.prompt).mockImplementation(((questions: unknown) => {
      const q = Array.isArray(questions) ? questions[0] : questions;
      const question = q as { name?: string; default?: boolean };
      if (question.name === "tools") {
        return Promise.resolve({ tools: ["claude"] });
      }
      if (question.name === "withStatusline") {
        confirms.push(question);
        return Promise.resolve({ withStatusline });
      }
      return Promise.resolve({});
    }) as never);
    return { confirms };
  }

  it("#24 interactive init: statusLine confirm Yes installs statusline artifacts", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const { confirms } = await installStatuslinePromptMock(true);

    await init({ user: "alice" });

    // Asked exactly once, defaulting to No
    expect(confirms).toHaveLength(1);
    expect(confirms[0].default).toBe(false);
    expect(
      fs.existsSync(path.join(tmpDir, ".claude", "hooks", "statusline.py")),
    ).toBe(true);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(settings).toHaveProperty("statusLine");
  });

  it("#25 interactive init: statusLine confirm No (default) installs nothing", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const { confirms } = await installStatuslinePromptMock(false);

    await init({ user: "alice" });

    expect(confirms).toHaveLength(1);
    expect(
      fs.existsSync(path.join(tmpDir, ".claude", "hooks", "statusline.py")),
    ).toBe(false);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(settings).not.toHaveProperty("statusLine");
  });

  it("#26 -y mode never shows the statusLine confirm", async () => {
    const { confirms } = await installStatuslinePromptMock(true);

    await init({ yes: true, claude: true });

    expect(confirms).toHaveLength(0);
    expect(
      fs.existsSync(path.join(tmpDir, ".claude", "hooks", "statusline.py")),
    ).toBe(false);
  });

  it("#27 --with-statusline skips the confirm and installs", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    // Would answer No if (wrongly) asked — flag must win without prompting
    const { confirms } = await installStatuslinePromptMock(false);

    await init({ user: "alice", claude: true, withStatusline: true });

    expect(confirms).toHaveLength(0);
    expect(
      fs.existsSync(path.join(tmpDir, ".claude", "hooks", "statusline.py")),
    ).toBe(true);
  });

  it("#28 reinit add-platform: statusLine confirm fires for newly added claude", async () => {
    // user is required so the bootstrap task is created — otherwise the second
    // init routes through the aborted-init recovery instead of handleReinit
    await init({ yes: true, cursor: true, user: "alice" });
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(false);

    const { confirms } = await installStatuslinePromptMock(true);
    await init({ claude: true });

    expect(confirms).toHaveLength(1);
    expect(confirms[0].default).toBe(false);
    expect(
      fs.existsSync(path.join(tmpDir, ".claude", "hooks", "statusline.py")),
    ).toBe(true);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(settings).toHaveProperty("statusLine");
  });

  it("#28a issue #500: reinit configures Claude when native .claude settings already exist", async () => {
    const nativeSettingsPath = path.join(tmpDir, ".claude", "settings.json");
    fs.mkdirSync(path.dirname(nativeSettingsPath), { recursive: true });
    fs.writeFileSync(nativeSettingsPath, '{"permissions":{"allow":[]}}\n');

    await init({ yes: true, codex: true, user: "alice" });
    expect(
      fs.existsSync(
        path.join(tmpDir, ".claude", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(false);

    await init({ yes: true, claude: true });

    expect(
      fs.existsSync(
        path.join(tmpDir, ".claude", "skills", "trellis-meta", "SKILL.md"),
      ),
    ).toBe(true);
    expect(fs.readFileSync(nativeSettingsPath, "utf-8")).toBe(
      '{"permissions":{"allow":[]}}\n',
    );
  });

  it("#29 reinit add-platform: no confirm when claude is already configured", async () => {
    await init({ yes: true, claude: true, user: "alice" });

    const { confirms } = await installStatuslinePromptMock(true);
    // Re-running with --claude skips the already-configured platform — the
    // confirm must be pre-filtered out, not asked and then silently ignored
    await init({ claude: true });

    expect(confirms).toHaveLength(0);
    expect(
      fs.existsSync(path.join(tmpDir, ".claude", "hooks", "statusline.py")),
    ).toBe(false);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(settings).not.toHaveProperty("statusLine");
  });
});
