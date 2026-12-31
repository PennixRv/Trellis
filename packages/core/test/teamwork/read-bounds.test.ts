import fs from "node:fs";
import fsp, { type FileHandle } from "node:fs/promises";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createTeamworkSession,
  findUnacknowledgedWorkerTurn,
  readTeamworkEvents,
  readTeamworkEventSnapshot,
  readTeamworkLifecycle,
} from "../../src/teamwork/index.js";
import {
  readJsonlForward,
  readJsonlTail,
} from "../../src/teamwork/internal/store/jsonl.js";
import { eventsPath, lockPath } from "../../src/teamwork/internal/store/paths.js";
import { acquireLock, releaseLock } from "../../src/teamwork/internal/store/lock.js";
import { setupTeamworkSessionTmp, type TmpEnv } from "./setup.js";

function measureReads(file: string) {
  const handles: FileHandle[] = [];
  const open = fsp.open.bind(fsp);
  vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
    const handle = await open(...args);
    if (args[0] === file) {
      vi.spyOn(handle, "read");
      vi.spyOn(handle, "close");
      handles.push(handle);
    }
    return handle;
  });
  const syncRead = vi.spyOn(fs, "readFileSync");
  const asyncRead = vi.spyOn(fsp, "readFile");
  return async () => {
    expect(syncRead.mock.calls.filter(([target]) => target === file)).toEqual(
      [],
    );
    expect(asyncRead.mock.calls.filter(([target]) => target === file)).toEqual(
      [],
    );
    for (const handle of handles) expect(handle.close).toHaveBeenCalledTimes(1);
    const results = await Promise.all(
      handles.flatMap((handle) =>
        vi.mocked(handle.read).mock.results.map((result) => result.value),
      ),
    );
    return results.reduce((bytes, result) => bytes + result.bytesRead, 0);
  };
}

