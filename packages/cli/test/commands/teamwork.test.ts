import { spawn as spawnChild } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTeamworkSession } from "../../src/commands/teamwork/create.js";
import {
  teamworkSessionContextAdd,
  teamworkSessionContextList,
} from "../../src/commands/teamwork/context.js";
import { teamworkSessionInterrupt } from "../../src/commands/teamwork/interrupt.js";
import { teamworkSessionMessages } from "../../src/commands/teamwork/messages.js";
import { teamworkSessionSend } from "../../src/commands/teamwork/send.js";
import {
  finalizeSupervisorExit,
  runSupervisorInbox,
  cleanupSupervisorRuntime,
  publishSupervisorStartup,
} from "../../src/commands/teamwork/supervisor.js";
import { createShutdown } from "../../src/commands/teamwork/supervisor/shutdown.js";
import {
  acquireLock,
  releaseLock,
} from "../../src/commands/teamwork/store/lock.js";
import { runInboxWatcher } from "../../src/commands/teamwork/supervisor/inbox.js";
import {
  applyParseResult,
  createStdoutDrainControl,
  MAX_STDOUT_RECORD_BYTES,
  pumpStdout,
  startStdoutPump,
} from "../../src/commands/teamwork/supervisor/stdout.js";
import { TurnTracker } from "../../src/commands/teamwork/supervisor/turns.js";
import {
  teamworkSessionTitleClear,
  teamworkSessionTitleSet,
} from "../../src/commands/teamwork/title.js";
import { teamworkSessionThreadPost } from "../../src/commands/teamwork/threads.js";
import {
  appendEvent,
  readTeamworkEvents,
} from "../../src/commands/teamwork/store/events.js";
import { matchesEventFilter } from "../../src/commands/teamwork/store/filter.js";
import * as watchStore from "../../src/commands/teamwork/store/watch.js";
import {
  teamworkRoot,
  eventsPath,
  projectKey,
  workerFile,
} from "../../src/commands/teamwork/store/paths.js";
import { parseCsv } from "../../src/commands/teamwork/store/schema.js";
import { reduceThreads } from "../../src/commands/teamwork/store/thread-state.js";

const noop = (): void => undefined;

