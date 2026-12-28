/**
 * Integration tests for the update() command.
 *
 * Tests the full update flow in real temp directories with minimal mocking.
 * Only external dependencies are mocked: figlet, inquirer, child_process, fetch.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import inquirer from "inquirer";

// === External dependency mocks (hoisted by vitest) ===

vi.mock("figlet", () => ({
  default: { textSync: vi.fn(() => "TRELLIS") },
}));

vi.mock("inquirer", () => ({
  default: { prompt: vi.fn().mockResolvedValue({ proceed: true }) },
}));

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn((_command: string, args: readonly string[]) =>
    args.includes("--version") ? "Python 3.11.12" : "",
  ),
  execSync: vi.fn().mockImplementation((cmd: string) => {
    const py = process.platform === "win32" ? "python" : "python3";
    return cmd === `${py} --version` ? "Python 3.11.12" : "";
  }),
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
import {
  update,
  classifyMigrations,
  executeMigrations,
} from "../../src/commands/update.js";
import { VERSION } from "../../src/constants/version.js";
import { DIR_NAMES, FILE_NAMES, PATHS } from "../../src/constants/paths.js";
import { computeHash } from "../../src/utils/template-hash.js";
import { fingerprintPath } from "../../src/utils/ablation-store.js";
import {
  createAssetBackup,
  loadAssetBackup,
  planAssetRestore,
} from "../../src/utils/asset-backup.js";
import { workflowMdTemplate } from "../../src/templates/trellis/index.js";
import {
  COPILOT_INSTRUCTIONS_BLOCK_END,
  COPILOT_INSTRUCTIONS_BLOCK_START,
  COPILOT_INSTRUCTIONS_PATH,
  getCopilotInstructions,
} from "../../src/templates/copilot/index.js";
import {
  replacePythonCommandLiterals,
  resetResolvedPythonCommand,
  resolveSkills,
  resolveSkillsNeutral,
  resolveAllAsSkillsNeutral,
  resolveBundledSkills,
  collectSkillTemplates,
} from "../../src/configurators/shared.js";
import { AI_TOOLS } from "../../src/types/ai-tools.js";

// A managed template file that update always handles (Python script)
const MANAGED_FILE = `${PATHS.SCRIPTS}/get_context.py`;

/** Remove a key from a hash object (avoids eslint no-dynamic-delete) */
function removeHashEntry(
  obj: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  return Object.fromEntries(Object.entries(obj).filter(([k]) => k !== key));
}

/**
 * Read the v2 hashes file and return the inner `hashes` map.
 * Tests manipulate this map then write it back via `writeHashesV2`.
 */
function readHashesV2(hashFile: string): Record<string, string> {
  const raw = JSON.parse(fs.readFileSync(hashFile, "utf-8")) as {
    __version?: number;
    hashes?: Record<string, string>;
  };
  return raw.hashes ?? {};
}

/** Write a v2-shaped hashes file. */
function writeHashesV2(hashFile: string, hashes: Record<string, string>): void {
  fs.writeFileSync(hashFile, JSON.stringify({ __version: 2, hashes }, null, 2));
}

// Captured from the verified 2026-11-08 native asset snapshot, before W1.
const historicalAgents = fs.readFileSync(
  path.resolve(__dirname, "../fixtures/agents-before-governance.md"),
  "utf-8",
);