describe("Teamwork bounded snapshot reads", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("retains selected kinds while validating malformed rows outside that selection", async () => {
    await createTeamworkSession({ sessionId: "selected", by: "main" });
    const file = eventsPath("selected");
    fs.appendFileSync(file, JSON.stringify({
      seq: 2, ts: new Date().toISOString(), kind: "message", by: "main", text: "Unselected body",
    }) + "\n");
    const measured = measureReads(file);
    expect(await readTeamworkEventSnapshot(file, ["create"])).toHaveLength(1);
    expect(await measured()).toBeGreaterThan(0);
    fs.appendFileSync(file, JSON.stringify({ seq: 3, ts: new Date().toISOString(), kind: "invalid" }) + "\n");
    await expect(readTeamworkEventSnapshot(file, ["create"])).rejects.toThrow();
  });

  it("waits for the writer's commit before validating a segmented event", async () => {
    await createTeamworkSession({ sessionId: "writing", by: "main" });
    const file = eventsPath("writing");
    const lock = lockPath("writing");
    const held = await acquireLock(lock);
    const line = JSON.stringify({
      seq: 2, ts: new Date().toISOString(), kind: "message", by: "main", text: "中文",
    }) + "\n";
    fs.appendFileSync(file, line.slice(0, -8));
    let settled = false;
    const reading = readTeamworkEvents({ sessionId: "writing" }).finally(() => {
      settled = true;
    });
    try {
      await new Promise(resolve => setTimeout(resolve, 40));
      expect(settled).toBe(false);
      fs.appendFileSync(file, line.slice(-8));
    } finally {
      releaseLock(lock, held);
    }
    expect((await reading).at(-1)).toMatchObject({ seq: 2, text: "中文" });
  });

  it("does not call a lifecycle scan complete after a structurally invalid event", async () => {
    await createTeamworkSession({ sessionId: "invalid-lifecycle", by: "main" });
    const file = eventsPath("invalid-lifecycle");
    fs.appendFileSync(file, JSON.stringify({
      seq: 2, ts: new Date().toISOString(), kind: "progress", by: "",
    }) + "\n");
    const fd = fs.openSync(file, "r");
    try {
      expect(readTeamworkLifecycle(file, fd, fs.fstatSync(fd), 65536)).toMatchObject({
        complete: false, revision: 1,
      });
    } finally {
      fs.closeSync(fd);
    }
  });

  async function largeHistory(sessionId: string): Promise<string> {
    await createTeamworkSession({ sessionId, by: "main" });
    const file = eventsPath(sessionId);
    fs.writeFileSync(
      file,
      Array.from({ length: 40000 }, (_, i) =>
        JSON.stringify({
          seq: i + 1,
          ts: "2026-12-28T00:00:00.000Z",
          kind: "message",
          by: "other",
          text: "x".repeat(256),
        }),
      ).join("\n") + "\n",
    );
    expect(fs.statSync(file).size).toBeGreaterThan(12_000_000);
    return file;
  }

  it("validates the unfiltered snapshot before returning each oldest-after-cursor page", async () => {
    const file = await largeHistory("early-pages");
    const size = fs.statSync(file).size;
    const bytes = measureReads(file);
    for (const afterSeq of [1, 2, 3]) {
      expect(
        await readTeamworkEvents({
          sessionId: "early-pages",
          afterSeq,
          limit: 1,
        }),
      ).toMatchObject([{ seq: afterSeq + 1 }]);
      expect(await bytes()).toBe(afterSeq * size);
    }
    expect(
      await readTeamworkEvents({
        sessionId: "early-pages",
        afterSeq: 0,
        limit: 0,
      }),
    ).toEqual([]);
    expect(await bytes()).toBe(4 * size);
  });

  it("retains bounded newest/before-cursor pages while validating the whole snapshot", async () => {
    const file = await largeHistory("recent-pages");
    const bytes = measureReads(file);
    expect(
      await readTeamworkEvents({ sessionId: "recent-pages", limit: 1 }),
    ).toMatchObject([{ seq: 40000 }]);
    expect(await bytes()).toBe(fs.statSync(file).size);
    expect(
      await readTeamworkEvents({
        sessionId: "recent-pages",
        beforeSeq: 40000,
        limit: 2,
      }),
    ).toMatchObject([{ seq: 39998 }, { seq: 39999 }]);
    expect(await bytes()).toBe(2 * fs.statSync(file).size);
  });

  it.each([true, false])(
    "validates original history before deciding restart ambiguity (match=%s)",
    async (match) => {
      const file = await largeHistory("restart-guard");
      fs.appendFileSync(
        file,
        [
          JSON.stringify({
            seq: 40001,
            ts: "2026-12-28T00:00:00.000Z",
            by: "supervisor:worker",
            kind: "turn_started",
            worker: "worker",
            inputSeq: 40000,
          }),
          JSON.stringify({
            seq: 40002,
            ts: "2026-12-28T00:00:00.000Z",
            by: "supervisor:other",
            kind: "turn_started",
            worker: "other",
            inputSeq: 40001,
          }),
          JSON.stringify({
            seq: 40003,
            ts: "2026-12-28T00:00:00.000Z",
            by: "supervisor:worker",
            kind: "turn_started",
            worker: "worker",
            inputSeq: match ? 40001 : 39999,
          }),
        ].join("\n"),
      );
      const bytes = measureReads(file);
      const result = await findUnacknowledgedWorkerTurn({
        sessionId: "restart-guard",
        workerId: "worker",
        afterSeq: 40000,
      });
      if (match) expect(result).toMatchObject({ seq: 40003, inputSeq: 40001 });
      else expect(result).toBeUndefined();
      expect(await bytes()).toBe(fs.statSync(file).size);
    },
  );

  it("finds a deep ambiguous turn only after validating the unfiltered original", async () => {
    const file = await largeHistory("deep-restart");
    const suffix = [
      JSON.stringify({
        seq: 40001,
        ts: "2026-12-28T00:00:00.000Z",
        by: "supervisor:worker",
        kind: "turn_started",
        worker: "worker",
        inputSeq: 40001,
      }),
      ...Array.from({ length: 1000 }, (_, i) =>
        JSON.stringify({
          seq: 40002 + i,
          ts: "2026-12-28T00:00:00.000Z",
          kind: "message",
          by: "other",
          text: "x".repeat(256),
        }),
      ),
    ].join("\n");
    fs.appendFileSync(file, suffix);
    const bytes = measureReads(file);
    expect(
      await findUnacknowledgedWorkerTurn({
        sessionId: "deep-restart",
        workerId: "worker",
        afterSeq: 40000,
      }),
    ).toMatchObject({ seq: 40001 });
    const scanned = await bytes();
    expect(scanned).toBe(fs.statSync(file).size);
  });

  it("does not hide a corrupt prefix or suffix behind a one-event page", async () => {
    const file = await largeHistory("damaged-page");
    const original = fs.readFileSync(file);
    for (const content of [
      Buffer.concat([Buffer.from("broken-prefix\n"), original]),
      Buffer.concat([original, Buffer.from("broken-tail")]),
    ]) {
      fs.writeFileSync(file, content);
      await expect(
        readTeamworkEvents({
          sessionId: "damaged-page",
          afterSeq: 1,
          limit: 1,
        }),
      ).rejects.toThrow("Teamwork event log");
      expect(fs.readFileSync(file).equals(content)).toBe(true);
    }
  });

  it.each([true, false])(
    "decodes a long UTF-8 record once per direction (newline=%s)",
    async (newline) => {
      await createTeamworkSession({ sessionId: "long-record", by: "main" });
      const file = eventsPath("long-record");
      const prefix = '{"seq":1}\n';
      const record = JSON.stringify({ seq: 2, text: "中".repeat(700000) });
      fs.writeFileSync(file, prefix + record + (newline ? "\n" : ""));
      const bytes = measureReads(file);
      const concatenate = Buffer.concat.bind(Buffer);
      const copied: number[] = [];
      const concat = vi
        .spyOn(Buffer, "concat")
        .mockImplementation((fragments, ...args) => {
          copied.push(
            fragments.reduce((sum, fragment) => sum + fragment.byteLength, 0),
          );
          return concatenate(fragments, ...args);
        });
      for await (const line of readJsonlTail(file)) {
        if (!line.text) continue;
        expect(line).toEqual({
          text: record,
          start: Buffer.byteLength(prefix),
        });
        break;
      }
      expect(await bytes()).toBeLessThanOrEqual(fs.statSync(file).size);
      expect(concat).toHaveBeenCalledTimes(1);
      expect(copied).toEqual([Buffer.byteLength(record)]);
      concat.mockClear();
      copied.length = 0;
      const forward: string[] = [];
      for await (const line of readJsonlForward(file)) forward.push(line);
      expect(forward).toEqual([prefix.trimEnd(), record]);
      expect(concat).toHaveBeenCalledTimes(1);
      expect(copied).toEqual([Buffer.byteLength(record)]);
      expect(await bytes()).toBeLessThanOrEqual(2 * fs.statSync(file).size);
    },
  );
});
