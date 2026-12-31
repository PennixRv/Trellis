import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  assertCurrentExecutionAsset,
  assertCurrentExecutionTree,
  executeNativeRetirement,
  planNativeRetirement,
} from "../../src/utils/retired-native-assets.js";
import { computeHash, saveHashes } from "../../src/utils/template-hash.js";
import { retiredConfigComments } from "../../src/migrations/retired-native-paths.js";
import {
  collectPlatformTemplates,
  getInitToolChoices,
} from "../../src/configurators/index.js";
import {
  createAssetBackup,
  bindAssetUpdate,
  planAssetRestore,
  restoreAssetBackup,
} from "../../src/utils/asset-backup.js";

describe("native execution retirement", () => {
  let root: string;
  const role = ".codex/agents/trellis-implement.toml";
  const write = (relative: string, content: string): void => {
    fs.mkdirSync(path.dirname(path.join(root, relative)), { recursive: true });
    fs.writeFileSync(path.join(root, relative), content);
  };
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-retire-"));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("all platforms generate current assets without native roles or executors", () => {
    const choices = getInitToolChoices();
    expect(choices).toHaveLength(22);
    for (const choice of choices) {
      const templates = collectPlatformTemplates(choice.platformId);
      expect(templates?.size).toBeGreaterThan(0);
      for (const [relative, content] of templates ?? []) {
        expect(
          () => assertCurrentExecutionAsset(relative, content),
          `${choice.platformId}: ${relative}`,
        ).not.toThrow();
        expect(content).not.toContain("{{EXECUTOR_AI}}");
        expect(content).not.toContain("{{#AGENT_CAPABLE}}");
      }
    }
  });

  it("uses manifest ownership before pruning and is idempotent", () => {
    write(role, "owned role");
    write(".codex/agents/user.toml", "user role");
    const plan = planNativeRetirement(
      root,
      { [role]: computeHash("owned role") },
      [],
    );
    expect(plan.deletions.map((entry) => entry.path)).toEqual([role]);
    executeNativeRetirement(root, plan);
    expect(
      fs.readFileSync(path.join(root, ".codex/agents/user.toml"), "utf8"),
    ).toBe("user role");
    expect(planNativeRetirement(root, {}, []).deletions).toEqual([]);
    assertCurrentExecutionTree(root);
  });

  it.each([".codex/agents/implement.toml", ".claude/agents/research.md", ".cursor/agents/check.md"])(
    "preserves an unowned generic agent at %s and blocks only proven managed ownership", (relative) => {
      write(relative, "User-maintained agent, unrelated to Trellis.");
      expect(planNativeRetirement(root, {}, []).deletions).toEqual([]);
      expect(() => assertCurrentExecutionAsset(relative, "User-maintained agent.")).not.toThrow();
      expect(() => assertCurrentExecutionTree(root)).not.toThrow();
      const hashes = { [relative]: computeHash("User-maintained agent, unrelated to Trellis.") };
      fs.mkdirSync(path.join(root, ".trellis"), { recursive: true });
      saveHashes(root, hashes);
      expect(() => assertCurrentExecutionTree(root)).toThrow("Retired native execution asset");
      expect(planNativeRetirement(root, hashes, []).deletions.map((item) => item.path)).toEqual([relative]);
    },
  );

  it.each(["modified", "unowned", "skip", "symlink"])(
    "blocks %s assets without deleting user data",
    (kind) => {
      write(role, "owned role");
      const hashes =
        kind === "unowned" ? {} : { [role]: computeHash("owned role") };
      if (kind === "modified") write(role, "customized");
      if (kind === "symlink") {
        write("user.txt", "user data");
        fs.unlinkSync(path.join(root, role));
        fs.symlinkSync(path.join(root, "user.txt"), path.join(root, role));
      }
      expect(() =>
        planNativeRetirement(root, hashes, kind === "skip" ? [".codex"] : []),
      ).toThrow();
      expect(fs.existsSync(path.join(root, role))).toBe(true);
    },
  );

  it("rechecks fingerprints immediately before deletion", () => {
    write(role, "owned role");
    const plan = planNativeRetirement(
      root,
      { [role]: computeHash("owned role") },
      [],
    );
    write(role, "changed after preview");
    expect(() => executeNativeRetirement(root, plan)).toThrow(
      "changed after preflight",
    );
    expect(fs.readFileSync(path.join(root, role), "utf8")).toBe(
      "changed after preview",
    );
  });

  it("removes only retired registrations and config assignments", () => {
    const hooks = ".codex/hooks.json";
    write(
      hooks,
      JSON.stringify({
        user: 7,
        hooks: {
          SubagentStart: [
            {
              matcher: "^(?:trellis-implement|trellis-check|trellis-research)$",
              hooks: [
                {
                  command:
                    "python -X utf8 .codex/hooks/inject-subagent-context.py",
                },
                { command: "user-hook" },
              ],
            },
          ],
        },
      }),
    );
    write(
      ".trellis/config.yaml",
      "codex:\n  dispatch_mode: auto\n  user_option: keep\nother: true\n",
    );
    write(
      ".codex/config.toml",
      "[agents]\nenabled = false\nmax_depth = 1\nuser = true\n[mcp_servers.user]\ncommand = 'user'\n",
    );
    const config = ".codex/config.toml";
    const plan = planNativeRetirement(
      root,
      {
        [config]: computeHash(fs.readFileSync(path.join(root, config), "utf8")),
      },
      [],
    );
    expect(JSON.parse(plan.edits.get(hooks) ?? "{}")).toEqual({
      user: 7,
      hooks: {
        SubagentStart: [
          {
            matcher: "^(?:trellis-implement|trellis-check|trellis-research)$",
            hooks: [{ command: "user-hook" }],
          },
        ],
      },
    });
    expect(plan.edits.get(".trellis/config.yaml")).toBe(
      "codex:\n  user_option: keep\nother: true\n",
    );
    expect(plan.edits.has(config)).toBe(false);
  });

  it("does not retire user commands, empty arrays or the same script under another matcher", () => {
    const relative = ".codex/hooks.json";
    const entries = [
      { command: "echo .codex/hooks/inject-subagent-context.py" },
      {
        command: "python -X utf8 .codex/hooks/inject-subagent-context.py",
        user: [],
      },
    ];
    const content = JSON.stringify(
      {
        permissions: { allow: [] },
        hooks: {
          SubagentStart: [
            {
              matcher: "^(?:trellis-implement|trellis-check|trellis-research)$",
              hooks: entries,
            },
            {
              matcher: "user",
              hooks: [
                {
                  command:
                    "python -X utf8 .codex/hooks/inject-subagent-context.py",
                },
              ],
            },
          ],
          UserEvent: [],
        },
      },
      null,
      4,
    ).replaceAll("\n", "\r\n");
    write(relative, content);
    expect(planNativeRetirement(root, {}, []).edits.has(relative)).toBe(false);
  });

  it("retires one known hook without deleting unrelated empty metadata or CRLF", () => {
    const relative = ".zcode/config.json";
    const content = JSON.stringify(
      {
        permissions: { allow: [] },
        hooks: {
          enabled: true,
          events: {
            PreToolUse: [
              {
                matcher: "Agent|Task",
                hooks: [
                  {
                    type: "command",
                    command:
                      'python3 "${ZCODE_PROJECT_DIR}/.zcode/hooks/inject-subagent-context.py"',
                    timeout: 30,
                  },
                  { command: "user-hook" },
                ],
              },
            ],
            UserEvent: [],
          },
        },
      },
      null,
      2,
    ).replaceAll("\n", "\r\n");
    write(relative, content);
    const result = planNativeRetirement(root, {}, []).edits.get(relative);
    if (result === undefined) throw new Error("Expected a retired hook edit");
    expect(result?.replaceAll("\r\n", "")).not.toContain("\n");
    expect(JSON.parse(result)).toEqual({
      permissions: { allow: [] },
      hooks: {
        enabled: true,
        events: {
          PreToolUse: [
            {
              matcher: "Agent|Task",
              hooks: [{ command: "user-hook" }],
            },
          ],
          UserEvent: [],
        },
      },
    });
  });

  it("retires exact generated advice while preserving customized project settings", () => {
    const toml = ".codex/config.toml";
    const yaml = ".trellis/config.yaml";
    write(
      toml,
      retiredConfigComments[toml][0].before +
        "[agents]\nmax_depth = 1\n[mcp_servers.user]\ncommand = 'user'\n",
    );
    write(
      yaml,
      "packages:\n  cli: keep\n" +
        retiredConfigComments[yaml]
          .map((entry) => entry.before)
          .join("")
          .repeat(2),
    );
    const plan = planNativeRetirement(root, {}, []);
    expect(plan.edits.has(toml)).toBe(false);
    expect(plan.edits.get(yaml)).toContain("cli: keep");
    expect(plan.edits.get(yaml)).not.toContain("dispatch_mode");
    expect(plan.edits.get(yaml)).not.toContain("sub-agent");
    expect(() =>
      assertCurrentExecutionAsset(yaml, plan.edits.get(yaml) ?? ""),
    ).not.toThrow();
    expect(() =>
      assertCurrentExecutionAsset(
        toml,
        fs.readFileSync(path.join(root, toml), "utf8"),
      ),
    ).not.toThrow();
  });

  it("retires only direct codex.dispatch_mode and retains comments", () => {
    const file = ".trellis/config.yaml";
    write(
      file,
      "codex:\r\n  # user note\r\n  dispatch_mode: auto\r\n  custom:\r\n    dispatch_mode: keep\r\n",
    );
    expect(planNativeRetirement(root, {}, []).edits.get(file)).toBe(
      "codex:\r\n  # user note\r\n  custom:\r\n    dispatch_mode: keep\r\n",
    );
  });

  it("preserves the ordinary Reasonix check method", () => {
    write(
      ".reasonix/skills/trellis-check/SKILL.md",
      "---\nname: trellis-check\n---\nCheck the change.",
    );
    expect(planNativeRetirement(root, {}, []).deletions).toEqual([]);
    assertCurrentExecutionTree(root);
  });

  it("preserves an independently configured user agent depth", () => {
    write(".codex/config.toml", "[agents]\nmax_depth = 1\n");
    expect(planNativeRetirement(root, {}, []).edits.size).toBe(0);
    assertCurrentExecutionTree(root);
  });

  it("distinguishes historical migration examples from active retired workflow blocks", () => {
    const history = "Migration history: planning-inline and in_progress-inline were retired.\n" +
      "````markdown\n[workflow-state:planning-inline]\n<codex-mode>\n```\n````\n";
    expect(() => assertCurrentExecutionAsset(".trellis/workflow.md", history)).not.toThrow();
    expect(() => assertCurrentExecutionAsset(".trellis/workflow.md",
      history + "\n[workflow-state:planning-inline]\nActive old instructions.\n")).toThrow();
    expect(() => assertCurrentExecutionAsset(".trellis/workflow.md", "<codex-mode>\nActive old mode.\n")).toThrow();
    expect(() => assertCurrentExecutionAsset(".trellis/workflow.md",
      "```markdown\n[workflow-state:planning-inline]\n")).not.toThrow();
  });

  it.each([false, true])(
    "rejects retired snapshots before restore writes, replaceModified=%s",
    (replaceModified) => {
      write(".trellis/workflow.md", "current workflow");
      for (const name of ["task_layout.py", "task_workflow.py"])
        write(`.trellis/scripts/common/${name}`, "same task runtime");
      write(role, "retired role");
      vi.stubEnv(
        "TRELLIS_ABLATION_STATE_ROOT",
        path.join(root, "maintenance-external"),
      );
      const backup = createAssetBackup(root, "update", [role]);
      fs.unlinkSync(path.join(root, role));
      bindAssetUpdate(root, backup.id);
      expect(() => planAssetRestore(root, backup.id, replaceModified)).toThrow(
        "Retired native execution asset",
      );
      expect(() =>
        restoreAssetBackup(root, backup.id, { replaceModified, yes: true }),
      ).toThrow("Retired native execution asset");
      expect(fs.existsSync(path.join(root, role))).toBe(false);
    },
  );
});
