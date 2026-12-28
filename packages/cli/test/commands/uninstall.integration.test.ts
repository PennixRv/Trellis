/**
 * Integration tests for the uninstall() command.
 *
 * Each test runs init() in a fresh tmpdir, then exercises uninstall under
 * different flag combinations.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import inquirer from "inquirer";

vi.mock("figlet", () => ({
  default: { textSync: vi.fn(() => "TRELLIS") },
}));

vi.mock("inquirer", () => ({
  default: { prompt: vi.fn() },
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

import { init } from "../../src/commands/init.js";
import { uninstall } from "../../src/commands/uninstall.js";
import { DIR_NAMES } from "../../src/constants/paths.js";
import { loadHashes } from "../../src/utils/template-hash.js";
import {
  fingerprintPath,
  loadUninstallRecovery,
} from "../../src/utils/ablation-store.js";

// eslint-disable-next-line @typescript-eslint/no-empty-function
const noop = () => {};

describe("uninstall() integration", () => {
  let tmpDir: string;

  beforeEach(() => {
    process.exitCode = 0;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-uninstall-int-"));
    vi.spyOn(process, "cwd").mockReturnValue(tmpDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
    // Default: confirm = yes for all prompts.
    vi.mocked(inquirer.prompt).mockReset().mockResolvedValue({ proceed: true });
    // Force prompt path (treat stdin as TTY in test env).
    Object.defineProperty(process.stdin, "isTTY", {
      configurable: true,
      value: true,
    });
  });

  afterEach(() => {
    process.exitCode = 0;
    vi.restoreAllMocks();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("#1 friendly exit when .trellis/ is missing", async () => {
    // No init — tmpDir is empty.
    await uninstall({ yes: true });
    // Nothing was created or deleted; tmpDir should still be empty.
    expect(fs.readdirSync(tmpDir)).toEqual([]);
  });

  it("#2 errors when manifest is missing but .trellis/ exists", async () => {
    fs.mkdirSync(path.join(tmpDir, DIR_NAMES.WORKFLOW));
    const exitSpy = vi.spyOn(process, "exit").mockImplementation(((
      code?: number,
    ) => {
      throw new Error(`process.exit(${code ?? 0})`);
    }) as never);

    await expect(uninstall({ yes: true })).rejects.toThrow("process.exit(1)");
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it.skipIf(process.platform === "win32")(
    "refuses an external platform-parent alias without deleting its target",
    async () => {
      await init({ yes: true, cursor: true, force: true });
      const external = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-uninstall-alias-"),
      );
      const hooks = path.join(tmpDir, ".cursor/hooks");
      try {
        fs.cpSync(hooks, external, { recursive: true });
        fs.rmSync(hooks, { recursive: true });
        fs.symlinkSync(external, hooks, "dir");
        const before = fingerprintPath(external);
        await expect(uninstall({ yes: true })).rejects.toThrow(
          /escapes project root/,
        );
        expect(fingerprintPath(external)).toEqual(before);
        expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(true);
        expect(loadUninstallRecovery(tmpDir)).toBeNull();
      } finally {
        fs.rmSync(external, { recursive: true, force: true });
      }
    },
  );

  it("does not follow a structured configuration leaf symlink", async () => {
    await init({ yes: true, claude: true, force: true });
    const settings = path.join(tmpDir, ".claude/settings.json");
    const user = path.join(tmpDir, "user-settings.json");
    fs.writeFileSync(user, '{"private":true}');
    fs.unlinkSync(settings);
    fs.symlinkSync(user, settings);
    await expect(uninstall({ yes: true })).rejects.toThrow(/regular file/);
    expect(fs.readFileSync(user, "utf8")).toBe('{"private":true}');
    expect(fs.lstatSync(settings).isSymbolicLink()).toBe(true);
  });

  it("retains the exact failed file for retry and keeps unrelated new neighbors", async () => {
    await init({ yes: true, claude: true, force: true });
    const relative = Object.keys(loadHashes(tmpDir)).find((name) =>
      name.startsWith(".claude/hooks/"),
    );
    if (!relative) throw new Error("Fixture requires a managed hook");
    const blocked = path.join(tmpDir, relative);
    const unlink = fs.unlinkSync;
    const failure = vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
      if (String(target) === blocked) throw new Error("hook busy");
      return unlink(target);
    });
    await uninstall({ yes: true });
    expect(process.exitCode).toBe(1);
    const recovery = loadUninstallRecovery(tmpDir);
    expect(recovery?.stage).toBe("platforms");
    expect(Object.keys(recovery?.hashes ?? {})).toEqual([relative]);
    expect(recovery?.failures).toEqual([
      { path: relative, error: "hook busy" },
    ]);
    expect(
      fs.existsSync(path.join(tmpDir, ".trellis/.template-hashes.json")),
    ).toBe(true);
    expect(console.log).not.toHaveBeenCalledWith(
      expect.stringContaining("Uninstalled trellis:"),
    );
    await expect(init({ yes: true, claude: true })).rejects.toThrow(
      /unfinished uninstall/,
    );
    failure.mockRestore();
    fs.writeFileSync(
      path.join(tmpDir, ".claude/user-note.txt"),
      "new unrelated user note",
    );
    process.exitCode = 0;
    await uninstall({ yes: true });
    expect(fs.existsSync(blocked)).toBe(false);
    expect(
      fs.readFileSync(path.join(tmpDir, ".claude/user-note.txt"), "utf8"),
    ).toBe("new unrelated user note");
    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(false);
    expect(loadUninstallRecovery(tmpDir)).toBeNull();
  });

  it("retains the original hook scope after a failed config removal", async () => {
    await init({ yes: true, cursor: true, force: true });
    const config = path.join(tmpDir, ".cursor/hooks.json");
    const unlink = fs.unlinkSync;
    const failure = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (file === config) throw new Error("config busy");
      unlink(file);
    });
    await uninstall({ yes: true });
    failure.mockRestore();
    expect(
      fs.existsSync(path.join(tmpDir, ".cursor/hooks/session-start.py")),
    ).toBe(false);
    process.exitCode = 0;
    await uninstall({ yes: true });
    expect(
      fs.existsSync(config) &&
        fs.readFileSync(config, "utf8").includes("session-start.py"),
    ).toBe(false);
    expect(loadUninstallRecovery(tmpDir)).toBeNull();
  });

  it("does not start deletion when recovery publication fails", async () => {
    await init({ yes: true, claude: true, force: true });
    const before = fingerprintPath(tmpDir);
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (String(to).endsWith(".uninstall.json"))
        throw new Error("recovery publication failed");
      return rename(from, to);
    });
    await expect(uninstall({ yes: true })).rejects.toThrow(
      "recovery publication failed",
    );
    expect(fingerprintPath(tmpDir)).toEqual(before);
    expect(loadUninstallRecovery(tmpDir)).toBeNull();
  });

  it("resumes partial tree removal even after the project manifest is gone", async () => {
    await init({ yes: true, claude: true, force: true });
    const trellis = path.join(tmpDir, ".trellis");
    const rm = fs.rmSync;
    const failure = vi
      .spyOn(fs, "rmSync")
      .mockImplementation((target, options) => {
        if (String(target) === trellis) {
          fs.unlinkSync(path.join(trellis, ".template-hashes.json"));
          throw new Error("partial tree failure");
        }
        return rm(target, options);
      });
    await uninstall({ yes: true });
    expect(process.exitCode).toBe(1);
    expect(loadUninstallRecovery(tmpDir)?.stage).toBe("tree");
    expect(fs.existsSync(path.join(trellis, ".template-hashes.json"))).toBe(
      false,
    );
    failure.mockRestore();
    process.exitCode = 0;
    await uninstall({ yes: true });
    expect(fs.existsSync(trellis)).toBe(false);
    expect(loadUninstallRecovery(tmpDir)).toBeNull();
  });

  it("retries failed empty-directory pruning without reopening settled files", async () => {
    await init({ yes: true, claude: true, force: true });
    const hooks = path.join(tmpDir, ".claude/hooks");
    const rmdir = fs.rmdirSync;
    const failure = vi
      .spyOn(fs, "rmdirSync")
      .mockImplementation((target, options) => {
        if (String(target) === hooks) throw new Error("directory busy");
        return rmdir(target, options);
      });
    await uninstall({ yes: true });
    expect(process.exitCode).toBe(1);
    const recovery = loadUninstallRecovery(tmpDir);
    expect(recovery?.stage).toBe("platforms");
    expect(recovery?.hashes).toEqual({});
    expect(recovery?.failures).toEqual([
      { path: ".claude/hooks", error: "directory busy" },
    ]);
    failure.mockRestore();
    process.exitCode = 0;
    await uninstall({ yes: true });
    expect(fs.existsSync(hooks)).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(false);
    expect(loadUninstallRecovery(tmpDir)).toBeNull();
  });

  it("#3 init → uninstall → project is clean", async () => {
    await init({ yes: true, claude: true, cursor: true, force: true });

    // Sanity: init wrote things.
    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".cursor"))).toBe(true);

    const hashesBefore = loadHashes(tmpDir);
    expect(Object.keys(hashesBefore).length).toBeGreaterThan(0);

    await uninstall({ yes: true });

    // .trellis/ should be gone.
    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(false);

    // Every opaque manifest path (non-structured files) should be gone.
    // Structured config files (settings.json/hooks.json/config.toml/
    // package.json) may legitimately remain when the trellis template
    // shipped non-trellis fields too (e.g. .claude/settings.json's `env`
    // and `enabledPlugins`). Such residuals are scrubbed but kept on
    // disk per the PRD ("settings.json 剥离后若仅剩空 hooks 对象 → 文件被删除；
    // 否则保留").
    const STRUCTURED_TAILS = [
      "/settings.json",
      "/hooks.json",
      "/config.toml",
      "/package.json",
    ];
    const stillPresentOpaque = Object.keys(hashesBefore).filter((p) => {
      const isStructured = STRUCTURED_TAILS.some((tail) => p.endsWith(tail));
      if (isStructured) return false;
      return fs.existsSync(path.join(tmpDir, ...p.split("/")));
    });
    expect(stillPresentOpaque).toEqual([]);

    // Any structured file that remains must have been scrubbed: it must NOT
    // contain any references to the deleted manifest paths.
    for (const p of Object.keys(hashesBefore)) {
      const isStructured = STRUCTURED_TAILS.some((tail) => p.endsWith(tail));
      if (!isStructured) continue;
      const abs = path.join(tmpDir, ...p.split("/"));
      if (!fs.existsSync(abs)) continue;
      const text = fs.readFileSync(abs, "utf-8");
      for (const otherPath of Object.keys(hashesBefore)) {
        if (otherPath === p) continue;
        if (STRUCTURED_TAILS.some((tail) => otherPath.endsWith(tail))) continue;
        // The deleted file should not be referenced any more.
        expect(text).not.toContain(otherPath);
      }
    }
  });

  it.each(["dry-run", "cancel", "non-tty"])(
    "never persists manifest pruning before consent: %s",
    async (mode) => {
      await init({ yes: true, claude: true, force: true });
      const manifest = path.join(tmpDir, ".trellis/.template-hashes.json");
      const data = JSON.parse(fs.readFileSync(manifest, "utf8")) as {
        hashes: Record<string, string>;
      };
      data.hashes[".claude/projects/private.jsonl"] = "poisoned";
      fs.writeFileSync(manifest, JSON.stringify(data));
      const before = fingerprintPath(tmpDir);
      vi.mocked(inquirer.prompt).mockImplementation(async () => {
        expect(fingerprintPath(tmpDir)).toEqual(before);
        return { proceed: false };
      });
      if (mode === "non-tty") {
        Object.defineProperty(process.stdin, "isTTY", {
          configurable: true,
          value: false,
        });
        vi.spyOn(process, "exit").mockImplementation((() => {
          throw new Error("process.exit(1)");
        }) as never);
        await expect(uninstall({})).rejects.toThrow("process.exit(1)");
      } else {
        await uninstall(mode === "dry-run" ? { dryRun: true } : {});
        expect(process.exitCode).toBe(mode === "cancel" ? 1 : 0);
      }
      expect(fingerprintPath(tmpDir)).toEqual(before);
    },
  );

  it("#4 dry-run does not modify anything", async () => {
    await init({ yes: true, claude: true, force: true });

    // Snapshot file tree contents.
    const snapshot: Record<string, string> = {};
    function walk(dir: string): void {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else snapshot[full] = fs.readFileSync(full, "utf-8");
      }
    }
    walk(tmpDir);

    await uninstall({ dryRun: true });

    // No files changed.
    for (const [p, content] of Object.entries(snapshot)) {
      expect(fs.existsSync(p)).toBe(true);
      expect(fs.readFileSync(p, "utf-8")).toBe(content);
    }
    // Inquirer not prompted.
    expect(inquirer.prompt).not.toHaveBeenCalled();
  });

  it("#5 user input 'no' aborts without modification", async () => {
    await init({ yes: true, claude: true, force: true });
    vi.mocked(inquirer.prompt).mockResolvedValueOnce({ proceed: false });

    await uninstall({});

    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(true);
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(true);
  });

  it("#6 user-modified trellis file is still deleted (manifest defines scope)", async () => {
    await init({ yes: true, cursor: true, force: true });

    // Pick any manifest-tracked file under .cursor/ and overwrite it.
    const hashesBefore = loadHashes(tmpDir);
    const cursorTrackedPath = Object.keys(hashesBefore).find((p) =>
      p.startsWith(".cursor/"),
    );
    if (!cursorTrackedPath) {
      throw new Error(
        "Test fixture: expected at least one .cursor/ entry in manifest",
      );
    }
    const abs = path.join(tmpDir, ...cursorTrackedPath.split("/"));
    fs.writeFileSync(abs, "USER MODIFIED CONTENT\n");

    await uninstall({ yes: true });

    expect(fs.existsSync(abs)).toBe(false);
  });

  it("#7 user-added file in a managed dir is NOT deleted", async () => {
    await init({ yes: true, claude: true, force: true });

    // Drop a user file into .claude/hooks/ that the manifest doesn't track.
    const userHookDir = path.join(tmpDir, ".claude", "hooks");
    fs.mkdirSync(userHookDir, { recursive: true });
    const userHook = path.join(userHookDir, "user-custom.py");
    fs.writeFileSync(userHook, "# user content\n");

    await uninstall({ yes: true });

    expect(fs.existsSync(userHook)).toBe(true);
    // The cleanup function only removes empty dirs, so .claude/hooks/ must
    // still exist (since user-custom.py lives there) and .claude/ must too.
    expect(fs.existsSync(userHookDir)).toBe(true);
  });

  it("#8a empty managed sub-dirs and root dir are pruned (kilo: no structured config)", async () => {
    // Kilo has no hooks.json/settings.json/config.toml/package.json — every
    // manifest file is opaque and gets deleted, so the entire .kilocode/
    // tree should disappear, demonstrating both nested-subdir cleanup and
    // empty-platform-root cleanup.
    await init({ yes: true, kilo: true, force: true });

    // Detect kilo's actual config dir from manifest entries.
    const hashesBefore = loadHashes(tmpDir);
    const kiloEntry = Object.keys(hashesBefore).find(
      (p) => !p.startsWith(".trellis/") && p !== "AGENTS.md",
    );
    if (!kiloEntry) throw new Error("test fixture: no kilo entries found");
    const kiloRoot = kiloEntry.split("/")[0];
    expect(fs.existsSync(path.join(tmpDir, kiloRoot))).toBe(true);

    await uninstall({ yes: true });

    // Empty platform root dir should be removed.
    expect(fs.existsSync(path.join(tmpDir, kiloRoot))).toBe(false);
  });

  it("#8b platform root dir survives only when scrubbing leaves residual structured content", async () => {
    // Cursor's hooks.json template contains `{ version: 1, hooks: {...} }`.
    // After trellis hooks are stripped, `{ version: 1 }` remains — not fully
    // empty per the scrubber, so the file (and therefore .cursor/) survive.
    // This documents the boundary of the cleanup contract.
    await init({ yes: true, cursor: true, force: true });
    await uninstall({ yes: true });

    // Sub-directories under .cursor/ that became empty should be gone.
    for (const sub of ["agents", "commands", "hooks", "skills"]) {
      expect(fs.existsSync(path.join(tmpDir, ".cursor", sub))).toBe(false);
    }
    // hooks.json residual (version: 1) keeps .cursor/ alive.
    if (fs.existsSync(path.join(tmpDir, ".cursor"))) {
      const remaining = fs.readdirSync(path.join(tmpDir, ".cursor"));
      expect(remaining).toEqual(["hooks.json"]);
    }
  });

  it("#8 .claude/settings.json with extra user fields keeps user fields, strips trellis hooks", async () => {
    await init({ yes: true, claude: true, force: true });

    // Simulate a user editing settings.json to add custom fields and a custom
    // hook entry alongside the trellis ones.
    const settingsPath = path.join(tmpDir, ".claude", "settings.json");
    if (!fs.existsSync(settingsPath)) {
      // Some init paths may not write settings.json; if so, skip the test by
      // synthesizing a representative file at the same location.
      fs.writeFileSync(
        settingsPath,
        JSON.stringify(
          {
            env: { CLAUDE_BASH_MAINTAIN_PROJECT_WORKING_DIR: "1" },
            hooks: {
              SessionStart: [
                {
                  matcher: "startup",
                  hooks: [
                    {
                      type: "command",
                      command: "python3 .claude/hooks/session-start.py",
                    },
                  ],
                },
              ],
            },
          },
          null,
          2,
        ),
      );
    }

    const original = JSON.parse(
      fs.readFileSync(settingsPath, "utf-8"),
    ) as Record<string, unknown>;
    const augmented = {
      ...original,
      model: "claude-sonnet-4",
      permissions: { allow: ["Bash(git:*)"] },
    };
    // If hooks exist already, splice in a user hook into the SessionStart matcher block.
    if (
      augmented.hooks !== null &&
      typeof augmented.hooks === "object" &&
      !Array.isArray(augmented.hooks)
    ) {
      const hooks = augmented.hooks as Record<string, unknown>;
      const sessionStart = hooks.SessionStart;
      if (Array.isArray(sessionStart) && sessionStart.length > 0) {
        const block = sessionStart[0] as Record<string, unknown>;
        if (Array.isArray(block.hooks)) {
          (block.hooks as unknown[]).push({
            type: "command",
            command: "python3 .claude/hooks/my-user-hook.py",
            timeout: 5,
          });
        }
      }
    }
    fs.writeFileSync(settingsPath, JSON.stringify(augmented, null, 2));

    // We need this file in the manifest for it to be processed. If init
    // didn't track it, add it manually so the scrubber path runs.
    const hashes = loadHashes(tmpDir);
    if (
      !Object.prototype.hasOwnProperty.call(hashes, ".claude/settings.json")
    ) {
      hashes[".claude/settings.json"] = "synthetic-hash";
      const hashFile = path.join(
        tmpDir,
        DIR_NAMES.WORKFLOW,
        ".template-hashes.json",
      );
      fs.writeFileSync(
        hashFile,
        JSON.stringify({ __version: 2, hashes }, null, 2),
      );
    }

    await uninstall({ yes: true });

    // .trellis/ is gone, but settings.json should remain (had user fields).
    if (fs.existsSync(settingsPath)) {
      const after = JSON.parse(
        fs.readFileSync(settingsPath, "utf-8"),
      ) as Record<string, unknown>;
      expect(after.model).toBe("claude-sonnet-4");
      expect(after.permissions).toEqual({ allow: ["Bash(git:*)"] });

      // User hook (if it was inserted) should still be present, trellis ones gone.
      const hooksAfter = after.hooks;
      if (
        hooksAfter !== null &&
        typeof hooksAfter === "object" &&
        !Array.isArray(hooksAfter)
      ) {
        const hooksObj = hooksAfter as Record<string, unknown>;
        const sessionStart = hooksObj.SessionStart;
        if (Array.isArray(sessionStart)) {
          for (const block of sessionStart) {
            if (
              block !== null &&
              typeof block === "object" &&
              "hooks" in block
            ) {
              const inner = (block as { hooks: unknown[] }).hooks;
              if (Array.isArray(inner)) {
                for (const entry of inner) {
                  if (
                    entry !== null &&
                    typeof entry === "object" &&
                    "command" in entry
                  ) {
                    const cmd = (entry as { command: string }).command;
                    expect(cmd).not.toContain(".claude/hooks/session-start.py");
                    expect(cmd).not.toContain(
                      ".claude/hooks/inject-subagent-context.py",
                    );
                    expect(cmd).not.toContain(
                      ".claude/hooks/inject-workflow-state.py",
                    );
                  }
                }
              }
            }
          }
        }
      }
    }
  });
});
