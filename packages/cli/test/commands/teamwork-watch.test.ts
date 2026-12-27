import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTeamworkSession } from "../../src/commands/teamwork/create.js";
import {
  eventsPath,
  lockPath,
} from "../../src/commands/teamwork/store/paths.js";
import {
  acquireLock,
  releaseLock,
} from "../../src/commands/teamwork/store/lock.js";
import { watchEvents } from "../../src/commands/teamwork/store/watch.js";

describe("watchEvents", () => {
  let tmpDir: string;
  let projectDir: string;
  let oldRoot: string | undefined;
  let oldProject: string | undefined;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-watch-test-"));
    projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    oldRoot = process.env.TRELLIS_TEAMWORK_ROOT;
    oldProject = process.env.TRELLIS_TEAMWORK_PROJECT;
    process.env.TRELLIS_TEAMWORK_ROOT = path.join(tmpDir, "teamwork");
    delete process.env.TRELLIS_TEAMWORK_PROJECT;
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (oldRoot === undefined) delete process.env.TRELLIS_TEAMWORK_ROOT;
    else process.env.TRELLIS_TEAMWORK_ROOT = oldRoot;
    if (oldProject === undefined) delete process.env.TRELLIS_TEAMWORK_PROJECT;
    else process.env.TRELLIS_TEAMWORK_PROJECT = oldProject;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("waits for the native writer lock before observing a split UTF-8 append", async () => {
    const sessionId = "utf8-boundary";
    await createTeamworkSession(sessionId, { by: "main" });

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
    const events = watchEvents(
      sessionId,
      {},
      { fromStart: true, signal: abortController.signal },
    );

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
  it("reads complete EOF JSON once and then follows delimited appends", async () => {
    const sessionId = "complete-eof";
    await createTeamworkSession(sessionId, { by: "main" });
    const file = eventsPath(sessionId);
    fs.appendFileSync(
      file,
      JSON.stringify({
        seq: 2,
        ts: "2026-08-18T00:00:00.000Z",
        kind: "message",
        by: "worker",
        text: "EOF",
      }),
    );
    const abort = new AbortController();
    const events = watchEvents(
      sessionId,
      {},
      { fromStart: true, signal: abort.signal },
    );
    try {
      expect((await events.next()).value).toMatchObject({ seq: 1 });
      expect((await events.next()).value).toMatchObject({
        seq: 2,
        text: "EOF",
      });
      fs.appendFileSync(
        file,
        "\n" +
          JSON.stringify({
            seq: 3,
            ts: "2026-08-18T00:00:01.000Z",
            kind: "message",
            by: "worker",
            text: "next",
          }) +
          "\n",
      );
      expect((await events.next()).value).toMatchObject({
        seq: 3,
        text: "next",
      });
    } finally {
      abort.abort();
      await events.return(undefined);
    }
  });
});
