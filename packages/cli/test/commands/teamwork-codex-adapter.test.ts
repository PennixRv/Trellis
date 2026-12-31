import { describe, expect, it } from "vitest";

import {
  buildCodexThreadStartParams,
  createCodexCtx,
  encodeCodexUserMessage,
  parseCodexLine,
  parseCodexSandboxMode,
} from "../../src/commands/teamwork/adapters/codex.js";

function parse(line: Record<string, unknown>, ctx = createCodexCtx()) {
  return parseCodexLine(JSON.stringify(line), ctx);
}

describe("Codex sessionId adapter", () => {
  it("keeps a long role intact in the protocol payload", () => {
    const role = "角色边界\n".repeat(60_000);
    const params = buildCodexThreadStartParams("/tmp/proj", role);
    expect(params.developerInstructions).toBe(role);
  });

  it("classifies streamed commentary deltas by item phase", () => {
    const ctx = createCodexCtx();
    parse(
      {
        method: "item/started",
        params: {
          item: {
            type: "agentMessage",
            id: "msg_commentary",
            text: "",
            phase: "commentary",
          },
        },
      },
      ctx,
    );

    const result = parse(
      {
        method: "item/agentMessage/delta",
        params: {
          itemId: "msg_commentary",
          delta: "checking context",
        },
      },
      ctx,
    );

    expect(result.events).toEqual([
      {
        kind: "progress",
        payload: {
          detail: {
            kind: "commentary",
            phase: "commentary",
            stream_id: "msg_commentary",
            text_delta: "checking context",
          },
        },
      },
    ]);
  });

  it("adds stream ids to interleaved output deltas", () => {
    const ctx = createCodexCtx();
    parse(
      {
        method: "item/started",
        params: {
          item: {
            type: "agentMessage",
            id: "msg_final",
            text: "",
            phase: "final_answer",
          },
        },
      },
      ctx,
    );
    parse(
      {
        method: "item/started",
        params: {
          item: {
            type: "agentMessage",
            id: "msg_commentary",
            text: "",
            phase: "commentary",
          },
        },
      },
      ctx,
    );

    const output = parse(
      {
        method: "item/agentMessage/delta",
        params: { itemId: "msg_final", delta: "final " },
      },
      ctx,
    );
    const commentary = parse(
      {
        method: "item/agentMessage/delta",
        params: { itemId: "msg_commentary", delta: "note " },
      },
      ctx,
    );

    expect(output.events[0]).toMatchObject({
      kind: "progress",
      payload: {
        detail: {
          kind: "output",
          phase: "final_answer",
          stream_id: "msg_final",
          text_delta: "final ",
        },
      },
    });
    expect(commentary.events[0]).toMatchObject({
      kind: "progress",
      payload: {
        detail: {
          kind: "commentary",
          phase: "commentary",
          stream_id: "msg_commentary",
          text_delta: "note ",
        },
      },
    });
  });

  it("keeps unclassified deltas backward compatible while adding stream metadata", () => {
    const result = parse({
      method: "item/agentMessage/delta",
      params: { itemId: "msg_unknown", delta: "hello" },
    });

    expect(result.events).toEqual([
      {
        kind: "progress",
        payload: {
          detail: {
            kind: "output",
            stream_id: "msg_unknown",
            text_delta: "hello",
          },
        },
      },
    ]);
  });

  it("emits done after the final answer when turn/completed arrives first", () => {
    const ctx = createCodexCtx();
    const completed = parse(
      { method: "turn/completed", params: { turn: { status: "completed" } } },
      ctx,
    );
    expect(completed.events).toEqual([]);

    const final = parse(
      {
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            id: "msg_final",
            text: "DONE",
            phase: "final_answer",
          },
        },
      },
      ctx,
    );

    expect(final.events).toEqual([
      {
        kind: "message",
        payload: { text: "DONE" },
      },
      { kind: "done", payload: {} },
    ]);
  });

  it("emits done immediately when turn/completed arrives after the final answer", () => {
    const ctx = createCodexCtx();
    parse(
      {
        method: "item/completed",
        params: {
          item: {
            type: "agentMessage",
            id: "msg_final",
            text: "DONE",
            phase: "final_answer",
          },
        },
      },
      ctx,
    );

    const completed = parse(
      { method: "turn/completed", params: { turn: { status: "completed" } } },
      ctx,
    );
    expect(completed.events).toEqual([{ kind: "done", payload: {} }]);
  });

  it.each(["interrupted", "inProgress", undefined])(
    "does not report a result for completion status %s, even with a final answer",
    (status) => {
      const completion = {
        method: "turn/completed",
        params: { turn: { status } },
      };
      const answer = {
        method: "item/completed",
        params: { item: { type: "agentMessage", text: "partial output" } },
      };
      for (const events of [[completion, answer], [answer, completion]]) {
        const ctx = createCodexCtx();
        const projected = events.flatMap((event) => parse(event, ctx).events);
        expect(projected.filter((event) => event.kind !== "message")).toEqual([
          {
            kind: "error",
            failure: { category: "unknown" },
            payload: {
              message:
                status === "interrupted"
                  ? "Codex turn interrupted"
                  : "Codex turn completion did not confirm success",
            },
          },
        ]);
        expect(parse(completion, ctx).events).toEqual([]);
      }
    },
  );

  it("emits an error when a turn fails without a final answer", () => {
    const result = parse({
      method: "turn/completed",
      params: {
        turn: {
          status: "failed",
          error: { message: "Model is not available" },
        },
      },
    });

    expect(result.events).toEqual([
      {
        kind: "error",
        failure: { category: "unknown" },
        payload: { message: "Model is not available" },
      },
    ]);
  });

  it("does not emit duplicate errors for the same failed turn", () => {
    const ctx = createCodexCtx();
    const notification = parse(
      {
        method: "error",
        params: {
          error: { message: "Request failed with status 400" },
          willRetry: false,
        },
      },
      ctx,
    );
    const completed = parse(
      {
        method: "turn/completed",
        params: {
          turn: {
            status: "failed",
            error: { message: "Request failed with status 400" },
          },
        },
      },
      ctx,
    );

    expect(notification.events).toEqual([
      {
        kind: "error",
        failure: { category: "unknown" },
        payload: { message: "Request failed with status 400" },
      },
    ]);
    expect(completed.events).toEqual([]);
  });

  it("distinguishes initial 503, rate limits, policy rejection and provider retries", () => {
    const terminal = (codexErrorInfo: unknown, ctx = createCodexCtx()) =>
      parse({ method: "turn/completed", params: { turn: {
        status: "failed", error: { message: "fixture", codexErrorInfo },
      } } }, ctx).events[0]?.failure;
    const unavailable = { httpConnectionFailed: { httpStatusCode: 503 } };
    expect(terminal(unavailable)).toEqual({ category: "unavailable" });
    expect(terminal({ httpConnectionFailed: { httpStatusCode: 429 } })).toEqual({ category: "rate_limit" });
    expect(terminal("inferenceHookDenied")).toEqual({ category: "policy" });
    expect(terminal("tooManyDenials")).toEqual({ category: "policy" });
    expect(terminal("policyCapacityUnavailable")).toEqual({ category: "capacity" });
    const context = createCodexCtx();
    expect(parse({ method: "error", params: { willRetry: true, error: { codexErrorInfo: unavailable } } }, context).events[0])
      .toMatchObject({ kind: "progress", payload: { willRetry: true, detail: { kind: "recoverable_error" } },
        failure: { category: "unavailable" } });
    expect(terminal(unavailable, context)).toEqual({ category: "unavailable" });
  });

  it("deduplicates failures in reverse order and resets for the next turn", () => {
    const ctx = createCodexCtx();
    const completed = {
      method: "turn/completed",
      params: {
        turn: {
          status: "failed",
          error: { message: "Request failed with status 400" },
        },
      },
    };
    const notification = {
      method: "error",
      params: {
        error: { message: "Request failed with status 400" },
        willRetry: false,
      },
    };

    expect(parse(completed, ctx).events).toHaveLength(1);
    expect(parse(notification, ctx).events).toEqual([]);

    ctx.threadId = "thread-1";
    encodeCodexUserMessage(ctx, "try again");
    expect(parse(notification, ctx).events).toHaveLength(1);
  });

  describe("sandbox override (#413)", () => {
    it("defaults to no sandbox and automatic permissions", () => {
      const params = buildCodexThreadStartParams("/tmp/proj");
      expect(params.sandbox).toBe("danger-full-access");
      expect(params.approvalPolicy).toBe("never");
    });

    it("disables native delegation in the shared start and resume config", () => {
      const params = buildCodexThreadStartParams(
        "/tmp/proj", undefined, "read-only", "model-id", "high",
      );
      expect(params.config).toEqual({
        agents: { enabled: false },
        features: { multi_agent: false, multi_agent_v2: false },
        model_reasoning_effort: "high",
      });
    });

    it("overrides the sandbox mode when provided", () => {
      const params = buildCodexThreadStartParams(
        "/tmp/proj",
        undefined,
        "danger-full-access",
      );
      expect(params.sandbox).toBe("danger-full-access");
      expect(params.approvalPolicy).toBe("never");
    });

    it("parseCodexSandboxMode accepts documented modes", () => {
      expect(parseCodexSandboxMode(undefined)).toBeUndefined();
      expect(parseCodexSandboxMode("read-only")).toBe("read-only");
      expect(parseCodexSandboxMode("workspace-write")).toBe("workspace-write");
      expect(parseCodexSandboxMode("danger-full-access")).toBe(
        "danger-full-access",
      );
    });

    it("parseCodexSandboxMode rejects unknown values", () => {
      expect(() => parseCodexSandboxMode("yolo")).toThrow(
        /Invalid --sandbox 'yolo'/,
      );
    });
  });
});
