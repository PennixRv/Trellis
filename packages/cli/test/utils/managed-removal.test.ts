import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  assertSafeManagedPath,
  buildManagedRemovalPlan,
  executeManagedRemovalPlan,
  validateManagedRelativePath,
} from "../../src/utils/managed-removal.js";

describe("managed-removal strict planning", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-removal-plan-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it.each([
    "",
    "/absolute",
    "C:/escape",
    "C:escape",
    "../escape",
    "a/../b",
    "a//b",
    "./a",
    "a\\b",
    "a\0b",
  ])("rejects invalid manifest path %j", (managedPath) => {
    expect(() => validateManagedRelativePath(managedPath)).toThrow();
  });

  it("accepts a relative POSIX manifest path", () => {
    expect(() =>
      validateManagedRelativePath(".codex/hooks/session-start.py"),
    ).not.toThrow();
  });

  it("rejects a platform-parent alias into protected task data", () => {
    const target = path.join(tmpDir, ".trellis/tasks/private");
    fs.mkdirSync(target, { recursive: true });
    fs.writeFileSync(path.join(target, "owned.py"), "private task data");
    fs.mkdirSync(path.join(tmpDir, ".cursor"));
    fs.symlinkSync(target, path.join(tmpDir, ".cursor/hooks"), "dir");
    expect(() =>
      buildManagedRemovalPlan(tmpDir, { ".cursor/hooks/owned.py": "claimed" }),
    ).toThrow(/protected data/);
    expect(fs.readFileSync(path.join(target, "owned.py"), "utf8")).toBe(
      "private task data",
    );
  });

  it.each(["", "\r\nmanual  \r\n"])(
    "refuses stale AGENTS removal without losing foreign edits: %j",
    (outside) => {
      const agents = path.join(tmpDir, "AGENTS.md");
      fs.writeFileSync(
        agents,
        `<!-- TRELLIS:START -->\nmanaged\n<!-- TRELLIS:END -->${outside}`,
      );
      const plan = buildManagedRemovalPlan(tmpDir, { "AGENTS.md": "hash" });
      const changed =
        fs.readFileSync(agents, "utf-8") + "\r\nexternal policy  \r\n";
      fs.writeFileSync(agents, changed);
      expect(() => executeManagedRemovalPlan(tmpDir, plan)).toThrow(
        "changed before removal",
      );
      expect(fs.readFileSync(agents, "utf-8")).toBe(changed);
    },
  );

  it("refuses tracked AGENTS symlinks and malformed ownership", () => {
    const agents = path.join(tmpDir, "AGENTS.md");
    fs.writeFileSync(agents, "<!-- TRELLIS:END -->\n<!-- TRELLIS:START -->");
    expect(() =>
      buildManagedRemovalPlan(tmpDir, { "AGENTS.md": "hash" }),
    ).toThrow("Malformed");
    fs.unlinkSync(agents);
    const target = path.join(tmpDir, "target");
    fs.writeFileSync(target, "policy");
    fs.symlinkSync(target, agents);
    expect(() =>
      buildManagedRemovalPlan(tmpDir, { "AGENTS.md": "hash" }),
    ).toThrow("regular file");
    expect(fs.readFileSync(target, "utf-8")).toBe("policy");
  });

  it.skipIf(process.platform === "win32")(
    "refuses traversal through an external parent symlink",
    () => {
      const external = path.join(tmpDir, "external");
      const project = path.join(tmpDir, "project");
      fs.mkdirSync(external);
      fs.mkdirSync(project);
      fs.symlinkSync(external, path.join(project, ".codex"));

      expect(() => assertSafeManagedPath(project, ".codex/hooks.json")).toThrow(
        /escapes project root/,
      );
    },
  );

  it.skipIf(process.platform === "win32")(
    "treats a leaf symlink as an opaque deletion",
    () => {
      const target = path.join(tmpDir, "target.json");
      fs.writeFileSync(target, '{"user":true}\n');
      fs.mkdirSync(path.join(tmpDir, ".codex"));
      fs.symlinkSync(target, path.join(tmpDir, ".codex", "hooks.json"));

      const plan = buildManagedRemovalPlan(
        tmpDir,
        { ".codex/hooks.json": "hash" },
        { strictPaths: true },
      );
      expect(plan.modifications).toEqual([]);
      expect(plan.deletions).toHaveLength(1);
      expect(plan.deletions[0]?.missing).toBe(false);
      expect(fs.readFileSync(target, "utf-8")).toBe('{"user":true}\n');
    },
  );

  it("fails closed when a malformed mixed file cannot be scrubbed", () => {
    fs.mkdirSync(path.join(tmpDir, ".codex"));
    fs.writeFileSync(path.join(tmpDir, ".codex", "hooks.json"), "{broken");

    expect(() =>
      buildManagedRemovalPlan(
        tmpDir,
        { ".codex/hooks.json": "hash" },
        { strictPaths: true },
      ),
    ).toThrow(/Cannot prove Trellis content was removed/);
  });
});
