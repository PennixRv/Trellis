import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createTeamworkSession,
  recordCoordinationEvent,
  resolveTeamworkBatchSession,
  resolveTeamworkSession,
} from "../../src/teamwork/index.js";
import { setupTeamworkSessionTmp, type TmpEnv } from "./setup.js";

describe("frozen batch session resolution", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("locates the exact batch across same-named sessions without changing ambient routing", async () => {
    await createTeamworkSession({ sessionId: "same", by: "main" });
    const owner = resolveTeamworkSession({
      sessionId: "same",
      cwd: env.projectDir,
      scope: "project",
    });
    await recordCoordinationEvent({
      sessionId: "same",
      projectKey: owner.project,
      by: "main",
      batchId: "batch",
      planHash: "original",
      entity: "batch",
      action: "state_transition",
      state: "PREPARED",
    });
    const otherCwd = path.join(env.tmpDir, "linked-checkout");
    fs.mkdirSync(otherCwd);
    await createTeamworkSession({
      sessionId: "same",
      by: "main",
      cwd: otherCwd,
    });
    const other = resolveTeamworkSession({
      sessionId: "same",
      cwd: otherCwd,
      scope: "project",
    });
    await recordCoordinationEvent({
      sessionId: "same",
      projectKey: other.project,
      by: "main",
      batchId: "batch",
      planHash: "different",
      entity: "batch",
      action: "state_transition",
      state: "PREPARED",
    });
    process.env.TRELLIS_TEAMWORK_PROJECT = other.project;
    expect(
      await resolveTeamworkBatchSession({
        sessionId: "same",
        batchId: "batch",
        planHash: "original",
        cwd: otherCwd,
      }),
    ).toMatchObject({ project: owner.project });
    expect(process.env.TRELLIS_TEAMWORK_PROJECT).toBe(other.project);

    fs.copyFileSync(
      path.join(owner.dir, "events.jsonl"),
      path.join(other.dir, "events.jsonl"),
    );
    await expect(
      resolveTeamworkBatchSession({
        sessionId: "same",
        batchId: "batch",
        planHash: "original",
        cwd: otherCwd,
      }),
    ).rejects.toThrow(/multiple project buckets/);
  });

  it("keeps the existing session route for a new batch", async () => {
    await createTeamworkSession({ sessionId: "same", by: "main" });
    const session = resolveTeamworkSession({
      sessionId: "same",
      scope: "project",
      cwd: env.projectDir,
    });
    expect(
      await resolveTeamworkBatchSession({
        sessionId: "same",
        batchId: "new",
        planHash: "new",
        cwd: env.projectDir,
      }),
    ).toMatchObject({ project: session.project });
  });

  it("resolves a first-use session without creating anything during preflight", async () => {
    const ref = await resolveTeamworkBatchSession({
      sessionId: "first-use", batchId: "batch", planHash: "frozen", cwd: env.projectDir,
    });
    expect(ref).toEqual(resolveTeamworkSession({
      sessionId: "first-use", cwd: env.projectDir, forCreate: true,
    }));
    expect(fs.existsSync(ref.dir)).toBe(false);
  });
});
