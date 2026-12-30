import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";

import {
  teamworkSessionCursorKey,
  createTeamworkSession,
  interruptWorker,
  listWorkers,
  readTeamworkEvents,
  readWorkerInbox,
  requestInterrupt,
  sendMessage,
  spawnWorker,
  watchTeamworkSessions,
  watchWorkerInbox,
  watchWorkers,
  type CrossTeamworkEvent,
  type WorkerRuntime,
  type WorkerState,
} from "../../src/teamwork/index.js";
import { appendEvent } from "../../src/teamwork/internal/store/events.js";
import { eventsPath, projectKey, workerFile } from "../../src/teamwork/internal/store/paths.js";
import { setupTeamworkSessionTmp, type TmpEnv } from "./setup.js";

const fakeRuntime: WorkerRuntime = {
  start: async (input) => ({
    workerId: input.workerId,
    provider: "claude",
    pid: 4242,
    startedAt: new Date().toISOString(),
  }),
  interrupt: async () => ({ method: "provider", outcome: "interrupted" }),
};

async function takeN<T>(
  gen: AsyncGenerator<T>,
  n: number,
  timeoutMs = 4000,
): Promise<T[]> {
  const out: T[] = [];
  const deadline = Date.now() + timeoutMs;
  while (out.length < n && Date.now() < deadline) {
    const next = await Promise.race([
      gen.next(),
      new Promise<{ done: true; value: undefined }>((r) =>
        setTimeout(() => r({ done: true, value: undefined }), 250),
      ),
    ]);
    if (next.done) {
      if (next.value === undefined) continue; // poll timeout, retry
      break;
    }
    out.push(next.value as T);
  }
  return out;
}

