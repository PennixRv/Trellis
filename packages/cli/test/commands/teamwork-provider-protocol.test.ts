import { EventEmitter } from "node:events";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

import { afterEach, describe, expect, it } from "vitest";

import { createAcpAdapter } from "../../src/commands/teamwork/adapters/acp.js";
import {
  getAdapter,
  type WorkerChild,
} from "../../src/commands/teamwork/adapters/index.js";
import type { ParseResult } from "../../src/commands/teamwork/adapters/types.js";

interface Frame {
  id?: number;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
}
const disposers: (() => void)[] = [];
afterEach(() => {
  for (const dispose of disposers.splice(0)) dispose();
});

function wire(
  handler: (frame: Frame, reply: (result: unknown) => void) => void,
) {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  }) as WorkerChild;
  const frames: Frame[] = [];
  const lines = createInterface({ input: child.stdin });
  const send = (frame: unknown): void => {
    child.stdout.write(`${JSON.stringify(frame)}\n`);
  };
  lines.on("line", (line) => {
    const frame = JSON.parse(line) as Frame;
    frames.push(frame);
    handler(frame, (result) => send({ jsonrpc: "2.0", id: frame.id, result }));
  });
  disposers.push(() => {
    lines.close();
    child.stdin.destroy();
    child.stdout.destroy();
    child.stderr.destroy();
    child.emit("exit", 0);
  });
  return { child, frames, send };
}

