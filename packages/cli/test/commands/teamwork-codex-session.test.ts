import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { inspectCodexSession } from "../../src/commands/teamwork/adapters/codex-session.js";

let root: string;
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "trellis-native-session-")),
  );
  fs.writeFileSync(path.join(root, "AGENTS.md"), "Only the assigned work.\n");
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

function fixture() {
  let tail: string | undefined;
  let status = "idle";
  let turnStatus = "completed";
  let item: Record<string, unknown> = { type: "agentMessage" };
  let itemCursor: string | null = null;
  let mcpStatus = "connected";
  let instruction = "Only the assigned work.\n";
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const effective = {
    thread: { id: "thread-1", cwd: root, status: { type: "idle" }, turns: [] },
    model: "chosen",
    modelProvider: "backend",
    reasoningEffort: "high",
    cwd: root,
    approvalPolicy: "never",
    approvalsReviewer: "user",
    sandbox: { type: "dangerFullAccess" },
    instructionSources: [path.join(root, "AGENTS.md")],
    disabledPluginIds: [],
  };
  const input = {
    initialized: {
      codexHome: root,
      platformFamily: "unix",
      platformOs: "linux",
      userAgent: "codex/fixture",
    },
    effective,
    threadId: "thread-1",
    cwd: root,
    model: "chosen",
    reasoningEffort: "high",
    async request(
      method: string,
      params: Record<string, unknown>,
    ): Promise<unknown> {
      calls.push({ method, params });
      if (method === "thread/read")
        return {
          thread: { id: "thread-1", cwd: root, status: { type: status } },
        };
      if (method === "thread/turns/list")
        return {
          data: tail ? [{ id: tail, status: turnStatus }] : [],
          nextCursor: tail ? "older-turns" : null,
        };
      if (method === "thread/items/list")
        return { data: [{ turnId: tail, item }], nextCursor: itemCursor };
      if (method === "config/read") {
        fs.writeFileSync(path.join(root, "AGENTS.md"), instruction);
        return { config: { model: "chosen" }, origins: {}, layers: [] };
      }
      if (method === "mcpServerStatus/list")
        return {
          data: [
            {
              name: "local",
              authStatus: "unsupported",
              tools: {},
              resources: [],
              resourceTemplates: [],
              runtimeStatus: mcpStatus,
            },
          ],
          nextCursor: null,
        };
      throw new Error(`Unexpected native request: ${method}`);
    },
  };
  return {
    input,
    calls,
    tail: (value: string | undefined) => {
      tail = value;
    },
    status: (value: string) => {
      status = value;
    },
    turnStatus: (value: string) => {
      turnStatus = value;
    },
    item: (value: Record<string, unknown>) => {
      item = value;
    },
    itemCursor: (value: string) => {
      itemCursor = value;
    },
    mcpStatus: (value: string) => {
      mcpStatus = value;
    },
    instruction: (value: string) => {
      instruction = value;
    },
  };
}

it("admits a new thread before its first message without listing unmaterialized turns", async () => {
  const f = fixture();
  const request = f.input.request;
  f.input.request = async (method, params) => {
    if (method === "thread/turns/list")
      throw new Error("thread is not materialized yet");
    return request(method, params);
  };
  await expect(
    inspectCodexSession({ ...f.input, fresh: true }),
  ).resolves.toMatchObject({ threadId: "thread-1" });
  expect(f.calls.filter(({ method }) => method === "thread/read")).toHaveLength(
    2,
  );
  expect(f.calls.some(({ method }) => method === "config/read")).toBe(true);
  await expect(inspectCodexSession(f.input)).rejects.toThrow(
    "not materialized",
  );
});

it.each([
  { id: "other" },
  { status: { type: "active" } },
  { turns: [{ id: "previous" }] },
  { turns: undefined },
])(
  "rejects a contradictory fresh thread/start response: %o",
  async (change) => {
    const f = fixture();
    const effective = {
      ...f.input.effective,
      thread: { ...f.input.effective.thread, ...change },
    };
    await expect(
      inspectCodexSession({ ...f.input, effective, fresh: true }),
    ).rejects.toThrow();
  },
);

