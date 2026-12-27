import fs from "node:fs";
import fsp from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createTeamworkSession,
  sendMessage,
  readTeamworkEvents,
} from "../../src/teamwork/index.js";
import {
  eventsPath,
  seqSidecarPath,
  currentProjectKey,
} from "../../src/teamwork/internal/store/paths.js";
import { setupTeamworkSessionTmp, type TmpEnv } from "./setup.js";
import { writeSidecar } from "../../src/teamwork/internal/store/seq.js";
import path from "node:path";

describe("appendEvent + .seq sidecar", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("writes sidecar in lock-step with JSONL appends", async () => {
    await createTeamworkSession({ sessionId: "ch1", by: "main" });
    await sendMessage({ sessionId: "ch1", by: "main", text: "hi" });

    const events = await readTeamworkEvents({ sessionId: "ch1" });
    expect(events.map((e) => e.seq)).toEqual([1, 2]);

    const sidecar = await fsp.readFile(seqSidecarPath("ch1", currentProjectKey()), "utf-8");
    expect(sidecar.trim()).toBe("2");
  });

  it("preserves the original sidecar and removes only its temporary on publication failure", async () => {
    await createTeamworkSession({ sessionId: "sidecar-failure", by: "main" });
    const file = seqSidecarPath("sidecar-failure", currentProjectKey());
    const before = fs.readFileSync(file);
    const entries = fs.readdirSync(path.dirname(file)).sort();
    vi.spyOn(fsp, "rename").mockRejectedValueOnce(new Error("sidecar publication failed"));
    await expect(writeSidecar(file, 2)).rejects.toThrow("sidecar publication failed");
    expect(fs.readFileSync(file).equals(before)).toBe(true);
    expect(fs.readdirSync(path.dirname(file)).sort()).toEqual(entries);
  });

  it("does not remove a temporary that its exclusive publication did not create", async () => {
    await createTeamworkSession({ sessionId: "sidecar-collision", by: "main" });
    const file = seqSidecarPath("sidecar-collision", currentProjectKey());
    let foreign = "";
    vi.spyOn(fsp, "open").mockImplementationOnce(async (candidate) => {
      if (typeof candidate !== "string") throw new Error("expected sidecar path");
      foreign = candidate;
      fs.writeFileSync(foreign, "foreign temporary");
      throw Object.assign(new Error("already owned"), { code: "EEXIST" });
    });
    await expect(writeSidecar(file, 2)).rejects.toThrow("already owned");
    expect(fs.readFileSync(foreign, "utf8")).toBe("foreign temporary");
    expect(fs.readFileSync(file, "utf8")).toBe("1\n");
  });

  it("strictly monotonic seqs under concurrent appends", async () => {
    await createTeamworkSession({ sessionId: "race", by: "main" });
    const N = 32;
    await Promise.all(
      Array.from({ length: N }, (_, i) =>
        sendMessage({ sessionId: "race", by: "main", text: `m${i}` }),
      ),
    );
    const events = await readTeamworkEvents({ sessionId: "race" });
    const seqs = events.map((e) => e.seq).sort((a, b) => a - b);
    // Create event is seq 1, then N messages.
    expect(seqs).toHaveLength(N + 1);
    for (let i = 0; i < seqs.length; i++) {
      expect(seqs[i]).toBe(i + 1);
    }
  });

  it("rebuilds sidecar when missing", async () => {
    await createTeamworkSession({ sessionId: "lazy", by: "main" });
    await sendMessage({ sessionId: "lazy", by: "main", text: "one" });
    await sendMessage({ sessionId: "lazy", by: "main", text: "two" });
    // Delete the sidecar to simulate a pre-sidecar sessionId.
    const projectKey = currentProjectKey();
    const sidecar = seqSidecarPath("lazy", projectKey);
    fs.unlinkSync(sidecar);
    await sendMessage({ sessionId: "lazy", by: "main", text: "three" });
    const events = await readTeamworkEvents({ sessionId: "lazy" });
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(fs.existsSync(sidecar)).toBe(true);
    expect(fs.readFileSync(sidecar, "utf-8").trim()).toBe("4");
  });

  it("rebuilds sidecar when corrupted", async () => {
    await createTeamworkSession({ sessionId: "corrupt", by: "main" });
    await sendMessage({ sessionId: "corrupt", by: "main", text: "one" });
    const projectKey = currentProjectKey();
    const sidecar = seqSidecarPath("corrupt", projectKey);
    fs.writeFileSync(sidecar, "not-a-number\n");
    await sendMessage({ sessionId: "corrupt", by: "main", text: "two" });
    const events = await readTeamworkEvents({ sessionId: "corrupt" });
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(fs.readFileSync(sidecar, "utf-8").trim()).toBe("3");
  });

  it("repairs sidecar lower than JSONL tail without duplicate seq", async () => {
    await createTeamworkSession({ sessionId: "behind", by: "main" });
    await sendMessage({ sessionId: "behind", by: "main", text: "one" });
    await sendMessage({ sessionId: "behind", by: "main", text: "two" });
    const projectKey = currentProjectKey();
    const sidecar = seqSidecarPath("behind", projectKey);
    fs.writeFileSync(sidecar, "1\n");
    await sendMessage({ sessionId: "behind", by: "main", text: "three" });
    const events = await readTeamworkEvents({ sessionId: "behind" });
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3, 4]);
    expect(fs.readFileSync(sidecar, "utf-8").trim()).toBe("4");
  });

  it("repairs sidecar ahead of JSONL tail without seq gap", async () => {
    await createTeamworkSession({ sessionId: "ahead", by: "main" });
    await sendMessage({ sessionId: "ahead", by: "main", text: "one" });
    const projectKey = currentProjectKey();
    const sidecar = seqSidecarPath("ahead", projectKey);
    fs.writeFileSync(sidecar, "99\n");
    await sendMessage({ sessionId: "ahead", by: "main", text: "two" });
    const events = await readTeamworkEvents({ sessionId: "ahead" });
    // Sidecar-ahead repairs back to JSONL tail rather than honoring the
    // stale future seq. Next assigned seq is jsonl_tail + 1.
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(fs.readFileSync(sidecar, "utf-8").trim()).toBe("3");
  });

  it("retains a torn tail instead of erasing unknown execution evidence", async () => {
    await createTeamworkSession({ sessionId: "torn", by: "main" });
    await sendMessage({ sessionId: "torn", by: "main", text: "one" });
    const file = eventsPath("torn", currentProjectKey());
    fs.appendFileSync(file, '{"seq":99,"kind":"progress","by":"w","text":"cut');
    const before = fs.readFileSync(file);
    await expect(
      sendMessage({ sessionId: "torn", by: "main", text: "two" }),
    ).rejects.toThrow("Teamwork event log");
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it("preserves a tail cut mid-multibyte character for reconciliation", async () => {
    await createTeamworkSession({ sessionId: "utf8-torn", by: "main" });
    await sendMessage({ sessionId: "utf8-torn", by: "main", text: "one" });
    const file = eventsPath(
      "utf8-torn",
      currentProjectKey(),
    );
    // Incomplete UTF-8 for U+4E2D (中): first two bytes only.
    fs.appendFileSync(file, Buffer.from([0xe4, 0xb8]));
    const before = fs.readFileSync(file);
    await expect(
      sendMessage({ sessionId: "utf8-torn", by: "main", text: "two" }),
    ).rejects.toThrow("Teamwork event log");
    expect(fs.readFileSync(file)).toEqual(before);
  });

  it("fails seq recovery when JSONL has no recoverable seq", async () => {
    await createTeamworkSession({ sessionId: "bad-jsonl", by: "main" });
    const file = eventsPath("bad-jsonl");
    fs.writeFileSync(file, 'not-json\n{"kind":"message"}\n');

    await expect(
      sendMessage({ sessionId: "bad-jsonl", by: "main", text: "two" }),
    ).rejects.toThrow("Teamwork event log");
  });

  it("keeps sequences monotonic as the validated history grows", async () => {
    await createTeamworkSession({ sessionId: "no-fullscan", by: "main" });
    // Write a large body of events directly through the API and ensure
    // the JSONL file grows without breaking seq assignment.
    for (let i = 0; i < 20; i++) {
      await sendMessage({
        sessionId: "no-fullscan",
        by: "main",
        text: "x".repeat(200) + ` #${i}`,
      });
    }
    const events = await readTeamworkEvents({ sessionId: "no-fullscan" });
    expect(events).toHaveLength(21);
    expect(events.at(-1)?.seq).toBe(21);
    const file = eventsPath(
      "no-fullscan",
      currentProjectKey(),
    );
    expect(fs.statSync(file).size).toBeGreaterThan(4096);
  });
  it("streams large EOF records and limited pages without whole-file buffering", async () => {
    await createTeamworkSession({ sessionId: "large-tail", by: "main" });
    const file = eventsPath("large-tail");
    const rows = Array.from({ length: 12000 }, (_, i) =>
      JSON.stringify({
        seq: i + 1,
        ts: "2026-12-28T00:00:00.000Z",
        kind: "message",
        by: "main",
        text: "x".repeat(80),
      }),
    );
    rows.push(
      JSON.stringify({
        seq: 12001,
        ts: "2026-12-28T00:00:00.000Z",
        kind: "message",
        by: "worker",
        text: "中".repeat(70000),
      }),
    );
    fs.writeFileSync(file, rows.join("\n"));
    const syncRead = vi.spyOn(fs, "readFileSync");
    const asyncRead = vi.spyOn(fsp, "readFile");
    await sendMessage({ sessionId: "large-tail", by: "main", text: "next" });
    const latest = await readTeamworkEvents({
      sessionId: "large-tail",
      limit: 2,
    });
    expect(latest.map((e) => e.seq)).toEqual([12001, 12002]);
    expect(latest[0]?.text).toBe("中".repeat(70000));
    expect(
      await readTeamworkEvents({
        sessionId: "large-tail",
        afterSeq: 11998,
        limit: 2,
      }),
    ).toMatchObject([{ seq: 11999 }, { seq: 12000 }]);
    expect(syncRead.mock.calls.filter(([target]) => target === file)).toEqual(
      [],
    );
    expect(asyncRead.mock.calls.filter(([target]) => target === file)).toEqual(
      [],
    );
  });
});