describe("readTeamworkEvents pagination", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  async function seed(): Promise<void> {
    await createTeamworkSession({ sessionId: "c", by: "main" }); // seq 1
    for (let i = 0; i < 5; i++) {
      await sendMessage({ sessionId: "c", by: "main", text: `m${i}` }); // seq 2..6
    }
  }

  it("returns all events with no pagination options", async () => {
    await seed();
    const all = await readTeamworkEvents({ sessionId: "c" });
    expect(all).toHaveLength(6);
    expect(all.map((e) => e.seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("afterSeq returns events with seq > afterSeq ascending", async () => {
    await seed();
    const page = await readTeamworkEvents({ sessionId: "c", afterSeq: 3 });
    expect(page.map((e) => e.seq)).toEqual([4, 5, 6]);
  });

  it("beforeSeq returns events with seq < beforeSeq ascending", async () => {
    await seed();
    const page = await readTeamworkEvents({ sessionId: "c", beforeSeq: 4 });
    expect(page.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("limit alone returns the latest N events ascending", async () => {
    await seed();
    const page = await readTeamworkEvents({ sessionId: "c", limit: 2 });
    expect(page.map((e) => e.seq)).toEqual([5, 6]);
  });

  it("limit caps a cursor page", async () => {
    await seed();
    const page = await readTeamworkEvents({ sessionId: "c", afterSeq: 1, limit: 2 });
    expect(page.map((e) => e.seq)).toEqual([2, 3]);
  });

  it("rejects beforeSeq + afterSeq together", async () => {
    await seed();
    await expect(
      readTeamworkEvents({ sessionId: "c", afterSeq: 1, beforeSeq: 5 }),
    ).rejects.toThrow(/only one of/);
  });

  it("empty log returns empty under any option", async () => {
    await createTeamworkSession({ sessionId: "empty", by: "main" });
    const page = await readTeamworkEvents({ sessionId: "empty", afterSeq: 99 });
    expect(page).toEqual([]);
  });
});

describe("sendMessage delivery modes", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("appendOnly never writes undeliverable (default)", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await sendMessage({ sessionId: "c", by: "main", text: "hi", to: "ghost" });
    const events = await readTeamworkEvents({ sessionId: "c" });
    expect(events.some((e) => e.kind === "undeliverable")).toBe(false);
  });

  it.each([[], "", " \t "])("rejects an explicitly empty recipient instead of broadcasting: %j", async (to) => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await expect(sendMessage({ sessionId: "c", by: "main", to, text: "not broadcast" }))
      .rejects.toThrow("targets must not be empty");
    expect((await readTeamworkEvents({ sessionId: "c" })).filter(event => event.kind === "message")).toEqual([]);
    expect(await sendMessage({ sessionId: "c", by: "main", text: "actual broadcast" }))
      .toMatchObject({ kind: "message", text: "actual broadcast" });
  });

  it("records a strict self-target as undeliverable while preserving other recipients", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    for (const workerId of ["sender", "receiver"]) {
      await spawnWorker(
        { sessionId: "c", cwd: env.projectDir, by: "main", workerId, systemPrompt: "x" },
        fakeRuntime,
      );
    }
    const input = await sendMessage({
      sessionId: "c", by: "sender", to: ["sender", "receiver"],
      text: "work", deliveryMode: "requireRunningWorker",
    });
    expect(input.workerGenerations?.map(worker => worker.workerId)).toEqual(["receiver"]);
    expect((await readTeamworkEvents({ sessionId: "c" })).filter(event => event.kind === "undeliverable"))
      .toMatchObject([{ messageSeq: input.seq, targetWorker: "sender", reason: "self-target" }]);
  });

  it("requireKnownWorker signals undeliverable for unknown targets", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    const msg = await sendMessage({
      sessionId: "c",
      by: "main",
      text: "hi",
      to: "ghost",
      deliveryMode: "requireKnownWorker",
    });
    const events = await readTeamworkEvents({ sessionId: "c" });
    const undeliverable = events.find((e) => e.kind === "undeliverable");
    expect(undeliverable).toMatchObject({
      targetWorker: "ghost",
      messageSeq: msg.seq,
      reason: "worker-unknown",
    });
  });

  it.each(["requireKnownWorker", "requireRunningWorker"] as const)("%s rejects terminal targets", async (deliveryMode) => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x" },
      fakeRuntime,
    );
    await appendEvent("c", {
      kind: "killed",
      by: "cli:kill",
      worker: "w",
      reason: "explicit-kill",
    });
    const msg = await sendMessage({
      sessionId: "c",
      by: "main",
      text: "hi",
      to: "w",
      deliveryMode,
    });
    const events = await readTeamworkEvents({ sessionId: "c" });
    const undeliverable = events.find((e) => e.kind === "undeliverable");
    expect(undeliverable).toMatchObject({
      targetWorker: "w",
      messageSeq: msg.seq,
      reason: "worker-terminal",
    });
  });

  it("suppresses legacy rejections only for their recorded recipient", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    const rejected = await appendEvent("c", { kind: "message", by: "main", to: ["w", "x"], text: "old mixed target" });
    await appendEvent("c", { kind: "undeliverable", by: "main", targetWorker: "w", messageSeq: rejected.seq, reason: "worker-unknown" });
    await sendMessage({ sessionId: "c", by: "main", text: "explicit backlog", to: "w" });
    await appendEvent("c", { kind: "spawned", by: "main", as: "w" });
    await appendEvent("c", { kind: "spawned", by: "main", as: "x" });
    expect((await readWorkerInbox({ sessionId: "c", workerId: "x" })).map(row => row.event.text))
      .toEqual(["old mixed target"]);
    expect((await readWorkerInbox({ sessionId: "c", workerId: "w" })).map(row => row.event.text))
      .toEqual(["explicit backlog"]);
    const watcher = await watchWorkerInbox({ sessionId: "c", workerId: "w", fromStart: true, signal: AbortSignal.timeout(1000) });
    expect((await watcher.next()).value).toMatchObject({ event: { text: "explicit backlog" } });
    await watcher.return();
  });

  it("requireRunningWorker accepts a running worker", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x" },
      fakeRuntime,
    );
    await sendMessage({
      sessionId: "c",
      by: "main",
      text: "hi",
      to: "w",
      deliveryMode: "requireRunningWorker",
    });
    const events = await readTeamworkEvents({ sessionId: "c" });
    expect(events.some((e) => e.kind === "undeliverable")).toBe(false);
  });

  it("replays the original strict delivery decision after the worker registry changes", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    const input = {
      sessionId: "c", by: "main", to: "w", text: "strict input",
      idempotencyKey: "original-send", deliveryMode: "requireRunningWorker" as const,
    };
    const original = await sendMessage(input);
    await appendEvent("c", { kind: "spawned", by: "main", as: "w" });
    expect(await sendMessage(input)).toEqual(original);
    expect(await readWorkerInbox({ sessionId: "c", workerId: "w" })).toEqual([]);
    const events = await readTeamworkEvents({ sessionId: "c" });
    expect(events.filter(event => event.kind === "undeliverable")).toHaveLength(1);
    await expect(sendMessage({ ...input, text: "changed input" })).rejects.toThrow(
      /conflicting business payload/,
    );
  });

  it("never delivers a strict message to a later same-named worker", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await sendMessage({ sessionId: "c", by: "main", text: "strict", to: "w",
      deliveryMode: "requireRunningWorker" });
    await sendMessage({ sessionId: "c", by: "main", text: "pre-delivery", to: "w" });
    await appendEvent("c", { kind: "spawned", by: "main", as: "w" });
    await sendMessage({ sessionId: "c", by: "main", text: "first generation", to: "w",
      deliveryMode: "requireRunningWorker" });
    expect((await readWorkerInbox({ sessionId: "c", workerId: "w" })).map(row => row.event.text))
      .toEqual(["pre-delivery", "first generation"]);
    await appendEvent("c", { kind: "killed", by: "main", worker: "w" });
    await appendEvent("c", { kind: "spawned", by: "main", as: "w" });
    expect((await readWorkerInbox({ sessionId: "c", workerId: "w" })).map(row => row.event.text))
      .toEqual(["pre-delivery"]);
  });

  it("requireRunningWorker still accepts a worker after a completed turn", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x" },
      fakeRuntime,
    );
    await appendEvent("c", { kind: "done", by: "w" });
    await appendEvent("c", {
      kind: "turn_finished",
      by: "w",
      worker: "w",
      inputSeq: 2,
      turnId: "msg:2",
      outcome: "done",
    });
    await sendMessage({
      sessionId: "c",
      by: "main",
      text: "next",
      to: "w",
      deliveryMode: "requireRunningWorker",
    });
    const events = await readTeamworkEvents({ sessionId: "c" });
    expect(events.some((e) => e.kind === "undeliverable")).toBe(false);
  });

  it("strict mode does not flag broadcast messages", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await sendMessage({
      sessionId: "c",
      by: "main",
      text: "hi",
      deliveryMode: "requireRunningWorker",
    });
    const events = await readTeamworkEvents({ sessionId: "c" });
    expect(events.some((e) => e.kind === "undeliverable")).toBe(false);
  });
});

