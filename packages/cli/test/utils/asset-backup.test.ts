import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { Command } from "commander";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assetBackupScope,
  bindAssetUpdate,
  createAssetBackup,
  listAssetBackups,
  loadAssetBackup,
  planAssetRestore,
  pruneAssetBackups,
  restoreAssetBackup,
  withAssetMaintenance,
  prepareAssetUpdate,
  executeAssetUpdate,
  type AssetUpdateStep,
} from "../../src/utils/asset-backup.js";
import {
  expectedFileFingerprint,
  fingerprintPath,
} from "../../src/utils/ablation-store.js";
import {
  TRELLIS_BLOCK_START,
  TRELLIS_BLOCK_END,
  cleanupEmptyDirs,
} from "../../src/utils/managed-paths.js";
import {
  computeHash,
  loadHashes,
  saveHashes,
} from "../../src/utils/template-hash.js";
import { getConfigTemplate } from "../../src/templates/codex/index.js";
import { registerBackupCommand } from "../../src/commands/backup.js";
import { VERSION } from "../../src/constants/version.js";
import {
  prepareMigrationTask,
  type MigrationTaskPlan,
} from "../../src/utils/migration-task.js";

describe("asset snapshots", () => {
  let base: string;
  let root: string;
  const workflow = ".trellis/workflow.md";
  const added = ".agents/skills/new/SKILL.md";
  const mixed = (inside: string, outside = "user policy"): string =>
    `${outside}\n${TRELLIS_BLOCK_START}\n${inside}\n${TRELLIS_BLOCK_END}\n`;
  const write = (relative: string, data: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), data);
  };
  const read = (relative: string): string =>
    fs.readFileSync(path.join(root, relative), "utf-8");
  const manifest = (id: string): string =>
    path.join(root, ".trellis", id, "manifest.json");
  const update = (): string => {
    const backup = createAssetBackup(root, "update", [
      workflow,
      added,
      "AGENTS.md",
    ]);
    write(workflow, "new workflow");
    write(added, "new skill");
    write("AGENTS.md", mixed("new managed"));
    bindAssetUpdate(root, backup.id);
    return backup.id;
  };

  it("stores only the owned Codex prefix and restores it without changing another writer's suffix", () => {
    const config = ".codex/config.toml";
    const old = getConfigTemplate().content;
    const newer = old.replace("enabled = false", "enabled = true");
    const external = '\n[mcp_servers.fixture]\ncommand = "private-fixture"\n';
    saveHashes(root, { [config]: computeHash(old) });
    write(config, old + external);
    const backup = createAssetBackup(root, "update", [config]);
    expect(read(`.trellis/${backup.id}/files/${config}`)).toBe(old);
    write(config, newer + external);
    saveHashes(root, { [config]: computeHash(newer) });
    bindAssetUpdate(root, backup.id);
    const drift = external.replace("private-fixture", "updated-by-owner");
    write(config, newer + drift);
    const plan = planAssetRestore(root, backup.id);
    restoreAssetBackup(root, backup.id, { yes: true, review: plan.review });
    expect(read(config)).toBe(old + drift);
  });

  beforeEach(() => {
    base = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-assets-"));
    root = path.join(base, "project");
    write(workflow, "original workflow");
    write("AGENTS.md", mixed("old managed"));
    for (const name of ["task_layout.py", "task_workflow.py"])
      write(`.trellis/scripts/common/${name}`, "fixture task runtime");
    vi.stubEnv("TRELLIS_ABLATION_STATE_ROOT", path.join(base, "maintenance"));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(base, { recursive: true, force: true });
  });

  const freeze = (
    changes: [string, string | null][],
    task?: MigrationTaskPlan,
  ) => {
    const steps: AssetUpdateStep[] = changes.map(([relative, content]) => {
      const before = fingerprintPath(path.join(root, relative));
      if (before.kind !== "file" && before.kind !== "absent")
        throw new Error("fixture must be a file");
      return {
        path: relative,
        before,
        after:
          content === null
            ? { kind: "absent" }
            : expectedFileFingerprint(
                content,
                before.kind === "file" ? before.mode : 0o644,
              ),
        ...(content === null ? {} : { content }),
      };
    });
    const backup = createAssetBackup(
      root,
      "update",
      steps.map((step) => step.path),
    );
    return prepareAssetUpdate(
      root,
      backup.id,
      "fixture-candidate",
      steps,
      task,
    );
  };

  it.each(["before", "after"])(
    "resumes the original native migration skeleton after a failure %s publication",
    (when) => {
      const task = prepareMigrationTask(root, "0.7.1-beta.5", VERSION);
      if (task?.kind !== "new")
        throw new Error("fixture requires a migration task");
      const backup = freeze([[workflow, "frozen workflow"]], task);
      const target = path.join(root, task.relativePath);
      const rename = fs.renameSync.bind(fs);
      const fault = vi
        .spyOn(fs, "renameSync")
        .mockImplementation((from, to) => {
          if (to === target && when === "before")
            throw new Error("task publication interrupted");
          const result = rename(from, to);
          if (to === target && when === "after")
            throw new Error("task publication interrupted");
          return result;
        });
      expect(() =>
        executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
      ).toThrow("task publication interrupted");
      fault.mockRestore();
      const pending = loadAssetBackup(root, backup.id);
      expect(pending.updatePlan?.taskIntent).toBeDefined();
      expect(pending.updatePlan?.taskComplete).toBeUndefined();
      executeAssetUpdate(root, pending, "fixture-candidate", vi.fn());
      expect(loadAssetBackup(root, backup.id).update).toBe("succeeded");
      expect(fs.readFileSync(path.join(target, "prd.md"), "utf8")).toBe(
        task.prd,
      );
      expect(
        JSON.parse(fs.readFileSync(path.join(target, "task.json"), "utf8")),
      ).toEqual(task.record);
      expect(fs.readdirSync(path.dirname(target))).toEqual([
        path.basename(target),
      ]);
    },
  );

  it("does not claim an independently replaced migration task with the same complete payload", () => {
    const task = prepareMigrationTask(root, "0.7.1-beta.5", VERSION);
    if (task?.kind !== "new")
      throw new Error("fixture requires a migration task");
    const backup = freeze([[workflow, "frozen workflow"]], task);
    const target = path.join(root, task.relativePath);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const result = rename(from, to);
      if (to === target) throw new Error("crash after task publication");
      return result;
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("crash after task publication");
    fault.mockRestore();
    const replacement = path.join(root, "independent-task");
    fs.cpSync(target, replacement, { recursive: true });
    fs.rmSync(target, { recursive: true });
    fs.renameSync(replacement, target);
    expect(() =>
      executeAssetUpdate(
        root,
        loadAssetBackup(root, backup.id),
        "fixture-candidate",
        vi.fn(),
      ),
    ).toThrow("publication is unproven");
    expect(loadAssetBackup(root, backup.id).update).toBe("pending");
  });

  it("retains the prepared native task when its intent was published but reporting failed", () => {
    const task = prepareMigrationTask(root, "0.7.1-beta.5", VERSION);
    if (task?.kind !== "new")
      throw new Error("fixture requires a migration task");
    const backup = freeze([[workflow, "frozen workflow"]], task);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const taskIntent =
        to === manifest(backup.id) &&
        JSON.parse(fs.readFileSync(from, "utf8")).updatePlan.taskIntent;
      const result = rename(from, to);
      if (taskIntent) throw new Error("task intent published before failure");
      return result;
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("task intent published before failure");
    fault.mockRestore();
    const pending = loadAssetBackup(root, backup.id);
    const staged = pending.updatePlan?.taskIntent?.stagedPath;
    if (!staged) throw new Error("fixture requires the persisted task intent");
    expect(fs.existsSync(path.join(root, staged))).toBe(true);
    executeAssetUpdate(root, pending, "fixture-candidate", vi.fn());
    expect(loadAssetBackup(root, backup.id).update).toBe("succeeded");
  });

  it("resumes a publication interrupted before its after receipt using the original inode", () => {
    const backup = freeze([[workflow, "frozen workflow"]]);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (
        to === manifest(backup.id) &&
        JSON.parse(fs.readFileSync(from, "utf8")).updatePlan.steps[0].complete
      )
        throw new Error("after receipt unavailable");
      return rename(from, to);
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("after receipt unavailable");
    fault.mockRestore();
    const pending = loadAssetBackup(root, backup.id);
    expect(pending.updatePlan?.steps[0].intent).toBeDefined();
    expect(pending.updatePlan?.steps[0].complete).toBeUndefined();
    expect(read(workflow)).toBe("frozen workflow");
    executeAssetUpdate(root, pending, "fixture-candidate", vi.fn());
    expect(loadAssetBackup(root, backup.id).update).toBe("succeeded");
  });

  it("retains the prepared file when its intent was published but reporting failed", () => {
    const backup = freeze([[workflow, "frozen workflow"]]);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const intent =
        to === manifest(backup.id) &&
        JSON.parse(fs.readFileSync(from, "utf8")).updatePlan.steps[0].intent;
      const result = rename(from, to);
      if (intent) throw new Error("file intent published before failure");
      return result;
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("file intent published before failure");
    fault.mockRestore();
    const pending = loadAssetBackup(root, backup.id);
    const staged = pending.updatePlan?.steps[0].intent?.stagedPath;
    if (!staged) throw new Error("fixture requires a persisted file intent");
    expect(fs.existsSync(path.join(root, staged))).toBe(true);
    expect(read(workflow)).toBe("original workflow");
    executeAssetUpdate(root, pending, "fixture-candidate", vi.fn());
    expect(loadAssetBackup(root, backup.id).update).toBe("succeeded");
  });

  it("does not recreate a published new file deleted before its after receipt", () => {
    const backup = freeze([[added, "new skill"]]);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (
        to === manifest(backup.id) &&
        JSON.parse(fs.readFileSync(from, "utf8")).updatePlan.steps[0].complete
      )
        throw new Error("new file after receipt unavailable");
      return rename(from, to);
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("new file after receipt unavailable");
    fault.mockRestore();
    fs.unlinkSync(path.join(root, added));
    expect(() =>
      executeAssetUpdate(
        root,
        loadAssetBackup(root, backup.id),
        "fixture-candidate",
        vi.fn(),
      ),
    ).toThrow("publication is unproven");
    expect(fs.existsSync(path.join(root, added))).toBe(false);
  });

  it("retains an unrecorded planned staging file without treating matching bytes as publication proof", () => {
    const backup = freeze([[workflow, "frozen workflow"]]);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (
        to === manifest(backup.id) &&
        JSON.parse(fs.readFileSync(from, "utf8")).updatePlan.steps[0].intent
      )
        throw new Error("intent storage failed before publication");
      return rename(from, to);
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("intent storage failed before publication");
    fault.mockRestore();
    const pending = loadAssetBackup(root, backup.id);
    const name = pending.updatePlan?.steps[0].stagingName;
    if (!name) throw new Error("fixture requires a frozen temporary name");
    const staged = path.join(root, ".trellis", name);
    expect(read(path.relative(root, staged))).toBe("frozen workflow");
    expect(pending.updatePlan?.steps[0].intent).toBeUndefined();
    expect(() =>
      executeAssetUpdate(root, pending, "fixture-candidate", vi.fn()),
    ).toThrow("publication is unproven");
    expect(read(workflow)).toBe("original workflow");
    expect(fs.existsSync(staged)).toBe(true);
  });

  it("does not claim another writer's equal bytes after interrupted publication", () => {
    const backup = freeze([[workflow, "frozen workflow"]]);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const result = rename(from, to);
      if (to === path.join(root, workflow))
        throw new Error("crash after publication");
      return result;
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("crash after publication");
    fault.mockRestore();
    write("replacement.txt", "frozen workflow");
    fs.chmodSync(
      path.join(root, "replacement.txt"),
      fs.statSync(path.join(root, workflow)).mode,
    );
    fs.renameSync(
      path.join(root, "replacement.txt"),
      path.join(root, workflow),
    );
    expect(() =>
      executeAssetUpdate(
        root,
        loadAssetBackup(root, backup.id),
        "fixture-candidate",
        vi.fn(),
      ),
    ).toThrow("publication is unproven");
    expect(loadAssetBackup(root, backup.id).update).toBe("pending");
  });

  it("does not follow a staging alias to delete another writer's hardlink", () => {
    const backup = freeze([[workflow, "frozen workflow"]]);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const result = rename(from, to);
      if (to === path.join(root, workflow))
        throw new Error("crash after publication");
      return result;
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("crash after publication");
    fault.mockRestore();
    const pending = loadAssetBackup(root, backup.id);
    const staged = pending.updatePlan?.steps[0].intent?.stagedPath;
    if (!staged) throw new Error("fixture requires a saved staging intent");
    const ownedCopy = path.join(
      root,
      path.dirname(workflow),
      ".workflow.md.owner-preserved",
    );
    fs.linkSync(path.join(root, workflow), ownedCopy);
    fs.symlinkSync(ownedCopy, path.join(root, staged));
    let failure: unknown;
    try {
      executeAssetUpdate(root, pending, "fixture-candidate", vi.fn());
    } catch (error) {
      failure = error;
    }
    expect(fs.existsSync(ownedCopy)).toBe(true);
    expect(String(failure)).toMatch(/staging/);
    expect(fs.readFileSync(ownedCopy, "utf8")).toBe("frozen workflow");
  });

  it("checks the whole pending frontier before writing an earlier unaffected step", () => {
    write(added, "original skill");
    const backup = freeze([
      [workflow, "frozen workflow"],
      [added, "frozen skill"],
    ]);
    write(added, "owner changed the skill");
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow(added);
    expect(read(workflow)).toBe("original workflow");
  });

  it("guards excluded spec observations without storing their original bodies", () => {
    const relative = ".trellis/spec/private.md";
    const original = "# original private spec";
    write(relative, original);
    const before = fingerprintPath(path.join(root, relative));
    if (before.kind !== "file")
      throw new Error("fixture requires a regular spec");
    const backup = createAssetBackup(root, "update", [workflow]);
    const prepared = prepareAssetUpdate(
      root,
      backup.id,
      "fixture-candidate",
      [],
      undefined,
      [
        {
          path: relative,
          before,
        },
      ],
    );
    expect(read(`.trellis/${backup.id}/update-plan.json`)).not.toContain(
      original,
    );
    expect(prepared.entries.some((entry) => entry.path === relative)).toBe(
      false,
    );
    write(relative, "# owner revised the spec");
    expect(() =>
      executeAssetUpdate(root, prepared, "fixture-candidate", vi.fn()),
    ).toThrow(relative);
    expect(loadAssetBackup(root, backup.id).update).toBe("pending");
  });

  it("keeps a settled snapshot readable after native empty-parent retirement", () => {
    const backup = freeze([[added, "new skill"]]);
    executeAssetUpdate(root, backup, "fixture-candidate", vi.fn());
    const restore = planAssetRestore(root, backup.id);
    restoreAssetBackup(root, backup.id, { yes: true, review: restore.review });
    expect(fs.existsSync(path.join(root, added))).toBe(false);
    cleanupEmptyDirs(root, path.posix.dirname(added));
    expect(fs.existsSync(path.dirname(path.join(root, added)))).toBe(false);
    expect(loadAssetBackup(root, backup.id).restore?.status).toBe("complete");
    expect(
      listAssetBackups(root).find((entry) => entry.id === backup.id)?.kind,
    ).toBe("complete");
  });

  it.each(["before", "after"])(
    "resumes the original nested directory object after failure %s publication",
    (when) => {
      const backup = freeze([[added, "new skill"]]);
      const directory = backup.updatePlan?.directories[0];
      if (!directory) throw new Error("fixture requires a new directory");
      const target = path.join(root, directory.path);
      const rename = fs.renameSync.bind(fs);
      const fault = vi
        .spyOn(fs, "renameSync")
        .mockImplementation((from, to) => {
          if (to === target && when === "before")
            throw new Error("directory publication interrupted");
          const result = rename(from, to);
          if (to === target && when === "after")
            throw new Error("directory publication interrupted");
          return result;
        });
      expect(() =>
        executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
      ).toThrow("directory publication interrupted");
      fault.mockRestore();
      const pending = loadAssetBackup(root, backup.id);
      const control = fs.readFileSync(manifest(backup.id), "utf8");
      executeAssetUpdate(root, pending, "fixture-candidate", vi.fn(), true);
      expect(fs.readFileSync(manifest(backup.id), "utf8")).toBe(control);
      executeAssetUpdate(root, pending, "fixture-candidate", vi.fn());
      const completed = loadAssetBackup(root, backup.id);
      expect(completed.update).toBe("succeeded");
      expect(
        completed.updatePlan?.directories.every((entry) => entry.complete),
      ).toBe(true);
      for (const entry of completed.updatePlan?.directories ?? [])
        expect(fs.existsSync(path.join(root, entry.stagedPath))).toBe(false);
      expect(read(added)).toBe("new skill");
    },
  );

  it("does not adopt an equal empty directory created by another writer", () => {
    const backup = freeze([[added, "new skill"]]);
    const directory = backup.updatePlan?.directories[0];
    if (!directory) throw new Error("fixture requires a new directory");
    const target = path.join(root, directory.path);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const result = rename(from, to);
      if (to === target) throw new Error("directory publication interrupted");
      return result;
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("directory publication interrupted");
    fault.mockRestore();
    const replacement = path.join(root, "independent-empty-directory");
    fs.mkdirSync(replacement, { mode: directory.mode });
    fs.rmdirSync(target);
    fs.renameSync(replacement, target);
    expect(() =>
      executeAssetUpdate(
        root,
        loadAssetBackup(root, backup.id),
        "fixture-candidate",
        vi.fn(),
      ),
    ).toThrow("publication is unproven");
    expect(fs.readdirSync(target)).toEqual([]);
  });

  it("does not publish prepared directories before discovering a later frozen file conflict", () => {
    const backup = freeze([
      [added, "new skill"],
      [workflow, "new workflow"],
    ]);
    write(workflow, "owner changed workflow");
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow(workflow);
    expect(fs.existsSync(path.join(root, ".agents"))).toBe(false);
    expect(
      loadAssetBackup(root, backup.id).updatePlan?.directories.some(
        (entry) => entry.complete,
      ),
    ).toBe(false);
  });

  it("protects a damaged frozen candidate instead of starting a replacement update", () => {
    const backup = freeze([[workflow, "new workflow"]]);
    fs.appendFileSync(
      path.join(root, ".trellis", backup.id, "update-plan.json"),
      "changed",
    );
    expect(() => loadAssetBackup(root, backup.id)).toThrow(
      "Frozen update plan integrity failure",
    );
    expect(() =>
      withAssetMaintenance(root, vi.fn(), false, {
        candidate: "fixture-candidate",
        resume: vi.fn(),
      }),
    ).toThrow("Frozen update plan integrity failure");
    expect(
      listAssetBackups(root).find((item) => item.id === backup.id),
    ).toMatchObject({ kind: "protected", unresolved: true });
    expect(read(workflow)).toBe("original workflow");
  });

  it("resumes deletion from its recorded moved object, not from absence alone", () => {
    const backup = freeze([[workflow, null]]);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      const result = rename(from, to);
      if (from === path.join(root, workflow))
        throw new Error("crash after retirement move");
      return result;
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("crash after retirement move");
    fault.mockRestore();
    const pending = loadAssetBackup(root, backup.id);
    const staged = pending.updatePlan?.steps[0].intent?.stagedPath;
    expect(staged).toBeDefined();
    expect(read(staged ?? "")).toBe("original workflow");
    executeAssetUpdate(root, pending, "fixture-candidate", vi.fn());
    expect(fs.existsSync(path.join(root, workflow))).toBe(false);
    expect(fs.existsSync(path.join(root, staged ?? ""))).toBe(false);
    expect(loadAssetBackup(root, backup.id).update).toBe("succeeded");
  });

  it("uses the proven retirement of the original source when resuming its cache deletion", () => {
    const script = ".trellis/scripts/retired.py";
    const cache = ".trellis/scripts/__pycache__/retired.cpython-314.pyc";
    write(script, "original retired script");
    write(cache, "cached bytecode");
    const scriptBefore = fingerprintPath(path.join(root, script));
    const cacheBefore = fingerprintPath(path.join(root, cache));
    if (scriptBefore.kind !== "file" || cacheBefore.kind !== "file")
      throw new Error("fixture requires regular source and cache");
    const snapshot = createAssetBackup(root, "update", [script, cache]);
    const backup = prepareAssetUpdate(root, snapshot.id, "fixture-candidate", [
      { path: script, before: scriptBefore, after: { kind: "absent" } },
      {
        path: cache,
        before: cacheBefore,
        after: { kind: "absent" },
        cacheSource: { path: script, before: scriptBefore },
      },
    ]);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (
        to === manifest(backup.id) &&
        JSON.parse(fs.readFileSync(from, "utf8")).updatePlan.steps[0].complete
      )
        throw new Error("source retirement receipt unavailable");
      return rename(from, to);
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("source retirement receipt unavailable");
    fault.mockRestore();
    expect(fs.existsSync(path.join(root, script))).toBe(false);
    expect(read(cache)).toBe("cached bytecode");
    executeAssetUpdate(
      root,
      loadAssetBackup(root, backup.id),
      "fixture-candidate",
      vi.fn(),
    );
    expect(fs.existsSync(path.join(root, cache))).toBe(false);
    expect(loadAssetBackup(root, backup.id).update).toBe("succeeded");
  });

  it("retains a delete intent when both the source and its staged object are missing", () => {
    const backup = freeze([[workflow, null]]);
    const rename = fs.renameSync.bind(fs);
    const fault = vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (from === path.join(root, workflow)) {
        fs.unlinkSync(from);
        throw new Error("source disappeared without publication proof");
      }
      return rename(from, to);
    });
    expect(() =>
      executeAssetUpdate(root, backup, "fixture-candidate", vi.fn()),
    ).toThrow("source disappeared");
    fault.mockRestore();
    expect(() =>
      executeAssetUpdate(
        root,
        loadAssetBackup(root, backup.id),
        "fixture-candidate",
        vi.fn(),
      ),
    ).toThrow("publication is unproven");
    expect(loadAssetBackup(root, backup.id).update).toBe("pending");
  });

  it("admits only the same pending candidate and keeps ordinary maintenance fenced", () => {
    const backup = freeze([[workflow, "frozen workflow"]]);
    const resume = vi.fn(() => "original plan");
    expect(() => withAssetMaintenance(root, () => "new operation")).toThrow(
      "Unresolved asset recovery",
    );
    expect(() =>
      withAssetMaintenance(root, () => "new operation", false, {
        candidate: "different-candidate",
        resume,
      }),
    ).toThrow("Unresolved asset recovery");
    expect(resume).not.toHaveBeenCalled();
    expect(
      withAssetMaintenance(root, () => "new operation", false, {
        candidate: "fixture-candidate",
        resume,
      }),
    ).toBe("original plan");
    expect(resume.mock.calls[0][0].id).toBe(backup.id);
  });

  it("freezes only the owned Codex prefix, leaving the private suffix outside recovery storage", () => {
    const relative = ".codex/config.toml";
    const prefix = getConfigTemplate().content;
    const next = prefix.replace("enabled = false", "enabled = true");
    const suffix = '\n[mcp_servers.private]\ncommand = "private-owner-value"\n';
    write(relative, prefix + suffix);
    saveHashes(root, { [relative]: computeHash(prefix) });
    const before = fingerprintPath(path.join(root, relative));
    if (before.kind !== "file") throw new Error("fixture must be a file");
    const snapshot = createAssetBackup(root, "update", [relative]);
    const backup = prepareAssetUpdate(root, snapshot.id, "fixture-candidate", [
      {
        path: relative,
        before,
        after: expectedFileFingerprint(next + suffix, before.mode),
        content: next,
        codexPrefix: true,
      },
    ]);
    expect(fs.readFileSync(manifest(backup.id), "utf8")).not.toContain(
      "private-owner-value",
    );
    expect(read(`.trellis/${backup.id}/update-plan.json`)).not.toContain(
      "private-owner-value",
    );
    executeAssetUpdate(root, backup, "fixture-candidate", vi.fn());
    expect(read(relative)).toBe(next + suffix);
  });

  it.each([null, "manual policy  \r\n"])(
    "refuses restore over foreign additions when the original had no Trellis block: %s",
    (before) => {
      if (before === null) fs.unlinkSync(path.join(root, "AGENTS.md"));
      else write("AGENTS.md", before);
      const backup = createAssetBackup(root, "update", ["AGENTS.md"]);
      write("AGENTS.md", mixed("installed", before ?? ""));
      bindAssetUpdate(root, backup.id);
      const foreign =
        read("AGENTS.md") +
        "<!-- codegraph:start -->C<!-- codegraph:end -->\r\n";
      write("AGENTS.md", foreign);
      for (const replace of [false, true]) {
        const plan = planAssetRestore(root, backup.id, replace);
        expect(plan.entries[0].action).toBe("conflict");
      }
      expect(read("AGENTS.md")).toBe(foreign);
    },
  );

  it.each([null, "manual policy  \r\n"])(
    "protects later foreign content in manual backups even with replacement: %s",
    (before) => {
      if (before === null) fs.unlinkSync(path.join(root, "AGENTS.md"));
      else write("AGENTS.md", before);
      const backup = createAssetBackup(root, "manual", ["AGENTS.md"]);
      const foreign =
        (before ?? "") + "<!-- CODEGRAPH_START -->C<!-- CODEGRAPH_END -->\r\n";
      write("AGENTS.md", foreign);
      for (const replaceModified of [false, true]) {
        const plan = planAssetRestore(root, backup.id, replaceModified);
        expect(plan.entries[0].action).toBe("conflict");
        expect(() =>
          restoreAssetBackup(root, backup.id, {
            replaceModified,
            yes: true,
            review: plan.review,
          }),
        ).toThrow("conflicts");
        expect(read("AGENTS.md")).toBe(foreign);
      }
    },
  );

  it.each(["create", "restore"])(
    "rejects a literal AGENTS link during %s",
    (operation) => {
      const backup =
        operation === "restore"
          ? createAssetBackup(root, "manual", ["AGENTS.md"])
          : null;
      const original = read("AGENTS.md");
      const target = path.join(root, "foreign-target.md");
      fs.renameSync(path.join(root, "AGENTS.md"), target);
      fs.symlinkSync(target, path.join(root, "AGENTS.md"));
      expect(() =>
        backup
          ? planAssetRestore(root, backup.id)
          : createAssetBackup(root, "manual", ["AGENTS.md"]),
      ).toThrow("regular file");
      expect(fs.lstatSync(path.join(root, "AGENTS.md")).isSymbolicLink()).toBe(
        true,
      );
      expect(fs.readFileSync(target, "utf-8")).toBe(original);
    },
  );

  it("publishes unique verified private snapshots, with only registered asset paths", () => {
    saveHashes(root, {
      [workflow]: "hash",
      ".trellis/tasks/private/task.json": "hash",
      ".trellis/session-handoffs/secret.json": "hash",
      ".trellis/.env": "hash",
    });
    write(".trellis/unregistered.txt", "unmanaged");
    vi.useFakeTimers();
    try {
      const a = createAssetBackup(root);
      const b = createAssetBackup(root);
      expect(a.id).not.toBe(b.id);
      expect(a.entries.map((entry) => entry.path)).toEqual([
        ".trellis/.template-hashes.json",
        ".trellis/.version",
        workflow,
      ]);
      expect(assetBackupScope(root)).not.toContain(".trellis/unregistered.txt");
      expect(loadAssetBackup(root, a.id)).toEqual(a);
      if (process.platform !== "win32") {
        expect(fs.statSync(path.dirname(manifest(a.id))).mode & 0o777).toBe(
          0o700,
        );
        expect(fs.statSync(manifest(a.id)).mode & 0o777).toBe(0o600);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    "../outside",
    ".trellis/tasks/a/task.json",
    ".trellis/spec/a.md",
    ".trellis/workspace/journal.md",
    ".trellis/session-handoffs/a.json",
    ".trellis/.env",
    "src/a.ts",
  ])("refuses protected or non-asset scope %s", (relative) => {
    expect(() => createAssetBackup(root, "manual", [relative])).toThrow();
    expect(listAssetBackups(root)).toEqual([]);
  });

  it.each([
    ".github/copilot-instructions.md",
    ".snow/SNOW.md",
    ".gitattributes",
  ])("includes and restores the managed single-file asset %s", (relative) => {
    write(relative, "original instructions");
    saveHashes(root, { [relative]: "hash" });
    expect(assetBackupScope(root)).toContain(relative);
    const backup = createAssetBackup(root, "update", [relative]);
    write(relative, "updated instructions");
    bindAssetUpdate(root, backup.id);
    const plan = planAssetRestore(root, backup.id);
    restoreAssetBackup(root, backup.id, { yes: true, review: plan.review });
    expect(read(relative)).toBe("original instructions");
  });

  it("rejects corrupt payloads, unknown schemas, foreign identity, and scope tampering", () => {
    const backup = createAssetBackup(root, "manual", [workflow]);
    const file = manifest(backup.id);
    for (const changed of [
      { ...backup, schema: 99 },
      { ...backup, projectKey: "0".repeat(64) },
      {
        ...backup,
        entries: [{ path: "../outside", before: { kind: "absent" } }],
      },
    ]) {
      fs.writeFileSync(file, JSON.stringify(changed));
      expect(() => loadAssetBackup(root, backup.id)).toThrow();
      expect(pruneAssetBackups(root, { all: true, yes: true }).deleted).toEqual(
        [],
      );
    }
    fs.writeFileSync(file, JSON.stringify(backup));
    fs.writeFileSync(
      path.join(path.dirname(file), "files", workflow),
      "damaged",
    );
    expect(() => loadAssetBackup(root, backup.id)).toThrow(/integrity/);
  });

  it("does not delete a user file through an alias created after the snapshot", () => {
    const backup = createAssetBackup(root, "update", [added]);
    write("user.txt", "foreign");
    const alias = path.join(root, added);
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.symlinkSync(path.join(root, "user.txt"), alias);
    const plan = planAssetRestore(root, backup.id, true);
    expect(plan.entries.find((entry) => entry.path === added)?.action).toBe(
      "conflict",
    );
    expect(read("user.txt")).toBe("foreign");
  });

  it("allows in-project symlinks and refuses paths that resolve outside", () => {
    if (process.platform === "win32") return;
    write(".trellis/external", "keep");
    fs.symlinkSync("external", path.join(root, ".trellis/link"));
    expect(
      createAssetBackup(root, "manual", [".trellis/link"]).entries,
    ).toHaveLength(1);
    const trellis = path.join(root, ".trellis");
    fs.renameSync(trellis, path.join(root, ".trellis-store"));
    fs.symlinkSync(".trellis-store", trellis, "dir");
    expect(
      createAssetBackup(root, "manual", [".trellis/link"]).entries,
    ).toHaveLength(1);
    const outside = fs.mkdtempSync(
      path.join(os.tmpdir(), "asset-backup-outside-"),
    );
    fs.writeFileSync(path.join(outside, "file.md"), "outside");
    fs.symlinkSync(outside, path.join(root, ".trellis-store", "escape"));
    expect(() =>
      createAssetBackup(root, "manual", [".trellis/escape/file.md"]),
    ).toThrow(/escapes project root/);
    expect(read(".trellis/external")).toBe("keep");
  });

  it("previews and restores update assets, deletes new files, and preserves user AGENTS text", () => {
    const id = update();
    write("AGENTS.md", mixed("new managed", "new user policy"));
    const plan = planAssetRestore(root, id);
    expect(plan.entries.every((entry) => entry.action !== "conflict")).toBe(
      true,
    );
    expect(read(workflow)).toBe("new workflow");
    restoreAssetBackup(root, id, { yes: true, review: plan.review });
    expect(read(workflow)).toBe("original workflow");
    expect(fs.existsSync(path.join(root, added))).toBe(false);
    expect(read("AGENTS.md")).toBe(mixed("old managed", "new user policy"));
    expect(loadAssetBackup(root, id).restore?.status).toBe("complete");
    expect(
      planAssetRestore(root, id).entries.every(
        (entry) => entry.action === "keep",
      ),
    ).toBe(true);
    expect(
      listAssetBackups(root).filter((item) => item.kind === "complete"),
    ).toHaveLength(2);
  });

  it("binds explicit modified-file replacement to the latest preview and saves recovery", () => {
    const id = update();
    write(workflow, "user edit");
    const conflict = planAssetRestore(root, id);
    expect(
      conflict.entries.find((entry) => entry.path === workflow)?.action,
    ).toBe("conflict");
    expect(() =>
      restoreAssetBackup(root, id, { yes: true, review: conflict.review }),
    ).toThrow(/conflicts/);
    const plan = planAssetRestore(root, id, true);
    write(workflow, "new user edit");
    expect(() =>
      restoreAssetBackup(root, id, {
        yes: true,
        replaceModified: true,
        review: plan.review,
      }),
    ).toThrow(/preview/);
    const latest = planAssetRestore(root, id, true);
    restoreAssetBackup(root, id, {
      yes: true,
      replaceModified: true,
      review: latest.review,
    });
    const recovery = loadAssetBackup(root, id).restore?.recovery;
    expect(recovery).toBeDefined();
    expect(
      fs.readFileSync(
        path.join(root, ".trellis", recovery ?? "", "files", workflow),
        "utf-8",
      ),
    ).toBe("new user edit");
  });

  it("restores only the managed block from a manual snapshot with explicit replacement", () => {
    const backup = createAssetBackup(root, "manual", ["AGENTS.md"]);
    const external =
      "new user policy\r\n<!-- CODEGRAPH_START -->keep<!-- CODEGRAPH_END -->\r\n";
    write("AGENTS.md", external + mixed("new managed", ""));
    expect(planAssetRestore(root, backup.id).entries[0].action).toBe(
      "conflict",
    );
    const plan = planAssetRestore(root, backup.id, true);
    expect(plan.entries[0].action).toBe("write");
    restoreAssetBackup(root, backup.id, {
      yes: true,
      replaceModified: true,
      review: plan.review,
    });
    expect(read("AGENTS.md")).toBe(external + mixed("old managed", ""));
  });

  it("bounds manual Codex replacement to the saved prefix and the live suffix", () => {
    const config = ".codex/config.toml";
    const old = getConfigTemplate().content;
    saveHashes(root, { [config]: computeHash(old) });
    write(config, old + '\n[user_settings]\nvalue = "old"\n');
    const backup = createAssetBackup(root, "manual", [config]);
    const external = '\n[user_settings]\nvalue = "keep"\n';
    const newer = old.replace("enabled = false", "enabled = true");
    write(config, newer + external);
    expect(planAssetRestore(root, backup.id, true).entries[0].action).toBe(
      "conflict",
    );
    saveHashes(root, { [config]: computeHash(newer) });
    expect(planAssetRestore(root, backup.id).entries[0].action).toBe(
      "conflict",
    );
    const plan = planAssetRestore(root, backup.id, true);
    restoreAssetBackup(root, backup.id, {
      yes: true,
      replaceModified: true,
      review: plan.review,
    });
    expect(read(config)).toBe(old + external);
  });

  it("keeps an unchanged manual snapshot when merging excluded hashes changes key order", () => {
    const spec = ".trellis/spec/cli/example.md";
    write(spec, "live spec");
    saveHashes(root, {
      [spec]: computeHash("live spec"),
      [workflow]: computeHash("original workflow"),
    });
    const before = read(".trellis/.template-hashes.json");
    const backup = createAssetBackup(root);
    const plan = planAssetRestore(root, backup.id);
    expect(plan.entries.every((entry) => entry.action === "keep")).toBe(true);
    restoreAssetBackup(root, backup.id, { yes: true, review: plan.review });
    expect(read(".trellis/.template-hashes.json")).toBe(before);
    expect(read(spec)).toBe("live spec");
    expect(loadAssetBackup(root, backup.id).restore?.status).toBe("complete");
  });

  it("keeps the live ownership baseline of spec files excluded from asset restore", () => {
    const spec = ".trellis/spec/cli/example.md";
    const removed = ".trellis/spec/cli/removed.md";
    const addedSpec = ".trellis/spec/cli/added.md";
    write(spec, "old spec");
    saveHashes(root, {
      [workflow]: computeHash("original workflow"),
      [spec]: computeHash("old spec"),
      [removed]: computeHash("old removed"),
    });
    const backup = createAssetBackup(root, "update");
    write(workflow, "updated workflow");
    write(spec, "updated spec");
    write(addedSpec, "new spec");
    const specHash = computeHash("updated spec");
    const addedHash = computeHash("new spec");
    saveHashes(root, {
      [workflow]: computeHash("updated workflow"),
      [spec]: specHash,
      [addedSpec]: addedHash,
    });
    bindAssetUpdate(root, backup.id);
    const plan = planAssetRestore(root, backup.id);
    restoreAssetBackup(root, backup.id, { yes: true, review: plan.review });
    expect(read(workflow)).toBe("original workflow");
    expect(read(spec)).toBe("updated spec");
    expect(loadHashes(root)).toEqual({
      [workflow]: computeHash("original workflow"),
      [spec]: specHash,
      [addedSpec]: addedHash,
    });
    expect(
      fs.existsSync(path.join(root, `.trellis/${backup.id}/files/${spec}`)),
    ).toBe(false);
  });

  it("does not delete live excluded receipts when the snapshot predates the manifest", () => {
    const backup = createAssetBackup(root, "update", [
      ".trellis/.template-hashes.json",
    ]);
    const spec = ".trellis/spec/new.md";
    const hash = computeHash("new spec");
    write(spec, "new spec");
    saveHashes(root, { [spec]: hash });
    bindAssetUpdate(root, backup.id);
    const plan = planAssetRestore(root, backup.id);
    restoreAssetBackup(root, backup.id, { yes: true, review: plan.review });
    expect(loadHashes(root)).toEqual({ [spec]: hash });
    expect(read(spec)).toBe("new spec");
  });

  it("refuses task runtime rollback even with replace-modified", () => {
    const id = update();
    write(".trellis/scripts/common/task_layout.py", "different task layout");
    expect(() => planAssetRestore(root, id, true)).toThrow(
      /runtime compatibility/,
    );
    expect(read(workflow)).toBe("new workflow");
  });

  it("protects pending updates and interrupted restores, including their recovery snapshots", () => {
    const id = update();
    const plan = planAssetRestore(root, id);
    const unlink = fs.unlinkSync.bind(fs);
    vi.spyOn(fs, "unlinkSync").mockImplementation((target) => {
      if (target === path.join(root, added))
        throw new Error("simulated disk failure");
      return unlink(target);
    });
    expect(() =>
      restoreAssetBackup(root, id, { yes: true, review: plan.review }),
    ).toThrow(/disk failure/);
    const recovery = loadAssetBackup(root, id).restore?.recovery;
    const prune = pruneAssetBackups(root, {
      all: true,
      includeLegacy: true,
      yes: true,
    });
    expect(prune.deleted).toEqual([]);
    expect(prune.protected.map((item) => item.id)).toEqual(
      expect.arrayContaining([id, recovery]),
    );
    expect(() => withAssetMaintenance(root, () => undefined)).toThrow(
      /Unresolved/,
    );
    vi.restoreAllMocks();
    const resume = planAssetRestore(root, id);
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);
    const cli = new Command();
    registerBackupCommand(cli);
    cli.parse([
      "node",
      "trellis",
      "backup",
      "restore",
      id,
      "--yes",
      "--review",
      resume.review,
    ]);
    expect(error).not.toHaveBeenCalled();
    expect(loadAssetBackup(root, id).restore?.status).toBe("complete");
    expect(read(workflow)).toBe("original workflow");
    expect(fs.existsSync(path.join(root, added))).toBe(false);
    const pending = createAssetBackup(root, "update", [workflow]);
    expect(
      listAssetBackups(root).find((item) => item.id === pending.id)?.kind,
    ).toBe("protected");
  });

  it("does not replace new edits after restore interruption", () => {
    const id = update();
    const plan = planAssetRestore(root, id);
    vi.spyOn(fs, "unlinkSync").mockImplementation(() => {
      throw new Error("disk failure");
    });
    expect(() =>
      restoreAssetBackup(root, id, { yes: true, review: plan.review }),
    ).toThrow();
    vi.restoreAllMocks();
    write(workflow, "post-interruption edit");
    expect(
      planAssetRestore(root, id, true).entries.find(
        (entry) => entry.path === workflow,
      )?.action,
    ).toBe("conflict");
  });

  it("requires the actual recovery payload before resuming a restore", () => {
    const id = update();
    const plan = planAssetRestore(root, id);
    vi.spyOn(fs, "unlinkSync").mockImplementation(() => {
      throw new Error("disk failure");
    });
    expect(() =>
      restoreAssetBackup(root, id, { yes: true, review: plan.review }),
    ).toThrow();
    vi.restoreAllMocks();
    const recovery = loadAssetBackup(root, id).restore?.recovery;
    if (!recovery) throw new Error("Missing recovery");
    fs.unlinkSync(path.join(root, ".trellis", recovery, "files", workflow));
    expect(() => planAssetRestore(root, id)).toThrow(/integrity/);
  });

  it.each(["payload", "manifest"])(
    "protects recovery dependencies even when the original %s is corrupt",
    (damaged) => {
      const id = update();
      const plan = planAssetRestore(root, id);
      vi.spyOn(fs, "unlinkSync").mockImplementation(() => {
        throw new Error("interrupted restore");
      });
      expect(() =>
        restoreAssetBackup(root, id, { yes: true, review: plan.review }),
      ).toThrow("interrupted restore");
      vi.restoreAllMocks();
      const recovery = loadAssetBackup(root, id).restore?.recovery;
      expect(recovery).toBeDefined();
      const file =
        damaged === "payload"
          ? path.join(root, ".trellis", id, "files", workflow)
          : manifest(id);
      fs.writeFileSync(file, "corrupt");
      const inventory = listAssetBackups(root);
      expect(inventory.find((entry) => entry.id === id)?.unresolved).toBe(true);
      expect(inventory.find((entry) => entry.id === recovery)?.kind).toBe(
        "protected",
      );
      expect(() => withAssetMaintenance(root, () => undefined)).toThrow(
        /Unresolved/,
      );
      expect(pruneAssetBackups(root, { all: true, yes: true }).deleted).toEqual(
        [],
      );
      expect(fs.existsSync(path.join(root, ".trellis", recovery ?? ""))).toBe(
        true,
      );
    },
  );

  it("keeps three by default, distinguishes legacy sidecars, and permits explicit full cleanup", () => {
    for (let i = 0; i < 5; i++) createAssetBackup(root, "manual", [workflow]);
    const legacy = ".trellis/.backup-2026-11-01T01-02-03";
    write(`${legacy}/.trellis/config.yaml`, "legacy asset");
    write(`${legacy}/.backup-complete`, "0.7.0-beta.52");
    write(
      `${legacy}/.trellis/.template-hashes.json`,
      JSON.stringify({
        __version: 2,
        hashes: { ".trellis/config.yaml": computeHash("legacy asset") },
      }),
    );
    saveHashes(root, { [workflow]: computeHash("original workflow") });
    write(`${workflow}.backup`, "original workflow");
    write(".trellis/.backup-unknown/unknown", "do not delete");
    const preview = pruneAssetBackups(root);
    expect(preview.selected).toHaveLength(2);
    expect(preview.deleted).toEqual([]);
    expect(() => pruneAssetBackups(root, { keep: 2 })).toThrow(
      /at least three/,
    );
    expect(() => pruneAssetBackups(root, { includeLegacy: true })).toThrow(
      /--all/,
    );
    const daily = pruneAssetBackups(root, { yes: true });
    expect(daily.deleted).toHaveLength(2);
    const all = pruneAssetBackups(root, {
      all: true,
      includeLegacy: true,
      yes: true,
    });
    expect(all.deleted).toHaveLength(5);
    expect(all.failed).toEqual([]);
    expect(read(".trellis/.backup-unknown/unknown")).toBe("do not delete");
  });

  it("recognizes actual old writer roots and version markers without trusting unknown content", () => {
    const legacy = ".trellis/.backup-2026-11-01T01-02-03";
    write(`${legacy}/.trellis/config.yaml`, "legacy asset");
    write(`${legacy}/.codex/config.toml`, "legacy Codex config");
    write(`${legacy}/.agents/skills/trellis-start/SKILL.md`, "legacy Skill");
    write(`${legacy}/.backup-complete`, "0.7.0-beta.52");
    write(
      `${legacy}/.trellis/.template-hashes.json`,
      JSON.stringify({
        __version: 2,
        hashes: {
          ".trellis/config.yaml": computeHash("legacy asset"),
          ".codex/config.toml": computeHash("legacy Codex config"),
          ".agents/skills/trellis-start/SKILL.md": computeHash("legacy Skill"),
        },
      }),
    );
    expect(listAssetBackups(root)[0].kind).toBe("legacy");
    expect(
      pruneAssetBackups(root, { all: true, includeLegacy: true }).selected,
    ).toHaveLength(1);
    write(`${legacy}/.backup-complete`, "unknown marker");
    expect(listAssetBackups(root)[0].kind).toBe("protected");
    write(`${legacy}/.backup-complete`, "0.7.0-beta.52");
    write(`${legacy}/user-data/private.txt`, "unknown owner");
    expect(listAssetBackups(root)[0].kind).toBe("protected");
  });

  it("keeps native backup JSON parseable when the CLI and project versions differ", () => {
    write(".trellis/.version", "0.0.1");
    const output = execFileSync(
      process.execPath,
      [path.resolve("dist/cli/index.js"), "backup", "list"],
      { cwd: root, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    );
    expect(JSON.parse(output)).toEqual([]);
  });

  it("reports partial cleanup failures and preserves failed objects", () => {
    const a = createAssetBackup(root, "manual", [workflow]);
    const b = createAssetBackup(root, "manual", [workflow]);
    const rm = fs.rmSync.bind(fs);
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (target === path.dirname(manifest(a.id)))
        throw new Error("permission denied");
      return rm(target, options);
    });
    const report = pruneAssetBackups(root, { all: true, yes: true });
    expect(report.failed).toEqual([
      { path: `.trellis/${a.id}`, error: "permission denied" },
    ]);
    expect(report.deleted).toEqual([`.trellis/${b.id}`]);
    expect(fs.existsSync(manifest(a.id))).toBe(true);
  });

  it("retains symlink and directory sidecars without hiding valid cleanup candidates", () => {
    saveHashes(root, { [workflow]: "hash", ".trellis/config.yaml": "hash" });
    fs.symlinkSync(
      path.join(root, workflow),
      path.join(root, `${workflow}.backup`),
    );
    fs.mkdirSync(path.join(root, ".trellis/config.yaml.backup"));
    createAssetBackup(root, "manual", [workflow]);
    const result = pruneAssetBackups(root, {
      all: true,
      includeLegacy: true,
      yes: true,
    });
    expect(result.deleted).toHaveLength(1);
    expect(result.protected.map((item) => item.id)).toEqual(
      expect.arrayContaining([
        `${workflow}.backup`,
        ".trellis/config.yaml.backup",
      ]),
    );
    expect(read(workflow)).toBe("original workflow");
  });

  it("retains a backup-root alias without reading or pruning its target", () => {
    const backup = createAssetBackup(root, "manual", [workflow]);
    const literal = path.dirname(manifest(backup.id));
    const target = path.join(root, "retained-backup");
    fs.renameSync(literal, target);
    fs.symlinkSync(target, literal, "dir");
    expect(() => loadAssetBackup(root, backup.id)).toThrow(/symlink/i);
    const result = pruneAssetBackups(root, { all: true, yes: true });
    expect(result.deleted).toEqual([]);
    expect(result.protected.find((item) => item.id === backup.id)?.kind).toBe(
      "protected",
    );
    expect(fs.existsSync(path.join(target, "manifest.json"))).toBe(true);
    expect(fs.lstatSync(literal).isSymbolicLink()).toBe(true);
  });

  it("refuses asset aliases into protected task data and dangling links", () => {
    const source = ".agents/skills/fixture/SKILL.md";
    write(".trellis/tasks/fixture/task.json", "private task");
    fs.mkdirSync(path.dirname(path.join(root, source)), { recursive: true });
    fs.symlinkSync(
      path.join(root, ".trellis/tasks/fixture/task.json"),
      path.join(root, source),
    );
    expect(() => createAssetBackup(root, "manual", [source])).toThrow(
      /protected/i,
    );
    fs.unlinkSync(path.join(root, source));
    fs.symlinkSync(path.join(root, "missing"), path.join(root, source));
    expect(() => createAssetBackup(root, "manual", [source])).toThrow(
      /dangling/i,
    );
    expect(read(".trellis/tasks/fixture/task.json")).toBe("private task");
  });

  it("retains unproven sidecars and protected data under a legacy root", () => {
    saveHashes(root, { [workflow]: computeHash("original workflow") });
    write(`${workflow}.backup`, "user-owned notes");
    const legacy = ".trellis/.backup-2026-11-01T01-02-03";
    write(`${legacy}/.backup-complete`, "0.7.0-beta.52");
    write(`${legacy}/.trellis/config.yaml`, "legacy asset");
    write(`${legacy}/.trellis/tasks/kept/task.json`, "task evidence");
    const result = pruneAssetBackups(root, {
      all: true,
      includeLegacy: true,
      yes: true,
    });
    expect(result.deleted).toEqual([]);
    expect(result.protected.map((item) => item.id)).toEqual(
      expect.arrayContaining([path.basename(legacy), `${workflow}.backup`]),
    );
    expect(read(`${workflow}.backup`)).toBe("user-owned notes");
    expect(read(`${legacy}/.trellis/tasks/kept/task.json`)).toBe(
      "task evidence",
    );
  });

  it("recognizes a sidecar created and bound by the native update transaction", () => {
    const relative = `${workflow}.backup`;
    const backup = createAssetBackup(root, "update", [workflow, relative]);
    write(relative, "preserved user customization");
    write(workflow, "new workflow");
    bindAssetUpdate(root, backup.id);
    const preview = pruneAssetBackups(root, { all: true, includeLegacy: true });
    expect(preview.selected.find((item) => item.path === relative)?.kind).toBe(
      "sidecar",
    );
    write(relative, "later user notes");
    expect(
      pruneAssetBackups(root, {
        all: true,
        includeLegacy: true,
      }).protected.find((item) => item.path === relative)?.kind,
    ).toBe("protected");
  });

  it("cleans attributed sidecars before the backup carrying their provenance", () => {
    const relative = `${workflow}.backup`;
    const backup = createAssetBackup(root, "update", [relative]);
    write(relative, "preserved user customization");
    bindAssetUpdate(root, backup.id);
    const result = pruneAssetBackups(root, {
      all: true,
      includeLegacy: true,
      yes: true,
    });
    expect(result.failed).toEqual([]);
    expect(result.deleted).toEqual([relative, `.trellis/${backup.id}`]);
  });

  it("retains provenance when a created sidecar is outside the cleanup selection", () => {
    const relative = `${workflow}.backup`;
    const backup = createAssetBackup(root, "update", [relative]);
    write(relative, "preserved user customization");
    bindAssetUpdate(root, backup.id);
    const result = pruneAssetBackups(root, { all: true, yes: true });
    expect(result.deleted).toEqual([]);
    expect(
      result.protected.find((item) => item.id === backup.id)?.problem,
    ).toMatch(/outside the cleanup selection/);
    expect(fs.existsSync(manifest(backup.id))).toBe(true);
  });

  it("does not retire provenance after sidecar deletion fails", () => {
    const relative = `${workflow}.backup`;
    const backup = createAssetBackup(root, "update", [relative]);
    write(relative, "preserved user customization");
    bindAssetUpdate(root, backup.id);
    const rm = fs.rmSync;
    vi.spyOn(fs, "rmSync").mockImplementation((target, options) => {
      if (String(target) === path.join(root, relative))
        throw new Error("sidecar busy");
      return rm(target, options);
    });
    const result = pruneAssetBackups(root, {
      all: true,
      includeLegacy: true,
      yes: true,
    });
    expect(result.deleted).toEqual([]);
    expect(result.failed.map((entry) => entry.path)).toEqual([
      relative,
      `.trellis/${backup.id}`,
    ]);
    expect(read(relative)).toBe("preserved user customization");
    expect(fs.existsSync(manifest(backup.id))).toBe(true);
  });
});
