import fs from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createTeamworkSession,
  watchTeamworkEvents,
} from "../../src/teamwork/index.js";
import {
  eventsPath,
  lockPath,
} from "../../src/teamwork/internal/store/paths.js";
import {
  acquireLock,
  releaseLock,
} from "../../src/teamwork/internal/store/lock.js";
import { setupTeamworkSessionTmp, type TmpEnv } from "./setup.js";

describe("watchTeamworkEvents", () => {
  let env: TmpEnv;

  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("waits for the native writer lock before observing a split UTF-8 append", async () => {
    const sessionId = "utf8-boundary";
    await createTeamworkSession({ sessionId, by: "main" });

    const messageLine = Buffer.from(
      `${JSON.stringify({
        seq: 2,
        ts: "2026-08-18T00:00:00.000Z",
        kind: "message",
        by: "worker",
        text: "中",
      })}\n`,
      "utf8",
    );
    const characterStart = messageLine.indexOf(Buffer.from("中", "utf8"));
    expect(characterStart).toBeGreaterThanOrEqual(0);

    const file = eventsPath(sessionId);

    const abortController = new AbortController();
    const events = watchTeamworkEvents({
      sessionId,
      fromStart: true,
      signal: abortController.signal,
    });

    try {
      const first = await events.next();
      expect(first.value).toMatchObject({ kind: "create" });

      const handle = await acquireLock(lockPath(sessionId));
      let secondEvent: ReturnType<typeof events.next>;
      try {
        fs.appendFileSync(file, messageLine.subarray(0, characterStart + 1));
        secondEvent = events.next();
        fs.appendFileSync(file, messageLine.subarray(characterStart + 1));
      } finally {
        releaseLock(lockPath(sessionId), handle);
      }

      await expect(secondEvent).resolves.toMatchObject({
        done: false,
        value: { kind: "message", text: "中" },
      });
    } finally {
      abortController.abort();
      await events.return(undefined);
    }
  });
});