describe("spawnWorker / interrupt APIs", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("spawnWorker starts via runtime and appends spawned with inboxPolicy", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    const state = await spawnWorker(
      {
        sessionId: "c",
        cwd: env.projectDir,
        by: "main",
        workerId: "w",
        provider: "claude",
        systemPrompt: "x",
        inboxPolicy: "broadcastAndExplicit",
      },
      fakeRuntime,
    );
    expect(state).toMatchObject({
      workerId: "w",
      lifecycle: "running",
      inboxPolicy: "broadcastAndExplicit",
    });
    const events = await readTeamworkEvents({ sessionId: "c" });
    const spawned = events.find((e) => e.kind === "spawned");
    expect(spawned).toMatchObject({
      as: "w",
      inboxPolicy: "broadcastAndExplicit",
      pid: 4242,
    });
  });

  it("requestInterrupt appends a durable-only interrupt_requested event", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    const evt = await requestInterrupt({
      sessionId: "c",
      by: "main",
      workerId: "w",
      reason: "user",
    });
    expect(evt.kind).toBe("interrupt_requested");
    const events = await readTeamworkEvents({ sessionId: "c" });
    expect(events.filter((e) => e.kind === "interrupted")).toHaveLength(0);
  });

  it("admits only one concurrent start for the same worker", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const start = vi.fn(async (input: Parameters<WorkerRuntime["start"]>[0]) => {
      await gate;
      return fakeRuntime.start(input);
    });
    const input = {
      sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x",
    };
    const first = spawnWorker(input, { start });
    await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
    const second = spawnWorker(input, { start });
    const settled = Promise.allSettled([first, second]);
    release();
    const results = await settled;
    expect(results[0].status).toBe("fulfilled");
    expect(results[1].status).toBe("rejected");
    expect(start).toHaveBeenCalledOnce();
    const events = await readTeamworkEvents({ sessionId: "c" });
    expect(events.filter(event => event.kind === "spawned")).toHaveLength(1);
    expect((results[0] as PromiseFulfilledResult<WorkerState>).value.spawnSeq).toBe(2);
  });

  it.each(["event-open", "handle-rename"])("retains the exact launch handle and original fact when publication fails: %s", async (failurePoint) => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    const file = eventsPath("c");
    const open = fsp.open.bind(fsp);
    const rename = fs.renameSync.bind(fs);
    const fault = failurePoint === "handle-rename"
      ? vi.spyOn(fs, "renameSync").mockImplementation((...args) => {
          if (args[1] === workerFile("c", "w", "reservation"))
            throw new Error("injected handle publication failure");
          return rename(...args);
        })
      : vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      if (args[0] === file && typeof args[1] === "number" && args[1] & fs.constants.O_APPEND)
        throw new Error("injected event publication failure");
      return open(...args);
    });
    const start = vi.fn(fakeRuntime.start);
    const input = {
      sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x",
    };
    const failure = await spawnWorker(input, { start }).catch(error => error as Error);
    expect(failure).toMatchObject({
      cause: { handle: { workerId: "w", pid: 4242 }, spawned: { kind: "spawned", as: "w" } },
    });
    fault.mockRestore();
    const reservation = workerFile("c", "w", "reservation");
    const current = JSON.parse(fs.readFileSync(reservation, "utf8"));
    if (failurePoint === "handle-rename") expect(current.handle).toBeUndefined();
    const held = failurePoint === "handle-rename"
      ? JSON.parse(fs.readFileSync(`${reservation}.${current.launchId}.tmp`, "utf8"))
      : current;
    expect(held).toMatchObject({
      source: "core", worker: "w", handle: { pid: 4242 },
      spawned: { idempotencyKey: expect.stringMatching(/^spawn:/), as: "w" },
    });
    await expect(spawnWorker({ ...input, systemPrompt: "different" }, { start }))
      .rejects.toThrow("different request");
    expect(await spawnWorker(input, { start })).toMatchObject({ workerId: "w", spawnSeq: 2 });
    expect(start).toHaveBeenCalledOnce();
    expect(fs.existsSync(workerFile("c", "w", "reservation"))).toBe(false);
    expect((await readTeamworkEvents({ sessionId: "c" })).filter(event => event.kind === "spawned")).toHaveLength(1);
  });

  it("does not relaunch when the runtime rejects without proving whether it started", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    const start = vi.fn(async () => { throw new Error("lost start acknowledgement"); });
    const input = {
      sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x",
    };
    await expect(spawnWorker(input, { start })).rejects.toThrow("publication is incomplete");
    await expect(spawnWorker(input, { start })).rejects.toThrow("unresolved");
    expect(start).toHaveBeenCalledOnce();
    expect(fs.existsSync(workerFile("c", "w", "reservation"))).toBe(true);
    expect((await readTeamworkEvents({ sessionId: "c" })).some(event => event.kind === "spawned")).toBe(false);
  });

  it("interruptWorker does not send a stop or record an interrupt for an idle worker", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x" },
      fakeRuntime,
    );
    const result = await interruptWorker(
      { sessionId: "c", by: "main", workerId: "w", reason: "user" },
      fakeRuntime,
    );
    expect(result.interrupted).toBe(false);
    expect(result.delivery).toBe("no-active-turn");
    const events = await readTeamworkEvents({ sessionId: "c" });
    expect(events.some((e) => e.kind === "interrupt_requested")).toBe(true);
    expect(events.some((e) => e.kind === "interrupted")).toBe(false);
  });

  it("interruptWorker reports worker-unknown and skips the runtime", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    let called = false;
    const probe: WorkerRuntime = {
      start: fakeRuntime.start,
      interrupt: async () => {
        called = true;
        return { method: "provider", outcome: "interrupted" };
      },
    };
    const result = await interruptWorker(
      { sessionId: "c", by: "main", workerId: "ghost" },
      probe,
    );
    expect(result.delivery).toBe("worker-unknown");
    expect(result.interrupted).toBe(false);
    expect(called).toBe(false);
  });

  it("interruptWorker reports interrupted-current-turn for a mid-turn worker", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x" },
      fakeRuntime,
    );
    await appendEvent("c", {
      kind: "turn_started",
      by: "w",
      worker: "w",
      inputSeq: 0,
      turnId: "t1",
    });
    const result = await interruptWorker(
      { sessionId: "c", by: "main", workerId: "w" },
      fakeRuntime,
    );
    expect(result.delivery).toBe("interrupted-current-turn");
  });

  it("replays the original keyed runtime interrupt and refuses a changed request or executor", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x" },
      fakeRuntime,
    );
    await appendEvent("c", {
      kind: "turn_started", by: "w", worker: "w", inputSeq: 0, turnId: "t1",
    });
    const interrupt = vi.fn(fakeRuntime.interrupt);
    const input = { sessionId: "c", by: "main", workerId: "w", message: "redirect", idempotencyKey: "control-1" };
    const first = await interruptWorker(input, { start: fakeRuntime.start, interrupt });
    expect(await interruptWorker(input, { start: fakeRuntime.start, interrupt })).toEqual(first);
    expect(interrupt).toHaveBeenCalledOnce();
    expect(first.event).toMatchObject({ kind: "interrupted", inputSeq: expect.any(Number) });
    expect((await readTeamworkEvents({ sessionId: "c" })).find(event => event.kind === "interrupt_requested"))
      .toMatchObject({ executor: "runtime" });
    await expect(interruptWorker({ ...input, message: "different" }, { start: fakeRuntime.start, interrupt }))
      .rejects.toThrow("conflicting business payload");
    await expect(requestInterrupt(input)).rejects.toThrow("conflicting business payload");
    expect(interrupt).toHaveBeenCalledOnce();
  });

  it("does not repeat an unconfirmed keyed runtime action or deduplicate independent requests by text", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x" },
      fakeRuntime,
    );
    await appendEvent("c", {
      kind: "turn_started", by: "w", worker: "w", inputSeq: 0, turnId: "t1",
    });
    const interrupt = vi.fn(async () => { throw new Error("lost acknowledgement"); });
    const input = { sessionId: "c", by: "main", workerId: "w", idempotencyKey: "unknown-control" };
    await expect(interruptWorker(input, { start: fakeRuntime.start, interrupt })).rejects.toThrow("lost acknowledgement");
    await expect(interruptWorker(input, { start: fakeRuntime.start, interrupt })).rejects.toThrow("unknown");
    expect(interrupt).toHaveBeenCalledOnce();
    const independent = { sessionId: "c", by: "main", workerId: "w", message: "same text" };
    expect((await requestInterrupt(independent)).seq).not.toBe((await requestInterrupt(independent)).seq);
  });
});