async function until(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 2000;
  while (!predicate()) {
    if (Date.now() > deadline)
      throw new Error("protocol fixture did not reach the expected state");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}

describe("real provider transport contracts", () => {
  it.each([
    ["claude-sonnet-4-5", "claude-sonnet-4-5", true],
    ["claude-sonnet-4-5", "claude-sonnet-4-5-20250929", true],
    ["claude-sonnet-4-5-20250929", "claude-sonnet-4-5-20251030", false],
    ["claude-sonnet-4-5", "claude-opus-4-5", false],
    ["claude-sonnet-4-5", undefined, true],
    ["sonnet", "claude-sonnet-4-5", true],
    ["gateway-alias", "provider-model", true],
  ] as const)(
    "Claude distinguishes explicit model contradiction from unresolved aliases (%s, %s)",
    async (requested, actual, accepted) => {
      const adapter = getAdapter("claude");
      const ctx = adapter.createCtx();
      const fixture = wire(() => undefined);
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project", model: requested, systemPrompt: "role" },
      });
      adapter.parseLine(
        JSON.stringify({
          type: "system",
          subtype: "init",
          session_id: "session-1",
        }),
        ctx,
      );
      const parsed = adapter.parseLine(
        JSON.stringify({
          type: "assistant",
          session_id: "session-1",
          message: {
            model: actual,
            content: [{ type: "text", text: "answer" }],
          },
        }),
        ctx,
      );
      expect(adapter.isReady(ctx)).toBe(accepted);
      expect(parsed.events.map((event) => event.kind)).toEqual([
        accepted ? "message" : "error",
      ]);
      const terminal = adapter.parseLine(
        JSON.stringify({ type: "result", result: "answer", is_error: false }),
        ctx,
      );
      if (!accepted) expect(terminal.events).toEqual([]);
    },
  );

  it("Claude rejects a resumed or subsequent foreign session before persisting it", async () => {
    for (const resume of [undefined, "saved-session"]) {
      const adapter = getAdapter("claude");
      const ctx = adapter.createCtx();
      const fixture = wire(() => undefined);
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project", resume, systemPrompt: "role" },
      });
      if (!resume)
        adapter.parseLine(
          JSON.stringify({
            type: "system",
            subtype: "init",
            session_id: "saved-session",
          }),
          ctx,
        );
      expect(
        adapter.parseLine(
          JSON.stringify({
            type: "system",
            subtype: "init",
            session_id: "foreign-session",
          }),
          ctx,
        ),
      ).toEqual({
        events: [
          {
            kind: "error",
            payload: { message: "Claude reported a different native session" },
          },
        ],
      });
      expect(adapter.isReady(ctx)).toBe(false);
    }
  });

  it.each(["fresh", "authorized", "foreign-tail"] as const)(
    "Codex checks native %s admission over the real RPC transport before writing a new input",
    async (condition) => {
      const cwd = process.cwd();
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize")
          reply({
            codexHome: cwd,
            platformFamily: "unix",
            platformOs: "linux",
            userAgent: "codex/fixture",
          });
        if (frame.method === "thread/resume" || frame.method === "thread/start")
          reply({
            thread: {
              id: "thread-1",
              cwd,
              status: { type: "idle" },
              turns: [],
            },
            cwd,
            model: "chosen",
            modelProvider: "backend",
            reasoningEffort: "high",
            approvalPolicy: "never",
            approvalsReviewer: "user",
            sandbox: { type: "dangerFullAccess" },
            instructionSources: [],
            disabledPluginIds: [],
          });
        if (frame.method === "thread/read")
          reply({ thread: { id: "thread-1", cwd, status: { type: "idle" } } });
        if (frame.method === "thread/turns/list")
          reply({
            data: [
              {
                id: condition === "authorized" ? "turn-a" : "foreign-turn",
                status: "completed",
              },
            ],
            nextCursor: "older-turns",
          });
        if (frame.method === "thread/items/list")
          reply({
            data: [{ turnId: "turn-a", item: { type: "agentMessage" } }],
            nextCursor: null,
          });
        if (frame.method === "config/read")
          reply({ config: {}, layers: [], origins: {} });
        if (frame.method === "mcpServerStatus/list")
          reply({ data: [], nextCursor: null });
        if (frame.method === "turn/start") {
          if (condition !== "fresh")
            fixture.send({
              jsonrpc: "2.0",
              method: "item/completed",
              params: {
                threadId: "thread-1",
                turnId: "turn-a",
                item: {
                  id: "late-a",
                  type: "agentMessage",
                  phase: "final_answer",
                  text: "late A",
                },
              },
            });
          reply({ turn: { id: "turn-b" } });
        }
      });
      const adapter = getAdapter("codex");
      const ctx = adapter.createCtx();
      const results: ParseResult[] = [];
      const lines = createInterface({ input: fixture.child.stdout });
      lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
      disposers.push(() => lines.close());
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: {
          cwd,
          resume: condition === "fresh" ? undefined : "thread-1",
          systemPrompt: "fixed role",
        },
      });
      expect(
        fixture.frames.find((frame) => frame.method === "thread/resume")?.params
          ?.excludeTurns,
      ).toBe(condition === "fresh" ? undefined : true);
      const delivery = adapter.deliverMessage?.("new pack B", ctx, false, {
        async beforeSend() {
          const previous = condition === "fresh" ? undefined : "turn-a";
          const proof = await adapter.inspectSession?.(ctx, previous);
          expect(proof?.threadId).toBe("thread-1");
          expect(proof?.turnId).toBe(previous);
        },
      });
      if (condition === "foreign-tail") {
        await expect(delivery).rejects.toThrow(
          "last authorized completed turn",
        );
        expect(
          fixture.frames.some((frame) => frame.method === "turn/start"),
        ).toBe(false);
      } else {
        await delivery;
        expect(
          fixture.frames.some((frame) => frame.method === "thread/turns/list"),
        ).toBe(condition !== "fresh");
        expect(
          fixture.frames.filter((frame) => frame.method === "turn/start"),
        ).toHaveLength(1);
        expect(adapter.turnIdentity?.(ctx)).toMatchObject({
          threadId: "thread-1",
          turnId: "turn-b",
        });
        expect(
          results
            .flatMap((result) => result.events)
            .some((event) => event.payload?.text === "late A"),
        ).toBe(false);
      }
    },
  );

  it.each(["copilot", "dsh"] as const)(
    "%s preserves a successful turn racing a cancellation request",
    async (provider) => {
      let finish: ((result: unknown) => void) | undefined;
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize")
          reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
        if (frame.method === "session/new")
          reply({ sessionId: "s", configOptions: [] });
        if (frame.method === "session/prompt") finish = reply;
      });
      const adapter = createAcpAdapter(provider);
      const ctx = adapter.createCtx();
      const results: ParseResult[] = [];
      const lines = createInterface({
        input: adapter.output?.(fixture.child, ctx),
      });
      lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
      disposers.push(() => {
        ctx.connection?.close();
        lines.close();
      });
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project" },
      });
      await adapter.deliverMessage?.("first", ctx, false);
      await until(() => !!finish);
      const stopping = adapter.interrupt?.(ctx);
      await until(() =>
        fixture.frames.some((frame) => frame.method === "session/cancel"),
      );
      fixture.send({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "s",
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "confirmed answer" },
          },
        },
      });
      finish?.({ stopReason: "end_turn" });
      expect(await stopping).toBe("no-active-turn");
      await until(() => !ctx.turn);
      expect(
        results
          .flatMap((result) => result.events)
          .filter((event) => event.kind === "message" || event.kind === "done"),
      ).toEqual([
        { kind: "message", payload: { text: "confirmed answer" } },
        { kind: "done", payload: { stop_reason: "end_turn" } },
      ]);
    },
  );

  it("rejects ACP configuration when a later option resets a previously accepted value", async () => {
    const options = [
      {
        id: "model",
        name: "Model",
        type: "select",
        currentValue: "old",
        options: [
          { value: "old", name: "Old" },
          { value: "chosen", name: "Chosen" },
        ],
      },
      {
        id: "reasoning_effort",
        name: "Effort",
        type: "select",
        currentValue: "high",
        options: [
          { value: "high", name: "High" },
          { value: "xhigh", name: "Extra" },
        ],
      },
    ];
    const fixture = wire((frame, reply) => {
      if (frame.method === "initialize")
        reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
      if (frame.method === "session/new")
        reply({ sessionId: "s", configOptions: options });
      if (frame.method === "session/set_config_option") {
        const option = options.find(
          (entry) => entry.id === frame.params?.configId,
        );
        if (option) option.currentValue = String(frame.params?.value);
        if (frame.params?.configId === "reasoning_effort")
          options[0].currentValue = "old";
        reply({ configOptions: options });
      }
    });
    const adapter = createAcpAdapter("dsh");
    const ctx = adapter.createCtx();
    const lines = createInterface({
      input: adapter.output?.(fixture.child, ctx),
    });
    disposers.push(() => {
      ctx.connection?.close();
      lines.close();
    });
    await expect(
      adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project", model: "chosen", reasoningEffort: "xhigh" },
      }),
    ).rejects.toThrow(/configuration.*model/);
    expect(adapter.isReady(ctx)).toBe(false);
    expect(
      fixture.frames.some((frame) => frame.method === "session/prompt"),
    ).toBe(false);
  });

  it.each(["before-terminal", "after-terminal"] as const)(
    "Codex preserves the successful final answer %s during cancellation and rejects old-turn frames",
    async (order) => {
      let turns = 0;
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize") reply({});
        if (frame.method === "thread/start")
          reply({ thread: { id: "thread-1" } });
        if (frame.method === "turn/start")
          reply({ turn: { id: `turn-${++turns}` } });
        if (frame.method === "turn/interrupt") reply({});
      });
      const adapter = getAdapter("codex");
      const ctx = adapter.createCtx();
      const results: ParseResult[] = [];
      const lines = createInterface({ input: fixture.child.stdout });
      lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
      disposers.push(() => lines.close());
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project" },
      });
      await adapter.deliverMessage?.("first", ctx, false);
      const interrupt = adapter.interrupt?.(ctx);
      await until(() =>
        fixture.frames.some((frame) => frame.method === "turn/interrupt"),
      );
      const answer = (): void =>
        fixture.send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "answer-1",
              type: "agentMessage",
              phase: "final_answer",
              text: "first confirmed answer",
            },
          },
        });
      let returned = false;
      void interrupt?.then(() => {
        returned = true;
      });
      if (order === "before-terminal") answer();
      fixture.send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        },
      });
      if (order === "after-terminal") {
        await new Promise((resolve) => setImmediate(resolve));
        expect(returned).toBe(false);
        answer();
      }
      expect(await interrupt).toBe("no-active-turn");
      await until(() =>
        results.some((result) =>
          result.events.some((event) => event.kind === "done"),
        ),
      );
      expect(
        results
          .flatMap((result) => result.events)
          .filter((event) => event.kind === "message"),
      ).toEqual([
        { kind: "message", payload: { text: "first confirmed answer" } },
      ]);
      await adapter.deliverMessage?.("second", ctx, false);
      const marker = results.length;
      answer();
      fixture.send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: { id: "turn-1", status: "completed" },
        },
      });
      fixture.send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: "other-thread",
          turnId: "turn-2",
          item: {
            id: "other-answer",
            type: "agentMessage",
            text: "wrong thread",
          },
        },
      });
      await new Promise((resolve) => setImmediate(resolve));
      expect(results.slice(marker).flatMap((result) => result.events)).toEqual(
        [],
      );
    },
  );

  it.each([
    ["item/completed", { threadId: "thread-1" }],
    ["item/completed", { turnId: "turn-1" }],
    ["turn/completed", { threadId: "thread-1" }],
    [
      "turn/completed",
      {
        threadId: "thread-1",
        turnId: "turn-old",
        turn: { id: "turn-1", status: "completed" },
      },
    ],
  ])("Codex rejects ambiguous %s ownership", async (method, identity) => {
    const fixture = wire((frame, reply) => {
      if (frame.method === "initialize") reply({});
      if (frame.method === "thread/start")
        reply({ thread: { id: "thread-1" } });
      if (frame.method === "turn/start") reply({ turn: { id: "turn-1" } });
    });
    const adapter = getAdapter("codex");
    const ctx = adapter.createCtx();
    const results: ParseResult[] = [];
    const lines = createInterface({ input: fixture.child.stdout });
    lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
    disposers.push(() => lines.close());
    await adapter.handshake?.({
      child: fixture.child,
      ctx,
      view: { cwd: "/project" },
    });
    await adapter.deliverMessage?.("current", ctx, false);
    const marker = results.length;
    fixture.send({
      jsonrpc: "2.0",
      method,
      params: {
        ...identity,
        item: {
          type: "agentMessage",
          id: "late-answer",
          phase: "final_answer",
          text: "must not become the current answer",
        },
      },
    });
    await until(() => results.length > marker);
    expect(results.slice(marker).flatMap((result) => result.events)).toEqual([
      {
        kind: "error",
        payload: {
          message: "Codex turn notification has no unambiguous native identity",
        },
      },
    ]);
  });

  it.each(["fresh", "resume"] as const)(
    "Codex checks effective selection for every %s handshake before accepting input",
    async (mode) => {
      for (const actual of [
        { model: "other", reasoningEffort: "high" },
        { model: "chosen", reasoningEffort: "low" },
        { model: "chosen" },
        { reasoningEffort: "high" },
        { model: "chosen", reasoningEffort: "high" },
      ]) {
        const fixture = wire((frame, reply) => {
          if (frame.method === "initialize") reply({});
          if (frame.method === "model/list")
            reply({
              data: [
                {
                  id: "chosen",
                  supportedReasoningEfforts: [{ reasoningEffort: "high" }],
                },
              ],
              nextCursor: null,
            });
          if (
            frame.method === "thread/start" ||
            frame.method === "thread/resume"
          )
            reply({ thread: { id: "thread-1" }, ...actual });
        });
        const adapter = getAdapter("codex");
        const ctx = adapter.createCtx();
        const lines = createInterface({ input: fixture.child.stdout });
        lines.on("line", (line) => adapter.parseLine(line, ctx));
        disposers.push(() => lines.close());
        const handshake = adapter.handshake?.({
          child: fixture.child,
          ctx,
          view: {
            cwd: "/project",
            model: "chosen",
            reasoningEffort: "high",
            ...(mode === "resume" ? { resume: "thread-1" } : {}),
          },
        });
        const matches =
          actual.model === "chosen" && actual.reasoningEffort === "high";
        if (matches) await handshake;
        else await expect(handshake).rejects.toThrow(/configuration.*model/);
        expect(adapter.isReady(ctx)).toBe(matches);
        expect(
          fixture.frames.some((frame) => frame.method === "turn/start"),
        ).toBe(false);
      }
    },
  );

  it.each([
    ["matching", "completed"],
    ["mismatched", "completed"],
    ["matching", "failed"],
    ["mismatched", "failed"],
  ] as const)(
    "Codex holds a %s early %s turn until its original start response",
    async (identity, status) => {
      let startReply: ((result: unknown) => void) | undefined;
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize") reply({});
        if (frame.method === "thread/start")
          reply({ thread: { id: "thread-1" } });
        if (frame.method === "turn/start") startReply = reply;
      });
      const adapter = getAdapter("codex");
      const ctx = adapter.createCtx();
      const results: ParseResult[] = [];
      const lines = createInterface({ input: fixture.child.stdout });
      lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
      disposers.push(() => lines.close());
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project" },
      });
      const sending = adapter.deliverMessage?.("first", ctx, false);
      void sending?.catch(() => undefined);
      await until(() => !!startReply);
      fixture.send({
        jsonrpc: "2.0",
        method: "item/completed",
        params: {
          threadId: "thread-1",
          turnId: "turn-1",
          item: {
            type: "agentMessage",
            id: "answer-1",
            text: "first answer",
            phase: "final_answer",
          },
        },
      });
      fixture.send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: {
          threadId: "thread-1",
          turn: {
            id: "turn-1",
            status,
            ...(status === "failed"
              ? {
                  error: {
                    message: "original failure",
                    codexErrorInfo: "rateLimitExceeded",
                  },
                }
              : {}),
          },
        },
      });
      if (status === "failed")
        fixture.send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "failed" },
          },
        });
      await new Promise((resolve) => setImmediate(resolve));
      expect(
        results
          .flatMap((result) => result.events)
          .filter((event) => event.kind === "done"),
      ).toEqual([]);
      expect(
        results
          .flatMap((result) => result.events)
          .filter((event) => event.kind === "error"),
      ).toEqual([]);
      const settled =
        identity === "matching"
          ? sending
          : expect(sending).rejects.toThrow(/turn.*match/);
      startReply?.({
        turn: { id: identity === "matching" ? "turn-1" : "wrong-turn" },
      });
      await settled;
      expect(
        results
          .flatMap((result) => result.events)
          .filter((event) => event.kind === "done"),
      ).toHaveLength(identity === "matching" && status === "completed" ? 1 : 0);
      expect(
        results
          .flatMap((result) => result.events)
          .filter((event) => event.failure?.category === "rate_limit"),
      ).toHaveLength(identity === "matching" && status === "failed" ? 1 : 0);
    },
  );

  it.each(["same", "other-turn", "error", "retired-conflict"] as const)(
    "Codex classifies a repeated start response by its original request: %s",
    async (condition) => {
      let turns = 0;
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize") reply({});
        if (frame.method === "thread/start")
          reply({ thread: { id: "thread-1" } });
        if (frame.method === "turn/start")
          reply({ turn: { id: `turn-${++turns}` } });
      });
      const adapter = getAdapter("codex");
      const ctx = adapter.createCtx();
      const results: ParseResult[] = [];
      const lines = createInterface({ input: fixture.child.stdout });
      lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
      disposers.push(() => lines.close());
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project" },
      });
      await adapter.deliverMessage?.("first", ctx, false);
      const first = adapter.turnIdentity?.(ctx);
      if (!first) throw new Error("fixture has no native turn");
      if (condition === "retired-conflict") {
        fixture.send({
          jsonrpc: "2.0", method: "item/completed",
          params: {
            threadId: "thread-1", turnId: "turn-1",
            item: { type: "agentMessage", id: "answer-1", text: "Original answer", phase: "final_answer" },
          },
        });
        fixture.send({
          jsonrpc: "2.0",
          method: "turn/completed",
          params: {
            threadId: "thread-1",
            turn: { id: "turn-1", status: "completed" },
          },
        });
        await until(() =>
          results.some((result) =>
            result.events.some((event) => event.kind === "done"),
          ),
        );
        await adapter.deliverMessage?.("second", ctx, false);
        expect(adapter.turnIdentity?.(ctx)?.turnId).toBe("turn-2");
      }
      const marker = results.length;
      fixture.send({
        jsonrpc: "2.0",
        id: first.requestId,
        ...(condition === "error" || condition === "retired-conflict"
          ? { error: { code: -32602, message: "late contradictory response" } }
          : {
              result: {
                turn: { id: condition === "same" ? "turn-1" : "wrong-turn" },
              },
            }),
      });
      await new Promise((resolve) => setImmediate(resolve));
      const events = results.slice(marker).flatMap((result) => result.events);
      if (condition === "same") {
        expect(events).toEqual([]);
        expect(adapter.turnIdentity?.(ctx)).toEqual(first);
        expect(adapter.isReady(ctx)).toBe(true);
      } else {
        expect(events).toEqual([
          expect.objectContaining({
            kind: "error",
            payload: expect.objectContaining({
              requestId: first.requestId,
              nativeTurnId: "turn-1",
              requiresReconciliation: true,
            }),
          }),
        ]);
        expect(adapter.turnIdentity?.(ctx)).toBeUndefined();
        expect(adapter.isReady(ctx)).toBe(false);
      }
    },
  );

  it.each(["rejected", "contradicted", "unanswered"] as const)(
    "Codex retains exact turn/start response evidence without inferring execution: %s",
    async (condition) => {
      let requestId: number | undefined;
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize") reply({});
        if (frame.method === "thread/start")
          reply({ thread: { id: "thread-1" } });
        if (frame.method === "turn/start") requestId = frame.id;
      });
      const adapter = getAdapter("codex");
      const ctx = adapter.createCtx();
      const lines = createInterface({ input: fixture.child.stdout });
      lines.on("line", (line) => adapter.parseLine(line, ctx));
      disposers.push(() => lines.close());
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project" },
      });
      const sending = adapter.deliverMessage?.("work", ctx, false);
      const rejected = expect(sending).rejects.toThrow();
      await until(() => requestId !== undefined);
      if (condition === "contradicted") {
        fixture.send({
          jsonrpc: "2.0",
          method: "turn/started",
          params: { threadId: "thread-1", turn: { id: "observed-turn" } },
        });
        await new Promise((resolve) => setImmediate(resolve));
      }
      if (condition !== "unanswered") {
        fixture.send({
          jsonrpc: "2.0",
          id: requestId,
          error: { code: -32602, message: "invalid turn request" },
        });
        await rejected;
        expect(adapter.turnRejection?.(ctx)).toEqual({
          threadId: "thread-1",
          requestId,
          code: -32602,
          ...(condition === "contradicted"
            ? { conflictingTurnId: "observed-turn" }
            : {}),
        });
      } else {
        expect(adapter.turnRejection?.(ctx)).toBeUndefined();
        fixture.child.emit("exit", 1);
        await rejected;
      }
      expect(adapter.turnIdentity?.(ctx)).toBeUndefined();
      expect(
        fixture.frames.filter((frame) => frame.method === "turn/start"),
      ).toHaveLength(1);
    },
  );

  it.each(["durable", "failed"] as const)(
    "Codex sends a turn only after its original request intent is %s",
    async (publication) => {
      let recorded = false;
      let requestId: number | undefined;
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize") reply({});
        if (frame.method === "thread/start")
          reply({ thread: { id: "thread-1" } });
        if (frame.method === "turn/start") {
          expect(recorded).toBe(true);
          expect(frame.id).toBe(requestId);
          reply({ turn: { id: "turn-1" } });
        }
      });
      const adapter = getAdapter("codex");
      const ctx = adapter.createCtx();
      const lines = createInterface({ input: fixture.child.stdout });
      lines.on("line", (line) => adapter.parseLine(line, ctx));
      disposers.push(() => lines.close());
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project" },
      });
      const sending = adapter.deliverMessage?.("exact task", ctx, false, {
        async beforeSend(request) {
          expect(JSON.parse(request.wire)).toMatchObject({
            id: request.requestId,
            method: "turn/start",
            params: {
              threadId: request.threadId,
              input: [{ type: "text", text: "exact task" }],
            },
          });
          expect(adapter.turnIdentity?.(ctx)).toBeUndefined();
          requestId = request.requestId;
          if (publication === "failed")
            throw new Error("original intent not durable");
          recorded = true;
        },
      });
      if (publication === "failed") {
        await expect(sending).rejects.toThrow("intent not durable");
        expect(
          fixture.frames.some((frame) => frame.method === "turn/start"),
        ).toBe(false);
      } else {
        await sending;
        expect(adapter.turnIdentity?.(ctx)).toEqual({
          threadId: "thread-1",
          turnId: "turn-1",
          requestId,
        });
      }
    },
  );

  it.each(["copilot", "dsh"] as const)(
    "%s keeps interim text in progress and only emits the terminal answer",
    async (provider) => {
      let completePrompt: ((result: unknown) => void) | undefined;
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize")
          reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
        if (frame.method === "session/new")
          reply({ sessionId: "session-1", configOptions: [] });
        if (frame.method === "session/prompt") completePrompt = reply;
      });
      const adapter = createAcpAdapter(provider);
      const ctx = adapter.createCtx();
      const results: ParseResult[] = [];
      const lines = createInterface({
        input: adapter.output?.(fixture.child, ctx),
      });
      lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
      disposers.push(() => {
        ctx.connection?.close();
        lines.close();
      });
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: { cwd: "/project" },
      });
      await adapter.deliverMessage?.("review", ctx, false);
      await until(() => !!completePrompt);
      const notify = (update: unknown): void =>
        fixture.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: "session-1", update },
        });
      notify({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "Checking the code." },
      });
      notify({
        sessionUpdate: "tool_call",
        toolCallId: "read-1",
        title: "Read source",
        kind: "read",
        status: "in_progress",
      });
      notify({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: '{"answer":' },
      });
      notify({
        sessionUpdate: "tool_call_update",
        toolCallId: "read-1",
        status: "completed",
      });
      notify({
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: '"reviewed"}' },
      });
      completePrompt?.({ stopReason: "end_turn" });
      await until(() =>
        results.some((r) => r.events.some((e) => e.kind === "done")),
      );
      const events = results.flatMap((r) => r.events);
      expect(events.filter((e) => e.kind === "message")).toEqual([
        { kind: "message", payload: { text: '{"answer":"reviewed"}' } },
      ]);
      expect(
        JSON.stringify(events.filter((e) => e.kind === "progress")),
      ).toContain("Checking the code.");
    },
  );

  it.each(["copilot", "dsh"] as const)(
    "%s uses SDK config negotiation and waits for cancellation confirmation",
    async (provider) => {
      let completePrompt: ((result: unknown) => void) | undefined;
      let promptCount = 0;
      const options = [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: "old",
          options: [
            { value: "old", name: "Old" },
            { value: "chosen", name: "Chosen" },
          ],
        },
        {
          id: "reasoning_effort",
          name: "Effort",
          type: "select",
          currentValue: "high",
          options: [
            { value: "high", name: "High" },
            { value: "xhigh", name: "Extra" },
          ],
        },
      ];
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize")
          reply({
            protocolVersion: 1,
            agentCapabilities: { loadSession: true },
            authMethods: [],
          });
        if (frame.method === "session/new")
          reply({ sessionId: "session-1", configOptions: options });
        if (frame.method === "session/load") reply({ configOptions: options });
        if (frame.method === "session/set_config_option") {
          const option = options.find(
            (item) => item.id === frame.params?.configId,
          );
          if (option) option.currentValue = String(frame.params?.value);
          reply({ configOptions: options });
        }
        if (frame.method === "session/prompt") {
          promptCount++;
          completePrompt = reply;
        }
      });
      const adapter = createAcpAdapter(provider);
      const ctx = adapter.createCtx();
      const results: ParseResult[] = [];
      const lines = createInterface({
        input: adapter.output?.(fixture.child, ctx),
      });
      lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
      disposers.push(() => {
        ctx.connection?.close();
        lines.close();
      });
      const permission = {
        jsonrpc: "2.0",
        id: 700,
        method: "session/request_permission",
        params: {
          sessionId: "session-1",
          toolCall: { toolCallId: "tool-1", title: "Bounded tool request" },
          options: [
            { kind: "reject_once", optionId: "deny", name: "Deny" },
            { kind: "allow_once", optionId: "allow", name: "Allow" },
          ],
        },
      };
      fixture.send({ ...permission, id: 699 });
      await until(() =>
        fixture.frames.some(
          (frame) => frame.id === 699 && frame.result !== undefined,
        ),
      );
      expect(fixture.frames.find((frame) => frame.id === 699)?.result).toEqual({
        outcome: { outcome: "cancelled" },
      });
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: {
          cwd: "/project",
          systemPrompt: "精确角色指令".repeat(60_000),
          model: "chosen",
          reasoningEffort: "xhigh",
        },
      });
      expect(adapter.isReady(ctx)).toBe(true);
      fixture.send(permission);
      await until(() =>
        fixture.frames.some(
          (frame) => frame.id === 700 && frame.result !== undefined,
        ),
      );
      expect(fixture.frames.find((frame) => frame.id === 700)?.result).toEqual({
        outcome: { outcome: "cancelled" },
      });
      expect(options.map((option) => option.currentValue)).toEqual([
        "chosen",
        "xhigh",
      ]);
      await adapter.deliverMessage?.('任务数据 "role"\n---', ctx, false);
      await until(() => promptCount === 1);
      fixture.send({ ...permission, id: 701 });
      fixture.send({
        ...permission,
        id: 702,
        params: { ...permission.params, sessionId: "other-session" },
      });
      await until(() =>
        fixture.frames.some(
          (frame) => frame.id === 702 && frame.result !== undefined,
        ),
      );
      expect(fixture.frames.find((frame) => frame.id === 701)?.result).toEqual({
        outcome: { outcome: "selected", optionId: "allow" },
      });
      expect(fixture.frames.find((frame) => frame.id === 702)?.result).toEqual({
        outcome: { outcome: "cancelled" },
      });
      const blocks = fixture.frames.find(
        (frame) => frame.method === "session/prompt",
      )?.params?.prompt;
      expect(blocks).toEqual([
        {
          type: "text",
          text: "精确角色指令".repeat(60_000),
        },
        {
          type: "text",
          text: '任务数据 "role"\n---',
        },
      ]);
      const cancelled = completePrompt;
      const redirected = adapter.deliverMessage?.("replacement", ctx, true);
      await until(() =>
        fixture.frames.some((frame) => frame.method === "session/cancel"),
      );
      expect(promptCount).toBe(1);
      cancelled?.({ stopReason: "cancelled" });
      await redirected;
      await until(() => promptCount === 2);
      completePrompt?.({ stopReason: "end_turn" });
      await until(() =>
        results.some((result) =>
          result.events.some((event) => event.kind === "done"),
        ),
      );
      expect(
        results
          .flatMap((result) => result.events)
          .filter((event) => event.kind === "error"),
      ).toEqual([]);
      await until(() => !ctx.turn);
      await adapter.deliverMessage?.("follow-up", ctx, false);
      await until(() => promptCount === 3);
      expect(
        fixture.frames
          .filter((frame) => frame.method === "session/prompt")
          .at(-1)?.params?.prompt,
      ).toEqual([{ type: "text", text: "follow-up" }]);
      completePrompt?.({ stopReason: "end_turn" });
      await until(() => !ctx.turn);
      fixture.send({ ...permission, id: 703 });
      await until(() =>
        fixture.frames.some(
          (frame) => frame.id === 703 && frame.result !== undefined,
        ),
      );
      expect(fixture.frames.find((frame) => frame.id === 703)?.result).toEqual({
        outcome: { outcome: "cancelled" },
      });
    },
  );

  it.each([
    ["copilot", false, false],
    ["copilot", false, true],
    ["copilot", true, false],
    ["copilot", true, true],
    ["dsh", false, false],
    ["dsh", false, true],
    ["dsh", true, false],
    ["dsh", true, true],
  ] as const)(
    "%s revokes changed configuration (resume=%s, active=%s)",
    async (provider, resume, active) => {
      const options = (model: string) => [
        {
          id: "model",
          name: "Model",
          type: "select",
          currentValue: model,
          options: [{ value: "chosen", name: "Chosen" }],
        },
      ];
      let complete: ((result: unknown) => void) | undefined;
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize")
          reply({
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: true,
              sessionCapabilities: { resume: {} },
            },
          });
        if (
          frame.method === "session/new" ||
          frame.method === "session/load" ||
          frame.method === "session/resume"
        )
          reply({ sessionId: "session-1", configOptions: options("chosen") });
        if (frame.method === "session/prompt") complete = reply;
      });
      const adapter = createAcpAdapter(provider);
      const ctx = adapter.createCtx();
      const results: ParseResult[] = [];
      const lines = createInterface({
        input: adapter.output?.(fixture.child, ctx),
      });
      lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
      disposers.push(() => {
        ctx.connection?.close();
        lines.close();
      });
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: {
          cwd: "/project",
          model: "chosen",
          ...(resume ? { resume: "session-1" } : {}),
        },
      });
      const update = (sessionId: string, model: string) =>
        fixture.send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "config_option_update",
              configOptions: options(model),
            },
          },
        });
      update("other-session", "other");
      update("session-1", "chosen");
      await new Promise((resolve) => setImmediate(resolve));
      expect(adapter.isReady(ctx)).toBe(true);
      if (active) {
        await adapter.deliverMessage?.("current input", ctx, false);
        await until(() => !!complete);
      }
      update("session-1", "other");
      await until(() => !adapter.isReady(ctx));
      if (active) {
        complete?.({ stopReason: "end_turn" });
        await until(() => !ctx.turn);
      }
      expect(results.flatMap((result) => result.events)).toEqual([
        {
          kind: "error",
          payload: { message: "ACP agent changed its admitted configuration" },
        },
      ]);
      await expect(
        adapter.deliverMessage?.("must not send", ctx, false),
      ).rejects.toThrow(/not ready/);
      expect(
        fixture.frames.filter((frame) => frame.method === "session/prompt"),
      ).toHaveLength(active ? 1 : 0);
    },
  );

  it.each(["copilot", "dsh"] as const)(
    "%s resumes only through its advertised native method",
    async (provider) => {
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize")
          reply({
            protocolVersion: 1,
            agentCapabilities: {
              loadSession: provider === "copilot",
              sessionCapabilities: {
                resume: provider === "dsh" ? {} : undefined,
              },
            },
            authMethods: [],
          });
        if (
          frame.method === "session/load" ||
          frame.method === "session/resume"
        )
          reply({ configOptions: [] });
      });
      const adapter = createAcpAdapter(provider);
      const ctx = adapter.createCtx();
      adapter.output?.(fixture.child, ctx).resume();
      disposers.push(() => ctx.connection?.close());
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: {
          cwd: "/project",
          systemPrompt: "role",
          resume: "saved-session",
        },
      });
      expect(ctx.sessionId).toBe("saved-session");
      expect(adapter.isReady(ctx)).toBe(true);
      expect(
        fixture.frames.filter((frame) => frame.method?.startsWith("session/")),
      ).toEqual([
        expect.objectContaining({
          method: provider === "dsh" ? "session/resume" : "session/load",
          params: {
            sessionId: "saved-session",
            cwd: "/project",
            mcpServers: [],
          },
        }),
      ]);
    },
  );

  it.each([
    ["claude-sonnet-5.5", "claude-sonnet-5.5"],
    ["gpt-6.1-sol", "gpt-6.1-sol"],
    ["claude-opus-5.5", "claude-opus-5.5"],
    ["chosen", "another-model"],
  ])(
    "preserves the Copilot session/new rejection (selected=%s, rejected=%s)",
    async (model, rejected) => {
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize")
          reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
        if (frame.method === "session/new")
          fixture.send({
            jsonrpc: "2.0",
            id: frame.id,
            error: {
              code: -32603,
              message: `Request session.create failed with message: session construction failed: Model "${rejected}" is not available.`,
            },
          });
      });
      const adapter = createAcpAdapter("copilot");
      const ctx = adapter.createCtx();
      adapter.output?.(fixture.child, ctx).resume();
      disposers.push(() => ctx.connection?.close());
      await expect(
        adapter.handshake?.({
          child: fixture.child,
          ctx,
          view: { cwd: "/project", systemPrompt: "role", model },
        }),
      ).rejects.toThrow(
        rejected === model
          ? `Copilot rejected model '${model}' at session/new`
          : `Model "${rejected}" is not available`,
      );
      expect(adapter.isReady(ctx)).toBe(false);
      expect(fixture.frames.map((frame) => frame.method)).toEqual([
        "initialize",
        "session/new",
      ]);
    },
  );

  it("rejects unavailable ACP configuration before accepting task input", async () => {
    const fixture = wire((frame, reply) => {
      if (frame.method === "initialize")
        reply({ protocolVersion: 1, agentCapabilities: {}, authMethods: [] });
      if (frame.method === "session/new")
        reply({ sessionId: "s", configOptions: [] });
    });
    const adapter = createAcpAdapter("copilot");
    const ctx = adapter.createCtx();
    adapter.output?.(fixture.child, ctx).resume();
    disposers.push(() => ctx.connection?.close());
    await expect(
      adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: {
          cwd: "/project",
          systemPrompt: "role",
          model: "unavailable",
        },
      }),
    ).rejects.toThrow(/does not advertise/);
    expect(adapter.isReady(ctx)).toBe(false);
    expect(
      fixture.frames.some((frame) => frame.method === "session/prompt"),
    ).toBe(false);
  });

  it.each(["interrupted", "completed"])(
    "Codex classifies the actual %s terminal status after an interrupt request",
    async (status) => {
      let interrupted = false;
      const fixture = wire((frame, reply) => {
        if (frame.method === "initialize") reply({});
        if (frame.method === "model/list")
          reply(
            frame.params?.cursor
              ? {
                  data: [
                    {
                      id: "chosen",
                      supportedReasoningEfforts: [{ reasoningEffort: "high" }],
                    },
                  ],
                  nextCursor: null,
                }
              : { data: [], nextCursor: "next" },
          );
        if (frame.method === "thread/start")
          reply({
            thread: { id: "thread-1" },
            model: "chosen",
            reasoningEffort: "high",
          });
        if (frame.method === "turn/start")
          reply({ turn: { id: interrupted ? "turn-2" : "turn-1" } });
        if (frame.method === "turn/interrupt") {
          interrupted = true;
          reply({});
        }
      });
      const adapter = getAdapter("codex");
      const ctx = adapter.createCtx();
      const results: ParseResult[] = [];
      const lines = createInterface({ input: fixture.child.stdout });
      lines.on("line", (line) => results.push(adapter.parseLine(line, ctx)));
      disposers.push(() => lines.close());
      await adapter.handshake?.({
        child: fixture.child,
        ctx,
        view: {
          cwd: "/project",
          systemPrompt: "role",
          model: "chosen",
          reasoningEffort: "high",
        },
      });
      await adapter.deliverMessage?.("first", ctx, false);
      const redirect = adapter.interrupt?.(ctx);
      await until(() => interrupted);
      expect(
        fixture.frames.filter((frame) => frame.method === "turn/start"),
      ).toHaveLength(1);
      if (status === "completed")
        fixture.send({
          jsonrpc: "2.0",
          method: "item/completed",
          params: {
            threadId: "thread-1",
            turnId: "turn-1",
            item: {
              id: "answer-1",
              type: "agentMessage",
              text: "confirmed answer",
              phase: "final_answer",
            },
          },
        });
      fixture.send({
        jsonrpc: "2.0",
        method: "turn/completed",
        params: { threadId: "thread-1", turn: { id: "turn-1", status } },
      });
      expect(await redirect).toBe(
        status === "interrupted" ? "interrupted" : "no-active-turn",
      );
      await adapter.deliverMessage?.("replacement", ctx, false);
      expect(
        fixture.frames.filter((frame) => frame.method === "turn/start"),
      ).toHaveLength(2);
      expect(
        fixture.frames.find((frame) => frame.method === "turn/interrupt")
          ?.params,
      ).toEqual({ threadId: "thread-1", turnId: "turn-1" });
      expect(
        results
          .flatMap((result) => result.events)
          .filter((event) => event.kind === "done"),
      ).toHaveLength(status === "completed" ? 1 : 0);
    },
  );
});
