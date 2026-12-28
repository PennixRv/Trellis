import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import {
  assertSafeManagedPath,
  buildManagedRemovalPlan,
  buildStructuredFileSpecs,
  executeManagedRemovalPlan,
  validateManagedRelativePath,
} from "../../src/utils/managed-removal.js";
import { computeHash } from "../../src/utils/template-hash.js";
import { getConfigTemplate } from "../../src/templates/codex/index.js";
import {
  collectPlatformTemplates,
  PLATFORM_IDS,
} from "../../src/configurators/index.js";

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

  it("removes the actual emitted registrations for every mixed Hook config", () => {
    const specs = buildStructuredFileSpecs();
    const covered: string[] = [];
    for (const platform of PLATFORM_IDS) {
      const templates =
        collectPlatformTemplates(platform) ?? new Map<string, string>();
      for (const [relative, content] of templates) {
        const spec = specs.get(relative);
        if (
          !spec ||
          !relative.endsWith(".json") ||
          !content.includes('"hooks"')
        )
          continue;
        const result = spec.scrub(content, [...templates.keys()]);
        expect(JSON.parse(result.content).hooks, relative).toBeUndefined();
        covered.push(relative);
      }
    }
    expect(covered.sort()).toEqual([
      ".claude/settings.json",
      ".codebuddy/settings.json",
      ".codex/hooks.json",
      ".cursor/hooks.json",
      ".factory/settings.json",
      ".gemini/settings.json",
      ".github/copilot/hooks.json",
      ".qoder/settings.json",
      ".trae/hooks.json",
      ".zcode/config.json",
    ]);
  });

  it("does not infer Codex TOML ownership from matching user assignments or comments", () => {
    const relative = ".codex/config.toml";
    const content =
      '# user\r\nproject_doc_fallback_filenames = ["AGENTS.md"]\r\n[agents]\r\nenabled = false\r\nmax_depth = 1\r\n';
    fs.mkdirSync(path.join(tmpDir, ".codex"));
    fs.writeFileSync(path.join(tmpDir, relative), content);
    const plan = buildManagedRemovalPlan(tmpDir, {
      [relative]: computeHash(content),
    });
    expect(plan.modifications).toHaveLength(0);
    expect(plan.deletions).toHaveLength(0);
    expect(
      buildManagedRemovalPlan(
        tmpDir,
        { [relative]: computeHash(content) },
        { strictPaths: true },
      ).modifications,
    ).toHaveLength(0);
    expect(fs.readFileSync(path.join(tmpDir, relative), "utf8")).toBe(content);
  });

  it("removes only the receipt-owned Codex prefix and preserves suffix bytes and table scope", () => {
    const relative = ".codex/config.toml";
    const prefix = getConfigTemplate().content.replaceAll("\n", "\r\n");
    const suffix =
      '# user\r\nmax_depth = 1\r\n\r\n[mcp_servers.user]\r\ncommand = "user"\r\n';
    fs.mkdirSync(path.join(tmpDir, ".codex"));
    fs.writeFileSync(path.join(tmpDir, relative), prefix + suffix);
    const plan = buildManagedRemovalPlan(tmpDir, {
      [relative]: computeHash(prefix),
    });
    executeManagedRemovalPlan(tmpDir, plan);
    expect(fs.readFileSync(path.join(tmpDir, relative), "utf8")).toBe(
      "[agents]\r\n" + suffix,
    );
  });

  it("treats ZCode config as a mixed file instead of deleting user fields", () => {
    const config = path.join(tmpDir, ".zcode/config.json");
    fs.mkdirSync(path.dirname(config));
    fs.writeFileSync(
      config,
      JSON.stringify({
        model: "user",
        hooks: {
          enabled: true,
          events: {
            UserPromptSubmit: [
              {
                hooks: [
                  {
                    type: "command",
                    command:
                      'python3 "${ZCODE_PROJECT_DIR}/.zcode/hooks/inject-workflow-state.py"',
                    timeout: 15,
                  },
                ],
              },
            ],
          },
        },
      }),
    );
    const plan = buildManagedRemovalPlan(tmpDir, {
      ".zcode/config.json": "owned",
      ".zcode/hooks/inject-workflow-state.py": "owned",
    });
    expect(
      plan.deletions.some((item) => item.posixPath === ".zcode/config.json"),
    ).toBe(false);
    expect(plan.modifications).toHaveLength(1);
    executeManagedRemovalPlan(tmpDir, plan);
    expect(JSON.parse(fs.readFileSync(config, "utf8"))).toEqual({
      model: "user",
    });
  });

  it("does not transfer a platform receipt to an aliased user directory", () => {
    const target = path.join(tmpDir, "user");
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, "owned.py"), "foreign");
    fs.mkdirSync(path.join(tmpDir, ".cursor"));
    fs.symlinkSync(target, path.join(tmpDir, ".cursor/hooks"), "dir");
    expect(() =>
      buildManagedRemovalPlan(tmpDir, { ".cursor/hooks/owned.py": "claimed" }),
    ).toThrow();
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
