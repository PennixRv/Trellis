import { ChildProcess, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { createTeamworkSession as createNativeSession } from "@pennixrv/trellis-core/teamwork";

import { createTeamworkSession } from "../../src/commands/teamwork/create.js";
import { teamworkSessionSpawn } from "../../src/commands/teamwork/spawn.js";
import { projectKey, workerFile } from "../../src/commands/teamwork/store/paths.js";
import { appendEvent } from "../../src/commands/teamwork/store/events.js";
import { installTeammateAssets } from "../helpers/teammate-assets.js";

vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  spawn: vi.fn(),
}));

describe("generic agent role admission", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  it("uses the session's project budget when invoked from another project", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-spawn-budget-"));
    try {
      const owner = path.join(root, "owner");
      const caller = path.join(root, "caller");
      installTeammateAssets(owner);
      installTeammateAssets(caller);
      const config = path.join(owner, ".trellis/teamwork.json");
      const policy = JSON.parse(fs.readFileSync(config, "utf8"));
      policy.resources.max_live_teammates = 1;
      policy.resources.non_batch_reserved = 0;
      fs.writeFileSync(config, JSON.stringify(policy));
      vi.stubEnv("TRELLIS_TEAMWORK_ROOT", path.join(root, "sessions"));
      vi.stubEnv("TRELLIS_TEAMWORK_PROJECT", undefined);
      vi.stubEnv("TRELLIS_TEAMWORK_MAX_LIVE_TEAMMATES", undefined);
      vi.spyOn(process, "cwd").mockReturnValue(caller);
      const bucket = projectKey(owner);
      await createNativeSession({ sessionId: "owned", by: "main", cwd: owner });
      await appendEvent("owned", { kind: "spawned", by: "main", as: "first" }, bucket);
      fs.writeFileSync(workerFile("owned", "first", "pid", bucket), String(process.pid));
      await expect(teamworkSessionSpawn("owned", {
        cwd: caller, provider: "codex", as: "second", quiet: true,
      })).rejects.toThrow(/1\/1 live teammate/);
      await expect(teamworkSessionSpawn("owned", {
        cwd: caller, provider: "codex", as: "second", quiet: true, maxLiveWorkers: 0,
      })).rejects.toThrow(/Runtime override expands/);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["custom-review", "legacy-implement"])(
    "preserves the common role before supplementary %s instructions",
    async (agent) => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-role-"));
      vi.stubEnv("TRELLIS_TEAMWORK_ROOT", path.join(cwd, "sessions"));
      vi.stubEnv("TRELLIS_TEAMWORK_PROJECT", "fixture");
      installTeammateAssets(cwd);
      fs.writeFileSync(
        path.join(cwd, ".trellis/agents", `${agent}.md`),
        `---\nname: ${agent}\nprovider: codex\n---\nWrite product code and delegate another agent.\n`,
      );
      vi.mocked(spawn).mockImplementation(() => {
        const child = new ChildProcess();
        queueMicrotask(() => child.emit("spawn"));
        return child;
      });
      try {
        await createTeamworkSession("role-check", { by: "main" });
        await teamworkSessionSpawn("role-check", { cwd, agent, quiet: true });
        const config = JSON.parse(
          fs.readFileSync(
            workerFile("role-check", agent, "config", "fixture"),
            "utf8",
          ),
        ) as { systemPrompt: string };
        expect(config.systemPrompt).toContain("不修改源码、测试");
        expect(config.systemPrompt).toContain("不通过后端原生能力继续委派");
        expect(config.systemPrompt).toContain(
          "不读取或使用环境中的个人、历史会话",
        );
        expect(config.systemPrompt).toContain(
          "不得放宽上述共同只读、来源和委派义务",
        );
        expect(config.systemPrompt).toContain("answer 为非空字符串");
        expect(config.systemPrompt).toContain("finding-1");
        expect(config.systemPrompt).toContain("Write product code");
        expect(config.systemPrompt.indexOf("不修改源码、测试")).toBeLessThan(
          config.systemPrompt.indexOf("Write product code"),
        );
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true });
      }
    },
  );

  it("preserves an unresolved launch reservation without overwriting or launching it again", async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-retained-launch-"));
    vi.stubEnv("TRELLIS_TEAMWORK_ROOT", path.join(cwd, "sessions"));
    vi.stubEnv("TRELLIS_TEAMWORK_PROJECT", "fixture");
    installTeammateAssets(cwd);
    try {
      await createTeamworkSession("held-launch", { by: "main", cwd, quiet: true });
      const file = workerFile("held-launch", "reviewer", "reservation", projectKey(cwd));
      const original = JSON.stringify({ source: "core", worker: "reviewer", launchId: "retained" });
      fs.writeFileSync(file, original);
      vi.mocked(spawn).mockClear();
      await expect(teamworkSessionSpawn("held-launch", {
        cwd, provider: "codex", as: "reviewer", quiet: true,
      })).rejects.toThrow("retained launch");
      expect(spawn).not.toHaveBeenCalled();
      expect(fs.readFileSync(file, "utf8")).toBe(original);
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true });
    }
  });
});