describe("listWorkers / watchWorkers", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("listWorkers hides terminal workers by default", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "live", systemPrompt: "x" },
      fakeRuntime,
    );
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "gone", systemPrompt: "x" },
      fakeRuntime,
    );
    await appendEvent("c", {
      kind: "killed",
      by: "cli:kill",
      worker: "gone",
      reason: "explicit-kill",
    });

    const active = await listWorkers({ sessionId: "c" });
    expect(active.map((w) => w.workerId)).toEqual(["live"]);

    const all = await listWorkers({ sessionId: "c", includeTerminal: true });
    expect(all.map((w) => w.workerId).sort()).toEqual(["gone", "live"]);
    expect(all.find((w) => w.workerId === "live")?.sessionId?.name).toBe("c");
  });

  it("listWorkers keeps a worker active after adapter done events", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x" },
      fakeRuntime,
    );
    await appendEvent("c", { kind: "done", by: "w" });

    const active = await listWorkers({ sessionId: "c" });
    expect(active.map((w) => w.workerId)).toEqual(["w"]);
    expect(active[0]).toMatchObject({ lifecycle: "running", terminal: false });
  });

  it("watchWorkers yields a snapshot then updates on new events", async () => {
    await createTeamworkSession({ sessionId: "c", by: "main" });
    await spawnWorker(
      { sessionId: "c", cwd: env.projectDir, by: "main", workerId: "w", systemPrompt: "x" },
      fakeRuntime,
    );
    const ac = new AbortController();
    const gen = watchWorkers({ sessionId: "c", sinceSeq: 0, signal: ac.signal });

    const first = await gen.next();
    expect((first.value as WorkerState[])[0].workerId).toBe("w");

    await appendEvent("c", {
      kind: "turn_started",
      by: "w",
      worker: "w",
      inputSeq: 0,
      turnId: "t1",
    });
    const updates = await takeN(gen, 1);
    ac.abort();
    expect(updates[0]?.[0]?.activity).toBe("mid-turn");
  });
});

