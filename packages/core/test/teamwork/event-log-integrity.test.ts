import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  appendEvent,
  readLastSeq,
  readTeamworkEvents,
  parseTeamworkEvents,
} from "../../src/teamwork/internal/store/events.js";
import {
  eventsPath,
  seqSidecarPath,
} from "../../src/teamwork/internal/store/paths.js";
import { setupTeamworkSessionTmp, type TmpEnv } from "./setup.js";
import { createTeamworkSession } from "../../src/teamwork/index.js";

const row = (seq: number, extra: Record<string, unknown> = {}) => ({
  seq,
  ts: "2026-12-28T00:00:00.000Z",
  kind: "message",
  by: "main",
  text: "original",
  ...extra,
});

describe("unfiltered Teamwork event integrity", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  function seed(body: string | Buffer) {
    const file = eventsPath("integrity");
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    return file;
  }

  it("does not append into a replacement session directory while awaiting preparation", async () => {
    const original = JSON.stringify(row(1)) + "\n";
    const file = seed(original);
    const dir = path.dirname(file);
    const saved = `${dir}.original`;
    const replacement =
      JSON.stringify(row(1, { kind: "create", by: "replacement" })) + "\n";
    const mkdir = fsp.mkdir.bind(fsp);
    vi.spyOn(fsp, "mkdir").mockImplementationOnce(async (...args) => {
      const result = await mkdir(...args);
      fs.renameSync(dir, saved);
      fs.mkdirSync(dir);
      fs.writeFileSync(file, replacement);
      return result;
    });
    await expect(
      appendEvent("integrity", {
        kind: "message",
        by: "main",
        text: "old request",
      }),
    ).rejects.toThrow(/physical.*identity|directory.*changed/);
    expect(fs.readFileSync(file, "utf8")).toBe(replacement);
    expect(fs.readFileSync(path.join(saved, "events.jsonl"), "utf8")).toBe(
      original,
    );
  });

  it.each([1, 2])(
    "preserves a replacement event file at open %s rather than appending old facts",
    async (atOpen) => {
      const original = JSON.stringify(row(1)) + "\n";
      const replacement = JSON.stringify(row(1, { by: "replacement" })) + "\n";
      const file = seed(original);
      const open = fsp.open.bind(fsp);
      let count = 0;
      vi.spyOn(fsp, "open").mockImplementation(async (...args) => {
        const handle = await open(...args);
        if (args[0] === file && ++count === atOpen) {
          fs.renameSync(file, `${file}.original`);
          fs.writeFileSync(file, replacement);
        }
        return handle;
      });
      await expect(
        appendEvent("integrity", {
          kind: "message",
          by: "main",
          text: "old request",
        }),
      ).rejects.toThrow(/event log changed/);
      expect(fs.readFileSync(file, "utf8")).toBe(replacement);
      expect(fs.readFileSync(`${file}.original`, "utf8")).toBe(original);
      expect(fs.existsSync(seqSidecarPath("integrity"))).toBe(false);
    },
  );

  const assigned = {
    kind: "coordination",
    batchId: "batch",
    entity: "attempt",
    action: "state_transition",
    state: "ASSIGNED",
    attemptId: "attempt",
    assignmentId: "work",
    teammateId: "teammate",
    providerSessionId: "native-thread",
  };
  const providerIntent = {
    kind: "coordination",
    entity: "attempt",
    batchId: "batch",
    assignmentId: "work",
    attemptId: "attempt",
    teammateId: "teammate",
    planHash: "a".repeat(64),
    action: "provider_turn_intent",
    payload: {
      connectionId: "connection-1",
      threadId: "thread-1",
      requestId: 7,
      inputSha256: "b".repeat(64),
      providerGuardToken: "00000000-0000-4000-8000-000000000000",
      configurationSha256: "e".repeat(64),
      executableIdentity: "/native/codex:fixture",
    },
  };
  it("retains an exact provider request, native turn and successful completion as distinct facts", () => {
    const started = {
      ...providerIntent,
      action: "provider_turn_started",
      payload: { ...providerIntent.payload, turnId: "turn-1" },
    };
    const completed = {
      ...started,
      action: "provider_turn_completed",
      payload: { ...started.payload, status: "completed" },
    };
    const body =
      [providerIntent, started, completed]
        .map((extra, index) => JSON.stringify(row(index + 1, extra)))
        .join("\n") + "\n";
    expect(parseTeamworkEvents(body, "fixture")).toHaveLength(3);
  });
  it.each([
    "connectionId",
    "threadId",
    "requestId",
    "inputSha256",
    "providerGuardToken",
    "configurationSha256",
    "executableIdentity",
  ] as const)("refuses a native turn that changes the original %s", (field) => {
    const started = {
      ...providerIntent,
      action: "provider_turn_started",
      payload: {
        ...providerIntent.payload,
        turnId: "turn-1",
        [field]:
          field === "requestId"
            ? 8
            : field === "inputSha256" || field === "configurationSha256"
              ? "c".repeat(64)
              : field === "providerGuardToken"
                ? "00000000-0000-4000-8000-000000000001"
                : "changed",
      },
    };
    const body =
      [providerIntent, started]
        .map((extra, index) => JSON.stringify(row(index + 1, extra)))
        .join("\n") + "\n";
    expect(() => parseTeamworkEvents(body, "fixture")).toThrow(
      /provider-turn|identity/,
    );
  });
  const reusePayload = {
    ...providerIntent.payload,
    previousAssignmentId: "prior-work",
    previousAttemptId: "prior-attempt",
    previousTeammateId: "prior-teammate",
    previousTurnId: "prior-turn",
  };
  it.each([
    "previousAssignmentId",
    "previousAttemptId",
    "previousTeammateId",
    "previousTurnId",
  ] as const)(
    "preserves the original cross-pack %s across provider facts",
    (field) => {
      const intent = { ...providerIntent, payload: reusePayload };
      const started = {
        ...intent,
        action: "provider_turn_started",
        payload: {
          ...reusePayload,
          turnId: "current-turn",
          [field]: "changed-prior",
        },
      };
      const body =
        [intent, started]
          .map((extra, index) => JSON.stringify(row(index + 1, extra)))
          .join("\n") + "\n";
      expect(() => parseTeamworkEvents(body, "fixture")).toThrow(/identity/);
    },
  );
  it("refuses a partial cross-pack predecessor instead of treating it as a fresh thread", () => {
    const payload: Record<string, unknown> = { ...reusePayload };
    delete payload.previousTurnId;
    expect(() =>
      parseTeamworkEvents(
        JSON.stringify(row(1, { ...providerIntent, payload })) + "\n",
        "fixture",
      ),
    ).toThrow(/predecessor/);
  });
  it("refuses an invalid provider guard token at the raw fact boundary", () => {
    const body =
      JSON.stringify(
        row(1, {
          ...providerIntent,
          payload: {
            ...providerIntent.payload,
            providerGuardToken: "not-a-token",
          },
        }),
      ) + "\n";
    expect(() => parseTeamworkEvents(body, "fixture")).toThrow(/guard token/);
  });
  it.each([0, -1, "7", Number.MAX_SAFE_INTEGER + 1])(
    "refuses an invalid original provider request id: %s",
    (requestId) => {
      const body =
        JSON.stringify(
          row(1, {
            ...providerIntent,
            payload: { ...providerIntent.payload, requestId },
          }),
        ) + "\n";
      expect(() => parseTeamworkEvents(body, "fixture")).toThrow(
        /request identity/,
      );
    },
  );
  const identityConflicts: [
    string,
    Record<string, unknown>,
    Record<string, unknown>,
  ][] = [
    ["provider intent versus bound session", assigned, providerIntent],
    [
      "bound session versus provider intent",
      providerIntent,
      {
        kind: "session_bound",
        batchId: "batch",
        worker: "teammate",
        attemptId: "attempt",
        sessionId: "different-thread",
      },
    ],
    [
      "attempt assignment",
      assigned,
      { ...assigned, state: "RUNNING", assignmentId: "other-work" },
    ],
    [
      "attempt teammate",
      assigned,
      { ...assigned, state: "RUNNING", teammateId: "other-teammate" },
    ],
    [
      "native thread",
      assigned,
      { ...assigned, state: "RUNNING", providerSessionId: "other-thread" },
    ],
    [
      "native binding",
      assigned,
      {
        kind: "session_bound",
        batchId: "batch",
        worker: "teammate",
        attemptId: "attempt",
        sessionId: "other-thread",
      },
    ],
    [
      "batch plan",
      {
        kind: "coordination",
        batchId: "batch",
        entity: "batch",
        action: "state_transition",
        state: "PREPARED",
        planHash: "a".repeat(64),
      },
      {
        kind: "coordination",
        batchId: "batch",
        entity: "batch",
        action: "state_transition",
        state: "VALIDATING_PLAN",
        planHash: "b".repeat(64),
      },
    ],
    [
      "command input",
      {
        kind: "coordination",
        batchId: "batch",
        entity: "attempt",
        action: "command_issued",
        commandId: "command",
        payload: { input: "first" },
      },
      {
        kind: "coordination",
        batchId: "batch",
        entity: "attempt",
        action: "command_issued",
        commandId: "command",
        payload: { input: "second" },
      },
    ],
    [
      "exit report digest",
      {
        kind: "coordination",
        batchId: "batch",
        entity: "attempt",
        action: "process_exited",
        attemptId: "attempt",
        payload: { pid: 123, reportSha256: "a".repeat(64) },
      },
      {
        kind: "coordination",
        batchId: "batch",
        entity: "attempt",
        action: "process_exited",
        attemptId: "attempt",
        payload: { pid: 123, reportSha256: "b".repeat(64) },
      },
    ],
    [
      "manual exit confirmation",
      {
        kind: "coordination",
        batchId: "batch",
        entity: "attempt",
        action: "reconciliation_resolved",
        attemptId: "attempt",
        reason: "Original operator evidence",
        payload: { confirmedUnknownProcessExit: true, processStartSeq: null },
      },
      {
        kind: "coordination",
        batchId: "batch",
        entity: "attempt",
        action: "reconciliation_resolved",
        attemptId: "attempt",
        reason: "A replacement assertion",
        payload: { confirmedUnknownProcessExit: true, processStartSeq: 3 },
      },
    ],
    ...(["digest", "decision"] as const).map(
      (change): [string, Record<string, unknown>, Record<string, unknown>] => {
        const review = {
          kind: "coordination",
          batchId: "batch",
          entity: "assignment",
          action: "state_transition",
          state: "ACCEPTED",
          assignmentId: "work",
          attemptId: "attempt",
          teammateId: "teammate",
          payload: { reportSha256: "a".repeat(64) },
        };
        return [
          `review ${change}`,
          review,
          change === "digest"
            ? { ...review, payload: { reportSha256: "b".repeat(64) } }
            : { ...review, state: "FINAL_FAILED" },
        ];
      },
    ),
  ];

  it.each(identityConflicts)(
    "rejects conflicting %s without relying on an idempotency key",
    async (_label, first, next) => {
      const body = JSON.stringify(row(1, first)) + "\n";
      const file = seed(body);
      await expect(
        appendEvent("integrity", {
          ...next,
          kind: next.kind as "coordination" | "session_bound",
          by: "main",
          text: "original",
        }),
      ).rejects.toThrow(/identity|conflicting/);
      expect(fs.readFileSync(file, "utf8")).toBe(body);
      expect(fs.existsSync(seqSidecarPath("integrity"))).toBe(false);
      const conflict = body + JSON.stringify(row(2, next)) + "\n";
      fs.writeFileSync(file, conflict);
      await expect(readTeamworkEvents("integrity")).rejects.toThrow(
        "Teamwork event log",
      );
      await expect(readLastSeq("integrity")).rejects.toThrow(
        "Teamwork event log",
      );
      expect(fs.readFileSync(file, "utf8")).toBe(conflict);
    },
  );

  it("returns the original command fact when a semantic replay uses another transport key", async () => {
    const command = {
      kind: "coordination",
      batchId: "batch",
      entity: "attempt",
      action: "command_issued",
      commandId: "command",
      payload: { input: "original" },
    };
    const body = JSON.stringify(row(1, command)) + "\n";
    const file = seed(body);
    expect(
      (
        await appendEvent("integrity", {
          ...command,
          kind: "coordination",
          by: "main",
          text: "original",
          idempotencyKey: "another-transport-key",
        })
      ).seq,
    ).toBe(1);
    expect(fs.readFileSync(file, "utf8")).toBe(body);
  });

  it("keeps one execution start per attempt across keys and validates its finite fractional budget", async () => {
    const start = {
      kind: "coordination" as const,
      by: "main",
      text: "original",
      batchId: "batch",
      entity: "attempt" as const,
      action: "execution_started" as const,
      attemptId: "attempt",
      assignmentId: "work",
      teammateId: "teammate",
      planHash: "a".repeat(64),
      payload: { confirmedAt: 1234.5, remainingMs: 0.25 },
    };
    const original = JSON.stringify(row(1, start)) + "\n";
    const file = seed(original);
    expect(
      (
        await appendEvent("integrity", {
          ...start,
          idempotencyKey: "other-key",
        })
      ).seq,
    ).toBe(1);
    for (const payload of [
      { confirmedAt: 1235, remainingMs: 0.25 },
      { confirmedAt: 1234.5, remainingMs: 1 },
    ])
      await expect(
        appendEvent("integrity", { ...start, payload }),
      ).rejects.toThrow(/conflicting coordination fact/);
    expect(fs.readFileSync(file, "utf8")).toBe(original);
    for (const payload of [
      {},
      { confirmedAt: 1 },
      { confirmedAt: 1, remainingMs: 0 },
      { confirmedAt: 1, remainingMs: -1 },
      { confirmedAt: Infinity, remainingMs: 1 },
      { confirmedAt: 1, remainingMs: NaN },
    ])
      await expect(
        appendEvent("integrity", { ...start, payload }),
      ).rejects.toThrow(/execution start requires/);
    expect(parseTeamworkEvents(JSON.stringify(row(1)) + "\n")).toHaveLength(1);
  });

  const cases: [string, string | Buffer][] = [
    [
      "bad middle JSON",
      `${JSON.stringify(row(1))}\n{bad}\n${JSON.stringify(row(3))}\n`,
    ],
    ["torn tail", `${JSON.stringify(row(1))}\n{"seq":2,"kind":"coordination"`],
    [
      "invalid UTF-8 inside valid JSON syntax",
      Buffer.concat([
        Buffer.from(
          `${JSON.stringify(row(1))}\n{"seq":2,"ts":"2026-12-28","kind":"message","by":"main","text":"`,
        ),
        Buffer.from([0xff]),
        Buffer.from('"}\n'),
      ]),
    ],
    ["nonobject", `${JSON.stringify(row(1))}\nnull\n`],
    [
      "missing native binding",
      `${JSON.stringify(row(1, { kind: "session_bound", worker: "worker" }))}\n`,
    ],
    [
      "invalid binding attempt",
      `${JSON.stringify(row(1, { kind: "session_bound", worker: "worker", sessionId: "native", attemptId: 42 }))}\n`,
    ],
    [
      "wrong actor type",
      `${JSON.stringify(row(1))}\n${JSON.stringify(row(2, { by: [] }))}\n`,
    ],
    [
      "unknown kind",
      `${JSON.stringify(row(1))}\n${JSON.stringify(row(2, { kind: "unknown" }))}\n`,
    ],
    ["sequence gap", `${JSON.stringify(row(1))}\n${JSON.stringify(row(3))}\n`],
    [
      "duplicate sequence",
      `${JSON.stringify(row(1))}\n${JSON.stringify(row(1))}\n`,
    ],
    [
      "wrong timestamp",
      `${JSON.stringify(row(1))}\n${JSON.stringify(row(2, { ts: "not-a-time" }))}\n`,
    ],
    [
      "invalid coordination shape",
      `${JSON.stringify(row(1))}\n${JSON.stringify(row(2, { kind: "coordination", batchId: "b", entity: "batch", action: [] }))}\n`,
    ],
    [
      "second session creation",
      `${JSON.stringify(row(1, { kind: "create" }))}\n${JSON.stringify(row(2, { kind: "create" }))}\n`,
    ],
    ["invalid recipient", `${JSON.stringify(row(1, { to: [42] }))}\n`],
    ...[0, -1, 1.5, "1", 2].map(
      (spawnSeq) =>
        [
          `invalid spawn generation ${spawnSeq}`,
          `${JSON.stringify(row(1))}\n${JSON.stringify(row(2, { spawnSeq }))}\n`,
        ] as const,
    ),
    ...["processExit", "notStarted"].map(
      (field) =>
        [
          `invalid ${field}`,
          `${JSON.stringify(row(1, { [field]: "true" }))}\n`,
        ] as const,
    ),
    [
      "missing worker",
      `${JSON.stringify(row(1, { kind: "turn_started", inputSeq: 1 }))}\n`,
    ],
    [
      "missing turn input",
      `${JSON.stringify(row(1, { kind: "turn_started", worker: "worker" }))}\n`,
    ],
    [
      "missing attempt identity",
      `${JSON.stringify(row(1, { kind: "coordination", batchId: "b", entity: "attempt", action: "state_transition", state: "ASSIGNED" }))}\n`,
    ],
  ];

  it.each(cases)(
    "retains the complete original and sidecar on %s",
    async (_name, body) => {
      const file = seed(body);
      const before = fs.readFileSync(file);
      const sidecar = seqSidecarPath("integrity");
      fs.writeFileSync(sidecar, "99\n");
      expect(() => parseTeamworkEvents(body, file)).toThrow(
        "Teamwork event log",
      );
      await expect(readTeamworkEvents("integrity")).rejects.toThrow(
        "Teamwork event log",
      );
      await expect(readLastSeq("integrity")).rejects.toThrow(
        "Teamwork event log",
      );
      await expect(
        appendEvent("integrity", { kind: "message", by: "main", text: "next" }),
      ).rejects.toThrow("Teamwork event log");
      expect(fs.readFileSync(file)).toEqual(before);
      expect(fs.readFileSync(sidecar, "utf8")).toBe("99\n");
    },
  );

  it("refuses same-kind idempotency with different business payload", async () => {
    const first = await appendEvent("integrity", {
      kind: "message",
      by: "main",
      text: "original",
      to: "first",
      idempotencyKey: "once",
    });
    const file = eventsPath("integrity");
    const before = fs.readFileSync(file);
    for (const replacement of [
      { text: "replacement", to: "first" },
      { text: "original", to: "other" },
    ]) {
      await expect(
        appendEvent("integrity", {
          kind: "message",
          by: "main",
          ...replacement,
          idempotencyKey: "once",
        }),
      ).rejects.toThrow("Idempotency");
      expect(fs.readFileSync(file)).toEqual(before);
    }
    expect((await readTeamworkEvents("integrity"))[0]).toEqual(first);
  });

  it("keeps semantic replays idempotent across JSON property order and generated timestamps", async () => {
    const first = await appendEvent("integrity", {
      kind: "message",
      by: "main",
      text: "original",
      meta: { a: 1, b: 2 },
      idempotencyKey: "once",
    });
    const again = await appendEvent("integrity", {
      kind: "message",
      by: "main",
      meta: { b: 2, a: 1 },
      text: "original",
      ts: "2026-12-29T00:00:00.000Z",
      idempotencyKey: "once",
    });
    expect(again).toEqual(first);
  });

  it("admits only one concurrent native session creation", async () => {
    const results = await Promise.allSettled([
      createTeamworkSession({ sessionId: "integrity", by: "first" }),
      createTeamworkSession({ sessionId: "integrity", by: "second" }),
    ]);
    expect(
      results.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      results.filter((result) => result.status === "rejected"),
    ).toHaveLength(1);
    const events = await readTeamworkEvents("integrity");
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: "create", seq: 1 });
  });

  it.each([-1, NaN, Infinity, 0.5])(
    "rejects an invalid event cursor (%s)",
    async (cursor) => {
      seed(JSON.stringify(row(1)) + "\n");
      await expect(
        readTeamworkEvents("integrity", undefined, { afterSeq: cursor }),
      ).rejects.toThrow("cursor must be a non-negative safe integer");
    },
  );
});