describe("update() integration", () => {
  let tmpDir: string;

  /** Initialize a fresh project in tmpDir */
  async function setupProject(): Promise<void> {
    await init({ yes: true, force: true });
  }

  function projectFile(relativePath: string): string {
    return path.join(tmpDir, relativePath);
  }

  const pendingPath = ".trellis/.runtime/update-pending";
  function expectNoSnapshots() {
    expect(
      fs
        .readdirSync(projectFile(".trellis"))
        .filter((name) => name.startsWith(".backup-")),
    ).toEqual([]);
  }
  function pendingUpdate() {
    expectNoSnapshots();
    const record = JSON.parse(
      readProjectFile(`${pendingPath}/manifest.json`),
    ) as ReturnType<typeof loadAssetBackup>;
    expect(fs.readdirSync(projectFile(pendingPath)).sort()).toEqual(
      record.migration
        ? ["manifest.json"]
        : ["manifest.json", "update-plan.json"],
    );
    return record;
  }
  function expectSettledWithoutBackup() {
    expect(fs.existsSync(projectFile(pendingPath))).toBe(false);
    expectNoSnapshots();
  }

  function hashFilePath(): string {
    return projectFile(`${DIR_NAMES.WORKFLOW}/.template-hashes.json`);
  }

  function versionFilePath(): string {
    return projectFile(`${DIR_NAMES.WORKFLOW}/.version`);
  }

  function readProjectFile(relativePath: string): string {
    return fs.readFileSync(projectFile(relativePath), "utf-8");
  }

  function writeProjectFile(relativePath: string, content: string): void {
    const fullPath = projectFile(relativePath);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content, "utf-8");
  }

  /**
   * Stage a project as if an older Trellis version installed pristine template
   * files, then the current CLI is about to update it. The hash file records
   * the older pristine content so update() must treat those files as
   * auto-update candidates.
   */
  function stageVersionedUpgradeProject(options: {
    fromVersion: string;
    pristineTemplates?: Record<string, string>;
    userModifiedTemplates?: Record<string, string>;
  }): void {
    fs.writeFileSync(versionFilePath(), options.fromVersion);

    const hashes = readHashesV2(hashFilePath());
    for (const [relativePath, content] of Object.entries(
      options.pristineTemplates ?? {},
    )) {
      writeProjectFile(relativePath, content);
      hashes[relativePath] = computeHash(content);
    }
    writeHashesV2(hashFilePath(), hashes);

    for (const [relativePath, content] of Object.entries(
      options.userModifiedTemplates ?? {},
    )) {
      writeProjectFile(relativePath, content);
    }
  }

  it("appends private runtime ignores without replacing custom rules or hashing them", async () => {
    await setupProject();
    const custom =
      "# project rules\nprivate-cache/\n!session-handoffs/keep.json\n";
    writeProjectFile(".trellis/.gitignore", custom);
    const config = readProjectFile(".trellis/config.yaml");
    await update({ skipAll: true });
    const merged = readProjectFile(".trellis/.gitignore");
    expect(merged.startsWith(custom)).toBe(true);
    expect(merged).toContain("\nsession-handoffs/\n");
    expect(merged).toContain("\ntasks/**/provider-stderr.log\n");
    expect(readHashesV2(hashFilePath())[".trellis/.gitignore"]).toBeUndefined();
    expect(
      fs.existsSync(projectFile(".trellis/scripts/common/task_runtime.py")),
    ).toBe(true);
    await update({ skipAll: true });
    expect(readProjectFile(".trellis/.gitignore")).toBe(merged);
    expect(readProjectFile(".trellis/config.yaml")).toBe(config);
  });

  it("replaces known beta.8 brainstorm assets with intake while preserving customized and unrelated skills", async () => {
    await init({
      yes: true,
      force: true,
      claude: true,
      codex: true,
      cursor: true,
    });
    const original = fs.readFileSync(
      new URL("../fixtures/brainstorm-beta8.md", import.meta.url),
      "utf-8",
    );
    const legacy = ".agents/skills/trellis-brainstorm/SKILL.md";
    const customized = ".claude/skills/trellis-brainstorm/SKILL.md";
    const unknown = ".cursor/skills/private-exploration/SKILL.md";
    writeProjectFile(legacy, original);
    writeProjectFile(customized, `${original}\nuser instructions\n`);
    writeProjectFile(unknown, "project-owned exploration");
    writeProjectFile(".trellis/tasks/old/task.json", "protected task");
    writeProjectFile(".trellis/session-handoffs/old.json", "protected history");
    await update({ yes: true });
    expect(fs.existsSync(projectFile(legacy))).toBe(false);
    expect(readProjectFile(customized)).toContain("user instructions");
    expect(readProjectFile(unknown)).toBe("project-owned exploration");
    for (const directory of [".agents", ".claude", ".cursor"]) {
      expect(
        readProjectFile(`${directory}/skills/trellis-request-intake/SKILL.md`),
      ).toContain("earliest affected phase");
    }
    expect(readProjectFile(".trellis/tasks/old/task.json")).toBe(
      "protected task",
    );
    expect(readProjectFile(".trellis/session-handoffs/old.json")).toBe(
      "protected history",
    );
  });

  beforeEach(() => {
    process.exitCode = 0;
    vi.mocked(inquirer.prompt).mockReset().mockResolvedValue({ proceed: true });
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-update-int-"));
    vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    registryDownload.files.clear();
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    const noop = () => {};
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
    // Mock fetch for npm registry
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        ok: true,
        json: () => Promise.resolve({ version: VERSION }),
      }),
    );
  });

  afterEach(() => {
    process.exitCode = 0;
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("uses the persisted interpreter on independent update without rewriting mixed user text", async () => {
    await init({ yes: true, codex: true, claude: true, copilot: true });
    const config =
      readProjectFile(".trellis/config.yaml")
        .replace(
          /^python_command:.*$/m,
          "python_command: python3.12 # selected",
        )
        .replaceAll("\n", "\r\n") + "# user python3\r\nunknown: keep\r\n";
    writeProjectFile(".trellis/config.yaml", config);
    fs.appendFileSync(projectFile("AGENTS.md"), "\r\nUser python3 notes.\r\n");
    fs.appendFileSync(
      projectFile(COPILOT_INSTRUCTIONS_PATH),
      "\r\nUser python3 Copilot notes.\r\n",
    );
    const settings = JSON.parse(readProjectFile(".claude/settings.json"));
    settings.statusLine = {
      type: "command",
      command: "python3 /user/statusline.py",
    };
    writeProjectFile(".claude/settings.json", JSON.stringify(settings));
    resetResolvedPythonCommand();
    await update({ yes: true, force: true });
    const hooks = JSON.parse(readProjectFile(".codex/hooks.json"));
    expect(hooks.hooks.UserPromptSubmit[0].hooks[0].command).toMatch(
      /^python3\.12 /,
    );
    expect(readProjectFile(".trellis/config.yaml")).toBe(config);
    expect(readProjectFile("AGENTS.md")).toContain(
      "\r\nUser python3 notes.\r\n",
    );
    expect(readProjectFile(COPILOT_INSTRUCTIONS_PATH)).toContain(
      "\r\nUser python3 Copilot notes.\r\n",
    );
    expect(
      JSON.parse(readProjectFile(".claude/settings.json")).statusLine,
    ).toEqual(settings.statusLine);
  });

  it("keeps an update environment override out of persisted project settings", async () => {
    await init({ yes: true, codex: true });
    const config = readProjectFile(".trellis/config.yaml");
    try {
      vi.stubEnv("TRELLIS_PYTHON_CMD", "python");
      resetResolvedPythonCommand();
      await update({ yes: true, force: true });
      expect(readProjectFile(".trellis/config.yaml")).toBe(config);
      const hooks = JSON.parse(readProjectFile(".codex/hooks.json"));
      expect(hooks.hooks.UserPromptSubmit[0].hooks[0].command).toMatch(
        /^python /,
      );
    } finally {
      vi.unstubAllEnvs();
      resetResolvedPythonCommand();
    }
  });

  it("retires owned native assets through update and remains idempotent", async () => {
    await init({ yes: true, force: true, codex: true });
    const role = ".codex/agents/trellis-implement.toml";
    const hooks = ".codex/hooks.json";
    stageVersionedUpgradeProject({
      fromVersion: "0.7.2-beta.11",
      pristineTemplates: {
        [role]: "owned native role",
        [hooks]: JSON.stringify({
          hooks: {
            SubagentStart: [
              {
                matcher:
                  "^(?:trellis-implement|trellis-check|trellis-research)$",
                hooks: [
                  {
                    command:
                      "python -X utf8 .codex/hooks/inject-subagent-context.py",
                  },
                ],
              },
            ],
          },
          user: true,
        }),
        ".trellis/config.yaml":
          "codex:\n  dispatch_mode: auto\nsession_auto_commit: false\n",
      },
    });
    writeProjectFile(".codex/agents/user.toml", "private user role");
    await update({ yes: true });
    expect(fs.existsSync(projectFile(role))).toBe(false);
    expect(readProjectFile(hooks)).not.toContain("inject-subagent-context");
    expect(JSON.parse(readProjectFile(hooks)).user).toBe(true);
    expect(readProjectFile(".trellis/config.yaml")).toContain(
      "session_auto_commit: false",
    );
    expect(readProjectFile(".trellis/config.yaml")).not.toContain(
      "dispatch_mode",
    );
    expect(readProjectFile(".codex/agents/user.toml")).toBe(
      "private user role",
    );
    await update({ yes: true });
    expect(fs.existsSync(projectFile(role))).toBe(false);
    expect(JSON.parse(readProjectFile(hooks)).user).toBe(true);
    expect(readProjectFile(".trellis/config.yaml")).toContain(
      "session_auto_commit: false",
    );
  });
  it("retains all bytes of an unmarked mixed Codex config under forced update and init", async () => {
    await init({ yes: true, force: true, codex: true });
    const config = ".codex/config.toml";
    stageVersionedUpgradeProject({
      fromVersion: "0.7.2-beta.12",
      pristineTemplates: {
        [config]:
          '[agents]\nmax_depth = 1\nenabled = false\n\n[mcp_servers.private]\ncommand = "private-mcp"\n',
      },
    });
    const original = readProjectFile(config);
    await update({ yes: true, createNew: true });
    expect(fs.existsSync(projectFile(`${config}.new`))).toBe(false);
    await update({ yes: true, force: true });
    await init({ yes: true, force: true, codex: true });
    expect(readProjectFile(config)).toBe(original);
    expect(readHashesV2(hashFilePath())[config]).toBeUndefined();
  });
  it("updates the attributed Codex prefix without taking ownership of appended settings", async () => {
    await init({ yes: true, force: true, codex: true });
    const config = ".codex/config.toml";
    const original = readProjectFile(config);
    const older = original.replace("enabled = false", "enabled = true");
    const suffix =
      '\r\nuser_agents_option = 7\r\n[mcp_servers.external]\r\ncommand = "fixture"\r\n';
    fs.writeFileSync(projectFile(config), older + suffix);
    writeHashesV2(hashFilePath(), {
      ...readHashesV2(hashFilePath()),
      [config]: computeHash(older),
    });
    await update({ yes: true, force: true });
    expect(readProjectFile(config)).toBe(original + suffix);
    expect(readHashesV2(hashFilePath())[config]).toBe(computeHash(original));
  });
  it("does not treat a mixed-content receipt as full-file ownership", async () => {
    await init({ yes: true, force: true, codex: true });
    const content = {
      ".codex/config.toml":
        '[agents]\nenabled = false\n\n[mcp_servers.private]\ncommand = "private-mcp"\n',
      ".trellis/config.yaml":
        "session_auto_commit: false\npackages:\n  private:\n    path: private\n",
      ".codex/hooks.json": JSON.stringify({
        hooks: { UserPromptSubmit: [{ hooks: [{ command: "private-hook" }] }] },
      }),
    };
    stageVersionedUpgradeProject({
      fromVersion: "0.7.2-beta.16",
      pristineTemplates: content,
    });
    await update({ yes: true, skipAll: true });
    for (const [relative, expected] of Object.entries(content)) {
      expect(readProjectFile(relative)).toBe(expected);
      expect(readHashesV2(hashFilePath())[relative]).not.toBe(
        computeHash(expected),
      );
    }
  });

  it("replaces the owned Reasonix native role with the ordinary check Skill", async () => {
    await init({ yes: true, force: true, reasonix: true });
    const check = ".reasonix/skills/trellis-check/SKILL.md";
    stageVersionedUpgradeProject({
      fromVersion: "0.7.2-beta.11",
      pristineTemplates: {
        [check]: "---\nname: trellis-check\nrunAs: subagent\n---\nOld role\n",
      },
    });
    await update({ createNew: true, yes: true });
    expect(readProjectFile(check)).not.toContain("runAs:");
    expect(readProjectFile(check)).toContain("Quality");
    expect(fs.existsSync(projectFile(`${check}.new`))).toBe(false);
  });

  it.each(["modified", "skip"])(
    "blocks %s retired assets before update writes",
    async (kind) => {
      await init({ yes: true, force: true, codex: true });
      const role = ".codex/agents/trellis-implement.toml";
      stageVersionedUpgradeProject({
        fromVersion: "0.7.2-beta.11",
        pristineTemplates: { [role]: "owned role" },
      });
      if (kind === "modified") writeProjectFile(role, "user changes");
      else
        writeProjectFile(
          ".trellis/config.yaml",
          "update:\n  skip:\n    - .codex/agents\n",
        );
      const before = readProjectFile(MANAGED_FILE);
      await expect(update({ yes: true, force: true })).rejects.toThrow();
      expect(readProjectFile(MANAGED_FILE)).toBe(before);
      expect(readProjectFile(role)).toBe(
        kind === "modified" ? "user changes" : "owned role",
      );
      expect(readProjectFile(".trellis/.version")).toBe("0.7.2-beta.11");
    },
  );

  it.each([
    "planning",
    "in_progress",
    "cancelled",
    "completed/2026-10",
    "",
    "archive/2026-10",
  ])("reuses migration tasks already stored in %s", async (directory) => {
    await setupProject();
    const today = new Date();
    const monthDay = `${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
    const taskName = `${monthDay}-migrate-to-${VERSION}`;
    const tasksRoot = `${DIR_NAMES.WORKFLOW}/${DIR_NAMES.TASKS}`;
    const existing = path.posix.join(tasksRoot, directory, taskName);
    const status = ["planning", "in_progress", "cancelled"].includes(directory)
      ? directory
      : "completed";
    const task = JSON.stringify({
      id: `migrate-to-${VERSION}`,
      name: `migrate-to-${VERSION}`,
      status,
      notes: "preserve existing migration",
    });
    writeProjectFile(`${existing}/task.json`, task);
    writeProjectFile(`${existing}/prd.md`, "existing migration evidence\n");
    stageVersionedUpgradeProject({
      fromVersion: "0.7.1-beta.5",
      pristineTemplates: { [MANAGED_FILE]: "# older managed script\n" },
    });

    await update({ force: true, migrate: true });

    expect(readProjectFile(`${existing}/task.json`)).toBe(task);
    expect(readProjectFile(`${existing}/prd.md`)).toBe(
      "existing migration evidence\n",
    );
    if (directory !== "planning") {
      expect(
        fs.existsSync(projectFile(`${tasksRoot}/planning/${taskName}`)),
      ).toBe(false);
    }
    expect(fs.readFileSync(versionFilePath(), "utf-8")).toBe(VERSION);
  });

  it("removes retired workflow assets without migrating old tasks", async () => {
    await init({ yes: true, force: true, codex: true });
    const fixtures = new URL("../fixtures/retired-workflow/", import.meta.url);
    const retired = {
      ".trellis/agents/subnode-profiles.json": fs.readFileSync(
        new URL("subnode-profiles.json", fixtures),
        "utf-8",
      ),
      ".agents/skills/trellis-research-record/SKILL.md": fs.readFileSync(
        new URL("research-record.md", fixtures),
        "utf-8",
      ),
      ".agents/skills/trellis-meta/references/core/overview.md":
        fs.readFileSync(new URL("meta-core-overview.md", fixtures), "utf-8"),
      ".claude/skills/trellis-before-dev/SKILL.md.backup": fs.readFileSync(
        new URL("before-dev.backup.md", fixtures),
        "utf-8",
      ),
    };
    for (const [file, content] of Object.entries(retired)) {
      writeProjectFile(file, content);
    }
    const hashes = readHashesV2(hashFilePath());
    const missing = ".trellis/agents/subnode.env";
    hashes[missing] = "retired-env";
    hashes[".trellis/agents/subnode-profiles.json"] = computeHash(
      retired[".trellis/agents/subnode-profiles.json"],
    );
    writeHashesV2(hashFilePath(), hashes);
    const oldTask = ".trellis/tasks/old-task/task.json";
    const taskContent =
      '{"status":"in_progress","current_phase":3,"next_action":["keep"]}\n';
    writeProjectFile(oldTask, taskContent);
    writeProjectFile(
      ".trellis/agents/check.md",
      "user-modified retired role\n",
    );
    writeProjectFile(".agents/skills/user-note/SKILL.md", "user skill\n");
    const modifiedReference =
      ".claude/skills/trellis-meta/references/core/overview.md";
    writeProjectFile(modifiedReference, "user-modified reference\n");
    const currentReference =
      ".agents/skills/trellis-meta/references/local-architecture/overview.md";
    const currentContent = readProjectFile(currentReference);

    const beforeDryRun = readProjectFile(".trellis/.template-hashes.json");
    await update({ dryRun: true });
    expect(readProjectFile(".trellis/.template-hashes.json")).toBe(
      beforeDryRun,
    );
    for (const file of Object.keys(retired)) {
      expect(fs.existsSync(projectFile(file))).toBe(true);
    }

    await update({ skipAll: true });
    for (const file of Object.keys(retired)) {
      expect(fs.existsSync(projectFile(file))).toBe(false);
      expect(readHashesV2(hashFilePath())).not.toHaveProperty(file);
    }
    expect(readHashesV2(hashFilePath())).not.toHaveProperty(missing);
    expect(readProjectFile(oldTask)).toBe(taskContent);
    expect(readProjectFile(".trellis/agents/check.md")).toBe(
      "user-modified retired role\n",
    );
    expect(readProjectFile(".agents/skills/user-note/SKILL.md")).toBe(
      "user skill\n",
    );
    expect(readProjectFile(modifiedReference)).toBe(
      "user-modified reference\n",
    );
    expect(readProjectFile(currentReference)).toBe(currentContent);
    const backups = fs
      .readdirSync(projectFile(".trellis"))
      .filter((name) => name.startsWith(".backup-"));
    await update({ skipAll: true });
    expect(
      fs
        .readdirSync(projectFile(".trellis"))
        .filter((name) => name.startsWith(".backup-")),
    ).toEqual(backups);
    expect(readProjectFile(oldTask)).toBe(taskContent);
  });

  it("cleans retired Python caches while protecting modified scripts, skips and symlinks", async () => {
    await init({ yes: true, force: true, codex: true });
    const cache = ".trellis/scripts/common/__pycache__/";
    const obsolete = [
      "task_planning.cpython-314.pyc",
      "task_planning.cpython-314.opt-1.pyc",
      "task_planning.cpython-314.opt-2.pyc",
    ];
    const preserved = [
      "paths.cpython-314.pyc",
      "task_planning_notes.cpython-314.pyc",
      "task_planning.unknown.pyc",
      "task_migration.cpython-314.pyc",
    ];
    for (const file of [...obsolete, ...preserved]) {
      writeProjectFile(cache + file, "cached bytecode");
    }
    fs.writeFileSync(
      projectFile(cache + obsolete[0]),
      Buffer.from([0xa7, 0x0d, 0xff, 0x00]),
    );
    writeProjectFile(
      ".trellis/scripts/common/task_migration.py",
      "user script",
    );
    writeProjectFile("user-data.txt", "user data");
    const link = cache + "task_planning.cpython-313.pyc";
    fs.symlinkSync(projectFile("user-data.txt"), projectFile(link));
    const skipped = cache + obsolete[2];
    const config = readProjectFile(".trellis/config.yaml");
    writeProjectFile(
      ".trellis/config.yaml",
      config + `\nupdate:\n  skip:\n    - ${skipped}\n`,
    );

    await update({ dryRun: true });
    for (const file of obsolete) {
      expect(fs.existsSync(projectFile(cache + file))).toBe(true);
    }
    await update({ skipAll: true });
    for (const file of obsolete.slice(0, 2)) {
      expect(fs.existsSync(projectFile(cache + file))).toBe(false);
    }
    for (const file of [...preserved, obsolete[2]]) {
      expect(readProjectFile(cache + file)).toBe("cached bytecode");
    }
    expect(fs.lstatSync(projectFile(link)).isSymbolicLink()).toBe(true);
    expect(readProjectFile("user-data.txt")).toBe("user data");
    expect(readProjectFile(".trellis/scripts/common/task_migration.py")).toBe(
      "user script",
    );
  });

  it("retains a retired-script cache when its previously absent source reappears during confirmation", async () => {
    await setupProject();
    const cache =
      ".trellis/scripts/common/__pycache__/task_planning.cpython-314.pyc";
    const script = ".trellis/scripts/common/task_planning.py";
    writeProjectFile(cache, "cached bytecode");
    vi.mocked(inquirer.prompt).mockImplementationOnce(async () => {
      writeProjectFile(script, "# user-owned replacement\n");
      return { proceed: true };
    });
    await expect(update({})).rejects.toThrow(
      /script changed before cache deletion/,
    );
    expect(readProjectFile(cache)).toBe("cached bytecode");
    expect(readProjectFile(script)).toBe("# user-owned replacement\n");
  });

  it("rechecks the original retired-script witness when resuming a cache deletion", async () => {
    await setupProject();
    const cache =
      ".trellis/scripts/common/__pycache__/task_planning.cpython-314.pyc";
    const script = ".trellis/scripts/common/task_planning.py";
    writeProjectFile(cache, "cached bytecode");
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (
        String(to).endsWith("/manifest.json") &&
        JSON.parse(fs.readFileSync(from, "utf8")).updatePlan?.steps.some(
          (step: { path: string; intent?: unknown }) =>
            step.path === cache && step.intent,
        )
      )
        throw new Error("cache intent publication interrupted");
      return rename(from, to);
    });
    await expect(update({ force: true })).rejects.toThrow(
      "cache intent publication interrupted",
    );
    fault.mockRestore();
    writeProjectFile(script, "# user-owned replacement\n");
    let failure: unknown;
    try {
      await update({ force: true });
    } catch (error) {
      failure = error;
    }
    expect(fs.existsSync(projectFile(cache))).toBe(true);
    expect(String(failure)).toMatch(/script changed before cache deletion/);
    expect(readProjectFile(script)).toBe("# user-owned replacement\n");
  });
  it("#1 same version update is a true no-op (zero file changes, no backup)", async () => {
    await setupProject();

    // Full snapshot before update
    const snapshotBefore = new Map<string, string>();
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else
          snapshotBefore.set(
            path.relative(tmpDir, full),
            fs.readFileSync(full, "utf-8"),
          );
      }
    };
    walk(tmpDir);

    await update({});

    // Full snapshot after update
    const snapshotAfter = new Map<string, string>();
    const walk2 = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk2(full);
        else
          snapshotAfter.set(
            path.relative(tmpDir, full),
            fs.readFileSync(full, "utf-8"),
          );
      }
    };
    walk2(tmpDir);

    // No files added or removed
    const addedFiles = [...snapshotAfter.keys()].filter(
      (k) => !snapshotBefore.has(k),
    );
    const removedFiles = [...snapshotBefore.keys()].filter(
      (k) => !snapshotAfter.has(k),
    );
    expect(addedFiles).toEqual([]);
    expect(removedFiles).toEqual([]);

    // No file contents changed
    const changedFiles: string[] = [];
    for (const [filePath, content] of snapshotBefore) {
      if (snapshotAfter.get(filePath) !== content) {
        changedFiles.push(filePath);
      }
    }
    expect(changedFiles).toEqual([]);

    // No backup directory created
    const entries = fs.readdirSync(path.join(tmpDir, DIR_NAMES.WORKFLOW));
    expect(entries.filter((e) => e.startsWith(".backup-")).length).toBe(0);
  });

  it("#1b current OpenCode templates are not classified as deprecated", async () => {
    const startPath = ".opencode/commands/trellis/start.md";
    await init({ yes: true, force: true, opencode: true });
    expect(fs.existsSync(projectFile(startPath))).toBe(true);

    await update({ dryRun: true });

    const output = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(output).not.toContain(`${startPath} (modified, skipped)`);
  });

  it("[issue-zcode-codex-upgrade] zcode private skills do not trigger legacy Codex backfill", async () => {
    await init({ yes: true, force: true, zcode: true });

    expect(fs.existsSync(projectFile(".zcode/commands/trellis/start.md"))).toBe(
      false,
    );
    expect(
      fs.existsSync(projectFile(".zcode/skills/trellis-start/SKILL.md")),
    ).toBe(false);
    expect(
      fs.existsSync(projectFile(".zcode/skills/trellis-check/SKILL.md")),
    ).toBe(true);
    expect(
      fs.existsSync(projectFile(".zcode/agents/trellis-research.md")),
    ).toBe(false);
    expect(
      fs.existsSync(projectFile(".agents/skills/trellis-start/SKILL.md")),
    ).toBe(false);
    expect(fs.existsSync(projectFile(".agents/skills"))).toBe(false);
    expect(
      fs.existsSync(projectFile(".agents/skills/trellis-continue/SKILL.md")),
    ).toBe(false);

    await update({});

    const logOutput = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(logOutput).not.toContain("Legacy Codex detected");
    expect(fs.existsSync(projectFile(".codex"))).toBe(false);
    expect(
      fs.existsSync(projectFile(".zcode/skills/trellis-start/SKILL.md")),
    ).toBe(false);
    expect(
      fs.existsSync(projectFile(".zcode/skills/trellis-check/SKILL.md")),
    ).toBe(true);
    expect(
      fs.existsSync(projectFile(".zcode/agents/trellis-research.md")),
    ).toBe(false);
    expect(fs.existsSync(projectFile(".agents/skills"))).toBe(false);
  });

  it("[issue-zcode-plugin-hint] zcode update prints the bilingual plugin hint when already up to date", async () => {
    await init({ yes: true, force: true, zcode: true });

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
      await update({});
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

  it("[issue-zcode-plugin-hint] zcode update prints the bilingual plugin hint after applying changes", async () => {
    await init({ yes: true, force: true, zcode: true });
    writeProjectFile(MANAGED_FILE, "user modified content");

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
      await update({ force: true });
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

  it("[issue-447] 0.6.8 rename-dir migration moves legacy .pi/skills/ into shared .agents/skills/ even when Codex already installed the shared root", async () => {
    // Simulate a pre-0.6.8 project: Pi + Codex both installed. Pre-fix Pi
    // wrote its own Pi-flavored copy under `.pi/skills/` (via resolveSkills,
    // not resolveSkillsNeutral), while Codex already wrote the shared,
    // neutral `.agents/skills/` root. Reproduces the #447 repro shape.
    //
    // This exercises classifyMigrations()/executeMigrations() directly
    // (like the existing "rename-dir ownership gate" tests in
    // update-internals.test.ts) rather than the full update() CLI flow,
    // because the 0.6.8 manifest only becomes "pending" once the CLI's own
    // package.json version reaches 0.6.8 — a release-time bump orthogonal to
    // this bug fix.
    await init({ yes: true, force: true, pi: true, codex: true });

    // `.agents/skills/` now holds the correct, neutral, current-version
    // content (written by both Codex and current Pi in current code).
    const neutralContent = readProjectFile(
      ".agents/skills/trellis-update-spec/SKILL.md",
    );

    // Fabricate the pre-fix `.pi/skills/` leftover with Pi-flavored bytes
    // (old pi.ts used resolveSkills(ctx), not resolveSkillsNeutral(ctx)).
    const piCtx = AI_TOOLS.pi.templateContext;
    const legacyPiSkillFiles = collectSkillTemplates(
      ".pi/skills",
      resolveSkills(piCtx),
      resolveBundledSkills(piCtx),
    );

    const legacyContent = legacyPiSkillFiles.get(
      ".pi/skills/trellis-update-spec/SKILL.md",
    );
    expect(legacyContent).toBeDefined();
    // Sanity: the Pi-flavored bytes actually differ from the shared neutral
    // bytes already on disk (otherwise this test wouldn't be exercising the
    // reported bug at all).
    expect(legacyContent).not.toBe(neutralContent);

    const hashes = readHashesV2(hashFilePath());
    for (const [relativePath, content] of legacyPiSkillFiles) {
      writeProjectFile(relativePath, content);
      hashes[relativePath] = computeHash(content);
    }
    writeHashesV2(hashFilePath(), hashes);

    expect(fs.existsSync(projectFile(".pi/skills/trellis-update-spec"))).toBe(
      true,
    );
    expect(
      fs.existsSync(projectFile(".agents/skills/trellis-update-spec")),
    ).toBe(true);

    // Build the current-version templates map for `.agents/skills/` the way
    // both real writers (Codex, Pi) produce it — mirrors what update()'s
    // collectTemplateFiles() would assemble for this project.
    const codexCtx = AI_TOOLS.codex.templateContext;
    const currentTemplates = new Map<string, string>([
      ...collectSkillTemplates(
        ".agents/skills",
        resolveAllAsSkillsNeutral(codexCtx),
        resolveBundledSkills(codexCtx),
      ),
      ...collectSkillTemplates(
        ".agents/skills",
        resolveSkillsNeutral(piCtx),
        resolveBundledSkills(piCtx),
      ),
    ]);

    const migrationItem = {
      type: "rename-dir" as const,
      from: ".pi/skills",
      to: ".agents/skills",
    };
    const finalHashes = readHashesV2(hashFilePath());
    const classified = classifyMigrations(
      [migrationItem],
      tmpDir,
      finalHashes,
      currentTemplates,
    );

    // The merged 0.6.8 migration must resolve this automatically — not
    // punt to the user as an unresolved conflict.
    expect(classified.conflict).toHaveLength(0);
    expect(classified.auto).toHaveLength(1);

    await executeMigrations(
      classified,
      tmpDir,
      { force: true, skipAll: false },
      currentTemplates,
    );

    // No duplicate/leftover `.pi/skills/` directory should survive.
    expect(fs.existsSync(projectFile(".pi/skills"))).toBe(false);

    // `.agents/skills/` must end up with the correct, current, neutral
    // content — not the stale Pi-flavored bytes from the deleted legacy dir.
    expect(readProjectFile(".agents/skills/trellis-update-spec/SKILL.md")).toBe(
      neutralContent,
    );
  });

  it.each(["skip", "create-new"])(
    "reclassifies a migrated user skill before template writes and honors the %s decision",
    async (decision) => {
      await init({ yes: true, force: true, pi: true });
      const shared = ".agents/skills/trellis-request-intake/SKILL.md";
      const originalTemplate = readProjectFile(shared);
      const legacy = ".pi/skills/trellis-request-intake/SKILL.md";
      fs.rmSync(projectFile(".agents/skills"), { recursive: true });
      const hashes = Object.fromEntries(
        Object.entries(readHashesV2(hashFilePath())).filter(
          ([relative]) => !relative.startsWith(".agents/skills/"),
        ),
      );
      hashes[legacy] = computeHash("old installed template");
      writeHashesV2(hashFilePath(), hashes);
      const userContent =
        "# User-owned skill\nKeep my migration customization.\n";
      writeProjectFile(legacy, userContent);

      await expect(
        update({
          migrate: true,
          skipAll: decision === "skip",
          createNew: decision === "create-new",
        }),
      ).resolves.toBeUndefined();

      expect(fs.existsSync(projectFile(legacy))).toBe(false);
      expect(readProjectFile(shared)).toBe(userContent);
      expect(readProjectFile(".trellis/.version")).toBe(VERSION);
      expectSettledWithoutBackup();
      if (decision === "create-new") {
        expect(readProjectFile(`${shared}.new`)).toBe(originalTemplate);
      } else {
        expect(fs.existsSync(projectFile(`${shared}.new`))).toBe(false);
      }
    },
  );

  it("requires a fresh decision for conflicts exposed by a migration even under the original force flag", async () => {
    await init({ yes: true, force: true, pi: true });
    const shared = ".agents/skills/trellis-request-intake/SKILL.md";
    const legacy = ".pi/skills/trellis-request-intake/SKILL.md";
    fs.rmSync(projectFile(".agents/skills"), { recursive: true });
    const hashes = Object.fromEntries(
      Object.entries(readHashesV2(hashFilePath())).filter(
        ([relative]) => !relative.startsWith(".agents/skills/"),
      ),
    );
    hashes[legacy] = computeHash("original installed template");
    writeHashesV2(hashFilePath(), hashes);
    const original = "user customization moved by the native migration";
    writeProjectFile(legacy, original);
    fs.writeFileSync(versionFilePath(), "0.7.2-beta.72");
    vi.mocked(inquirer.prompt).mockResolvedValueOnce({ proceed: false });
    await expect(update({ migrate: true, force: true })).rejects.toThrow(
      "Migration changed the update plan",
    );
    expect(readProjectFile(shared)).toBe(original);
    expect(readProjectFile(".trellis/.version")).toBe("0.7.2-beta.72");
    expect(vi.mocked(inquirer.prompt)).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: "proceed", default: false }),
      ]),
    );
    expect(pendingUpdate().update).toBe("pending");
    expect(fs.existsSync(projectFile(`${shared}.new`))).toBe(false);
    vi.mocked(inquirer.prompt).mockResolvedValueOnce({ proceed: false });
    await expect(update({ force: true })).rejects.toThrow(
      "Migration changed the update plan",
    );
    expect(readProjectFile(shared)).toBe(original);
    vi.mocked(inquirer.prompt).mockResolvedValueOnce({ proceed: true });
    await update({});
    expectSettledWithoutBackup();
    expect(readProjectFile(".trellis/.version")).toBe(VERSION);
  });

  it("resumes publication of the original plan before writing any assets", async () => {
    await setupProject();
    writeProjectFile(".trellis/.version", "0.7.2-beta.72");
    const link = fs.linkSync;
    const failure = vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      if (String(to) === projectFile(`${pendingPath}/update-plan.json`))
        throw new Error("plan publication interrupted");
      link(from, to);
    });
    await expect(update({ force: true })).rejects.toThrow(
      "plan publication interrupted",
    );
    failure.mockRestore();
    expectNoSnapshots();
    expect(readProjectFile(".trellis/.version")).toBe("0.7.2-beta.72");
    const original = fingerprintPath(tmpDir);
    await update({ dryRun: true });
    expect(fingerprintPath(tmpDir)).toEqual(original);
    await update({});
    expect(readProjectFile(".trellis/.version")).toBe(VERSION);
    expectSettledWithoutBackup();
  });

  it("finishes record cleanup without replaying settled writes", async () => {
    await setupProject();
    writeProjectFile(".trellis/.version", "0.7.2-beta.72");
    const unlink = fs.unlinkSync;
    const fault = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (String(file) === projectFile(`${pendingPath}/manifest.json`))
        throw new Error("cleanup interrupted");
      unlink(file);
    });
    await expect(update({ force: true })).rejects.toThrow(
      "cleanup interrupted",
    );
    fault.mockRestore();
    expect(readProjectFile(".trellis/.version")).toBe(VERSION);
    const settled = fingerprintPath(tmpDir);
    await update({ dryRun: true });
    expect(fingerprintPath(tmpDir)).toEqual(settled);
    writeProjectFile(MANAGED_FILE, "edited after settlement");
    await update({ force: true });
    expect(readProjectFile(MANAGED_FILE)).toBe("edited after settlement");
    expectSettledWithoutBackup();
  });

  it("finishes the same pending update after runtime writes make rollback incompatible", async () => {
    await init({ yes: true, force: true, claude: true });
    const runtime = ".trellis/scripts/common/task_workflow.py";
    const packaged = readProjectFile(runtime);
    const before = packaged + "\n# prior installed revision\n";
    stageVersionedUpgradeProject({
      fromVersion: "0.7.2-beta.72",
      pristineTemplates: { [runtime]: before },
    });
    const rename = fs.renameSync.bind(fs);
    const failure = vi
      .spyOn(fs, "renameSync")
      .mockImplementation((source, target) => {
        if (target === hashFilePath())
          throw new Error("simulated receipt publication failure");
        return rename(source, target);
      });
    await expect(update({ force: true })).rejects.toThrow(
      "simulated receipt publication failure",
    );
    failure.mockRestore();
    const pending = pendingUpdate();
    expect(pending.update).toBe("pending");
    expect(readProjectFile(runtime)).toBe(packaged);
    expect(readProjectFile(".trellis/.version")).toBe("0.7.2-beta.72");
    expect(() => loadAssetBackup(tmpDir, pending.id)).toThrow(
      "Invalid asset backup id",
    );
    expect(() => planAssetRestore(tmpDir, pending.id, true)).toThrow(
      "Unresolved asset recovery",
    );

    await expect(update({ force: true })).resolves.toBeUndefined();
    expectSettledWithoutBackup();
    expect(readProjectFile(runtime)).toBe(packaged);
    expect(readProjectFile(".trellis/.version")).toBe(VERSION);
    expect(
      pending.updatePlan?.steps.find((step) => step.path === runtime)?.before,
    ).toMatchObject({
      kind: "file",
      sha256: computeHash(before),
    });
    await update({ force: true });
    expectSettledWithoutBackup();
  });

  it("resumes its published native migration task instead of treating its directory as a new task", async () => {
    await init({ yes: true, force: true, claude: true });
    stageVersionedUpgradeProject({ fromVersion: "0.7.1-beta.5" });
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const result = rename(from, to);
      if (
        path.dirname(String(to)) === projectFile(".trellis/tasks/planning") &&
        path.basename(String(to)).includes(`migrate-to-${VERSION}`)
      )
        throw new Error("crash after native task publication");
      return result;
    });
    await expect(update({ force: true })).rejects.toThrow(
      "crash after native task publication",
    );
    fault.mockRestore();
    expect(readProjectFile(".trellis/.version")).toBe("0.7.1-beta.5");
    const backup = pendingUpdate();
    const task = backup.updatePlan?.task;
    if (task?.kind !== "new")
      throw new Error("Expected the original frozen task");
    expect(backup.updatePlan?.taskComplete).toBeUndefined();
    await update({ force: true });
    expectSettledWithoutBackup();
    expect(readProjectFile(".trellis/.version")).toBe(VERSION);
    expect(readProjectFile(`${task.relativePath}/prd.md`)).toBe(task.prd);
    expect(
      fs
        .readdirSync(projectFile(".trellis/tasks/planning"))
        .filter((name) => name.includes(`migrate-to-${VERSION}`)),
    ).toEqual([path.basename(task.relativePath)]);
  });

  it.each(["before", "after", "after-unlink"])(
    "resumes the original workspace log rename after failure %s publication without copying history",
    async (when) => {
      await setupProject();
      const source = ".trellis/workspace/alice/traces-1.md";
      const target = ".trellis/workspace/alice/journal-1.md";
      const history = "original private developer history\n";
      writeProjectFile(source, history);
      await update({ migrate: true, dryRun: true });
      expect(readProjectFile(source)).toBe(history);
      expect(fs.existsSync(projectFile(target))).toBe(false);
      const link = fs.linkSync.bind(fs);
      const fault = vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
        if (to === projectFile(target) && when === "before")
          throw new Error("workspace rename publication interrupted");
        const result = link(from, to);
        if (to === projectFile(target) && when === "after")
          throw new Error("workspace rename publication interrupted");
        return result;
      });
      const unlink = fs.unlinkSync.bind(fs);
      const unlinkFault = vi
        .spyOn(fs, "unlinkSync")
        .mockImplementation((file) => {
          const result = unlink(file);
          if (when === "after-unlink" && file === projectFile(source))
            throw new Error("workspace rename publication interrupted");
          return result;
        });
      await expect(update({ migrate: true, force: true })).rejects.toThrow(
        "workspace rename publication interrupted",
      );
      fault.mockRestore();
      unlinkFault.mockRestore();
      const backup = pendingUpdate();
      expect(backup.updatePlan?.journalRenames).toHaveLength(1);
      expect(
        backup.entries.some((entry) =>
          entry.path.startsWith(".trellis/workspace/"),
        ),
      ).toBe(false);
      expect(
        readProjectFile(`.trellis/${backup.id}/update-plan.json`),
      ).not.toContain(history.trim());
      await update({ migrate: true, force: true });
      expectSettledWithoutBackup();
      expect(fs.existsSync(projectFile(source))).toBe(false);
      expect(readProjectFile(target)).toBe(history);
    },
  );

  it("does not claim an independently replaced workspace journal after interruption", async () => {
    await setupProject();
    const source = ".trellis/workspace/alice/traces-1.md";
    const target = ".trellis/workspace/alice/journal-1.md";
    writeProjectFile(source, "private history");
    const link = fs.linkSync.bind(fs);
    const fault = vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      const result = link(from, to);
      if (to === projectFile(target))
        throw new Error("crash after journal rename");
      return result;
    });
    await expect(update({ migrate: true, force: true })).rejects.toThrow(
      "crash after journal rename",
    );
    fault.mockRestore();
    const replacement = projectFile(".trellis/workspace/alice/independent.md");
    fs.copyFileSync(projectFile(target), replacement);
    fs.chmodSync(replacement, fs.statSync(projectFile(target)).mode);
    fs.renameSync(replacement, projectFile(target));
    await expect(update({ migrate: true, force: true })).rejects.toThrow(
      "publication is unproven",
    );
    expect(readProjectFile(target)).toBe("private history");
  });

  it.each([false, true])(
    "settles completed workspace renames before retrying the remainder (writer changed=%s)",
    async (changed) => {
      await setupProject();
      const first = ".trellis/workspace/alice/traces-1.md";
      const second = ".trellis/workspace/alice/traces-2.md";
      const firstTarget = first.replace("traces-", "journal-");
      const secondTarget = second.replace("traces-", "journal-");
      writeProjectFile(first, "first private history");
      writeProjectFile(second, "second private history");
      const link = fs.linkSync.bind(fs);
      const fault = vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
        if (to === projectFile(secondTarget))
          throw new Error("second journal rename interrupted");
        return link(from, to);
      });
      await expect(update({ migrate: true, force: true })).rejects.toThrow(
        "second journal rename interrupted",
      );
      fault.mockRestore();
      expect(readProjectFile(firstTarget)).toBe("first private history");
      if (changed)
        writeProjectFile(
          firstTarget,
          "first private history\nnew native journal entry",
        );
      if (changed) {
        await expect(update({ migrate: true, force: true })).rejects.toThrow(
          "publication is unproven",
        );
        expect(readProjectFile(second)).toBe("second private history");
        expect(fs.existsSync(projectFile(secondTarget))).toBe(false);
        expect(readProjectFile(firstTarget)).toContain(
          "new native journal entry",
        );
      } else {
        await update({ migrate: true, force: true });
        expect(readProjectFile(firstTarget)).toBe("first private history");
        expect(readProjectFile(secondTarget)).toBe("second private history");
        expect(fs.existsSync(projectFile(first))).toBe(false);
        expect(fs.existsSync(projectFile(second))).toBe(false);
      }
    },
  );

  it("preserves a journal created by its native writer at the publication boundary", async () => {
    await setupProject();
    const source = ".trellis/workspace/alice/traces-1.md";
    const target = ".trellis/workspace/alice/journal-1.md";
    writeProjectFile(source, "original trace");
    const link = fs.linkSync.bind(fs);
    const writer = vi.spyOn(fs, "linkSync").mockImplementation((from, to) => {
      if (to === projectFile(target))
        writeProjectFile(target, "new active journal history");
      return link(from, to);
    });
    await expect(update({ migrate: true, force: true })).rejects.toThrow();
    writer.mockRestore();
    expect(readProjectFile(source)).toBe("original trace");
    expect(readProjectFile(target)).toBe("new active journal history");
  });

  it("#2 dry run makes no file changes even when changes exist", async () => {
    await setupProject();

    // Delete hash + file to simulate a truly new template file
    const target = path.join(tmpDir, MANAGED_FILE);
    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashes = removeHashEntry(
      readHashesV2(hashFile),
      MANAGED_FILE,
    ) as Record<string, string>;
    writeHashesV2(hashFile, hashes);
    fs.unlinkSync(target);

    await update({ dryRun: true });

    // File should still be missing (dry run didn't recreate it)
    expect(fs.existsSync(target)).toBe(false);
    // No backup directory created
    const entries = fs.readdirSync(path.join(tmpDir, DIR_NAMES.WORKFLOW));
    expect(entries.filter((e) => e.startsWith(".backup-")).length).toBe(0);
  });

  it.each(["dry-run", "cancel"])(
    "keeps the entire project unchanged before consent: %s",
    async (mode) => {
      await setupProject();
      const hashes = readHashesV2(hashFilePath());
      hashes[".claude/projects/private.jsonl"] = computeHash("private");
      writeHashesV2(hashFilePath(), hashes);
      writeProjectFile(".claude/projects/private.jsonl", "private");
      writeProjectFile(".gitattributes", "# user attributes\n*.png binary\n");
      writeProjectFile(MANAGED_FILE, "# user customization\n");
      const before = fingerprintPath(tmpDir);
      vi.mocked(inquirer.prompt).mockImplementation(async () => {
        expect(fingerprintPath(tmpDir)).toEqual(before);
        return { proceed: false };
      });

      await update(mode === "dry-run" ? { dryRun: true } : {});

      expect(fingerprintPath(tmpDir)).toEqual(before);
      expect(process.exitCode).toBe(mode === "cancel" ? 1 : 0);
    },
  );

  it("reviews receipt-only repairs without backing up the manifest", async () => {
    await setupProject();
    await update({ force: true });
    const hashes = readHashesV2(hashFilePath());
    hashes[".claude/projects/private.jsonl"] = computeHash("private");
    writeHashesV2(hashFilePath(), hashes);
    const before = fingerprintPath(tmpDir);
    vi.mocked(inquirer.prompt).mockImplementationOnce(async () => {
      expect(fingerprintPath(tmpDir)).toEqual(before);
      return { proceed: true };
    });

    await update({});

    expect(inquirer.prompt).toHaveBeenCalled();
    expect(readHashesV2(hashFilePath())).not.toHaveProperty(
      ".claude/projects/private.jsonl",
    );
    expectSettledWithoutBackup();
  });

  it("refuses a newly created user file after preview instead of overwriting it", async () => {
    await setupProject();
    writeProjectFile(".trellis/.version", "0.7.2-beta.72");
    fs.unlinkSync(projectFile(MANAGED_FILE));
    writeHashesV2(
      hashFilePath(),
      removeHashEntry(readHashesV2(hashFilePath()), MANAGED_FILE) as Record<
        string,
        string
      >,
    );
    vi.mocked(inquirer.prompt).mockImplementationOnce(async () => {
      writeProjectFile(MANAGED_FILE, "# user-created during confirmation\n");
      return { proceed: true };
    });
    await expect(update({})).rejects.toThrow(/changed before write/);
    expect(readProjectFile(MANAGED_FILE)).toBe(
      "# user-created during confirmation\n",
    );
    expect(readProjectFile(".trellis/.version")).toBe("0.7.2-beta.72");
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain(
      "Update complete!",
    );
  });

  it("refuses a modified ordinary asset after preview instead of trusting its old hash", async () => {
    await setupProject();
    writeProjectFile(".trellis/.version", "0.7.2-beta.72");
    writeProjectFile(MANAGED_FILE, "# old managed template\n");
    writeHashesV2(hashFilePath(), {
      ...readHashesV2(hashFilePath()),
      [MANAGED_FILE]: computeHash("# old managed template\n"),
    });
    vi.mocked(inquirer.prompt).mockImplementationOnce(async () => {
      writeProjectFile(MANAGED_FILE, "# edited while confirming\n");
      return { proceed: true };
    });
    await expect(update({})).rejects.toThrow(/changed before write/);
    expect(readProjectFile(MANAGED_FILE)).toBe("# edited while confirming\n");
    expect(readProjectFile(".trellis/.version")).toBe("0.7.2-beta.72");
  });

  it("does not replace an existing .new conflict copy", async () => {
    await setupProject();
    writeProjectFile(MANAGED_FILE, "# user customized\n");
    writeProjectFile(`${MANAGED_FILE}.new`, "# existing merge work\n");
    await expect(update({ createNew: true })).rejects.toThrow(
      /conflict copy must be preserved/,
    );
    expect(readProjectFile(MANAGED_FILE)).toBe("# user customized\n");
    expect(readProjectFile(`${MANAGED_FILE}.new`)).toBe(
      "# existing merge work\n",
    );
  });

  it("rechecks a safe-file-delete target after confirmation", async () => {
    await setupProject();
    const relative = ".claude/commands/trellis/check-backend.md";
    writeProjectFile(relative, ORIGINAL_CHECK_BACKEND_CONTENT);
    vi.mocked(inquirer.prompt).mockImplementationOnce(async () => {
      writeProjectFile(relative, "# newer user rule\n");
      return { proceed: true };
    });
    await expect(update({})).rejects.toThrow(/changed before deletion/);
    expect(readProjectFile(relative)).toBe("# newer user rule\n");
  });

  it("does not report success or advance version when receipt publication fails", async () => {
    await setupProject();
    writeProjectFile(".trellis/.version", "0.7.2-beta.72");
    writeProjectFile(MANAGED_FILE, "# earlier template\n");
    writeHashesV2(hashFilePath(), {
      ...readHashesV2(hashFilePath()),
      [MANAGED_FILE]: computeHash("# earlier template\n"),
    });
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to) === hashFilePath())
        throw Object.assign(new Error("receipt write failed"), {
          code: "ENOSPC",
        });
      return rename(from, to);
    });
    await expect(update({ force: true })).rejects.toThrow(
      /receipt write failed/,
    );
    expect(readProjectFile(".trellis/.version")).toBe("0.7.2-beta.72");
    expect(vi.mocked(console.log).mock.calls.flat().join("\n")).not.toContain(
      "Update complete!",
    );
  });

  it("preserves shared attributes added during confirmation", async () => {
    await setupProject();
    writeProjectFile(".gitattributes", "# before prompt\n");
    vi.mocked(inquirer.prompt).mockImplementationOnce(async () => {
      writeProjectFile(".gitattributes", "# before prompt\n*.png binary\n");
      return { proceed: true };
    });
    await update({});
    expect(readProjectFile(".gitattributes")).toContain(
      "# before prompt\n*.png binary\n",
    );
    expect(readProjectFile(".gitattributes")).toContain(
      "journal-*.md merge=union",
    );
    expectSettledWithoutBackup();
  });

  it("#3 user-deleted file (with stored hash) is not re-added on update", async () => {
    await setupProject();

    const target = path.join(tmpDir, MANAGED_FILE);
    expect(fs.existsSync(target)).toBe(true);

    // Delete it (simulating user deletion; hash still exists in .template-hashes.json)
    fs.unlinkSync(target);
    expect(fs.existsSync(target)).toBe(false);

    await update({ force: true });

    // File should NOT be re-created (user deleted it, hash still exists)
    expect(fs.existsSync(target)).toBe(false);
  });

  it("#4 auto-updates file when template changed but user did not modify", async () => {
    await setupProject();

    const targetRelative = MANAGED_FILE;
    const targetFull = path.join(tmpDir, targetRelative);
    const templateContent = fs.readFileSync(targetFull, "utf-8");

    // Simulate "old template version": change file + update hash to match
    const oldContent = "# Old version of script\n";
    fs.writeFileSync(targetFull, oldContent);

    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashes = readHashesV2(hashFile);
    hashes[targetRelative] = computeHash(oldContent);
    writeHashesV2(hashFile, hashes);

    await update({ force: true });

    // File should be auto-updated back to current template
    expect(fs.readFileSync(targetFull, "utf-8")).toBe(templateContent);
  });

  it("#4b upgrades a real historical pristine AGENTS block and preserves outside content", async () => {
    await setupProject();

    const targetRelative = FILE_NAMES.AGENTS;
    const targetFull = path.join(tmpDir, targetRelative);
    const templateContent = fs.readFileSync(targetFull, "utf-8");
    const oldContent = historicalAgents;
    expect(oldContent).not.toBe(templateContent);
    const existingContent = `# Local instructions\n\n${oldContent}\n\n## Project Notes\n\nKeep this.`;
    const expectedContent = `# Local instructions\n\n${templateContent}\n\n## Project Notes\n\nKeep this.`;

    fs.writeFileSync(targetFull, existingContent);

    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashes = readHashesV2(hashFile);
    hashes[targetRelative] = computeHash(existingContent);
    writeHashesV2(hashFile, hashes);

    await update({});

    expect(fs.readFileSync(targetFull, "utf-8")).toBe(expectedContent);
    expect(readHashesV2(hashFile)[targetRelative]).toBe(
      computeHash(expectedContent),
    );
  });

  it.each([false, true])(
    "refreshes the Linear hook while protecting local edits (customized=%s)",
    async (customized) => {
      await setupProject();
      const hook = `${PATHS.SCRIPTS}/hooks/linear_sync.py`;
      const current = readProjectFile(hook);
      const legacy = current.replaceAll("complete", "archive");
      const edited = `${legacy}\n# Local customization\n`;
      stageVersionedUpgradeProject({
        fromVersion: "0.7.1-beta.3",
        pristineTemplates: { [hook]: legacy },
        userModifiedTemplates: customized ? { [hook]: edited } : undefined,
      });

      await update({ skipAll: true });

      expect(readProjectFile(hook)).toBe(customized ? edited : current);
    },
  );

  it("refuses an AGENTS snapshot changed during conflict resolution", async () => {
    await setupProject();
    const agents = path.join(tmpDir, FILE_NAMES.AGENTS);
    fs.writeFileSync(agents, historicalAgents + "\nmanual policy\n");
    const changed = historicalAgents + "\nexternal writer policy\n";
    vi.mocked(inquirer.prompt).mockImplementation(async () => {
      fs.writeFileSync(agents, changed);
      return { proceed: true, action: "overwrite" };
    });
    try {
      await expect(update({})).rejects.toThrow("changed before write");
      expect(fs.readFileSync(agents, "utf-8")).toBe(changed);
    } finally {
      vi.mocked(inquirer.prompt).mockResolvedValue({ proceed: true });
    }
  });

  it("does not claim an untracked current Trellis block during update", async () => {
    await setupProject();
    const agents = path.join(tmpDir, FILE_NAMES.AGENTS);
    const before = fs.readFileSync(agents, "utf-8");
    const hashFile = path.join(tmpDir, ".trellis/.template-hashes.json");
    writeHashesV2(
      hashFile,
      removeHashEntry(readHashesV2(hashFile), FILE_NAMES.AGENTS) as Record<
        string,
        string
      >,
    );
    await update({ skipAll: true });
    expect(readHashesV2(hashFile)).not.toHaveProperty(FILE_NAMES.AGENTS);
    expect(fs.readFileSync(agents, "utf-8")).toBe(before);
  });

  it("#4c preserves user-modified untracked AGENTS.md managed block", async () => {
    await setupProject();

    const targetRelative = FILE_NAMES.AGENTS;
    const targetFull = path.join(tmpDir, targetRelative);
    const modifiedOldContent = historicalAgents.replace(
      "# Trellis Instructions",
      "# Custom Trellis Instructions",
    );
    fs.writeFileSync(targetFull, modifiedOldContent);

    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashes = removeHashEntry(
      readHashesV2(hashFile),
      targetRelative,
    ) as Record<string, string>;
    writeHashesV2(hashFile, hashes);

    await update({ skipAll: true });

    expect(fs.readFileSync(targetFull, "utf-8")).toBe(modifiedOldContent);
  });

  it("#4d preserves user AGENTS.md without TRELLIS markers by appending the managed block", async () => {
    await setupProject();

    const targetRelative = FILE_NAMES.AGENTS;
    const targetFull = path.join(tmpDir, targetRelative);
    const templateContent = fs.readFileSync(targetFull, "utf-8");

    // User has a hand-written AGENTS.md with no TRELLIS:START/END markers at
    // all (predates 0.5.0-beta.18 or was authored by hand). Pre-fix behavior
    // would clobber this content; post-fix should append the managed block.
    const userContent = "# Project notes\n\nThings the team agreed on.\n";
    fs.writeFileSync(targetFull, userContent);

    await update({ force: true });

    const result = fs.readFileSync(targetFull, "utf-8");
    expect(result).toContain("# Project notes");
    expect(result).toContain("Things the team agreed on.");
    expect(result).toContain("<!-- TRELLIS:START -->");
    expect(result).toContain("<!-- TRELLIS:END -->");
    // Managed block should sit AFTER the user content, not replace it.
    expect(result.indexOf("# Project notes")).toBeLessThan(
      result.indexOf("<!-- TRELLIS:START -->"),
    );
    // Tail equals the canonical template (force-applied managed block).
    expect(result.endsWith(templateContent.trimEnd() + "\n")).toBe(true);
  });

  it("#4e appends Trellis Copilot guidance to existing repo instructions", async () => {
    await init({ yes: true, force: true, copilot: true });

    const userContent =
      "# Repo Copilot Instructions\n\nReview app code first.\n";
    writeProjectFile(COPILOT_INSTRUCTIONS_PATH, userContent);

    const hashFile = hashFilePath();
    const hashes = removeHashEntry(
      readHashesV2(hashFile),
      COPILOT_INSTRUCTIONS_PATH,
    ) as Record<string, string>;
    writeHashesV2(hashFile, hashes);

    await update({});

    const result = readProjectFile(COPILOT_INSTRUCTIONS_PATH);
    expect(result).toContain("# Repo Copilot Instructions");
    expect(result).toContain("Review app code first.");
    expect(result).toContain(COPILOT_INSTRUCTIONS_BLOCK_START);
    expect(result).toContain(COPILOT_INSTRUCTIONS_BLOCK_END);
    expect(result).toContain("Trellis-generated runtime");
    expect(result.indexOf("# Repo Copilot Instructions")).toBeLessThan(
      result.indexOf(COPILOT_INSTRUCTIONS_BLOCK_START),
    );
    expect(readHashesV2(hashFile)[COPILOT_INSTRUCTIONS_PATH]).toBe(
      computeHash(result),
    );
  });

  it("#4f refreshes only the Trellis Copilot guidance block", async () => {
    await init({ yes: true, force: true, copilot: true });

    const oldBlock = getCopilotInstructions().replace(
      "Group duplicate root-cause findings into one comment",
      "Leave duplicate comments for every occurrence",
    );
    const existingContent = `# Repo Copilot Instructions\n\n${oldBlock}\n\n## Local Notes\n\nKeep this.\n`;
    writeProjectFile(COPILOT_INSTRUCTIONS_PATH, existingContent);

    const hashFile = hashFilePath();
    const hashes = readHashesV2(hashFile);
    hashes[COPILOT_INSTRUCTIONS_PATH] = computeHash(existingContent);
    writeHashesV2(hashFile, hashes);

    await update({});

    const result = readProjectFile(COPILOT_INSTRUCTIONS_PATH);
    expect(result).toContain("# Repo Copilot Instructions");
    expect(result).toContain("## Local Notes");
    expect(result).toContain("Keep this.");
    expect(result).toContain(
      "Group duplicate root-cause findings into one comment",
    );
    expect(result).not.toContain("Leave duplicate comments");
    expect(readHashesV2(hashFile)[COPILOT_INSTRUCTIONS_PATH]).toBe(
      computeHash(result),
    );
  });

  it("#5 force overwrites user-modified files", async () => {
    await setupProject();

    const targetFull = path.join(tmpDir, MANAGED_FILE);
    const templateContent = fs.readFileSync(targetFull, "utf-8");

    // User modifies file (hash won't match)
    fs.writeFileSync(targetFull, "user customized content");

    await update({ force: true });

    expect(fs.readFileSync(targetFull, "utf-8")).toBe(templateContent);
  });

  it("#5b force mode does not prompt for final confirmation", async () => {
    await setupProject();

    const targetFull = path.join(tmpDir, MANAGED_FILE);
    fs.writeFileSync(targetFull, "user customized content");
    vi.mocked(inquirer.prompt).mockClear();

    await update({ force: true });

    expect(inquirer.prompt).not.toHaveBeenCalled();
  });

  it("#6 skipAll preserves user-modified files", async () => {
    await setupProject();

    const targetFull = path.join(tmpDir, MANAGED_FILE);
    fs.writeFileSync(targetFull, "user customized content");

    await update({ skipAll: true });

    expect(fs.readFileSync(targetFull, "utf-8")).toBe(
      "user customized content",
    );
  });

  it("#7 createNew creates .new copy without overwriting original", async () => {
    await setupProject();

    const targetFull = path.join(tmpDir, MANAGED_FILE);
    const templateContent = fs.readFileSync(targetFull, "utf-8");
    fs.writeFileSync(targetFull, "user customized content");

    await update({ createNew: true });

    // Original preserved
    expect(fs.readFileSync(targetFull, "utf-8")).toBe(
      "user customized content",
    );
    // .new file created with template content
    const newFile = targetFull + ".new";
    expect(fs.existsSync(newFile)).toBe(true);
    expect(fs.readFileSync(newFile, "utf-8")).toBe(templateContent);
  });

  it("#8 updates version file after successful update", async () => {
    await setupProject();

    // Simulate older project version
    const versionPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, ".version");
    fs.writeFileSync(versionPath, "0.0.1");

    await update({ force: true });

    // Version is updated even when no file changes are needed
    expect(fs.readFileSync(versionPath, "utf-8")).toBe(VERSION);
  });

  it("#9 updates a tracked template without ever creating a backup directory", async () => {
    await setupProject();

    // Simulate "old template version": change file + update hash to match
    // This triggers auto-update (template changed, user didn't modify)
    const targetFull = path.join(tmpDir, MANAGED_FILE);
    const oldContent = "# Old version of script\n";
    fs.writeFileSync(targetFull, oldContent);
    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashes = readHashesV2(hashFile);
    hashes[MANAGED_FILE] = computeHash(oldContent);
    writeHashesV2(hashFile, hashes);

    const mkdir = vi.spyOn(fs, "mkdirSync");
    await update({ force: true });
    expect(readProjectFile(MANAGED_FILE)).not.toBe(oldContent);
    expect(
      mkdir.mock.calls.some(([file]) => String(file).includes(".backup-")),
    ).toBe(false);
    expectSettledWithoutBackup();
  });

  it("#10 downgrade protection prevents update when CLI is older", async () => {
    await setupProject();

    // Set project version to future
    const versionPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, ".version");
    fs.writeFileSync(versionPath, "99.99.99");

    await update({});

    expect(process.exitCode).toBe(1);
    // Version should NOT be changed
    expect(fs.readFileSync(versionPath, "utf-8")).toBe("99.99.99");
  });

  it("#11 allowDowngrade permits update when CLI is older", async () => {
    await setupProject();

    const versionPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, ".version");
    fs.writeFileSync(versionPath, "99.99.99");

    // Remove hash entry + file to simulate a truly new template file
    const target = path.join(tmpDir, MANAGED_FILE);
    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashes = removeHashEntry(
      readHashesV2(hashFile),
      MANAGED_FILE,
    ) as Record<string, string>;
    writeHashesV2(hashFile, hashes);
    fs.unlinkSync(target);

    await update({ allowDowngrade: true, force: true });

    // File recreated (truly new — no stored hash)
    expect(fs.existsSync(target)).toBe(true);
    // Version updated to current
    expect(fs.readFileSync(versionPath, "utf-8")).toBe(VERSION);
  });

  it("#12 prerelease→stable upgrade with no file changes still updates .version", async () => {
    await setupProject();

    // Simulate a project at rc.6 (identical templates, just different version stamp)
    const versionPath = versionFilePath();
    fs.writeFileSync(versionPath, "0.3.0-rc.6");

    await update({});

    // .version must be updated to the current CLI version
    expect(fs.readFileSync(versionPath, "utf-8")).toBe(VERSION);
  });

  it("#12b versioned upgrade scenario applies auto-updates, additive config sections, and modified-file skips", async () => {
    await setupProject();

    const expectedWorkflow = replacePythonCommandLiterals(workflowMdTemplate);
    const expectedGetContext = readProjectFile(MANAGED_FILE);
    const userModifiedScript = `${PATHS.SCRIPTS}/add_session.py`;
    const userModifiedScriptContent = "# user customized add_session.py\n";
    const oldConfigWithoutSessionAutoCommit =
      "max_journal_lines: 2000\n\n" +
      "# Local 0.5.10 config customization that must survive update.\n";
    const oldWorkflow =
      "# Workflow\n\n" +
      "## Phase Index\n\n" +
      "[workflow-state:in_progress]\nlegacy body\n[/workflow-state:in_progress]\n\n" +
      "#### 2.1 Implement `[required · repeatable]`\n\n" +
      "[Codex]\nSpawn the implement sub-agent:\n[/Codex]\n\n" +
      "[Kilo, Antigravity, Windsurf]\n" +
      "1. Load the `trellis-before-dev` skill to read project guidelines\n" +
      "[/Kilo, Antigravity, Windsurf]\n";

    stageVersionedUpgradeProject({
      fromVersion: "0.5.10",
      pristineTemplates: {
        [PATHS.WORKFLOW_GUIDE_FILE]: oldWorkflow,
        [MANAGED_FILE]: "# old get_context.py from installed template\n",
      },
      userModifiedTemplates: {
        [`${DIR_NAMES.WORKFLOW}/config.yaml`]:
          oldConfigWithoutSessionAutoCommit,
        [userModifiedScript]: userModifiedScriptContent,
      },
    });

    await update({ skipAll: true });

    expect(fs.readFileSync(versionFilePath(), "utf-8")).toBe(VERSION);

    // Hash-tracked pristine templates from the older install are whole-file
    // auto-updated to the current packaged template.
    expect(readProjectFile(PATHS.WORKFLOW_GUIDE_FILE)).toBe(expectedWorkflow);
    expect(readProjectFile(MANAGED_FILE)).toBe(expectedGetContext);
    expect(readProjectFile(PATHS.WORKFLOW_GUIDE_FILE)).toContain("## 阶段索引");
    expect(readProjectFile(PATHS.WORKFLOW_GUIDE_FILE)).toContain(
      "正式会话交接是独立附加操作",
    );

    // Version-specific additive config sections still apply to a user-modified
    // config.yaml, while preserving the local content around the append.
    const updatedConfig = readProjectFile(`${DIR_NAMES.WORKFLOW}/config.yaml`);
    expect(updatedConfig).toContain(
      "Local 0.5.10 config customization that must survive update.",
    );
    expect(updatedConfig).toContain("Session Auto-Commit");
    expect(updatedConfig).toContain("session_auto_commit: true");

    // User-modified template files are skipped under skipAll and their hashes
    // are not rewritten to bless the local modification as a template.
    expect(readProjectFile(userModifiedScript)).toBe(userModifiedScriptContent);
    const hashes = readHashesV2(hashFilePath());
    expect(hashes[PATHS.WORKFLOW_GUIDE_FILE]).toBe(
      computeHash(expectedWorkflow),
    );
    expect(hashes[MANAGED_FILE]).toBe(computeHash(expectedGetContext));
    expect(hashes[userModifiedScript]).not.toBe(
      computeHash(userModifiedScriptContent),
    );
  });

  it("#13 user-edited spec/guides files are preserved after update with force", async () => {
    await setupProject();

    // User customizes a spec guides file
    const guidesIndex = path.join(tmpDir, PATHS.SPEC, "guides", "index.md");
    expect(fs.existsSync(guidesIndex)).toBe(true);
    const customContent = "# My Custom Guides\n\nEdited by user.\n";
    fs.writeFileSync(guidesIndex, customContent);

    await update({ force: true });

    // User's customized content must be preserved (update should not touch spec/)
    expect(fs.readFileSync(guidesIndex, "utf-8")).toBe(customContent);
  });

  it("#14 deleted spec directory is NOT recreated by update", async () => {
    await setupProject();

    // User deletes the entire spec directory
    const specDir = path.join(tmpDir, PATHS.SPEC);
    fs.rmSync(specDir, { recursive: true, force: true });
    expect(fs.existsSync(specDir)).toBe(false);

    await update({ force: true });

    // spec/ directory should NOT be recreated by update
    expect(fs.existsSync(specDir)).toBe(false);
  });

  it("#14b registry-backed pristine spec is refreshed by update", async () => {
    await setupProject();

    const specFile = `${PATHS.SPEC}/index.md`;
    writeProjectFile(specFile, "# remote spec v1\n");
    writeProjectFile(
      `${DIR_NAMES.WORKFLOW}/config.yaml`,
      `${readProjectFile(`${DIR_NAMES.WORKFLOW}/config.yaml`)}\nregistry:\n  spec:\n    source: gitlab:local/registry/spec\n`,
    );
    const hashes = readHashesV2(hashFilePath());
    hashes[specFile] = computeHash("# remote spec v1\n");
    writeHashesV2(hashFilePath(), hashes);

    registryDownload.files.set("index.md", "# remote spec v2\n");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL) => {
        const url = String(input);
        if (url.includes("registry.npmjs.org")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ version: VERSION }),
          });
        }
        return Promise.resolve({ status: 404, ok: false });
      }),
    );

    await update({ force: true });

    expect(readProjectFile(specFile)).toBe("# remote spec v2\n");
    expect(readHashesV2(hashFilePath())[specFile]).toBe(
      computeHash("# remote spec v2\n"),
    );
    expect(readProjectFile(`${DIR_NAMES.WORKFLOW}/config.yaml`)).toContain(
      "source: gitlab:local/registry/spec",
    );
  });

  it("#14c registry-backed user-modified spec is preserved under skipAll", async () => {
    await setupProject();

    const specFile = `${PATHS.SPEC}/index.md`;
    writeProjectFile(specFile, "# local edits\n");
    writeProjectFile(
      `${DIR_NAMES.WORKFLOW}/config.yaml`,
      `${readProjectFile(`${DIR_NAMES.WORKFLOW}/config.yaml`)}\nregistry:\n  spec:\n    source: gitlab:local/registry/spec\n`,
    );
    const hashes = readHashesV2(hashFilePath());
    hashes[specFile] = computeHash("# remote spec v1\n");
    writeHashesV2(hashFilePath(), hashes);

    registryDownload.files.set("index.md", "# remote spec v2\n");
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string | URL) => {
        const url = String(input);
        if (url.includes("registry.npmjs.org")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ version: VERSION }),
          });
        }
        return Promise.resolve({ status: 404, ok: false });
      }),
    );

    await update({ skipAll: true });

    expect(readProjectFile(specFile)).toBe("# local edits\n");
    expect(readHashesV2(hashFilePath())[specFile]).toBe(
      computeHash("# remote spec v1\n"),
    );
  });

  it("resumes a frozen registry spec without downloading a new candidate or copying its old body", async () => {
    await setupProject();
    const specFile = `${PATHS.SPEC}/index.md`;
    const old = "# original private project spec\n";
    const next = "# confirmed remote spec\n";
    writeProjectFile(specFile, old);
    writeProjectFile(
      ".trellis/config.yaml",
      `${readProjectFile(".trellis/config.yaml")}\nregistry:\n  spec:\n    source: gitlab:local/registry/spec\n`,
    );
    const hashes = readHashesV2(hashFilePath());
    hashes[specFile] = computeHash(old);
    writeHashesV2(hashFilePath(), hashes);
    registryDownload.files.set("index.md", next);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ status: 404, ok: false })),
    );
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === hashFilePath()) throw new Error("spec receipt unavailable");
      return rename(from, to);
    });
    await expect(update({ force: true })).rejects.toThrow(
      "spec receipt unavailable",
    );
    fault.mockRestore();
    const backup = pendingUpdate();
    expect(
      backup.updatePlan?.steps.some((step) => step.path === specFile),
    ).toBe(true);
    expect(backup.entries.some((entry) => entry.path === specFile)).toBe(false);
    expect(
      fs.existsSync(projectFile(`.trellis/${backup.id}/files/${specFile}`)),
    ).toBe(false);
    expect(
      readProjectFile(`.trellis/${backup.id}/update-plan.json`),
    ).not.toContain(old.trim());
    expect(readProjectFile(specFile)).toBe(next);
    registryDownload.files.set("index.md", "# later unapproved source\n");
    const network = vi.fn(async () => {
      throw new Error("must not recollect");
    });
    vi.stubGlobal("fetch", network);
    await update({ force: true });
    expect(network).not.toHaveBeenCalled();
    expect(readProjectFile(specFile)).toBe(next);
    expect(readHashesV2(hashFilePath())[specFile]).toBe(computeHash(next));
    expectSettledWithoutBackup();
  });

  it("#14d registry-backed marketplace template spec is refreshed by update", async () => {
    await setupProject();

    const specFile = `${PATHS.SPEC}/index.md`;
    writeProjectFile(specFile, "# golang spec v1\n");
    writeProjectFile(
      `${DIR_NAMES.WORKFLOW}/config.yaml`,
      `${readProjectFile(`${DIR_NAMES.WORKFLOW}/config.yaml`)}\nregistry:\n  spec:\n    source: gitlab:local/registry/marketplace\n    template: golang-spec\n`,
    );
    const hashes = readHashesV2(hashFilePath());
    hashes[specFile] = computeHash("# golang spec v1\n");
    writeHashesV2(hashFilePath(), hashes);

    registryDownload.files.set("index.md", "# golang spec v2\n");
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
      vi.fn().mockImplementation((input: string | URL) => {
        const url = String(input);
        if (url.includes("registry.npmjs.org")) {
          return Promise.resolve({
            ok: true,
            json: () => Promise.resolve({ version: VERSION }),
          });
        }
        return Promise.resolve({
          ok: true,
          text: () => Promise.resolve(index),
        });
      }),
    );

    await update({ force: true });

    expect(readProjectFile(specFile)).toBe("# golang spec v2\n");
    expect(readHashesV2(hashFilePath())[specFile]).toBe(
      computeHash("# golang spec v2\n"),
    );
  });

  it("#15 truly new file (no stored hash) is still added", async () => {
    await setupProject();

    // The hash file should exist
    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashes = removeHashEntry(
      readHashesV2(hashFile),
      MANAGED_FILE,
    ) as Record<string, string>;

    // Remove a hash entry AND the file (simulates a truly new template)
    const targetPath = path.join(tmpDir, MANAGED_FILE);
    writeHashesV2(hashFile, hashes);
    fs.unlinkSync(targetPath);

    // Run update
    await update({ force: true });

    // File SHOULD be created (no hash = truly new)
    expect(fs.existsSync(targetPath)).toBe(true);
  });

  it("#15a backfills .gitattributes journal merge=union rule when missing (#415)", async () => {
    await setupProject();

    const gitattributesPath = path.join(tmpDir, ".gitattributes");
    fs.rmSync(gitattributesPath, { force: true });

    await update({ force: true });

    const content = fs.readFileSync(gitattributesPath, "utf-8");
    expect(content).toContain(".trellis/workspace/*/journal-*.md merge=union");
  });

  it("#15b does not duplicate an existing user journal merge=union rule (#415)", async () => {
    await setupProject();

    const gitattributesPath = path.join(tmpDir, ".gitattributes");
    const userContent =
      "# my own rules\n*.png binary\n.trellis/workspace/*/journal-*.md merge=union\n";
    fs.writeFileSync(gitattributesPath, userContent);

    await update({ force: true });

    expect(fs.readFileSync(gitattributesPath, "utf-8")).toBe(userContent);
  });

  it("#16 config.yaml update.skip prevents file from being updated", async () => {
    await setupProject();

    // Pick a managed template file
    const targetPath = path.join(tmpDir, MANAGED_FILE);

    // Add skip config
    const configPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml");
    const configContent = fs.readFileSync(configPath, "utf-8");
    fs.writeFileSync(
      configPath,
      configContent + `\nupdate:\n  skip:\n    - ${MANAGED_FILE}\n`,
    );

    // Modify the file so it would normally trigger a change
    fs.writeFileSync(targetPath, "# modified by user\n");

    // Run update
    await update({ force: true });

    // File should NOT be overwritten (it's in skip list)
    expect(fs.readFileSync(targetPath, "utf-8")).toBe("# modified by user\n");
  });

  it("#17 config.yaml update.skip with directory path skips all files under it", async () => {
    await setupProject();

    // Add skip config for the scripts/common/ directory
    const configPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml");
    const configContent = fs.readFileSync(configPath, "utf-8");
    const skipDir = `${PATHS.SCRIPTS}/common/`;
    fs.writeFileSync(
      configPath,
      configContent + `\nupdate:\n  skip:\n    - ${skipDir}\n`,
    );

    // Modify a file under the skipped directory
    const targetPath = path.join(tmpDir, PATHS.SCRIPTS, "common", "paths.py");
    expect(fs.existsSync(targetPath)).toBe(true);
    fs.writeFileSync(targetPath, "# user modified paths.py\n");

    // Run update
    await update({ force: true });

    // File should NOT be overwritten (its directory is in skip list)
    expect(fs.readFileSync(targetPath, "utf-8")).toBe(
      "# user modified paths.py\n",
    );
  });

  it("#18 safe-file-delete preserves user-modified deprecated file", async () => {
    await setupProject();

    // Create a deprecated file that exists in the 0.4.0-beta.1 safe-file-delete manifest
    // but with user-modified content (hash won't match allowed_hashes)
    const deprecatedDir = path.join(tmpDir, ".claude", "commands", "trellis");
    fs.mkdirSync(deprecatedDir, { recursive: true });
    const deprecatedFile = path.join(deprecatedDir, "before-backend-dev.md");
    const userContent =
      "# My customized before-backend-dev command\nUser edited this.\n";
    fs.writeFileSync(deprecatedFile, userContent);

    await update({ force: true });

    // File should be preserved (hash doesn't match allowed_hashes)
    expect(fs.existsSync(deprecatedFile)).toBe(true);
    expect(fs.readFileSync(deprecatedFile, "utf-8")).toBe(userContent);
  });

  it("#19 safe-file-delete handles missing deprecated files without crash", async () => {
    await setupProject();

    // Simulate upgrading from an old version — deprecated files don't exist
    // The manifest has safe-file-delete entries for .claude/commands/trellis/before-backend-dev.md etc.
    // but init() doesn't create them (templates removed). update() should not crash.
    const versionPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, ".version");
    fs.writeFileSync(versionPath, "0.3.7");

    // This should complete without errors even though deprecated files don't exist
    await update({ force: true });

    // Version updated successfully
    expect(fs.readFileSync(versionPath, "utf-8")).toBe(VERSION);
  });

  // Original template content for check-backend.md (deleted in 0.4.0-beta.1).
  // Hash: 4e81a28d681ea770f780df55a212fd504ce21ee49b44ba16023b74b5c243cef3
  const ORIGINAL_CHECK_BACKEND_CONTENT = [
    "Check if the code you just wrote follows the backend development guidelines.",
    "",
    "Execute these steps:",
    "1. Run `git status` to see modified files",
    "2. Read `.trellis/spec/backend/index.md` to understand which guidelines apply",
    "3. Based on what you changed, read the relevant guideline files:",
    "   - Database changes → `.trellis/spec/backend/database-guidelines.md`",
    "   - Error handling → `.trellis/spec/backend/error-handling.md`",
    "   - Logging changes → `.trellis/spec/backend/logging-guidelines.md`",
    "   - Type changes → `.trellis/spec/backend/type-safety.md`",
    "   - Any changes → `.trellis/spec/backend/quality-guidelines.md`",
    "4. Review your code against the guidelines",
    "5. Report any violations and fix them if found",
    "",
  ].join("\n");

  it("#20 safe-file-delete respects update.skip for deprecated files", async () => {
    await setupProject();

    // Sanity: content hash must match the manifest's allowed_hashes
    expect(computeHash(ORIGINAL_CHECK_BACKEND_CONTENT)).toBe(
      "4e81a28d681ea770f780df55a212fd504ce21ee49b44ba16023b74b5c243cef3",
    );

    // Create a deprecated file with original content (hash matches allowed_hashes)
    // Without update.skip, collectSafeFileDeletes() would delete this file.
    const deprecatedDir = path.join(tmpDir, ".claude", "commands", "trellis");
    fs.mkdirSync(deprecatedDir, { recursive: true });
    const deprecatedFile = path.join(deprecatedDir, "check-backend.md");
    fs.writeFileSync(deprecatedFile, ORIGINAL_CHECK_BACKEND_CONTENT);

    // Add the deprecated file's directory to update.skip
    const configPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, "config.yaml");
    const configContent = fs.readFileSync(configPath, "utf-8");
    fs.writeFileSync(
      configPath,
      configContent + `\nupdate:\n  skip:\n    - .claude/commands/trellis/\n`,
    );

    await update({ force: true });

    // File should be preserved (directory is in update.skip, overriding safe-file-delete)
    expect(fs.existsSync(deprecatedFile)).toBe(true);
    expect(fs.readFileSync(deprecatedFile, "utf-8")).toBe(
      ORIGINAL_CHECK_BACKEND_CONTENT,
    );
  });

  it("#21 safe-file-delete deletes file when hash matches allowed_hashes", async () => {
    await setupProject();

    // Sanity: content hash must match the manifest's allowed_hashes
    expect(computeHash(ORIGINAL_CHECK_BACKEND_CONTENT)).toBe(
      "4e81a28d681ea770f780df55a212fd504ce21ee49b44ba16023b74b5c243cef3",
    );

    // Create deprecated file with original content (hash matches allowed_hashes)
    const deprecatedDir = path.join(tmpDir, ".claude", "commands", "trellis");
    fs.mkdirSync(deprecatedDir, { recursive: true });
    const deprecatedFile = path.join(deprecatedDir, "check-backend.md");
    fs.writeFileSync(deprecatedFile, ORIGINAL_CHECK_BACKEND_CONTENT);

    await update({ force: true });

    // File should be DELETED (hash matched allowed_hashes, no update.skip protection)
    expect(fs.existsSync(deprecatedFile)).toBe(false);
  });

  it("#22 preserves existing Claude statusLine config and hook file on update", async () => {
    await init({ yes: true, force: true, claude: true });

    const settingsPath = path.join(tmpDir, ".claude", "settings.json");
    const statusLinePath = path.join(
      tmpDir,
      ".claude",
      "hooks",
      "statusline.py",
    );
    const expectedPythonCmd =
      process.platform === "win32" ? "python" : "python3";
    const statusLineConfig = {
      type: "command",
      command: `${expectedPythonCmd} .claude/hooks/statusline.py`,
    };

    const settings = JSON.parse(
      fs.readFileSync(settingsPath, "utf-8"),
    ) as Record<string, unknown>;
    settings.statusLine = statusLineConfig;
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");
    fs.writeFileSync(statusLinePath, "# existing local statusline\n");

    await update({ force: true });

    expect(fs.existsSync(statusLinePath)).toBe(true);
    const updatedSettings = JSON.parse(
      fs.readFileSync(settingsPath, "utf-8"),
    ) as Record<string, unknown>;
    expect(updatedSettings.statusLine).toEqual(statusLineConfig);
    expect(updatedSettings.hooks).toBeDefined();
  });

  it("#22a does not install statusline on update for opted-out projects", async () => {
    await init({ yes: true, force: true, claude: true });

    const statusLinePath = path.join(
      tmpDir,
      ".claude",
      "hooks",
      "statusline.py",
    );
    expect(fs.existsSync(statusLinePath)).toBe(false);

    await update({ force: true });

    // statusline.py must NOT enter the template walk as a `newFiles` install
    expect(fs.existsSync(statusLinePath)).toBe(false);
    const settings = JSON.parse(
      fs.readFileSync(path.join(tmpDir, ".claude", "settings.json"), "utf-8"),
    ) as Record<string, unknown>;
    expect(settings).not.toHaveProperty("statusLine");
  });

  it("#22b preserves a --with-statusline install across update", async () => {
    await init({ yes: true, force: true, claude: true, withStatusline: true });

    const settingsPath = path.join(tmpDir, ".claude", "settings.json");
    const statusLinePath = path.join(
      tmpDir,
      ".claude",
      "hooks",
      "statusline.py",
    );

    expect(fs.existsSync(statusLinePath)).toBe(true);
    const hookContentBefore = fs.readFileSync(statusLinePath, "utf-8");
    const settingsBefore = fs.readFileSync(settingsPath, "utf-8");
    expect(
      (JSON.parse(settingsBefore) as Record<string, unknown>).statusLine,
    ).toBeDefined();

    await update({ force: true });

    expect(fs.existsSync(statusLinePath)).toBe(true);
    expect(fs.readFileSync(statusLinePath, "utf-8")).toBe(hookContentBefore);
    // Byte-identical, not just deep-equal: init's injectStatusLine must
    // produce exactly what preserveExistingClaudeStatusLine re-derives
    // (statusLine appended last). Any drift — even key order — makes update
    // flag a phantom settings.json change on every fresh opted-in project.
    expect(fs.readFileSync(settingsPath, "utf-8")).toBe(settingsBefore);
  });

  // --- Breaking-change migration gate (v0.5.0-beta.0+) ---
  // Gate: if upgrading from a version that spans a breaking manifest with
  // recommendMigrate=true, `update` must be invoked with --migrate (or --dry-run
  // for preview). Without either, exit 1 with a clear error.

  /** Simulate a 0.4.0 project by writing a legacy command file that the manifest renames */
  function stageLegacy040Project(): void {
    const versionPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, ".version");
    fs.writeFileSync(versionPath, "0.4.0");
    // Create one legacy file that matches a `rename` entry in 0.5.0-beta.0 manifest.
    // Without this, classifyMigrations finds no work → early-exit before gate.
    const legacyDir = path.join(tmpDir, ".claude", "commands", "trellis");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "before-dev.md"), "legacy content");
  }

  /** Delete the post-init target so classifyMigrations hits the "new doesn't exist"
   *  branch and respects `isTemplateModified` on the source (→ confirm bucket). */
  function clearMigrationTarget(): void {
    fs.rmSync(path.join(tmpDir, ".claude/skills/trellis-before-dev"), {
      recursive: true,
      force: true,
    });
  }

  it("#22 breaking-change gate exits 1 when --migrate is missing", async () => {
    await setupProject();
    stageLegacy040Project();

    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    await update({});

    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it("#23 breaking-change gate allows --dry-run without --migrate", async () => {
    await setupProject();
    stageLegacy040Project();

    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    await update({ dryRun: true });

    // Gate must not fire for preview mode (users need to inspect before migrating)
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it("#24 breaking-change gate allows --migrate to proceed", async () => {
    await setupProject();
    stageLegacy040Project();

    const exitSpy = vi
      .spyOn(process, "exit")
      .mockImplementation(() => undefined as never);

    await update({ migrate: true, force: true });

    // Gate passes when --migrate is present; update proceeds to completion
    expect(exitSpy).not.toHaveBeenCalled();
    // Version must advance to current CLI after the migrate run
    const versionPath = path.join(tmpDir, DIR_NAMES.WORKFLOW, ".version");
    expect(fs.readFileSync(versionPath, "utf-8")).toBe(VERSION);
  });

  it("keeps a modified source without a backup on the default migration choice", async () => {
    await setupProject();
    stageLegacy040Project();
    clearMigrationTarget();
    const source = ".claude/commands/trellis/before-dev.md";
    writeProjectFile(source, "local content");
    await installChoiceMock("skip");
    await update({ migrate: true });
    expect(vi.mocked(inquirer.prompt)).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ name: "choice", default: "skip" }),
      ]),
    );
    expect(readProjectFile(source)).toBe("local content");
    expect(fs.existsSync(projectFile(`${source}.backup`))).toBe(false);
    expectSettledWithoutBackup();
  });

  it.each(["original", "replacement", "changed record", "new unrelated write"])(
    "checks the %s object after an interrupted move",
    async (object) => {
      await setupProject();
      stageLegacy040Project();
      clearMigrationTarget();
      const source = ".claude/commands/trellis/before-dev.md";
      const target = ".claude/skills/trellis-before-dev/SKILL.md";
      writeProjectFile(source, "local content");
      const rename = fs.renameSync;
      const fault = vi
        .spyOn(fs, "renameSync")
        .mockImplementation((from, to) => {
          rename(from, to);
          if (String(from) === projectFile(source))
            throw new Error("after move");
        });
      await expect(update({ migrate: true, force: true })).rejects.toThrow(
        "after move",
      );
      fault.mockRestore();
      expect(
        pendingUpdate().migration?.moves.some(
          (move) => move.from === source && !move.complete,
        ),
      ).toBe(true);
      expect(readProjectFile(target)).toBe("local content");
      if (object === "new unrelated write") {
        writeProjectFile(".trellis/workflow.md", "new user text");
        await expect(update({ force: true })).rejects.toThrow(
          "Migration changed outside",
        );
        expect(readProjectFile(".trellis/workflow.md")).toBe("new user text");
        return;
      }
      if (object === "changed record") {
        const record = pendingUpdate();
        if (!record.migration)
          throw new Error("Expected the original migration");
        record.migration.options.force = false;
        writeProjectFile(
          `${pendingPath}/manifest.json`,
          JSON.stringify(record),
        );
        await expect(update({ force: true })).rejects.toThrow(
          "Migration record integrity failure",
        );
        expect(readProjectFile(target)).toBe("local content");
        expect(readProjectFile(".trellis/.version")).toBe("0.4.0");
        return;
      }
      if (object === "replacement") {
        fs.renameSync(projectFile(target), projectFile(`${target}.original`));
        writeProjectFile(target, "local content");
        await expect(update({ force: true })).rejects.toThrow(
          "Migration changed",
        );
        expect(readProjectFile(target)).toBe("local content");
        expect(readProjectFile(".trellis/.version")).toBe("0.4.0");
        return;
      }
      vi.mocked(inquirer.prompt).mockResolvedValueOnce({ proceed: true });
      await update({});
      expectSettledWithoutBackup();
      expect(readProjectFile(".trellis/.version")).toBe(VERSION);
    },
  );

  /** Install a mock that returns a specific migration choice for the per-file prompt
   *  and {proceed: true} for the top-level confirm. Resolves the flakiness of
   *  matching on `name` field in the dynamic import path. */
  async function installChoiceMock(
    choice: "rename" | "backup-rename" | "skip",
  ) {
    const inquirer = (await import("inquirer")).default;
    vi.mocked(inquirer.prompt).mockImplementation(((questions: unknown) => {
      const q = Array.isArray(questions) ? questions[0] : questions;
      const name = (q as { name?: string }).name;
      if (name === "choice") return Promise.resolve({ choice });
      return Promise.resolve({ proceed: true });
    }) as never);
  }

  it("#25 backup-rename leaves inline <new-path>.backup with original content", async () => {
    await setupProject();
    stageLegacy040Project();
    clearMigrationTarget();

    // User-modified content that differs from the 0.5 template (forces confirm)
    const legacyPath = path.join(
      tmpDir,
      ".claude/commands/trellis/before-dev.md",
    );
    const userContent = "## My custom before-dev notes\nEdited by user.\n";
    fs.writeFileSync(legacyPath, userContent);

    await installChoiceMock("backup-rename");

    await update({ migrate: true });

    // After migration:
    //   - new-path exists (rename completed)
    //   - new-path.backup exists with the user's content (inline preservation)
    //   - old-path is gone
    const newPath = path.join(
      tmpDir,
      ".claude/skills/trellis-before-dev/SKILL.md",
    );
    expect(fs.existsSync(newPath)).toBe(true);
    expect(fs.existsSync(newPath + ".backup")).toBe(true);
    expect(fs.readFileSync(newPath + ".backup", "utf-8")).toBe(userContent);
    expectSettledWithoutBackup();
    expect(fs.existsSync(legacyPath)).toBe(false);
  });

  it("does not overwrite an existing migration sidecar before renaming", async () => {
    const from = ".claude/commands/owned.md";
    const to = ".claude/skills/owned/SKILL.md";
    fs.mkdirSync(path.dirname(path.join(tmpDir, from)), { recursive: true });
    fs.mkdirSync(path.dirname(path.join(tmpDir, to)), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, from), "source customization");
    fs.writeFileSync(path.join(tmpDir, `${to}.backup`), "unrelated notes");
    await installChoiceMock("backup-rename");
    await expect(
      executeMigrations(
        {
          auto: [],
          confirm: [{ type: "rename", from, to }],
          conflict: [],
          skip: [],
        },
        tmpDir,
        {},
        new Map(),
      ),
    ).rejects.toThrow();
    expect(fs.readFileSync(path.join(tmpDir, from), "utf-8")).toBe(
      "source customization",
    );
    expect(fs.readFileSync(path.join(tmpDir, `${to}.backup`), "utf-8")).toBe(
      "unrelated notes",
    );
    expect(fs.existsSync(path.join(tmpDir, to))).toBe(false);
  });

  it("#26 rename-anyway does NOT leave an inline .backup or a snapshot", async () => {
    await setupProject();
    stageLegacy040Project();
    clearMigrationTarget();

    const legacyPath = path.join(
      tmpDir,
      ".claude/commands/trellis/before-dev.md",
    );
    fs.writeFileSync(legacyPath, "## user edits\n");

    await installChoiceMock("rename");

    await update({ migrate: true });

    const newPath = path.join(
      tmpDir,
      ".claude/skills/trellis-before-dev/SKILL.md",
    );
    expect(fs.existsSync(newPath)).toBe(true);
    expect(fs.existsSync(newPath + ".backup")).toBe(false);
    expectSettledWithoutBackup();
  });

  it("#27 backup skips managed node_modules dependency trees", async () => {
    await setupProject();

    const opencodeRoot = path.join(tmpDir, ".opencode");
    fs.mkdirSync(path.join(opencodeRoot, "node_modules", "zod"), {
      recursive: true,
    });
    fs.writeFileSync(path.join(opencodeRoot, "package.json"), "{}\n");
    fs.writeFileSync(
      path.join(opencodeRoot, "node_modules", "zod", "index.js"),
      "module.exports = {};\n",
    );

    const targetFull = path.join(tmpDir, MANAGED_FILE);
    fs.writeFileSync(targetFull, "user customized content");
    const manual = createAssetBackup(tmpDir);
    const original = fingerprintPath(projectFile(`.trellis/${manual.id}`));
    await update({ force: true });

    const entries = fs.readdirSync(path.join(tmpDir, DIR_NAMES.WORKFLOW));
    const backupDirs = entries.filter((e) => e.startsWith(".backup-"));
    expect(backupDirs.length).toBe(1);

    const backupDir = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      backupDirs[0] as string,
    );
    expect(
      fs.existsSync(path.join(backupDir, "files", ".opencode", "package.json")),
    ).toBe(false);
    expect(
      fs.existsSync(path.join(backupDir, "files", ".opencode", "node_modules")),
    ).toBe(false);
    const backup = loadAssetBackup(tmpDir, backupDirs[0] as string);
    expect(backup.update).toBe("not-applicable");
    expect(fingerprintPath(backupDir)).toEqual(original);
    expect(
      backup.entries.some((entry) => entry.path.includes("node_modules")),
    ).toBe(false);
    expect(readProjectFile(`.trellis/${manual.id}/files/${MANAGED_FILE}`)).toBe(
      "user customized content",
    );
  });

  it("#workflow-md-r4 updates workflow.md as one runtime template when hash-tracked", async () => {
    await setupProject();

    const workflowPath = path.join(tmpDir, PATHS.WORKFLOW_GUIDE_FILE);
    const staleWorkflow =
      "# Workflow\n\n" +
      "## Phase Index\n\n" +
      "[workflow-state:in_progress]\nlegacy body\n[/workflow-state:in_progress]\n\n" +
      "#### 2.1 Implement `[required · repeatable]`\n\n" +
      "[Codex]\nSpawn the implement sub-agent:\n[/Codex]\n\n" +
      "[Kilo, Antigravity, Windsurf]\n" +
      "1. Load the `trellis-before-dev` skill to read project guidelines\n" +
      "[/Kilo, Antigravity, Windsurf]\n";

    fs.writeFileSync(workflowPath, staleWorkflow, "utf-8");

    // Simulate an older installed workflow.md that is still pristine relative
    // to the version that installed it. Update must replace the whole file.
    const hashFile = path.join(
      tmpDir,
      DIR_NAMES.WORKFLOW,
      ".template-hashes.json",
    );
    const hashes = readHashesV2(hashFile);
    hashes[PATHS.WORKFLOW_GUIDE_FILE] = computeHash(staleWorkflow);
    writeHashesV2(hashFile, hashes);

    await update({ force: true });

    const updated = fs.readFileSync(workflowPath, "utf-8");
    expect(updated).toBe(replacePythonCommandLiterals(workflowMdTemplate));
    expect(updated).toContain("## 阶段索引");
    expect(updated).toContain("目标探索与需求核对阶段");
    expect(updated).toContain("交付审查与现场收尾阶段");
    expect(updated).toContain("正式会话交接是独立附加操作");
    expect(updated).not.toContain("legacy body");

    expect(readHashesV2(hashFile)[PATHS.WORKFLOW_GUIDE_FILE]).toBe(
      computeHash(updated),
    );
  });

  describe("receipt repair for files already identical to their template", () => {
    /**
     * Paths whose recorded hash is *expected* to drift: the repository appends
     * its own content after the template is written, so the receipt holds the
     * template's hash while the file on disk is longer. A fix that makes these
     * "match" has broken them.
     */
    const MIXED_OWNERSHIP = [
      FILE_NAMES.AGENTS,
      COPILOT_INSTRUCTIONS_PATH,
      `${DIR_NAMES.WORKFLOW}/config.yaml`,
    ];

    /**
     * Every receipt entry whose recorded hash disagrees with the file at that
     * path. Enumerated from the receipt itself rather than from a list of
     * paths this test already knows about — a check built from what we expect
     * cannot find the entry we did not expect.
     */
    function mismatchedEntries(): string[] {
      const hashes = readHashesV2(hashFilePath());
      return Object.entries(hashes)
        .filter(([relativePath, recorded]) => {
          const full = projectFile(relativePath);
          if (!fs.existsSync(full) || fs.statSync(full).isDirectory()) {
            return false;
          }
          return computeHash(fs.readFileSync(full, "utf-8")) !== recorded;
        })
        .map(([relativePath]) => relativePath)
        .filter((relativePath) => !MIXED_OWNERSHIP.includes(relativePath));
    }

    it("records a hash matching the file for every entry, right after init", async () => {
      await setupProject();
      expect(mismatchedEntries()).toEqual([]);
    });

    it("repairs a poisoned entry for a file that matches its template", async () => {
      await setupProject();

      // Poison one entry with a hash of different content, leaving the file
      // itself pristine. This is the shape found in the fleet audit: the
      // recorded value was another platform's template.
      const hashes = readHashesV2(hashFilePath());
      const victim = MANAGED_FILE;
      const correct = hashes[victim];
      expect(correct).toBeDefined();
      hashes[victim] = computeHash("not what is on disk");
      writeHashesV2(hashFilePath(), hashes);
      expect(mismatchedEntries()).toContain(victim);

      await update({ yes: true });

      // One run is enough. Before this fix the file was classified `unchanged`
      // on every run and skipped, so the entry could never be repaired.
      expect(readHashesV2(hashFilePath())[victim]).toBe(correct);
      expect(mismatchedEntries()).toEqual([]);
    });

    it("does not infer ownership from an identical file without a receipt", async () => {
      await setupProject();

      const hashes = readHashesV2(hashFilePath());
      writeHashesV2(
        hashFilePath(),
        removeHashEntry(hashes, MANAGED_FILE) as Record<string, string>,
      );
      expect(readHashesV2(hashFilePath())[MANAGED_FILE]).toBeUndefined();

      await update({ yes: true });

      expect(readHashesV2(hashFilePath())[MANAGED_FILE]).toBeUndefined();
    });

    it("does not re-hash a file the user actually customized", async () => {
      await setupProject();

      const pristine = readProjectFile(MANAGED_FILE);
      const recorded = readHashesV2(hashFilePath())[MANAGED_FILE];
      expect(recorded).toBe(computeHash(pristine));

      // A real local edit. `update` may offer to overwrite it; declining must
      // leave the receipt describing the template, not the edit — otherwise
      // the repair path has silently blessed a customization.
      const customized = `${pristine}\n# local customization\n`;
      writeProjectFile(MANAGED_FILE, customized);
      vi.mocked(inquirer.prompt).mockResolvedValue({ proceed: false });

      await update({ yes: false });

      expect(readHashesV2(hashFilePath())[MANAGED_FILE]).not.toBe(
        computeHash(customized),
      );
      expect(readProjectFile(MANAGED_FILE)).toBe(customized);
    });

    it("leaves the mixed-ownership paths free to differ from their recorded hash", async () => {
      await setupProject();
      const before = readHashesV2(hashFilePath());

      // Append repo-owned content, exactly as those files acquire it.
      for (const relativePath of MIXED_OWNERSHIP) {
        if (!fs.existsSync(projectFile(relativePath))) continue;
        writeProjectFile(
          relativePath,
          `${readProjectFile(relativePath)}\n# repo-owned addition\n`,
        );
      }

      await update({ yes: true });

      const after = readHashesV2(hashFilePath());
      for (const relativePath of MIXED_OWNERSHIP) {
        if (before[relativePath] === undefined) continue;
        // The recorded hash must still describe the template, not the file.
        expect(after[relativePath]).not.toBe(
          computeHash(readProjectFile(relativePath)),
        );
      }
    });
  });
});