describe("watchTeamworkSessions cross-sessionId fan-in", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("teamworkSessionCursorKey is stable per scope/project/name", () => {
    expect(
      teamworkSessionCursorKey({ name: "n", scope: "project", project: "p", dir: "/x" }),
    ).toBe("project/p/n");
  });

  it("fans in events from multiple Teamwork Sessions in a project scope", async () => {
    await createTeamworkSession({ sessionId: "a", by: "main" });
    await createTeamworkSession({ sessionId: "b", by: "main" });
    await sendMessage({ sessionId: "a", by: "main", text: "from-a" });
    await sendMessage({ sessionId: "b", by: "main", text: "from-b" });

    const projectKey = env.projectDir.replace(/[\\/_]/g, "-").replace(/[^A-Za-z0-9.-]/g, "-");
    const ac = new AbortController();
    const gen = watchTeamworkSessions({
      scope: { projectKey },
      signal: ac.signal,
      discoveryIntervalMs: 100,
    });
    const events = await takeN(gen, 4);
    ac.abort();
    await gen.return(undefined);

    const sessionIds = new Set(events.map((e) => e.sessionId.name));
    expect(sessionIds).toEqual(new Set(["a", "b"]));
    const last = events[events.length - 1] as CrossTeamworkEvent;
    expect(Object.keys(last.cursor).length).toBeGreaterThanOrEqual(2);
  });

  it("surfaces corruption instead of silently restarting beyond unread history", async () => {
    await createTeamworkSession({ sessionId: "broken", by: "main" });
    fs.appendFileSync(eventsPath("broken"), "{broken}\n");
    const gen = watchTeamworkSessions({
      scope: { projectKey: projectKey(env.projectDir) },
    });
    await expect(gen.next()).rejects.toThrow(/event log/);
  });

  it("discovers Teamwork Sessions created after the watcher starts", async () => {
    await createTeamworkSession({ sessionId: "a", by: "main" });
    const projectKey = env.projectDir.replace(/[\\/_]/g, "-").replace(/[^A-Za-z0-9.-]/g, "-");
    const ac = new AbortController();
    const gen = watchTeamworkSessions({
      scope: { projectKey },
      signal: ac.signal,
      discoveryIntervalMs: 100,
      fromStartNewTeamworkSessions: true,
    });
    // consume the backlog from sessionId "a"
    await takeN(gen, 1);
    await createTeamworkSession({ sessionId: "late", by: "main" });
    await sendMessage({ sessionId: "late", by: "main", text: "hello" });
    const more = await takeN(gen, 1, 5000);
    ac.abort();
    await gen.return(undefined);
    expect(more.some((e) => e.sessionId.name === "late")).toBe(true);
  });
});
