import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendEvent,
  readTeamworkEvents,
  readLastSeq,
} from "../../src/commands/teamwork/store/events.js";
import { eventsPath } from "../../src/commands/teamwork/store/paths.js";

interface TmpEnv {
  tmpDir: string;
  projectDir: string;
  oldRoot: string | undefined;
  oldProject: string | undefined;
}

function setup(): TmpEnv {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "trellis-teamwork-seq-test-"),
  );
  const projectDir = path.join(tmpDir, "project");
  fs.mkdirSync(projectDir);
  const oldRoot = process.env.TRELLIS_TEAMWORK_ROOT;
  const oldProject = process.env.TRELLIS_TEAMWORK_PROJECT;
  process.env.TRELLIS_TEAMWORK_ROOT = path.join(tmpDir, "teamwork");
  delete process.env.TRELLIS_TEAMWORK_PROJECT;
  return { tmpDir, projectDir, oldRoot, oldProject };
}

function teardown(env: TmpEnv): void {
  if (env.oldRoot === undefined) delete process.env.TRELLIS_TEAMWORK_ROOT;
  else process.env.TRELLIS_TEAMWORK_ROOT = env.oldRoot;
  if (env.oldProject === undefined) delete process.env.TRELLIS_TEAMWORK_PROJECT;
  else process.env.TRELLIS_TEAMWORK_PROJECT = env.oldProject;
  fs.rmSync(env.tmpDir, { recursive: true, force: true });
}

function seedEvents(sessionId: string, tail: string | Buffer): string {
  const file = eventsPath(sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const complete =
    `${JSON.stringify({
      seq: 1,
      ts: "2026-08-06T00:00:00.000Z",
      kind: "create",
      by: "main",
      name: sessionId,
    })}\n` +
    `${JSON.stringify({
      seq: 2,
      ts: "2026-08-06T00:00:01.000Z",
      kind: "progress",
      by: "worker",
      text: "ok",
    })}\n`;
  fs.writeFileSync(file, complete);
  fs.appendFileSync(file, tail);
  return file;
}

describe("CLI appendEvent seq allocation (#527)", () => {
  let env: TmpEnv;

  beforeEach(() => {
    env = setup();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    teardown(env);
  });

  it("preserves a torn tail and refuses sequence recovery or append", async () => {
    const file = seedEvents(
      "torn",
      '{"seq":99,"kind":"progress","by":"worker","text":"cut',
    );
    const before = fs.readFileSync(file);
    await expect(readLastSeq("torn")).rejects.toThrow("Teamwork event log");

    await expect(
      appendEvent("torn", {
        kind: "progress",
        by: "supervisor:worker",
        text: "after-tear",
      }),
    ).rejects.toThrow("Teamwork event log");

    await expect(readTeamworkEvents("torn")).rejects.toThrow(
      "Teamwork event log",
    );
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it("retains a tail cut mid-multibyte character instead of normalizing it", async () => {
    const file = seedEvents("utf8-torn", Buffer.from([0xe4, 0xb8]));
    const before = fs.readFileSync(file);
    await expect(
      appendEvent("utf8-torn", {
        kind: "error",
        by: "cli:kill",
        message: "supervisor lost",
        worker: "worker",
      }),
    ).rejects.toThrow("Teamwork event log");
    expect(fs.readFileSync(file)).toEqual(before);
  });
});

describe("complete EOF commit semantics", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setup();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    teardown(env);
  });

  it("preserves visible complete EOF JSON and never reuses its seq", async () => {
    const tail = JSON.stringify({
      seq: 3,
      ts: "2026-08-06T00:00:02.000Z",
      kind: "message",
      by: "worker",
      text: "完整",
    });
    const file = seedEvents("complete-eof", tail);
    expect((await readTeamworkEvents("complete-eof")).at(-1)?.seq).toBe(3);
    expect(await readLastSeq("complete-eof")).toBe(3);
    const appended = await appendEvent("complete-eof", {
      kind: "message",
      by: "main",
      text: "next",
    });
    expect(appended.seq).toBe(4);
    expect(
      (await readTeamworkEvents("complete-eof")).map((event) => event.seq),
    ).toEqual([1, 2, 3, 4]);
    expect(fs.readFileSync(file, "utf8")).toContain(`${tail}\n`);
  });

  it("retains an idempotent complete EOF event instead of appending it twice", async () => {
    seedEvents(
      "eof-replay",
      JSON.stringify({
        seq: 3,
        ts: "2026-08-06T00:00:02.000Z",
        kind: "message",
        by: "main",
        text: "saved",
        idempotencyKey: "once",
      }),
    );
    const replay = await appendEvent("eof-replay", {
      kind: "message",
      by: "main",
      text: "saved",
      idempotencyKey: "once",
    });
    expect(replay.seq).toBe(3);
    expect(
      (await appendEvent("eof-replay", { kind: "message", by: "main" })).seq,
    ).toBe(4);
    expect(
      (await readTeamworkEvents("eof-replay")).map((event) => event.seq),
    ).toEqual([1, 2, 3, 4]);
  });
});