it("binds fresh and resumed native sessions to the same actual configuration without full history", async () => {
  const f = fixture();
  const fresh = await inspectCodexSession({ ...f.input, fresh: true });
  f.tail("turn-a");
  const settings = {
    model: "chosen",
    reasoning_effort: "high",
    developer_instructions: null,
  };
  const resumed = await inspectCodexSession({
    ...f.input,
    effective: {
      ...f.input.effective,
      collaborationMode: { mode: "default", settings },
    },
    previousTurnId: "turn-a",
  });
  expect(resumed).toEqual({ ...fresh, turnId: "turn-a" });
  for (const collaborationMode of [
    { mode: "plan", settings },
    { mode: "default", settings: { ...settings, model: "other" } },
    { mode: "default", settings: { ...settings, reasoning_effort: "low" } },
    {
      mode: "default",
      settings: { ...settings, developer_instructions: "override" },
    },
    { mode: "default", settings: { ...settings, future: true } },
  ]) {
    const changed = await inspectCodexSession({
      ...f.input,
      effective: { ...f.input.effective, collaborationMode },
      previousTurnId: "turn-a",
    });
    expect(changed.configurationSha256).not.toBe(fresh.configurationSha256);
  }
  expect(
    f.calls
      .filter((call) => call.method === "thread/turns/list")
      .every(
        (call) =>
          call.params.limit === 1 && call.params.itemsView === "notLoaded",
      ),
  ).toBe(true);
  expect(
    f.calls
      .filter((call) => call.method === "thread/read")
      .every((call) => call.params.includeTurns === false),
  ).toBe(true);
});

it.each(["another-turn", undefined])(
  "refuses a missing or foreign last turn: %s",
  async (tail) => {
    const f = fixture();
    f.tail(tail);
    await expect(
      inspectCodexSession({ ...f.input, previousTurnId: "turn-a" }),
    ).rejects.toThrow("last authorized completed turn");
  },
);

it.each(["active", "systemError", "notLoaded"])(
  "refuses unresolved native thread state: %s",
  async (status) => {
    const f = fixture();
    f.status(status);
    await expect(inspectCodexSession(f.input)).rejects.toThrow();
    expect(f.calls).toHaveLength(1);
  },
);

it.each(["items", "tail"])(
  "does not admit an unproved empty %s page",
  async (page) => {
    const f = fixture();
    if (page === "items") f.tail("turn-a");
    const request = f.input.request;
    f.input.request = async (method, params) => {
      if (
        method ===
        (page === "items" ? "thread/items/list" : "thread/turns/list")
      )
        return { data: [], nextCursor: page === "items" ? null : "unread" };
      return request(method, params);
    };
    await expect(
      inspectCodexSession({
        ...f.input,
        ...(page === "items" ? { previousTurnId: "turn-a" } : {}),
      }),
    ).rejects.toThrow(
      page === "items" ? "materialized item" : "complete empty",
    );
  },
);

it("binds effective tool definitions and availability without treating key order as a change", async () => {
  const f = fixture();
  const request = f.input.request;
  let tools = {
    lookup: {
      description: "Lookup",
      inputSchema: { type: "object", properties: { q: { type: "string" } } },
    },
  };
  let runtimeStatus = "connected";
  f.input.request = async (method, params) => {
    const response = await request(method, params);
    if (method === "mcpServerStatus/list") {
      const server = (response as { data: Record<string, unknown>[] }).data[0];
      server.tools = tools;
      server.runtimeStatus = runtimeStatus;
    }
    return response;
  };
  const original = await inspectCodexSession(f.input);
  tools = {
    lookup: {
      inputSchema: { properties: { q: { type: "string" } }, type: "object" },
      description: "Lookup",
    },
  };
  expect((await inspectCodexSession(f.input)).configurationSha256).toBe(
    original.configurationSha256,
  );
  tools.lookup.inputSchema.properties.q.type = "number";
  expect((await inspectCodexSession(f.input)).configurationSha256).not.toBe(
    original.configurationSha256,
  );
  tools.lookup.inputSchema.properties.q.type = "string";
  runtimeStatus = "disabled";
  expect((await inspectCodexSession(f.input)).configurationSha256).not.toBe(
    original.configurationSha256,
  );
});

it("refuses a native in-progress turn even when its id matches", async () => {
  const f = fixture();
  f.tail("turn-a");
  f.turnStatus("inProgress");
  await expect(
    inspectCodexSession({ ...f.input, previousTurnId: "turn-a" }),
  ).rejects.toThrow();
});

it.each(["interrupted", "failed"])(
  "allows only an explicitly approved same-pack recovery to inspect the exact %s native tail",
  async (status) => {
    const f = fixture();
    f.tail("failed-turn");
    f.turnStatus(status);
    await expect(
      inspectCodexSession({ ...f.input, previousTurnId: "failed-turn" }),
    ).rejects.toThrow();
    expect(
      (
        await inspectCodexSession({
          ...f.input,
          previousTurnId: "failed-turn",
          interrupted: true,
        })
      ).turnId,
    ).toBe("failed-turn");
    f.tail("foreign-turn");
    await expect(
      inspectCodexSession({
        ...f.input,
        previousTurnId: "failed-turn",
        interrupted: true,
      }),
    ).rejects.toThrow("last authorized");
  },
);

