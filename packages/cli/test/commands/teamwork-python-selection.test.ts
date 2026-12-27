import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  teamworkOwnerGeneration,
  withHistoricalTeamworkOwner,
} from "../../src/commands/teamwork/task-relocation.js";
import type { TeamworkPlan } from "../../src/commands/teamwork/artifact.js";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

describe("Teamwork native Python selection", () => {
  let root: string;
  let task: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-teamwork-python-"));
    task = path.join(root, ".trellis/tasks/in_progress/selected");
    fs.mkdirSync(task, { recursive: true });
    fs.mkdirSync(path.join(root, ".trellis/.runtime/task-ownership"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(root, ".trellis/config.yaml"),
      "python_command: py -3\n",
    );
    vi.mocked(spawnSync).mockReset();
    vi.mocked(spawnSync).mockReturnValue({
      pid: 1,
      output: [],
      stdout: '{"generation":2}',
      stderr: "",
      status: 0,
      signal: null,
    });
    vi.stubEnv("TRELLIS_PYTHON_CMD", "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("uses the selected launcher for the native task owner fence", () => {
    expect(teamworkOwnerGeneration(task, "selected")).toBe(2);
    expect(spawnSync).toHaveBeenCalledWith(
      "py",
      [
        "-3",
        expect.stringMatching(/task\.py$/),
        "transfer",
        "status",
        "--require-current-owner",
        "--task-path",
        ".trellis/tasks/in_progress/selected",
        "--task-id",
        "selected",
      ],
      expect.objectContaining({ cwd: root }),
    );
  });

  it.skipIf(process.platform === "win32")(
    "uses the same launcher and passes the existing lock descriptor to historical settlement",
    async () => {
      const plan = { taskId: "selected", ownerGeneration: 1 } as TeamworkPlan;
      const operation = vi.fn(async (generation: number) => generation);
      expect(await withHistoricalTeamworkOwner(task, plan, operation)).toBe(2);
      expect(spawnSync).toHaveBeenCalledWith(
        "py",
        [
          "-3",
          expect.stringMatching(/teamwork_historical_owner\.py$/),
          ".trellis/tasks/in_progress/selected",
          "selected",
          "1",
        ],
        expect.objectContaining({
          cwd: root,
          stdio: ["ignore", "pipe", "pipe", expect.any(Number)],
        }),
      );
      expect(operation).toHaveBeenCalledWith(2);
    },
  );

  it("does not replace an unavailable selected interpreter or hide its spawn failure", () => {
    vi.mocked(spawnSync).mockReturnValue({
      pid: 0,
      output: [],
      stdout: "",
      stderr: "",
      status: null,
      signal: null,
      error: Object.assign(new Error("spawn selected-python ENOENT"), {
        code: "ENOENT",
      }),
    });
    expect(() => teamworkOwnerGeneration(task, "selected")).toThrow(
      /selected-python ENOENT/,
    );
    expect(spawnSync).toHaveBeenCalledOnce();
  });
});