describe("Teamwork Session storage and forums", () => {
  let tmpDir: string;
  let projectDir: string;
  let oldRoot: string | undefined;
  let oldProject: string | undefined;
  let originalStdin: typeof process.stdin;
  let originalExitCode: typeof process.exitCode;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-teamwork-test-"));
    projectDir = path.join(tmpDir, "project");
    fs.mkdirSync(projectDir);
    oldRoot = process.env.TRELLIS_TEAMWORK_ROOT;
    oldProject = process.env.TRELLIS_TEAMWORK_PROJECT;
    originalStdin = process.stdin;
    originalExitCode = process.exitCode;
    process.env.TRELLIS_TEAMWORK_ROOT = path.join(tmpDir, "teamwork");
    delete process.env.TRELLIS_TEAMWORK_PROJECT;
    vi.spyOn(process, "cwd").mockReturnValue(projectDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
  });

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
    if (oldRoot === undefined) delete process.env.TRELLIS_TEAMWORK_ROOT;
    else process.env.TRELLIS_TEAMWORK_ROOT = oldRoot;
    if (oldProject === undefined) delete process.env.TRELLIS_TEAMWORK_PROJECT;
    else process.env.TRELLIS_TEAMWORK_PROJECT = oldProject;
    Object.defineProperty(process, "stdin", {
      value: originalStdin,
      configurable: true,
    });
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("honors TRELLIS_TEAMWORK_ROOT for project Teamwork Sessions", async () => {
    await createTeamworkSession("root-check", { by: "main" });

    expect(teamworkRoot()).toBe(path.join(tmpDir, "teamwork"));
    expect(
      fs.existsSync(eventsPath("root-check", projectKey(projectDir))),
    ).toBe(true);
  });

  it("follows from the printed snapshot without losing an event committed before subscription", async () => {
    const session = "follow-gap";
    await createTeamworkSession(session, { by: "main" });
    vi.mocked(console.log).mockClear();
    const watch = watchStore.watchEvents;
    vi.spyOn(watchStore, "watchEvents").mockImplementation(
      (name, filter, opts) =>
        (async function* () {
          await appendEvent(name, {
            kind: "message",
            by: "main",
            text: "in the gap",
          });
          for await (const event of watch(name, filter, opts)) {
            yield event;
            return;
          }
        })(),
    );
    const listeners = process.listenerCount("SIGINT");
    await teamworkSessionMessages(session, { raw: true, follow: true });
    expect(
      vi
        .mocked(console.log)
        .mock.calls.map(([line]) => JSON.parse(String(line))),
    ).toMatchObject([
      { kind: "create", seq: 1 },
      { kind: "message", seq: 2, text: "in the gap" },
    ]);
    expect(process.listenerCount("SIGINT")).toBe(listeners);
  });

  it("renders teammate lifecycle labels in Teamwork messages", async () => {
    await createTeamworkSession("teammate-labels", { by: "main" });
    await appendEvent("teammate-labels", {
      kind: "spawned",
      by: "main",
      as: "reviewer-a",
      provider: "codex",
    });
    await appendEvent("teammate-labels", {
      kind: "supervisor_warning",
      by: "supervisor:reviewer-a",
      worker: "reviewer-a",
      reason: "timeout_approaching",
    });

    await teamworkSessionMessages("teammate-labels", {});

    const output = vi
      .mocked(console.log)
      .mock.calls.map(([line]) => String(line))
      .join("\n");
    expect(output).toContain("teammate=reviewer-a");
    expect(output).not.toContain("worker=");
  });

  it("reduces structured thread events into board state", async () => {
    const linkedFile = path.join(tmpDir, "context.md");
    fs.writeFileSync(linkedFile, "# Context\n");

    await createTeamworkSession("roadmap", {
      by: "main",
      scope: "global",
      type: "forum",
      description: "Local Trellis feedback board",
      contextFile: [linkedFile],
      contextRaw: ["watch Teamwork Session UX"],
    });
    await teamworkSessionThreadPost("roadmap", {
      as: "main",
      scope: "global",
      action: "opened",
      thread: "issue-1",
      title: "Teamwork forum mode",
      description: "Track forum feedback.",
      labels: "teamwork,ux",
      assignees: "arch",
    });
    await teamworkSessionThreadPost("roadmap", {
      as: "arch",
      scope: "global",
      action: "comment",
      thread: "issue-1",
      text: "Reviewed function shape.",
    });
    await teamworkSessionThreadPost("roadmap", {
      as: "main",
      scope: "global",
      action: "status",
      thread: "issue-1",
      status: "closed",
    });
    await teamworkSessionThreadPost("roadmap", {
      as: "main",
      scope: "global",
      action: "labels",
      thread: "issue-1",
      labels: "teamwork,reviewed",
    });
    await teamworkSessionThreadPost("roadmap", {
      as: "main",
      scope: "global",
      action: "summary",
      thread: "issue-1",
      summary: "Teamwork Session thread behavior reviewed.",
    });
    await teamworkSessionThreadPost("roadmap", {
      as: "main",
      scope: "global",
      action: "processed",
      thread: "issue-1",
    });

    const events = await readTeamworkEvents("roadmap", "_global");
    const state = reduceThreads(events);

    expect(state).toHaveLength(1);
    expect(state[0]).toMatchObject({
      thread: "issue-1",
      title: "Teamwork forum mode",
      status: "processed",
      labels: ["teamwork", "reviewed"],
      assignees: ["arch"],
      summary: "Teamwork Session thread behavior reviewed.",
      lastSeq: events.at(-1)?.seq,
      comments: 1,
    });

    vi.mocked(console.log).mockClear();
    await teamworkSessionMessages("roadmap", { scope: "global" });
    const boardOutput = vi
      .mocked(console.log)
      .mock.calls.map(([line]) => String(line))
      .join("\n");
    expect(boardOutput).toContain("Forum Teamwork Session: showing threads");
    expect(boardOutput).toContain("issue-1 [processed] Teamwork forum mode");

    vi.mocked(console.log).mockClear();
    await teamworkSessionMessages("roadmap", { scope: "global", last: 1 });
    expect(
      vi
        .mocked(console.log)
        .mock.calls.map(([line]) => String(line))
        .join("\n"),
    ).not.toContain("showing threads");

    vi.mocked(console.log).mockClear();
    await teamworkSessionMessages("roadmap", {
      scope: "global",
      kind: "create",
    });
    const createOutput = vi
      .mocked(console.log)
      .mock.calls.map(([line]) => String(line))
      .join("\n");
    expect(createOutput).toContain("description: Local Trellis feedback board");
    expect(createOutput).toContain(`context:file: ${linkedFile}`);
    expect(createOutput).toContain("context:raw: watch Teamwork Session UX");

    vi.mocked(console.log).mockClear();
    await teamworkSessionMessages("roadmap", {
      scope: "global",
      thread: "issue-1",
    });
    const threadOutput = vi
      .mocked(console.log)
      .mock.calls.map(([line]) => String(line))
      .join("\n");
    expect(threadOutput).toContain("description: Track forum feedback.");
  });

  it("requires explicit scope when a Teamwork Session exists in global and project scopes", async () => {
    await createTeamworkSession("dupe", { by: "main" });
    await createTeamworkSession("dupe", { by: "main", scope: "global" });

    await expect(
      teamworkSessionSend("dupe", { as: "main", text: "ambiguous" }),
    ).rejects.toThrow("Use --scope global or --scope project");

    await teamworkSessionSend("dupe", {
      as: "main",
      text: "global message",
      scope: "global",
    });

    const events = await readTeamworkEvents("dupe", "_global");
    expect(events.at(-1)).toMatchObject({
      kind: "message",
      text: "global message",
    });
  });

  it("keeps CLI global reads from changing the destination of later local creation", async () => {
    await createTeamworkSession("shared", { by: "main", scope: "global" });
    await teamworkSessionMessages("shared", { scope: "global", raw: true });
    await createTeamworkSession("local", { by: "main" });
    expect(process.env.TRELLIS_TEAMWORK_PROJECT).toBeUndefined();
    expect(
      (await readTeamworkEvents("local", projectKey(projectDir)))[0]?.kind,
    ).toBe("create");
    expect(fs.existsSync(eventsPath("local", "_global"))).toBe(false);
  });

  it.each([" , ", "main"])(
    "rejects an empty or self recipient without publishing an input: %s",
    async (to) => {
      await createTeamworkSession("bad-target", { by: "main" });
      await expect(
        teamworkSessionSend("bad-target", { as: "main", to, text: "work" }),
      ).rejects.toThrow(/recipient|own message/);
      expect(
        (await readTeamworkEvents("bad-target")).filter(
          (event) => event.kind === "message",
        ),
      ).toEqual([]);
    },
  );

  it("writes undeliverable events for strict CLI delivery mode", async () => {
    await createTeamworkSession("strict-send", { by: "main" });

    await teamworkSessionSend("strict-send", {
      as: "main",
      text: "hello",
      to: "ghost",
      deliveryMode: "requireKnownWorker",
    });

    const events = await readTeamworkEvents(
      "strict-send",
      projectKey(projectDir),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "undeliverable",
      targetWorker: "ghost",
      messageSeq: 2,
      reason: "worker-unknown",
      origin: "cli",
    });
    expect(process.exitCode).toBe(1);
    expect(vi.mocked(console.error).mock.calls.flat().join(" ")).toContain(
      "undeliverable to: ghost",
    );
  });

  it("posts thread event text from a file with send-compatible trimming", async () => {
    const bodyFile = path.join(tmpDir, "body.md");
    fs.writeFileSync(bodyFile, "## Review\n\nLooks good.\n\n");
    await createTeamworkSession("file-post", {
      by: "main",
      type: "forum",
    });

    await teamworkSessionThreadPost("file-post", {
      as: "check",
      action: "comment",
      thread: "issue-1",
      textFile: bodyFile,
    });

    const events = await readTeamworkEvents(
      "file-post",
      projectKey(projectDir),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "thread",
      action: "comment",
      thread: "issue-1",
      text: "## Review\n\nLooks good.",
    });
  });

  it("prefers non-empty inline post text over text-file input", async () => {
    const bodyFile = path.join(tmpDir, "ignored.md");
    fs.writeFileSync(bodyFile, "file body\n");
    await createTeamworkSession("precedence-post", {
      by: "main",
      type: "forum",
    });

    await teamworkSessionThreadPost("precedence-post", {
      as: "check",
      action: "comment",
      thread: "issue-1",
      text: "inline body",
      textFile: bodyFile,
    });

    const events = await readTeamworkEvents(
      "precedence-post",
      projectKey(projectDir),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "thread",
      action: "comment",
      thread: "issue-1",
      text: "inline body",
    });
  });

  it("posts thread event text from stdin", async () => {
    await createTeamworkSession("stdin-post", {
      by: "main",
      type: "forum",
    });
    const stdin = new PassThrough();
    Object.defineProperty(process, "stdin", {
      value: stdin,
      configurable: true,
    });

    const posted = teamworkSessionThreadPost("stdin-post", {
      as: "check",
      action: "comment",
      thread: "issue-1",
      stdin: true,
    });
    stdin.end("Body from stdin\n");
    await posted;

    const events = await readTeamworkEvents(
      "stdin-post",
      projectKey(projectDir),
    );
    expect(events.at(-1)).toMatchObject({
      kind: "thread",
      action: "comment",
      thread: "issue-1",
      text: "Body from stdin",
    });
  });

  it("defaults context and title author to main when --as is omitted", async () => {
    await createTeamworkSession("defaults", {
      by: "main",
      type: "forum",
    });
    await teamworkSessionThreadPost("defaults", {
      as: "main",
      action: "opened",
      thread: "issue-1",
    });

    await teamworkSessionContextAdd("defaults", {
      raw: ["Teamwork note"],
    });
    await teamworkSessionContextAdd("defaults", {
      thread: "issue-1",
      raw: ["thread note"],
    });
    await teamworkSessionTitleSet("defaults", {
      title: "Readable",
    });
    await teamworkSessionTitleClear("defaults", {});

    const events = await readTeamworkEvents("defaults", projectKey(projectDir));
    expect(events.slice(-4).map((event) => event.by)).toEqual([
      "main",
      "main",
      "main",
      "main",
    ]);

    vi.mocked(console.log).mockClear();
    await teamworkSessionContextList("defaults", {});
    expect(vi.mocked(console.log).mock.calls[0]?.[0]).toBe(
      "raw  Teamwork note",
    );
  });

  it("records turn_finished when a worker emits a terminal event", async () => {
    await createTeamworkSession("turns", { by: "main" });
    const tracker = new TurnTracker();
    tracker.begin(2);
    const shutdown = {
      markTerminalEmitted: vi.fn(),
    };
    const child = {
      stdin: { write: vi.fn() },
    };

    await applyParseResult(
      "turns",
      "worker",
      { events: [{ kind: "done", payload: { duration_ms: 10 } }] },
      child as never,
      shutdown as never,
      tracker,
    );

    const events = await readTeamworkEvents("turns", projectKey(projectDir));
    expect(events.slice(-2)).toMatchObject([
      { kind: "done", by: "worker", duration_ms: 10 },
      {
        kind: "turn_finished",
        by: "worker",
        worker: "worker",
        inputSeq: 2,
        turnId: "msg:2",
        outcome: "done",
      },
    ]);
  });

  it("does not finish a replacement turn while persisting an old terminal event", async () => {
    await createTeamworkSession("turn-race", { by: "main" });
    const tracker = new TurnTracker();
    const old = tracker.begin(2);
    const file = eventsPath("turn-race");
    const open = fsp.open.bind(fsp);
    let switched = false;
    vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
      const handle = await open(...args);
      if (args[0] === file) {
        const write = handle.writeFile.bind(handle);
        vi.spyOn(handle, "writeFile").mockImplementation(
          async (data, ...options) => {
            const result = await write(data, ...options);
            if (
              !switched &&
              typeof data === "string" &&
              data.includes('"kind":"done"')
            ) {
              switched = true;
              tracker.abortCurrent();
              tracker.begin(5);
            }
            return result;
          },
        );
      }
      return handle;
    });
    await applyParseResult(
      "turn-race",
      "worker",
      { events: [{ kind: "done" }] },
      { stdin: { write: vi.fn() } } as never,
      { markTerminalEmitted: vi.fn() } as never,
      tracker,
    );
    expect(tracker.current()).toMatchObject({ inputSeq: 5, turnId: "msg:5" });
    const events = await readTeamworkEvents("turn-race");
    expect(events.find((event) => event.kind === "done")).toMatchObject({
      inputSeq: old.inputSeq,
      turnId: old.turnId,
    });
    expect(
      events.some(
        (event) => event.kind === "turn_finished" && event.inputSeq === 5,
      ),
    ).toBe(false);
  });

  it("records actual process exit once even after an earlier completed turn", async () => {
    await createTeamworkSession("process-after-turn", { by: "main" });
    const spawned = await appendEvent("process-after-turn", {
      kind: "spawned",
      by: "main",
      as: "worker",
      provider: "codex",
    });
    const shutdown = createShutdown({
      sessionId: "process-after-turn",
      workerName: "worker",
      log: { write: noop },
      getChild: () => ({ exitCode: 1, signalCode: null }) as never,
      graceMs: 5,
      getSpawnSeq: () => spawned.seq,
    });
    shutdown.markTerminalEmitted();
    await shutdown.finalizeOnExit(1, null);
    await shutdown.finalizeOnExit(1, null);
    await shutdown.request("SIGTERM", "explicit-kill");
    const events = await readTeamworkEvents("process-after-turn");
    expect(events).toHaveLength(3);
    expect(events.filter((event) => event.processExit === true)).toEqual([
      expect.objectContaining({
        kind: "error",
        by: "worker",
        worker: "worker",
        spawnSeq: 2,
        exit_code: 1,
      }),
    ]);
  });

  it("retains recovery sidecars when the actual exit event cannot be persisted", async () => {
    const cleanup = vi.fn();
    const exit = vi.fn();
    await finalizeSupervisorExit({
      stdoutDrained: Promise.resolve(),
      drainTimeoutMs: 10,
      abortStdoutDrain: noop,
      finalizeOnExit: async () => {
        throw new Error("exit event publication failed");
      },
      cleanup,
      exit,
    });
    expect(cleanup).not.toHaveBeenCalled();
    expect(exit).toHaveBeenCalledOnce();
  });

  it("continues shutdown after intent publication fails and retains the damaged log", async () => {
    await createTeamworkSession("shutdown-event-failure", { by: "main" });
    const file = eventsPath("shutdown-event-failure");
    fs.appendFileSync(file, "{broken}\n");
    const original = fs.readFileSync(file);
    const child = {
      exitCode: null,
      signalCode: null,
      stdin: { end: vi.fn() },
      kill: vi.fn(),
    };
    const messages: string[] = [];
    vi.useFakeTimers();
    try {
      const shutdown = createShutdown({
        sessionId: "shutdown-event-failure",
        workerName: "worker",
        getChild: () => child as never,
        graceMs: 5,
        log: {
          write: (message) => {
            messages.push(message);
          },
        },
      });
      await shutdown.request("SIGTERM", "crash");
      await vi.advanceTimersByTimeAsync(10);
      expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
      expect(messages.join("")).toContain("shutdown intent publication failed");
      await expect(shutdown.finalizeOnExit(null, "SIGKILL")).rejects.toThrow(
        "Teamwork event log",
      );
      expect(fs.readFileSync(file)).toEqual(original);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps shutdown intent distinct from the later actual child exit", async () => {
    await createTeamworkSession("intent-before-exit", { by: "main" });
    const spawned = await appendEvent("intent-before-exit", {
      kind: "spawned",
      by: "main",
      as: "worker",
    });
    const shutdown = createShutdown({
      sessionId: "intent-before-exit",
      workerName: "worker",
      log: { write: noop },
      graceMs: 5,
      getChild: () =>
        ({ exitCode: 0, signalCode: null, stdin: { end: noop } }) as never,
      getSpawnSeq: () => spawned.seq,
    });
    await shutdown.request("SIGTERM", "explicit-kill");
    expect(
      (await readTeamworkEvents("intent-before-exit")).at(-1),
    ).toMatchObject({
      kind: "killed",
      worker: "worker",
      spawnSeq: spawned.seq,
      processExit: false,
    });
    await shutdown.finalizeOnExit(0, null);
    expect(
      (await readTeamworkEvents("intent-before-exit")).at(-1),
    ).toMatchObject({
      kind: "killed",
      worker: "worker",
      spawnSeq: spawned.seq,
      processExit: true,
    });
  });

  it("keeps an unconfirmed stdin interrupt queued instead of inventing an abort", async () => {
    await createTeamworkSession("interrupt-turns", { by: "main" });
    await teamworkSessionSend("interrupt-turns", {
      as: "main",
      text: "slow work",
      to: "worker",
    });
    const tracker = new TurnTracker();
    tracker.begin(2);
    await appendEvent("interrupt-turns", {
      kind: "spawned",
      by: "main",
      as: "worker",
      provider: "claude",
    });
    await appendEvent("interrupt-turns", {
      kind: "turn_started",
      by: "worker",
      worker: "worker",
      inputSeq: 2,
      turnId: "msg:2",
    });
    fs.writeFileSync(
      workerFile("interrupt-turns", "worker", "inbox-cursor"),
      "2",
    );
    const abort = new AbortController();
    const stdinWrite = vi.fn();
    const child = {
      stdin: { write: stdinWrite },
    };
    const adapter = {
      provider: "claude",
      buildArgs: vi.fn(),
      createCtx: vi.fn(),
      isReady: vi.fn(() => true),
      parseLine: vi.fn(() => ({ events: [] })),
      encodeUserMessage: vi.fn((text: string) => JSON.stringify({ text })),
      encodeInterruptMessage: vi.fn((text: string) =>
        JSON.stringify({ interrupt: text }),
      ),
    };

    const watcher = runInboxWatcher({
      sessionId: "interrupt-turns",
      workerName: "worker",
      adapter: adapter as never,
      ctx: undefined,
      child: child as never,
      signal: abort.signal,
      turnTracker: tracker,
    });

    await teamworkSessionInterrupt("interrupt-turns", {
      as: "main",
      text: "stop",
      to: "worker",
    });
    await vi.waitUntil(() => stdinWrite.mock.calls.length > 0, {
      timeout: 1000,
    });
    expect(stdinWrite.mock.calls).toEqual([
      [JSON.stringify({ interrupt: "" })],
    ]);
    expect(tracker.finish()?.inputSeq).toBe(2);
    await vi.waitUntil(() => stdinWrite.mock.calls.length === 2, {
      timeout: 1000,
    });
    abort.abort();
    await watcher;

    const events = await readTeamworkEvents(
      "interrupt-turns",
      projectKey(projectDir),
    );
    expect(events.slice(-3)).toMatchObject([
      {
        kind: "interrupt_requested",
        by: "main",
        worker: "worker",
        reason: "user",
      },
      {
        kind: "interrupted",
        worker: "worker",
        method: "stdin",
        outcome: "queued",
      },
      {
        kind: "turn_started",
        worker: "worker",
        inputSeq: 5,
        turnId: "msg:5",
      },
    ]);
    expect(events.some((event) => event.kind === "turn_finished")).toBe(false);
    expect(tracker.finish()?.inputSeq).toBe(5);
    expect(stdinWrite).toHaveBeenCalledWith(JSON.stringify({ text: "stop" }));
  });

  it("never delivers an old-generation control request to the current worker", async () => {
    const sessionId = "control-generation";
    await createTeamworkSession(sessionId, { by: "main" });
    const old = await appendEvent(sessionId, {
      kind: "spawned",
      by: "main",
      as: "worker",
    });
    const current = await appendEvent(sessionId, {
      kind: "spawned",
      by: "main",
      as: "worker",
    });
    const input = await appendEvent(sessionId, {
      kind: "message",
      by: "main",
      to: "worker",
      text: "current",
    });
    const tracker = new TurnTracker();
    const turn = tracker.begin(input.seq);
    fs.writeFileSync(
      workerFile(sessionId, "worker", "inbox-cursor"),
      String(input.seq),
    );
    await appendEvent(sessionId, {
      kind: "turn_started",
      by: "worker",
      worker: "worker",
      inputSeq: input.seq,
      turnId: turn.turnId,
      spawnSeq: current.seq,
    });
    const request = await appendEvent(sessionId, {
      kind: "interrupt_requested",
      by: "main",
      worker: "worker",
      turnId: turn.turnId,
      message: "old control",
      spawnSeq: old.seq,
    });
    const interrupt = vi.fn(async () => "interrupted");
    const deliverMessage = vi.fn();
    const abort = new AbortController();
    const watching = runInboxWatcher({
      sessionId,
      workerName: "worker",
      workerSpawnSeq: current.seq,
      turnTracker: tracker,
      ctx: undefined,
      child: { stdin: { write: vi.fn() } } as never,
      signal: abort.signal,
      adapter: { isReady: () => true, interrupt, deliverMessage } as never,
    });
    try {
      await vi.waitFor(() =>
        expect(
          fs.readFileSync(
            workerFile(sessionId, "worker", "interrupt-cursor"),
            "utf8",
          ),
        ).toBe(String(request.seq)),
      );
    } finally {
      abort.abort();
      await watching;
    }
    expect(interrupt).not.toHaveBeenCalled();
    expect(deliverMessage).not.toHaveBeenCalled();
    expect(tracker.current()).toBe(turn);
    expect(
      fs.readFileSync(
        workerFile(sessionId, "worker", "interrupt-cursor"),
        "utf8",
      ),
    ).toBe(String(request.seq));
  });

  it("does not execute an interrupt already assigned to an injected runtime", async () => {
    const session = "runtime-control";
    await createTeamworkSession(session, { by: "main" });
    const request = await appendEvent(session, {
      kind: "interrupt_requested",
      by: "main",
      worker: "worker",
      executor: "runtime",
      message: "redirect",
      turnId: "t1",
    });
    const abort = new AbortController();
    const interrupt = vi.fn();
    const deliverMessage = vi.fn();
    const watching = runInboxWatcher({
      sessionId: session,
      workerName: "worker",
      ctx: undefined,
      child: { stdin: { write: vi.fn() } } as never,
      signal: abort.signal,
      adapter: { isReady: () => true, interrupt, deliverMessage } as never,
    });
    try {
      await vi.waitFor(() =>
        expect(
          fs.readFileSync(
            workerFile(session, "worker", "interrupt-cursor"),
            "utf8",
          ),
        ).toBe(String(request.seq)),
      );
    } finally {
      abort.abort();
      await watching;
    }
    expect(interrupt).not.toHaveBeenCalled();
    expect(deliverMessage).not.toHaveBeenCalled();
  });

  it("closes input admission synchronously when shutdown is claimed", () => {
    const abort = new AbortController();
    const shutdown = createShutdown({
      sessionId: "closing",
      workerName: "worker",
      log: { write: () => undefined },
      getChild: () => {
        throw new Error("claim must not touch the child");
      },
      graceMs: 5,
      onClosing: () => abort.abort(),
    });
    expect(shutdown.claim("crash")).toBe(true);
    expect(abort.signal.aborted).toBe(true);
    expect(shutdown.claim("crash")).toBe(false);
  });

  it("serializes initial submission, replacement priority and queued input without repeating context", async () => {
    const sessionId = "serialized-inputs";
    await createTeamworkSession(sessionId, { by: "main" });
    await appendEvent(sessionId, {
      kind: "spawned",
      by: "main",
      as: "worker",
      provider: "codex",
    });
    await teamworkSessionSend(sessionId, {
      as: "main",
      to: "worker",
      text: "first input",
    });
    const tracker = new TurnTracker();
    const abort = new AbortController();
    let release!: () => void;
    let submitted = false;
    const first = new Promise<void>((resolve) => {
      release = resolve;
    });
    const delivered: string[] = [];
    const interrupt = vi.fn(async () => {
      expect(submitted).toBe(true);
      return "interrupted";
    });
    const watcher = runInboxWatcher({
      sessionId,
      workerName: "worker",
      ctx: undefined,
      child: { stdin: { write: vi.fn() } } as never,
      signal: abort.signal,
      turnTracker: tracker,
      context: "shared context",
      adapter: {
        isReady: () => true,
        interrupt,
        async deliverMessage(text: string) {
          expect(tracker.first()).toBe(tracker.current());
          delivered.push(text);
          if (delivered.length === 1) {
            await first;
            submitted = true;
          }
        },
      } as never,
    });
    try {
      await vi.waitUntil(() => delivered.length === 1);
      await teamworkSessionSend(sessionId, {
        as: "main",
        to: "worker",
        text: "queued input",
      });
      await teamworkSessionInterrupt(sessionId, {
        as: "main",
        to: "worker",
        text: "replacement input",
      });
      await new Promise((resolve) => setImmediate(resolve));
      release();
      await vi.waitUntil(() => delivered.length === 2);
      expect(delivered[0]).toContain("shared context");
      expect(delivered[1]).toBe("replacement input");
      tracker.finish();
      await vi.waitUntil(() => delivered.length === 3);
      expect(delivered[2]).toBe("queued input");
      expect(interrupt).toHaveBeenCalledOnce();
    } finally {
      release();
      abort.abort();
      await watcher;
    }
  });

  it.each(["interrupted", "no-active-turn", "queued"] as const)(
    "records provider %s without fabricating a completed turn",
    async (outcome) => {
      await createTeamworkSession("confirmed-interrupt", { by: "main" });
      await appendEvent("confirmed-interrupt", {
        kind: "spawned",
        by: "main",
        as: "worker",
        provider: "codex",
      });
      const input = await appendEvent("confirmed-interrupt", {
        kind: "message",
        by: "main",
        to: "worker",
        text: "in flight",
      });
      const tracker = new TurnTracker();
      const turn = tracker.begin(input.seq);
      await appendEvent("confirmed-interrupt", {
        kind: "turn_started",
        by: "worker",
        worker: "worker",
        inputSeq: input.seq,
        turnId: turn.turnId,
      });
      fs.writeFileSync(
        workerFile("confirmed-interrupt", "worker", "inbox-cursor"),
        String(input.seq),
      );
      let confirm!: (value: typeof outcome) => void;
      const interrupt = vi.fn(
        () =>
          new Promise<typeof outcome>((resolve) => {
            confirm = resolve;
          }),
      );
      const deliver = vi.fn();
      const abort = new AbortController();
      const watcher = runInboxWatcher({
        sessionId: "confirmed-interrupt",
        workerName: "worker",
        ctx: undefined,
        child: { stdin: { write: vi.fn() } } as never,
        signal: abort.signal,
        turnTracker: tracker,
        adapter: {
          isReady: () => true,
          interrupt,
          deliverMessage: deliver,
        } as never,
      });
      await teamworkSessionInterrupt("confirmed-interrupt", {
        as: "main",
        text: "redirect",
        to: "worker",
      });
      await vi.waitUntil(() => interrupt.mock.calls.length === 1);
      const pending = await readTeamworkEvents("confirmed-interrupt");
      expect(
        pending.some(
          (event) =>
            event.kind === "interrupted" || event.kind === "turn_finished",
        ),
      ).toBe(false);
      expect(deliver).not.toHaveBeenCalled();
      confirm(outcome);
      await vi.waitUntil(async () =>
        (await readTeamworkEvents("confirmed-interrupt")).some(
          (event) => event.kind === "interrupted",
        ),
      );
      if (outcome === "queued") {
        expect(tracker.current()).toBe(turn);
        expect(deliver).not.toHaveBeenCalled();
        tracker.finish();
      }
      if (outcome !== "no-active-turn")
        await vi.waitUntil(() => deliver.mock.calls.length === 1);
      abort.abort();
      await watcher;
      const events = await readTeamworkEvents("confirmed-interrupt");
      const finished = events.find((event) => event.kind === "turn_finished");
      if (outcome === "interrupted")
        expect(finished).toMatchObject({ outcome: "aborted" });
      else expect(finished).toBeUndefined();
      expect(
        events.find((event) => event.kind === "interrupted"),
      ).toMatchObject({ method: "provider", outcome });
      if (outcome !== "no-active-turn")
        expect(deliver).toHaveBeenCalledWith("redirect", undefined, false);
      else expect(deliver).not.toHaveBeenCalled();
    },
  );

  it("does not fabricate a turn abort when cursor persistence fails after delivery", async () => {
    await createTeamworkSession("cursor-failure", { by: "main" });
    const cursor = workerFile("cursor-failure", "worker", "inbox-cursor");
    const rename = fs.renameSync.bind(fs);
    let failed = false;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (to === cursor && !failed) {
        failed = true;
        throw new Error("cursor publication failed");
      }
      rename(from, to);
    });
    await teamworkSessionSend("cursor-failure", {
      as: "main",
      text: "work",
      to: "worker",
    });
    const tracker = new TurnTracker();
    const deliver = vi.fn();
    await expect(
      runInboxWatcher({
        sessionId: "cursor-failure",
        workerName: "worker",
        ctx: undefined,
        child: { stdin: { write: vi.fn() } } as never,
        signal: new AbortController().signal,
        turnTracker: tracker,
        adapter: { isReady: () => true, deliverMessage: deliver } as never,
      }),
    ).rejects.toThrow("cursor persistence failed after delivery");
    expect(deliver).toHaveBeenCalledTimes(1);
    const events = await readTeamworkEvents("cursor-failure");
    expect(events.at(-1)).toMatchObject({
      kind: "error",
      message: expect.stringContaining(
        "cursor persistence failed after delivery",
      ),
    });
    expect(events.some((event) => event.kind === "turn_finished")).toBe(false);
    expect(tracker.current()).toBeDefined();
    await expect(
      runInboxWatcher({
        sessionId: "cursor-failure",
        workerName: "worker",
        ctx: undefined,
        child: { stdin: { write: vi.fn() } } as never,
        signal: new AbortController().signal,
        adapter: { isReady: () => true, deliverMessage: deliver } as never,
      }),
    ).rejects.toThrow("delivery outcome is unknown");
    expect(deliver).toHaveBeenCalledTimes(1);
    expect((await readTeamworkEvents("cursor-failure")).at(-1)).toMatchObject({
      kind: "error",
      message: expect.stringContaining("delivery outcome is unknown"),
    });
  });

  it.each([
    ["inbox-cursor", ""],
    ["inbox-cursor", "not-a-sequence"],
    ["inbox-cursor", "-1"],
    ["inbox-cursor", "1.2"],
    ["inbox-cursor", "9007199254740993"],
    ["inbox-cursor", "999"],
    ["interrupt-cursor", "999"],
  ])(
    "retains an invalid %s=%s without resetting it or delivering input",
    async (suffix, value) => {
      const sessionId = "invalid-delivery-cursor";
      await createTeamworkSession(sessionId, { by: "main" });
      await appendEvent(sessionId, {
        kind: "message",
        by: "main",
        to: "worker",
        text: "queued",
      });
      const cursor = workerFile(sessionId, "worker", suffix);
      fs.writeFileSync(cursor, value);
      const deliver = vi.fn();
      await expect(
        runInboxWatcher({
          sessionId,
          workerName: "worker",
          ctx: undefined,
          child: { stdin: { write: vi.fn() } } as never,
          signal: AbortSignal.timeout(100),
          adapter: { isReady: () => true, deliverMessage: deliver } as never,
        }),
      ).rejects.toThrow(/cursor/i);
      expect(deliver).not.toHaveBeenCalled();
      expect(fs.readFileSync(cursor, "utf8")).toBe(value);
    },
  );

  it("does not reset an unreadable delivery cursor to zero", async () => {
    const sessionId = "unreadable-delivery-cursor";
    await createTeamworkSession(sessionId, { by: "main" });
    await appendEvent(sessionId, {
      kind: "message",
      by: "main",
      to: "worker",
      text: "queued",
    });
    const cursor = workerFile(sessionId, "worker", "inbox-cursor");
    fs.writeFileSync(cursor, "0");
    const read = fs.readFileSync.bind(fs);
    const spy = vi
      .spyOn(fs, "readFileSync")
      .mockImplementation((file, options) => {
        if (file === cursor)
          throw Object.assign(new Error("cursor access denied"), {
            code: "EACCES",
          });
        return read(file, options);
      });
    const deliver = vi.fn();
    try {
      await expect(
        runInboxWatcher({
          sessionId,
          workerName: "worker",
          ctx: undefined,
          child: { stdin: { write: vi.fn() } } as never,
          signal: AbortSignal.timeout(100),
          adapter: { isReady: () => true, deliverMessage: deliver } as never,
        }),
      ).rejects.toThrow("cursor access denied");
    } finally {
      spy.mockRestore();
    }
    expect(deliver).not.toHaveBeenCalled();
    expect(fs.readFileSync(cursor, "utf8")).toBe("0");
  });

  it("rejects a failed delivery instead of silently ending the supervised watcher", async () => {
    await createTeamworkSession("failed-watcher", { by: "main" });
    await appendEvent("failed-watcher", {
      kind: "message",
      by: "main",
      to: "worker",
      text: "work",
    });
    const tracker = new TurnTracker();
    await expect(
      runInboxWatcher({
        sessionId: "failed-watcher",
        workerName: "worker",
        ctx: undefined,
        child: { stdin: { write: vi.fn() } } as never,
        signal: new AbortController().signal,
        turnTracker: tracker,
        adapter: {
          isReady: () => true,
          deliverMessage: () => {
            throw new Error("provider delivery failed");
          },
        } as never,
      }),
    ).rejects.toThrow("provider delivery failed");
    expect(tracker.current()).toBeDefined();
    expect(
      (await readTeamworkEvents("failed-watcher")).some(
        (event) => event.kind === "turn_finished",
      ),
    ).toBe(false);
  });

  it.each(["event stream", "runtime metadata"] as const)(
    "stops its actual child before returning a failed startup publication: %s",
    async (failure) => {
      const sessionId = "startup-publication";
      await createTeamworkSession(sessionId, { by: "main" });
      if (failure === "event stream")
        fs.appendFileSync(eventsPath(sessionId), "{broken}\n");
      const original = fs.readFileSync(eventsPath(sessionId));
      const marker = workerFile(
        sessionId,
        "worker",
        "provider-exit-unverified",
      );
      fs.writeFileSync(marker, "scope unverified\n");
      const metadata = workerFile(sessionId, "worker", "worker-identity");
      if (failure === "runtime metadata") fs.mkdirSync(metadata);
      const child = spawnChild(
        process.execPath,
        ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"],
        { stdio: ["pipe", "pipe", "pipe"] },
      );
      try {
        await once(child, "spawn");
        const stopSignals = vi.spyOn(child, "kill");
        const shutdown = createShutdown({
          sessionId,
          workerName: "worker",
          log: { write: noop },
          getChild: () => child,
          graceMs: 5,
        });
        const discard = vi.fn();
        await expect(
          publishSupervisorStartup({
            child,
            shutdown,
            discardStdout: discard,
            publish: async () => {
              if (failure === "runtime metadata")
                fs.writeFileSync(metadata, "birth identity");
              return (
                await appendEvent(sessionId, {
                  kind: "spawned",
                  by: "main",
                  as: "worker",
                  provider: "codex",
                  pid: child.pid,
                })
              ).seq;
            },
          }),
        ).rejects.toThrow();
        expect(discard).toHaveBeenCalledOnce();
        expect(["SIGTERM", "SIGKILL"]).toContain(child.signalCode);
        // Exit delivery may lag the OS exit, allowing one harmless late escalation.
        expect([["SIGTERM"], ["SIGTERM", "SIGKILL"]]).toContainEqual(
          stopSignals.mock.calls.map(([signal]) => signal),
        );
        if (child.signalCode === "SIGKILL")
          expect(stopSignals).toHaveBeenLastCalledWith("SIGKILL");
        expect(fs.readFileSync(marker, "utf8")).toBe("scope unverified\n");
        if (failure === "event stream")
          expect(fs.readFileSync(eventsPath(sessionId)).equals(original)).toBe(
            true,
          );
      } finally {
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await once(child, "exit");
        }
      }
    },
  );

  it.each(["delivery", "event stream"] as const)(
    "stops its actual child when the inbox fails at %s and retains unverified scope evidence",
    async (failure) => {
      const sessionId = "supervised-failure";
      await createTeamworkSession(sessionId, { by: "main" });
      if (failure === "delivery")
        await appendEvent(sessionId, {
          kind: "message",
          by: "main",
          to: "worker",
          text: "work",
        });
      else fs.appendFileSync(eventsPath(sessionId), "{broken}\n");
      const original = fs.readFileSync(eventsPath(sessionId));
      const marker = workerFile(
        sessionId,
        "worker",
        "provider-exit-unverified",
      );
      fs.writeFileSync(marker, "scope unverified\n");
      const child = spawnChild(
        process.execPath,
        ["-e", "process.stdin.resume(); setInterval(() => {}, 1000)"],
        {
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      const abort = new AbortController();
      try {
        await once(child, "spawn");
        const stopSignals = vi.spyOn(child, "kill");
        const exited = once(child, "exit");
        const messages: string[] = [];
        const log = {
          write: (message: string): void => {
            messages.push(message);
          },
        };
        const shutdown = createShutdown({
          sessionId,
          workerName: "worker",
          log,
          getChild: () => child,
          graceMs: 5,
        });
        await runSupervisorInbox(
          {
            sessionId,
            workerName: "worker",
            ctx: undefined,
            child,
            signal: abort.signal,
            adapter: {
              isReady: () => true,
              deliverMessage: () => {
                throw new Error("delivery rejected");
              },
            } as never,
          },
          shutdown,
          log,
        );
        await exited;
        expect(shutdown.isShuttingDown()).toBe(true);
        expect(["SIGTERM", "SIGKILL"]).toContain(child.signalCode);
        // Exit delivery may lag the OS exit, allowing one harmless late escalation.
        expect([["SIGTERM"], ["SIGTERM", "SIGKILL"]]).toContainEqual(
          stopSignals.mock.calls.map(([signal]) => signal),
        );
        if (child.signalCode === "SIGKILL")
          expect(stopSignals).toHaveBeenLastCalledWith("SIGKILL");
        expect(fs.readFileSync(marker, "utf8")).toBe("scope unverified\n");
        expect(messages.join("")).toContain("inbox watcher failed");
        if (failure === "event stream")
          expect(fs.readFileSync(eventsPath(sessionId)).equals(original)).toBe(
            true,
          );
      } finally {
        abort.abort();
        if (child.exitCode === null && child.signalCode === null) {
          child.kill("SIGKILL");
          await once(child, "exit");
        }
      }
    },
  );

  it("leaves a live CLI spawn lock to the exact holder during supervisor cleanup", async () => {
    const sessionId = "cleanup-lock";
    await createTeamworkSession(sessionId, { by: "main" });
    const lock = workerFile(sessionId, "worker", "spawnlock");
    const handle = await acquireLock(lock);
    const prompt = workerFile(sessionId, "worker", "system-prompt.md");
    fs.writeFileSync(prompt, "fixture");
    try {
      await cleanupSupervisorRuntime(sessionId, "worker");
      expect(fs.existsSync(lock)).toBe(true);
      expect(fs.existsSync(prompt)).toBe(false);
    } finally {
      releaseLock(lock, handle);
    }
  });

  it("keeps shutdown and escalation independent of diagnostic writes", async () => {
    await createTeamworkSession("shutdown-log-failure", { by: "main" });
    vi.useFakeTimers();
    const child = {
      exitCode: null,
      signalCode: null,
      stdin: { end: vi.fn() },
      kill: vi.fn(),
    };
    try {
      const shutdown = createShutdown({
        sessionId: "shutdown-log-failure",
        workerName: "worker",
        log: {
          write: () => {
            throw new Error("diagnostic write failed");
          },
        },
        getChild: () => child as never,
        graceMs: 5,
      });
      await shutdown.request("SIGTERM", "crash");
      expect(child.stdin.end).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(10);
      expect(child.kill.mock.calls).toEqual([["SIGTERM"], ["SIGKILL"]]);
      await shutdown.finalizeOnExit(null, "SIGKILL");
      expect(
        (await readTeamworkEvents("shutdown-log-failure")).at(-1),
      ).toMatchObject({
        kind: "killed",
        reason: "crash",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("validates the original stream before refusing an ambiguous queued message replay", async () => {
    const sessionId = "suffix-restart";
    await createTeamworkSession(sessionId, { by: "main" });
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
    fs.writeFileSync(workerFile(sessionId, "worker", "inbox-cursor"), "40000");
    fs.appendFileSync(
      file,
      [
        JSON.stringify({
          seq: 40001,
          ts: "2026-12-28T00:00:00.000Z",
          kind: "message",
          by: "main",
          to: "worker",
          text: "ambiguous",
        }),
        JSON.stringify({
          seq: 40002,
          ts: "2026-12-28T00:00:00.000Z",
          kind: "turn_started",
          by: "worker",
          worker: "worker",
          inputSeq: 40001,
        }),
      ].join("\n"),
    );
    const syncRead = vi.spyOn(fs, "readFileSync");
    const asyncRead = vi.spyOn(fsp, "readFile");
    const deliver = vi.fn();
    await expect(
      runInboxWatcher({
        sessionId,
        workerName: "worker",
        ctx: undefined,
        child: { stdin: { write: vi.fn() } } as never,
        signal: AbortSignal.timeout(1000),
        adapter: { isReady: () => true, deliverMessage: deliver } as never,
      }),
    ).rejects.toThrow("delivery outcome is unknown");
    expect(deliver).not.toHaveBeenCalled();
    expect(syncRead.mock.calls.filter(([target]) => target === file)).toEqual(
      [],
    );
    expect(asyncRead.mock.calls.filter(([target]) => target === file)).toEqual(
      [],
    );
    expect((await readTeamworkEvents(sessionId)).at(-1)).toMatchObject({
      kind: "error",
      message: expect.stringContaining(
        "delivery outcome is unknown for input 40001",
      ),
    });
  });

  it.each(["ready", "lost-guard"] as const)(
    "gates an interactive input on native session admission and the current guard: %s",
    async (admission) => {
      const sessionId = "native-admission";
      await createTeamworkSession(sessionId, { by: "main" });
      await appendEvent(sessionId, {
        kind: "message",
        by: "main",
        to: "worker",
        text: "exact input",
      });
      const stop = new AbortController();
      let admitted = false;
      const order: string[] = [];
      const deliver = vi.fn(() => {
        order.push("send");
      });
      const ready = vi.fn(() => true);
      const watcher = runInboxWatcher({
        sessionId,
        workerName: "worker",
        signal: stop.signal,
        ctx: undefined,
        child: { stdin: { write: vi.fn() } } as never,
        adapter: { isReady: ready, deliverMessage: deliver } as never,
        isAdmissionReady: () => admitted,
        beforeDeliver: () => {
          order.push("guard");
          if (admission === "lost-guard")
            throw new Error("native guard owner changed");
        },
      });
      void watcher.catch(() => undefined);
      try {
        await vi.waitUntil(() => ready.mock.calls.length > 0);
        expect(deliver).not.toHaveBeenCalled();
        admitted = true;
        if (admission === "lost-guard") {
          await expect(watcher).rejects.toThrow("guard owner changed");
          expect(deliver).not.toHaveBeenCalled();
          expect(
            fs.existsSync(workerFile(sessionId, "worker", "inbox-cursor")),
          ).toBe(false);
        } else {
          await vi.waitUntil(() => deliver.mock.calls.length === 1);
          expect(order).toEqual(["guard", "send"]);
        }
      } finally {
        stop.abort();
        await watcher.catch(() => undefined);
      }
    },
  );

  it("resumes ordinary backlog after an acknowledged control turn without sending a legacy rejection", async () => {
    const sessionId = "restart-control";
    await createTeamworkSession(sessionId, { by: "main" });
    const rejected = await appendEvent(sessionId, {
      kind: "message",
      by: "main",
      text: "rejected",
      to: "worker",
    });
    await appendEvent(sessionId, {
      kind: "undeliverable",
      by: "main",
      targetWorker: "worker",
      messageSeq: rejected.seq,
      reason: "worker-unknown",
    });
    const ordinary = await appendEvent(sessionId, {
      kind: "message",
      by: "main",
      text: "kept backlog",
      to: "worker",
    });
    const control = await appendEvent(sessionId, {
      kind: "interrupt_requested",
      by: "main",
      worker: "worker",
      turnId: "old-turn",
      message: "replacement",
    });
    await appendEvent(sessionId, {
      kind: "turn_started",
      by: "worker",
      worker: "worker",
      turnId: "control-turn",
      inputSeq: control.seq,
    });
    await appendEvent(sessionId, {
      kind: "turn_finished",
      by: "worker",
      worker: "worker",
      turnId: "control-turn",
      inputSeq: control.seq,
      outcome: "done",
    });
    fs.writeFileSync(
      workerFile(sessionId, "worker", "interrupt-cursor"),
      String(control.seq),
    );
    const stop = new AbortController();
    const deliver = vi.fn();
    const watcher = runInboxWatcher({
      sessionId,
      workerName: "worker",
      signal: stop.signal,
      ctx: undefined,
      child: { stdin: { write: vi.fn() } } as never,
      adapter: { isReady: () => true, deliverMessage: deliver } as never,
    });
    try {
      await vi.waitUntil(() =>
        fs.existsSync(workerFile(sessionId, "worker", "inbox-cursor")),
      );
      expect(
        fs.readFileSync(
          workerFile(sessionId, "worker", "inbox-cursor"),
          "utf8",
        ),
      ).toBe(String(ordinary.seq));
      expect(deliver.mock.calls).toEqual([["kept backlog", undefined, false]]);
    } finally {
      stop.abort();
      await watcher;
    }
  });

  it("queues normal messages until the active turn finishes", async () => {
    await createTeamworkSession("queued-turns", { by: "main" });
    await teamworkSessionSend("queued-turns", {
      as: "main",
      text: "first",
      to: "worker",
    });
    const tracker = new TurnTracker();
    tracker.begin(2);
    fs.writeFileSync(workerFile("queued-turns", "worker", "inbox-cursor"), "2");
    const abort = new AbortController();
    const stdinWrite = vi.fn();
    const child = {
      stdin: { write: stdinWrite },
    };
    const adapter = {
      provider: "claude",
      buildArgs: vi.fn(),
      createCtx: vi.fn(),
      isReady: vi.fn(() => true),
      parseLine: vi.fn(() => ({ events: [] })),
      encodeUserMessage: vi.fn((text: string) => JSON.stringify({ text })),
      encodeInterruptMessage: vi.fn((text: string) =>
        JSON.stringify({ interrupt: text }),
      ),
    };
    const shutdown = {
      markTerminalEmitted: vi.fn(),
    };

    const watcher = runInboxWatcher({
      sessionId: "queued-turns",
      workerName: "worker",
      adapter: adapter as never,
      ctx: undefined,
      child: child as never,
      signal: abort.signal,
      turnTracker: tracker,
    });

    await teamworkSessionSend("queued-turns", {
      as: "main",
      text: "second",
      to: "worker",
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(stdinWrite).not.toHaveBeenCalled();

    await applyParseResult(
      "queued-turns",
      "worker",
      { events: [{ kind: "done", payload: {} }] },
      child as never,
      shutdown as never,
      tracker,
    );
    await vi.waitUntil(() => stdinWrite.mock.calls.length > 0, {
      timeout: 1000,
    });
    abort.abort();
    await watcher;

    const events = await readTeamworkEvents(
      "queued-turns",
      projectKey(projectDir),
    );
    expect(events.slice(-3)).toMatchObject([
      { kind: "done", by: "worker" },
      { kind: "turn_finished", inputSeq: 2, turnId: "msg:2" },
      { kind: "turn_started", inputSeq: 3, turnId: "msg:3" },
    ]);
    expect(stdinWrite).toHaveBeenCalledWith(JSON.stringify({ text: "second" }));
  });
});

describe("Teamwork shared helpers", () => {
  it("parses CSV values in one shared helper", () => {
    expect(parseCsv(" a, b ,, c ")).toEqual(["a", "b", "c"]);
    expect(parseCsv(undefined)).toBeUndefined();
    expect(parseCsv(" , ")).toBeUndefined();
  });

  it("uses one event filter for routing, progress, and thread predicates", () => {
    expect(
      matchesEventFilter(
        {
          seq: 1,
          ts: "2026-05-13T00:00:00.000Z",
          kind: "thread",
          by: "arch",
          action: "comment",
          thread: "topic-1",
        },
        {
          kind: "thread",
          from: ["arch"],
          action: "comment",
          thread: "topic-1",
        },
      ),
    ).toBe(true);

    expect(
      matchesEventFilter(
        {
          seq: 2,
          ts: "2026-05-13T00:00:00.000Z",
          kind: "progress",
          by: "arch",
        },
        {},
      ),
    ).toBe(false);

    expect(
      matchesEventFilter(
        {
          seq: 3,
          ts: "2026-05-13T00:00:00.000Z",
          kind: "message",
          by: "main",
          to: ["check"],
        },
        { to: "arch" },
      ),
    ).toBe(false);
  });
});

describe("Teamwork teammate stdout pump", () => {
  it("waits for the event-processing gate when stdout is empty", async () => {
    const stdout = new PassThrough();
    let releaseLines!: (processLines: boolean) => void;
    const processLines = new Promise<boolean>((resolve) => {
      releaseLines = resolve;
    });
    const drained = startStdoutPump({
      sessionId: "silent-worker",
      workerName: "worker",
      child: { stdout } as never,
      adapter: { parseLine: vi.fn() } as never,
      adapterCtx: undefined,
      log: { write: noop },
      shutdown: { markTerminalEmitted: noop } as never,
      processLines,
    });
    let settled = false;
    void drained.then(() => {
      settled = true;
    });

    stdout.end();
    await Promise.resolve();
    expect(settled).toBe(false);

    releaseLines(false);
    await drained;
    expect(settled).toBe(true);
  });

  it("bounds an inherited stdout handle without bypassing the processing gate", async () => {
    const control = createStdoutDrainControl();
    const stdout = new PassThrough();
    const order: string[] = [];
    const adapter = {
      parseLine: vi.fn((line: string) => {
        order.push(`parsed:${line}`);
        return { events: [] };
      }),
    };
    const stdoutDrained = startStdoutPump({
      sessionId: "inherited-output",
      workerName: "worker",
      child: { stdout } as never,
      adapter: adapter as never,
      adapterCtx: undefined,
      log: { write: (data) => order.push(`line:${data.trimEnd()}`) },
      shutdown: { markTerminalEmitted: noop } as never,
      processLines: control.processLines,
      signal: control.signal,
    });
    stdout.write("captured-line\ncaptured-tail");

    let timeoutReached!: () => void;
    const timedOut = new Promise<void>((resolve) => {
      timeoutReached = resolve;
    });

    const finalized = finalizeSupervisorExit({
      stdoutDrained,
      drainTimeoutMs: 10,
      abortStdoutDrain: control.abortReading,
      onDrainTimeout: () => {
        order.push("timeout");
        timeoutReached();
      },
      finalizeOnExit: async () => {
        order.push("finalize");
      },
      cleanup: async () => {
        order.push("cleanup");
      },
      exit: () => {
        order.push("exit");
      },
    });

    await timedOut;
    expect(order).toEqual(["timeout"]);

    // The timeout stops waiting for inherited pipe owners, but line handling
    // must still wait until the durable `spawned` event releases the gate.
    control.allowProcessing();
    await finalized;
    stdout.destroy();

    expect(order).toEqual([
      "timeout",
      "parsed:captured-line",
      "parsed:captured-tail",
      "finalize",
      "cleanup",
      "exit",
    ]);
    expect(adapter.parseLine.mock.calls.map(([line]) => line)).toEqual([
      "captured-line",
      "captured-tail",
    ]);
  });

  it("discards captured stdout when startup never becomes durable", async () => {
    const control = createStdoutDrainControl();
    const stdout = new PassThrough();
    const logged: string[] = [];
    const adapter = {
      parseLine: vi.fn(() => ({ events: [] })),
    };
    const drained = startStdoutPump({
      sessionId: "failed-startup",
      workerName: "worker",
      child: { stdout } as never,
      adapter: adapter as never,
      adapterCtx: undefined,
      log: { write: (data) => logged.push(data) },
      shutdown: { markTerminalEmitted: noop } as never,
      processLines: control.processLines,
      signal: control.signal,
    });
    stdout.write("captured-line\ncaptured-tail");

    control.discard();
    await drained;
    stdout.destroy();

    expect(logged).toEqual([]);
    expect(adapter.parseLine).not.toHaveBeenCalled();
  });

  it("retains a fast child's output while event processing is gated", async () => {
    const controller = new AbortController();
    const child = spawnChild(
      process.execPath,
      ["-e", 'process.stdout.write("first\\nfinal-without-newline")'],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let releaseLines!: (processLines: boolean) => void;
    const processLines = new Promise<boolean>((resolve) => {
      releaseLines = resolve;
    });
    const logged: string[] = [];
    const adapter = {
      parseLine: vi.fn(() => ({ events: [] })),
    };

    const drained = startStdoutPump({
      sessionId: "fast-output",
      workerName: "worker",
      child,
      adapter: adapter as never,
      adapterCtx: undefined,
      log: { write: (data) => logged.push(data) },
      shutdown: { markTerminalEmitted: noop } as never,
      processLines,
      signal: controller.signal,
    });
    await once(child, "exit");

    expect(logged).toEqual([]);
    expect(adapter.parseLine).not.toHaveBeenCalled();
    const teardown: string[] = [];
    const finalized = finalizeSupervisorExit({
      stdoutDrained: drained,
      drainTimeoutMs: 1_000,
      abortStdoutDrain: () => controller.abort(),
      finalizeOnExit: async () => {
        teardown.push("finalize");
      },
      cleanup: async () => {
        teardown.push("cleanup");
      },
      exit: () => {
        teardown.push("exit");
      },
    });
    await Promise.resolve();
    expect(teardown).toEqual([]);

    releaseLines(true);
    await finalized;

    expect(logged).toEqual([]);
    expect(adapter.parseLine.mock.calls.map(([line]) => line)).toEqual([
      "first",
      "final-without-newline",
    ]);
    expect(teardown).toEqual(["finalize", "cleanup", "exit"]);
  });

  it("serializes high-frequency line handling in input order", async () => {
    const stream = new PassThrough();
    const lines = Array.from({ length: 800 }, (_, i) => `line-${i}`);
    const started: string[] = [];
    const finished: string[] = [];
    const errors: string[] = [];
    let activeHandlers = 0;
    let maxActiveHandlers = 0;

    pumpStdout(
      stream,
      async (line) => {
        activeHandlers += 1;
        maxActiveHandlers = Math.max(maxActiveHandlers, activeHandlers);
        started.push(line);
        await Promise.resolve();
        finished.push(line);
        activeHandlers -= 1;
      },
      (err) => {
        errors.push(err.message);
      },
    );

    stream.write(lines.map((line) => `${line}\n`).join(""));

    await vi.waitUntil(() => finished.length === lines.length, {
      timeout: 5_000,
    });

    expect(started).toEqual(lines);
    expect(finished).toEqual(lines);
    expect(maxActiveHandlers).toBe(1);
    expect(errors).toEqual([]);
  });

  it("pauses stdout reads while queued line handling drains", async () => {
    const stream = new PassThrough();
    const pause = vi.spyOn(stream, "pause");
    const resume = vi.spyOn(stream, "resume");
    const handled: string[] = [];
    let releaseFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    pumpStdout(stream, async (line) => {
      handled.push(`start:${line}`);
      if (line === "first") {
        await firstDone;
      }
      handled.push(`finish:${line}`);
    });

    stream.write("first\n");

    await vi.waitUntil(() => handled.includes("start:first"), {
      timeout: 1_000,
    });
    expect(pause).toHaveBeenCalled();

    stream.write("second\n");
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(handled).toEqual(["start:first"]);

    releaseFirst();
    await vi.waitUntil(() => handled.includes("finish:second"), {
      timeout: 1_000,
    });

    expect(resume).toHaveBeenCalled();
    expect(handled).toEqual([
      "start:first",
      "finish:first",
      "start:second",
      "finish:second",
    ]);
  });

  it("reports an oversized unterminated record once and preserves the next UTF-8 record", async () => {
    const stream = new PassThrough();
    const handled: string[] = [];
    let sawLimit!: () => void;
    const limit = new Promise<void>((resolve) => {
      sawLimit = resolve;
    });
    const drained = pumpStdout(
      stream,
      (line) => {
        handled.push(line);
      },
      (error) => {
        handled.push(error.message);
        sawLimit();
      },
    );
    stream.write(Buffer.alloc(MAX_STDOUT_RECORD_BYTES, 120));
    stream.write(Buffer.from("over"));
    await limit;
    expect(handled).toEqual([
      `stdout record exceeds ${MAX_STDOUT_RECORD_BYTES} bytes`,
    ]);
    const next = Buffer.from("下条记录");
    stream.write(
      Buffer.concat([Buffer.from("discard\n"), next.subarray(0, 1)]),
    );
    stream.end(next.subarray(1));
    await drained;
    expect(handled).toEqual([
      `stdout record exceeds ${MAX_STDOUT_RECORD_BYTES} bytes`,
      "下条记录",
    ]);
  });

  it("awaits stdout handler errors before continuing to later lines", async () => {
    const stream = new PassThrough();
    const handled: string[] = [];

    pumpStdout(
      stream,
      async (line) => {
        handled.push(`line:${line}`);
        if (line === "bad") {
          throw new Error("bad line");
        }
      },
      async (err) => {
        handled.push(`error:${err.message}`);
        await new Promise<void>((resolve) => setTimeout(resolve, 20));
        handled.push("error:done");
        throw new Error("error handler failed");
      },
    );

    stream.write("bad\nafter\n");

    await vi.waitUntil(() => handled.includes("line:after"), {
      timeout: 1_000,
    });

    expect(handled).toEqual([
      "line:bad",
      "error:bad line",
      "error:done",
      "line:after",
    ]);
  });
});