it.each([
  { type: "mcpToolCall", status: "inProgress" },
  { type: "commandExecution", status: "completed", exitCode: null },
  { type: "collabAgentToolCall", status: "completed" },
  { type: "unknownNativeTool" },
])("preserves uncertain tool or control activity: $type", async (item) => {
  const f = fixture();
  f.tail("turn-a");
  f.item(item);
  await expect(
    inspectCodexSession({ ...f.input, previousTurnId: "turn-a" }),
  ).rejects.toThrow("tool/control activity");
});

it("does not treat a repeated native item cursor as complete inspection", async () => {
  const f = fixture();
  f.tail("turn-a");
  f.itemCursor("same-page");
  await expect(
    inspectCodexSession({ ...f.input, previousTurnId: "turn-a" }),
  ).rejects.toThrow("repeated");
});

it("rechecks the same starting registration before admitting a healthy catalogue", async () => {
  const f = fixture();
  const request = f.input.request;
  f.mcpStatus("starting");
  f.input.request = async (method, params) => {
    const response = await request(method, params);
    if (method === "mcpServerStatus/list") f.mcpStatus("connected");
    return response;
  };
  await expect(inspectCodexSession(f.input)).resolves.toMatchObject({
    threadId: "thread-1",
  });
  expect(
    f.calls.filter((call) => call.method === "mcpServerStatus/list").length,
  ).toBeGreaterThan(1);
});

it.each([
  "failed",
  "authenticationRequired",
  "cancelled",
  "notStarted",
  "unknown",
])("rejects a non-ready MCP registration: %s", async (status) => {
  const f = fixture();
  f.mcpStatus(status);
  await expect(inspectCodexSession(f.input)).rejects.toThrow();
});

it.each(["null", "toolsError", "registration", "config", "cancel"])(
  "never admits a cached or changing catalogue: %s",
  async (condition) => {
    const f = fixture();
    const request = f.input.request;
    const abort = new AbortController();
    let seen = false;
    f.input.request = async (method, params) => {
      const response = await request(method, params);
      if (method === "config/read" && seen && condition === "config")
        return { config: { model: "changed" }, origins: {}, layers: [] };
      if (method !== "mcpServerStatus/list") return response;
      const server = (response as { data: Record<string, unknown>[] }).data[0];
      server.tools = { cached: {} };
      if (condition === "null") server.runtimeStatus = null;
      if (condition === "toolsError") server.toolsError = "private diagnostic";
      if (condition === "registration" && seen) server.name = "different";
      if (condition === "cancel") abort.abort();
      if (!seen && ["registration", "config", "cancel"].includes(condition))
        server.runtimeStatus = "starting";
      seen = true;
      return response;
    };
    await expect(
      inspectCodexSession({ ...f.input, signal: abort.signal }),
    ).rejects.toThrow(
      /unknown|tool discovery failed|registrations changed|configuration changed|abort/i,
    );
  },
);

it.each(["changed-environment", "duplicate-registration"])(
  "preserves actual MCP registration identity: %s",
  async (condition) => {
    const f = fixture();
    const original = await inspectCodexSession(f.input);
    const request = f.input.request;
    f.input.request = async (method, params) => {
      const response = await request(method, params);
      if (method === "mcpServerStatus/list") {
        const catalogue = response as { data: Record<string, unknown>[] };
        const first = catalogue.data[0];
        if (!first) throw new Error("fixture lost its native server");
        if (condition === "changed-environment")
          first.environmentId = "another-environment";
        else catalogue.data.push({ ...first });
      }
      return response;
    };
    if (condition === "duplicate-registration")
      await expect(inspectCodexSession(f.input)).rejects.toThrow(
        "repeated a native registration",
      );
    else
      expect((await inspectCodexSession(f.input)).configurationSha256).not.toBe(
        original.configurationSha256,
      );
  },
);

it("binds loaded instruction contents, not only paths and advertised models", async () => {
  const f = fixture();
  const before = await inspectCodexSession(f.input);
  f.instruction("Changed role obligations.\n");
  const after = await inspectCodexSession(f.input);
  expect(after.configurationSha256).not.toBe(before.configurationSha256);
  f.input.effective.reasoningEffort = "low";
  await expect(inspectCodexSession(f.input)).rejects.toThrow(
    "effective execution configuration",
  );
});
