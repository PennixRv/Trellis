/**
 * Tests for internal helper functions exported from update.ts
 *
 * These test cleanupEmptyDirs and sortMigrationsForExecution
 * to cover command-level behavior that was previously untested.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  cleanupEmptyDirs,
  applyConfigSectionsAdded,
  executeMigrations,
  loadUpdateSkipPaths,
  renameTracesToJournal,
  shouldExcludeFromBackup,
  sortMigrationsForExecution,
} from "../../src/commands/update.js";
import { computeHash, saveHashes } from "../../src/utils/template-hash.js";

describe("additive config section publication", () => {
  let root: string;
  const entry = {
    file: ".trellis/config.yaml",
    sentinel: "new_setting:",
    sectionHeading: "New Setting",
  };
  const bundled = new Map([
    [
      ".trellis/config.yaml",
      "#---\n# New Setting\n#---\n# new_setting: true\n",
    ],
  ]);
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-config-section-"));
    fs.mkdirSync(path.join(root, ".trellis"));
    fs.writeFileSync(
      path.join(root, ".trellis/config.yaml"),
      "# user\r\nunknown: keep\r\n",
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });
  it("retains CRLF, original text and mode while publishing a section atomically", () => {
    const file = path.join(root, entry.file);
    fs.chmodSync(file, 0o640);
    expect(applyConfigSectionsAdded([entry], root, bundled)).toEqual({
      appended: 1,
    });
    const actual = fs.readFileSync(file, "utf8");
    expect(actual).toBe(
      "# user\r\nunknown: keep\r\n\r\n#---\r\n# New Setting\r\n#---\r\n# new_setting: true\r\n",
    );
    if (process.platform !== "win32")
      expect(fs.statSync(file).mode & 0o777).toBe(0o640);
    expect(applyConfigSectionsAdded([entry], root, bundled)).toEqual({
      appended: 0,
    });
  });
  it("propagates a publication failure instead of treating it as an explicit skip", () => {
    const before = fs.readFileSync(path.join(root, entry.file), "utf8");
    vi.spyOn(fs, "renameSync").mockImplementation(() => {
      throw new Error("section publication failed");
    });
    expect(() => applyConfigSectionsAdded([entry], root, bundled)).toThrow(
      /section publication failed/,
    );
    expect(fs.readFileSync(path.join(root, entry.file), "utf8")).toBe(before);
  });
});

// =============================================================================
// cleanupEmptyDirs
// =============================================================================

describe("cleanupEmptyDirs", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-cleanup-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("removes empty subdirectory under managed path", () => {
    // Create .claude/commands/ (empty)
    fs.mkdirSync(path.join(tmpDir, ".claude", "commands"), { recursive: true });
    cleanupEmptyDirs(tmpDir, ".claude/commands");
    expect(fs.existsSync(path.join(tmpDir, ".claude", "commands"))).toBe(false);
  });

  it("does not remove non-empty directory", () => {
    fs.mkdirSync(path.join(tmpDir, ".claude", "commands"), { recursive: true });
    fs.writeFileSync(
      path.join(tmpDir, ".claude", "commands", "file.md"),
      "content",
    );
    cleanupEmptyDirs(tmpDir, ".claude/commands");
    expect(fs.existsSync(path.join(tmpDir, ".claude", "commands"))).toBe(true);
  });

  it("does not remove directories outside managed paths", () => {
    fs.mkdirSync(path.join(tmpDir, "src", "utils"), { recursive: true });
    cleanupEmptyDirs(tmpDir, "src/utils");
    // Should still exist because src/utils is not a managed path
    expect(fs.existsSync(path.join(tmpDir, "src", "utils"))).toBe(true);
  });

  it("does not prune through a parent alias into protected task data", () => {
    const target = path.join(tmpDir, ".trellis/tasks/private");
    fs.mkdirSync(path.join(target, "hooks"), { recursive: true });
    fs.symlinkSync(target, path.join(tmpDir, ".codex"), "dir");
    const errors: unknown[] = [];
    expect(
      cleanupEmptyDirs(tmpDir, ".codex/hooks", (_relative, error) =>
        errors.push(error),
      ),
    ).toBe(0);
    expect(fs.existsSync(path.join(target, "hooks"))).toBe(true);
    expect(String(errors[0])).toMatch(/protected data/);
  });

  it("[CR#1] does not delete managed root directories even if empty", () => {
    // This is the bug that CR#1 identified: .claude itself should never be deleted
    fs.mkdirSync(path.join(tmpDir, ".claude"), { recursive: true });
    cleanupEmptyDirs(tmpDir, ".claude");
    expect(fs.existsSync(path.join(tmpDir, ".claude"))).toBe(true);
  });

  it("[CR#1] does not delete .trellis root even if empty", () => {
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
    cleanupEmptyDirs(tmpDir, ".trellis");
    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(true);
  });

  it("recursively cleans parent directories but stops at root", () => {
    // Create .trellis/scripts/multi_agent/ (all empty)
    fs.mkdirSync(path.join(tmpDir, ".trellis", "scripts", "multi_agent"), {
      recursive: true,
    });
    expect(cleanupEmptyDirs(tmpDir, ".trellis/scripts/multi_agent")).toBe(2);

    // multi_agent and scripts should be removed (both empty)
    expect(
      fs.existsSync(path.join(tmpDir, ".trellis", "scripts", "multi_agent")),
    ).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, ".trellis", "scripts"))).toBe(false);
    // .trellis root must survive
    expect(fs.existsSync(path.join(tmpDir, ".trellis"))).toBe(true);
  });

  it("handles non-existent directory gracefully", () => {
    // Should not throw
    expect(() => cleanupEmptyDirs(tmpDir, ".claude/nonexistent")).not.toThrow();
  });

  it("rejects traversal and dot segments before managed cleanup", () => {
    const userDir = path.join(tmpDir, "user-empty-dir");
    fs.mkdirSync(userDir);

    cleanupEmptyDirs(tmpDir, ".trellis/../user-empty-dir");
    cleanupEmptyDirs(tmpDir, ".trellis/./../user-empty-dir");

    expect(fs.existsSync(userDir)).toBe(true);
  });

  it.skipIf(process.platform === "win32")(
    "does not follow a managed parent symlink outside the project",
    () => {
      const external = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-cleanup-external-"),
      );
      const externalEmpty = path.join(external, "empty");
      fs.mkdirSync(externalEmpty);
      fs.mkdirSync(path.join(tmpDir, ".trellis"));
      fs.symlinkSync(external, path.join(tmpDir, ".trellis", "linked"), "dir");

      try {
        cleanupEmptyDirs(tmpDir, ".trellis/linked/empty");
        expect(fs.existsSync(externalEmpty)).toBe(true);
      } finally {
        fs.rmSync(external, { recursive: true, force: true });
      }
    },
  );
});

// =============================================================================
// loadUpdateSkipPaths — YAML quote handling
// =============================================================================

describe("loadUpdateSkipPaths", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-skip-"));
    fs.mkdirSync(path.join(tmpDir, ".trellis"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("strips double quotes from skip paths", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      'update:\n  skip:\n    - ".claude/commands/"\n',
    );
    const paths = loadUpdateSkipPaths(tmpDir);
    expect(paths).toEqual([".claude/commands/"]);
  });

  it("strips single quotes from skip paths", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "update:\n  skip:\n    - '.claude/commands/'\n",
    );
    const paths = loadUpdateSkipPaths(tmpDir);
    expect(paths).toEqual([".claude/commands/"]);
  });

  it("handles unquoted skip paths", () => {
    fs.writeFileSync(
      path.join(tmpDir, ".trellis", "config.yaml"),
      "update:\n  skip:\n    - .claude/commands/\n",
    );
    const paths = loadUpdateSkipPaths(tmpDir);
    expect(paths).toEqual([".claude/commands/"]);
  });

  it("returns empty array when no config exists", () => {
    const paths = loadUpdateSkipPaths(tmpDir);
    expect(paths).toEqual([]);
  });

  it("reads flow YAML and rejects unreadable rules", () => {
    const file = path.join(tmpDir, ".trellis/config.yaml");
    fs.writeFileSync(file, "update: {skip: [.agents/skills]}\n");
    expect(loadUpdateSkipPaths(tmpDir)).toEqual([".agents/skills"]);
    fs.writeFileSync(file, "update: [");
    expect(() => loadUpdateSkipPaths(tmpDir)).toThrow("Invalid");
  });
});

// =============================================================================
// sortMigrationsForExecution
// =============================================================================

describe("sortMigrationsForExecution", () => {
  it("returns empty array for empty input", () => {
    expect(sortMigrationsForExecution([])).toEqual([]);
  });

  it("puts rename-dir before rename and delete", () => {
    const items = [
      { type: "rename" as const, from: ".claude/a.md", to: ".claude/b.md" },
      { type: "rename-dir" as const, from: ".trellis/old", to: ".trellis/new" },
      { type: "delete" as const, from: ".claude/c.md" },
    ];
    const sorted = sortMigrationsForExecution(items);
    expect(sorted[0].type).toBe("rename-dir");
  });

  it("sorts rename-dir by path depth (deeper first)", () => {
    const items = [
      { type: "rename-dir" as const, from: ".trellis/a", to: ".trellis/x" },
      {
        type: "rename-dir" as const,
        from: ".trellis/a/b/c",
        to: ".trellis/x/y/z",
      },
      { type: "rename-dir" as const, from: ".trellis/a/b", to: ".trellis/x/y" },
    ];
    const sorted = sortMigrationsForExecution(items);
    expect(sorted[0].from).toBe(".trellis/a/b/c"); // depth 4
    expect(sorted[1].from).toBe(".trellis/a/b"); // depth 3
    expect(sorted[2].from).toBe(".trellis/a"); // depth 2
  });

  it("preserves relative order of rename and delete items", () => {
    const items = [
      { type: "rename" as const, from: ".claude/a.md", to: ".claude/b.md" },
      { type: "delete" as const, from: ".claude/c.md" },
      { type: "rename" as const, from: ".claude/d.md", to: ".claude/e.md" },
    ];
    const sorted = sortMigrationsForExecution(items);
    // No rename-dir items, so original order is preserved
    expect(sorted[0].from).toBe(".claude/a.md");
    expect(sorted[1].from).toBe(".claude/c.md");
    expect(sorted[2].from).toBe(".claude/d.md");
  });

  it("does not mutate original array", () => {
    const items = [
      { type: "rename" as const, from: "a", to: "b" },
      { type: "rename-dir" as const, from: "c", to: "d" },
    ];
    const original = [...items];
    sortMigrationsForExecution(items);
    expect(items).toEqual(original);
  });
});

// =============================================================================
// shouldExcludeFromBackup — worktrees + user data must not end up in backups
// =============================================================================

describe("shouldExcludeFromBackup", () => {
  // Platform-native worktree dirs host nested sub-repos spawned by the CLI.
  // Snapshotting them on every update would duplicate gigabytes; they must
  // be excluded regardless of which platform put them there.
  it.each([
    ".claude/worktrees/feature-x/src/main.ts",
    ".cursor/worktrees/bugfix-1/README.md",
    ".gemini/worktrees/exp/file.txt",
    ".factory/worktrees/any/file.md",
  ])("excludes %s (worktrees convention)", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(true);
  });

  it("excludes singular /worktree/ variant", () => {
    expect(shouldExcludeFromBackup(".opencode/worktree/branch/file.ts")).toBe(
      true,
    );
  });

  it.each([
    ".opencode/node_modules/@opencode-ai/sdk/package.json",
    ".trellis/.backup-2026-04-22T10-24-27/.opencode/node_modules/zod/index.js",
  ])("excludes dependency tree %s", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(true);
  });

  it.each([
    ".trellis/workspace/developer/journal-1.md",
    ".trellis/.runtime/update-pending/update-plan.json",
    ".trellis/tasks/04-17-foo/prd.md",
    ".trellis/spec/cli/backend/index.md",
    ".trellis/backlog/idea.md",
    ".trellis/agent-traces/trace.jsonl",
  ])("excludes user data %s", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(true);
  });

  it("excludes previous backups", () => {
    expect(
      shouldExcludeFromBackup(".trellis/.backup-2026-04-20T01-00-00/x"),
    ).toBe(true);
  });

  it.each([
    ".claude/commands/trellis/continue.md",
    ".claude/skills/trellis-check/SKILL.md",
    ".trellis/workflow.md",
    ".trellis/scripts/get_context.py",
    ".agents/skills/trellis-check/SKILL.md",
  ])("includes managed file %s", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(false);
  });

  it("does not treat 'worktrees' as a substring match outside path segments", () => {
    // Files that happen to have "worktree" in their name but aren't inside a
    // worktree dir should still be backed up.
    expect(shouldExcludeFromBackup(".claude/worktree-notes.md")).toBe(false);
  });

  // Windows `path.relative` returns backslash paths. The slash-prefixed
  // exclude patterns (/worktrees/, /tasks/, /spec/, ...) must still match
  // after normalization, otherwise Trellis's native worktree protection
  // silently fails on Windows and `collectAllFiles` descends into nested
  // full project copies (observed in the field: stack-overflow crash on
  // `trellis update --migrate`, late April 2026).
  it.each([
    ".claude\\worktrees\\feat-x\\src\\main.ts",
    ".trellis\\tasks\\04-17-foo\\prd.md",
    ".trellis\\workspace\\dev\\journal-1.md",
    ".opencode\\node_modules\\zod\\index.js",
  ])("excludes Windows-style backslash path %s", (p) => {
    expect(shouldExcludeFromBackup(p)).toBe(true);
  });
});

// =============================================================================
// renameTracesToJournal — 0.2.0 traces→journal migration (data-safety)
// =============================================================================

describe("renameTracesToJournal", () => {
  let tmpDir: string;
  let ws: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-traces-"));
    ws = path.join(tmpDir, "workspace");
    fs.mkdirSync(path.join(ws, "alice"), { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("renames traces-N.md to journal-N.md when no target exists", () => {
    const dev = path.join(ws, "alice");
    fs.writeFileSync(path.join(dev, "traces-1.md"), "trace one");

    const { renamed, skipped } = renameTracesToJournal(ws);

    expect(renamed).toBe(1);
    expect(skipped).toEqual([]);
    expect(fs.existsSync(path.join(dev, "traces-1.md"))).toBe(false);
    expect(fs.readFileSync(path.join(dev, "journal-1.md"), "utf-8")).toBe(
      "trace one",
    );
  });

  it("never overwrites an existing journal target; keeps both and reports it", () => {
    const dev = path.join(ws, "alice");
    fs.writeFileSync(path.join(dev, "traces-1.md"), "old trace");
    // A newer session already created journal-1.md with real history.
    fs.writeFileSync(path.join(dev, "journal-1.md"), "REAL SESSION HISTORY");

    const { renamed, skipped } = renameTracesToJournal(ws);

    expect(renamed).toBe(0);
    expect(skipped).toEqual([path.join(dev, "traces-1.md")]);
    // Existing journal is untouched...
    expect(fs.readFileSync(path.join(dev, "journal-1.md"), "utf-8")).toBe(
      "REAL SESSION HISTORY",
    );
    // ...and the traces file is preserved, not destroyed.
    expect(fs.readFileSync(path.join(dev, "traces-1.md"), "utf-8")).toBe(
      "old trace",
    );
  });

  it("returns zero counts when the workspace dir does not exist", () => {
    expect(renameTracesToJournal(path.join(tmpDir, "nope"))).toEqual({
      renamed: 0,
      skipped: [],
    });
  });

  it("preserves a dangling journal target instead of overwriting its link", () => {
    const dev = path.join(ws, "alice");
    const source = path.join(dev, "traces-1.md");
    const target = path.join(dev, "journal-1.md");
    fs.writeFileSync(source, "original trace");
    fs.symlinkSync("unavailable-journal", target);
    expect(renameTracesToJournal(ws)).toEqual({
      renamed: 0,
      skipped: [source],
    });
    expect(fs.lstatSync(target).isSymbolicLink()).toBe(true);
    expect(fs.readFileSync(source, "utf8")).toBe("original trace");
  });

  it("does not rename files through a linked developer workspace", () => {
    const external = path.join(tmpDir, "external");
    fs.mkdirSync(external);
    fs.writeFileSync(path.join(external, "traces-1.md"), "external history");
    fs.symlinkSync(external, path.join(ws, "linked-developer"));
    renameTracesToJournal(ws);
    expect(fs.readFileSync(path.join(external, "traces-1.md"), "utf8")).toBe(
      "external history",
    );
    expect(fs.existsSync(path.join(external, "journal-1.md"))).toBe(false);
  });
});

// =============================================================================
// rename-dir ownership gate — 🔴-4: never auto-move a user-owned directory
// =============================================================================

import {
  classifyMigrations,
  dirHasManifestEntries,
} from "../../src/commands/update.js";
import type { MigrationItem } from "../../src/types/migration.js";

describe("dirHasManifestEntries", () => {
  it("is true when the manifest tracks a file under the dir", () => {
    expect(
      dirHasManifestEntries(".windsurf/workflows", {
        ".windsurf/workflows/a.md": "hash",
      }),
    ).toBe(true);
  });

  it("is true on an exact key match", () => {
    expect(dirHasManifestEntries("AGENTS.md", { "AGENTS.md": "h" })).toBe(true);
  });

  it("is false when nothing under the dir is tracked", () => {
    expect(
      dirHasManifestEntries(".windsurf/workflows", {
        ".claude/settings.json": "h",
      }),
    ).toBe(false);
  });

  it("does not match a sibling dir that shares a prefix string", () => {
    // ".devin" must not match ".devinX/..."
    expect(dirHasManifestEntries(".devin", { ".devinX/a.md": "h" })).toBe(
      false,
    );
  });
});

describe("classifyMigrations rename-dir ownership gate", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-renamedir-"));
    // A user-owned .windsurf/workflows that Trellis never created.
    fs.mkdirSync(path.join(tmpDir, ".windsurf", "workflows"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(tmpDir, ".windsurf", "workflows", "user.md"),
      "user workflow",
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const migration: MigrationItem[] = [
    { type: "rename-dir", from: ".windsurf/workflows", to: ".devin/workflows" },
  ];

  it("skips (never auto-moves) an unowned source dir when the target is absent", () => {
    const result = classifyMigrations(migration, tmpDir, {}, new Map());
    expect(result.auto).toHaveLength(0);
    expect(result.skip).toHaveLength(1);
    expect(result.skip[0].from).toBe(".windsurf/workflows");
  });

  it("preserves mixed source trees even when a single file is tracked", () => {
    const hashes = {
      ".windsurf/workflows/user.md": computeHash("user workflow"),
    };
    fs.writeFileSync(
      path.join(tmpDir, ".windsurf/workflows/extra.md"),
      "foreign",
    );
    expect(
      classifyMigrations(migration, tmpDir, hashes, new Map()).auto,
    ).toHaveLength(0);
  });

  it("auto-migrates a completely owned source directory", () => {
    const hashes = {
      ".windsurf/workflows/user.md": computeHash("user workflow"),
    };
    const result = classifyMigrations(migration, tmpDir, hashes, new Map());
    expect(result.skip).toHaveLength(0);
    expect(result.auto).toHaveLength(1);
    expect(result.auto[0].to).toBe(".devin/workflows");
  });

  it.each(["node_modules", "tasks", "workspace"])(
    "does not treat a target containing excluded %s data as empty",
    (name) => {
      const target = path.join(tmpDir, ".devin/workflows", name);
      fs.mkdirSync(target, { recursive: true });
      fs.writeFileSync(path.join(target, "user.txt"), "keep");
      const result = classifyMigrations(migration, tmpDir, {}, new Map());
      expect(result.auto).toHaveLength(0);
      expect(result.conflict).toHaveLength(1);
    },
  );

  it.each(["file", "directory", "dangling"])(
    "preserves an existing target containing a %s symlink",
    (kind) => {
      const target = path.join(tmpDir, ".devin/workflows");
      fs.mkdirSync(target, { recursive: true });
      const linked = path.join(tmpDir, kind);
      if (kind === "file") fs.writeFileSync(linked, "keep");
      if (kind === "directory") fs.mkdirSync(linked);
      fs.symlinkSync(linked, path.join(target, "alias"));
      const result = classifyMigrations(migration, tmpDir, {}, new Map());
      expect(result.auto).toHaveLength(0);
      expect(result.conflict).toHaveLength(1);
    },
  );

  it("does not delete an unknown source just because the target is canonical", () => {
    const target = ".devin/workflows/canonical.md";
    fs.mkdirSync(path.dirname(path.join(tmpDir, target)), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, target), "canonical");
    const result = classifyMigrations(
      migration,
      tmpDir,
      {},
      new Map([[target, "canonical"]]),
    );
    expect(result.auto).toHaveLength(0);
    expect(result.conflict).toHaveLength(1);
  });

  it("keeps tracked sources missing a canonical replacement", () => {
    const target = ".devin/workflows/canonical.md";
    fs.mkdirSync(path.dirname(path.join(tmpDir, target)), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, target), "canonical");
    const hashes = {
      ".windsurf/workflows/user.md": computeHash("user workflow"),
    };
    expect(
      classifyMigrations(
        migration,
        tmpDir,
        hashes,
        new Map([[target, "canonical"]]),
      ).conflict,
    ).toEqual(migration);
  });

  it.each(["source", "target"])(
    "rechecks the %s deletion side immediately before applying",
    async (side) => {
      const source = ".windsurf/workflows/user.md";
      const target = ".devin/workflows/user.md";
      const hashes = { [source]: computeHash("user workflow") };
      fs.mkdirSync(path.dirname(path.join(tmpDir, target)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(tmpDir, target), "canonical");
      fs.mkdirSync(path.join(tmpDir, ".trellis"));
      saveHashes(tmpDir, hashes);
      const templates = new Map([[target, "canonical"]]);
      const classified = classifyMigrations(
        migration,
        tmpDir,
        hashes,
        templates,
      );
      expect(classified.auto).toHaveLength(1);
      const changed =
        side === "source"
          ? ".windsurf/workflows/notes.md"
          : ".devin/workflows/notes.md";
      fs.writeFileSync(path.join(tmpDir, changed), "new user data");
      await expect(
        executeMigrations(classified, tmpDir, { force: true }, templates),
      ).rejects.toThrow(/migration.*changed|unsafe.*migration/i);
      expect(fs.readFileSync(path.join(tmpDir, source), "utf-8")).toBe(
        "user workflow",
      );
      expect(fs.readFileSync(path.join(tmpDir, target), "utf-8")).toBe(
        "canonical",
      );
      expect(fs.readFileSync(path.join(tmpDir, changed), "utf-8")).toBe(
        "new user data",
      );
    },
  );

  it.each(["rename-target", "rename-source", "delete-source"])(
    "does not reuse original force consent after the %s file changes",
    async (scenario) => {
      const source = ".windsurf/workflows/old.md";
      const target = ".windsurf/workflows/new.md";
      const original = "installed source";
      const sourceFile = path.join(tmpDir, source);
      const targetFile = path.join(tmpDir, target);
      fs.writeFileSync(sourceFile, original);
      const hashes = { [source]: computeHash(original) };
      fs.mkdirSync(path.join(tmpDir, ".trellis"));
      saveHashes(tmpDir, hashes);
      const templates = new Map([[target, "current template"]]);
      const classified = classifyMigrations(
        [
          scenario === "delete-source"
            ? { type: "delete", from: source }
            : { type: "rename", from: source, to: target },
        ],
        tmpDir,
        hashes,
        templates,
      );
      expect(classified.auto).toHaveLength(1);
      const changedFile =
        scenario === "rename-target" ? targetFile : sourceFile;
      fs.writeFileSync(changedFile, "new user data");
      await expect(
        executeMigrations(classified, tmpDir, { force: true }, templates),
      ).rejects.toThrow(/migration.*changed|unsafe.*migration/i);
      expect(fs.readFileSync(sourceFile, "utf8")).toBe(
        scenario === "rename-target" ? original : "new user data",
      );
      if (scenario === "rename-target")
        expect(fs.readFileSync(targetFile, "utf8")).toBe("new user data");
      else expect(fs.existsSync(targetFile)).toBe(false);
    },
  );

  it("rejects a file migration through a source alias without reading or deleting protected user data", () => {
    const source = ".windsurf/workflows/old.md";
    const original = path.join(tmpDir, "user-data.txt");
    fs.writeFileSync(original, "preserve original user bytes");
    fs.symlinkSync(original, path.join(tmpDir, source));
    expect(() =>
      classifyMigrations(
        [{ type: "delete", from: source }],
        tmpDir,
        { [source]: computeHash("preserve original user bytes") },
        new Map(),
      ),
    ).toThrow("Unsafe migration file object");
    expect(fs.readFileSync(original, "utf8")).toBe(
      "preserve original user bytes",
    );
    expect(fs.lstatSync(path.join(tmpDir, source)).isSymbolicLink()).toBe(true);
  });

  it.each(["file", "directory"])(
    "executes the complete declared %s migration chain when the intermediate source is initially absent",
    async (kind) => {
      const source = ".windsurf/workflows/chain/old.md";
      const intermediate = ".devin/workflows/chain/old.md";
      const final = ".devin/workflows/final.md";
      fs.mkdirSync(path.dirname(path.join(tmpDir, source)), {
        recursive: true,
      });
      fs.writeFileSync(path.join(tmpDir, source), "original chain payload");
      fs.mkdirSync(path.join(tmpDir, ".trellis"));
      const hashes = { [source]: computeHash("original chain payload") };
      saveHashes(tmpDir, hashes);
      const migrations: MigrationItem[] = [
        kind === "directory"
          ? {
              type: "rename-dir",
              from: ".windsurf/workflows/chain",
              to: ".devin/workflows/chain",
            }
          : { type: "rename", from: source, to: intermediate },
        { type: "rename", from: intermediate, to: final },
      ];
      const templates = new Map([[final, "current template"]]);
      const classified = classifyMigrations(
        migrations,
        tmpDir,
        hashes,
        templates,
      );
      const result = await executeMigrations(
        classified,
        tmpDir,
        { force: true },
        templates,
      );
      expect(result.renamed).toBe(2);
      expect(fs.readFileSync(path.join(tmpDir, final), "utf8")).toBe(
        "original chain payload",
      );
      expect(fs.existsSync(path.join(tmpDir, intermediate))).toBe(false);
      expect(fs.existsSync(path.join(tmpDir, source))).toBe(false);
      expect(
        JSON.parse(
          fs.readFileSync(
            path.join(tmpDir, ".trellis/.template-hashes.json"),
            "utf8",
          ),
        ).hashes,
      ).toEqual({
        [final]: computeHash("original chain payload"),
      });
    },
  );

  it("consumes repeated declarations once and follows all three hops without adopting an unrelated newly appeared source", async () => {
    fs.mkdirSync(path.join(tmpDir, ".trellis"));
    const source = ".windsurf/workflows/a.md";
    const second = ".windsurf/workflows/b.md";
    const third = ".windsurf/workflows/c.md";
    const final = ".windsurf/workflows/d.md";
    const unrelated = ".windsurf/workflows/unrelated.md";
    fs.writeFileSync(path.join(tmpDir, source), "chain payload");
    const hashes = { [source]: computeHash("chain payload") };
    saveHashes(tmpDir, hashes);
    const first: MigrationItem = { type: "rename", from: source, to: second };
    const migrations: MigrationItem[] = [
      first,
      { ...first },
      { type: "rename", from: second, to: third },
      { type: "rename", from: third, to: final },
      { type: "delete", from: unrelated },
    ];
    const templates = new Map([[final, "current template"]]);
    const classified = classifyMigrations(
      migrations,
      tmpDir,
      hashes,
      templates,
    );
    fs.writeFileSync(path.join(tmpDir, unrelated), "appeared after preview");
    const result = await executeMigrations(
      classified,
      tmpDir,
      { force: true },
      templates,
    );
    expect(result.renamed).toBe(3);
    expect(result.skipped).toBe(1);
    expect(fs.readFileSync(path.join(tmpDir, final), "utf8")).toBe(
      "chain payload",
    );
    expect(fs.readFileSync(path.join(tmpDir, unrelated), "utf8")).toBe(
      "appeared after preview",
    );
    expect(fs.existsSync(path.join(tmpDir, third))).toBe(false);
    expect(fs.existsSync(path.join(tmpDir, second))).toBe(false);
  });

  it("does not inspect protected destination history for an unrelated absent migration source", () => {
    const history = path.join(tmpDir, ".trellis/workspace/dev/journal-1.md");
    fs.mkdirSync(path.dirname(history), { recursive: true });
    fs.writeFileSync(history, "private history outside this migration's work");
    const read = vi.spyOn(fs, "readFileSync");
    try {
      const result = classifyMigrations(
        [
          {
            type: "rename-dir",
            from: ".trellis/agent-traces",
            to: ".trellis/workspace",
          },
        ],
        tmpDir,
        {},
        new Map(),
      );
      expect(result.skip).toHaveLength(1);
      expect(
        read.mock.calls.some(([target]) => String(target) === history),
      ).toBe(false);
    } finally {
      read.mockRestore();
    }
  });

  it("rejects a changed future-hop destination before the first move", async () => {
    fs.mkdirSync(path.join(tmpDir, ".trellis"));
    const source = ".windsurf/workflows/a.md";
    const intermediate = ".windsurf/workflows/b.md";
    const final = ".windsurf/workflows/c.md";
    fs.writeFileSync(path.join(tmpDir, source), "original source");
    const hashes = { [source]: computeHash("original source") };
    saveHashes(tmpDir, hashes);
    const templates = new Map([[final, "current template"]]);
    const plan = classifyMigrations(
      [
        { type: "rename", from: source, to: intermediate },
        { type: "rename", from: intermediate, to: final },
      ],
      tmpDir,
      hashes,
      templates,
    );
    fs.writeFileSync(path.join(tmpDir, final), "new user destination");
    await expect(
      executeMigrations(plan, tmpDir, { force: true }, templates),
    ).rejects.toThrow(/migration.*changed/i);
    expect(fs.readFileSync(path.join(tmpDir, source), "utf8")).toBe(
      "original source",
    );
    expect(fs.existsSync(path.join(tmpDir, intermediate))).toBe(false);
    expect(fs.readFileSync(path.join(tmpDir, final), "utf8")).toBe(
      "new user destination",
    );
  });

  it("does not impose future-hop write checks when skip-all declines the producing move", async () => {
    fs.mkdirSync(path.join(tmpDir, ".trellis"));
    const source = ".windsurf/workflows/a.md";
    const intermediate = ".windsurf/workflows/b.md";
    const final = ".windsurf/workflows/c.md";
    fs.writeFileSync(path.join(tmpDir, source), "user-customized source");
    const hashes = { [source]: computeHash("original installed source") };
    saveHashes(tmpDir, hashes);
    const templates = new Map([[final, "current template"]]);
    const plan = classifyMigrations(
      [
        { type: "rename", from: source, to: intermediate },
        { type: "rename", from: intermediate, to: final },
      ],
      tmpDir,
      hashes,
      templates,
    );
    expect(plan.confirm).toHaveLength(1);
    fs.writeFileSync(
      path.join(tmpDir, final),
      "new unrelated user destination",
    );
    const result = await executeMigrations(
      plan,
      tmpDir,
      { skipAll: true },
      templates,
    );
    expect(result.renamed).toBe(0);
    expect(result.skipped).toBe(2);
    expect(fs.readFileSync(path.join(tmpDir, source), "utf8")).toBe(
      "user-customized source",
    );
    expect(fs.readFileSync(path.join(tmpDir, final), "utf8")).toBe(
      "new unrelated user destination",
    );
    expect(fs.existsSync(path.join(tmpDir, intermediate))).toBe(false);
  });
});
