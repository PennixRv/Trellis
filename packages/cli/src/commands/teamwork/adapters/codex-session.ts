import fs from "node:fs";
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { z } from "zod";

import { canonicalJson } from "../canonical-json.js";

const text = z.string().min(1);
const object = z.record(z.string(), z.unknown());
const cursor = z.string().min(1).nullable();
const nativeThread = z.object({
  id: text,
  cwd: text,
  status: z.object({ type: z.enum(["idle", "notLoaded"]) }).strict(),
});
const effective = z.object({
  model: text,
  modelProvider: text,
  reasoningEffort: text.nullable().optional(),
  cwd: text,
  approvalPolicy: z.literal("never"),
  approvalsReviewer: text,
  sandbox: object,
  instructionSources: z.array(text).max(256),
  disabledPluginIds: z.array(text),
  collaborationMode: object.nullable().optional(),
  serviceTier: text.nullable().optional(),
});
const initialization = z.object({
  codexHome: text,
  platformFamily: text,
  platformOs: text,
  userAgent: text,
});

export function assertCodexSelection(
  response: unknown,
  requested: { model?: string; reasoningEffort?: string },
): void {
  const actual = z
    .object({
      model: text.optional(),
      reasoningEffort: text.nullable().optional(),
    })
    .parse(response);
  if (
    (requested.model !== undefined && actual.model !== requested.model) ||
    (requested.reasoningEffort !== undefined &&
      actual.reasoningEffort !== requested.reasoningEffort)
  )
    throw new Error(
      "Codex effective execution configuration does not match the frozen launch: requested model or reasoning effort is unconfirmed",
    );
}

export interface CodexSessionState {
  threadId: string;
  /** The exact native tail, not the number of turns or a local turn label. */
  turnId?: string;
  configurationSha256: string;
}

export type CodexSessionRequest = (
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
) => Promise<unknown>;

function instructionSource(file: string): { path: string; sha256: string } {
  const physical = fs.realpathSync(file);
  const fd = fs.openSync(
    physical,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW,
  );
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > 2 * 1024 * 1024)
      throw new Error("Codex instruction source is not a bounded regular file");
    const bytes = Buffer.alloc(before.size + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const after = fs.fstatSync(fd);
    if (
      count !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      fs.realpathSync(file) !== physical
    )
      throw new Error("Codex instruction source changed during inspection");
    return {
      path: physical,
      sha256: createHash("sha256")
        .update(bytes.subarray(0, count))
        .digest("hex"),
    };
  } finally {
    fs.closeSync(fd);
  }
}

async function readTail(
  request: CodexSessionRequest,
  threadId: string,
  interrupted = false,
): Promise<string | undefined> {
  const response = z
    .object({
      data: z
        .array(
          z.object({
            id: text,
            status: interrupted
              ? z.enum(["completed", "interrupted", "failed"])
              : z.literal("completed"),
          }),
        )
        .max(1),
      nextCursor: cursor,
    })
    .parse(
      await request("thread/turns/list", {
        threadId,
        limit: 1,
        sortDirection: "desc",
        itemsView: "notLoaded",
      }),
    );
  if (response.data.length === 0 && response.nextCursor !== null)
    throw new Error(
      "Codex empty tail page does not prove a complete empty history",
    );
  return response.data[0]?.id;
}

async function assertTerminalItems(
  request: CodexSessionRequest,
  threadId: string,
  turnId: string,
): Promise<void> {
  const passive = new Set([
    "userMessage",
    "hookPrompt",
    "agentMessage",
    "functionCallOutput",
    "plan",
    "reasoning",
    "webSearch",
    "imageView",
    "sleep",
    "contextCompaction",
  ]);
  const terminal = new Set(["completed", "failed", "declined"]);
  let next: string | undefined;
  const seen = new Set<string>();
  let observed = false;
  for (let page = 0; page < 100; page++) {
    const response = z
      .object({
        data: z
          .array(
            z.object({
              turnId: text,
              item: z.object({
                type: text,
                status: text.optional(),
                exitCode: z.number().int().nullable().optional(),
              }),
            }),
          )
          .max(100),
        nextCursor: cursor,
      })
      .parse(
        await request("thread/items/list", {
          threadId,
          turnId,
          limit: 100,
          sortDirection: "desc",
          ...(next ? { cursor: next } : {}),
        }),
      );
    for (const entry of response.data) {
      observed = true;
      if (entry.turnId !== turnId)
        throw new Error("Codex tail page contains another native turn");
      const item = entry.item;
      if (passive.has(item.type)) continue;
      if (
        ![
          "commandExecution",
          "fileChange",
          "mcpToolCall",
          "dynamicToolCall",
          "imageGeneration",
        ].includes(item.type) ||
        !item.status ||
        !terminal.has(item.status) ||
        (item.type === "commandExecution" &&
          item.status === "completed" &&
          item.exitCode == null)
      )
        throw new Error(
          "Codex tail has unresolved or unsupported tool/control activity",
        );
    }
    if (!response.nextCursor) {
      if (!observed)
        throw new Error("Codex known tail has no materialized item evidence");
      return;
    }
    if (seen.has(response.nextCursor))
      throw new Error("Codex tail repeated its native item cursor");
    seen.add(response.nextCursor);
    next = response.nextCursor;
  }
  throw new Error(
    "Codex tail inspection exceeds 100 native pages; retain the thread",
  );
}

/** Metadata and bounded native tail only; never hydrate the full conversation. */
export async function inspectCodexSession(input: {
  request: CodexSessionRequest;
  signal?: AbortSignal;
  initialized: unknown;
  effective: unknown;
  threadId: string;
  cwd: string;
  model?: string;
  reasoningEffort?: string;
  sandbox?: string;
  fresh?: boolean;
  previousTurnId?: string;
  interrupted?: boolean;
}): Promise<CodexSessionState> {
  const signal = AbortSignal.any([
    AbortSignal.timeout(30_000),
    ...(input.signal ? [input.signal] : []),
  ]);
  const request: CodexSessionRequest = (method, params) => {
    signal.throwIfAborted();
    return input.request(method, params, signal);
  };
  const initialized = initialization.parse(input.initialized);
  const actual = effective.parse(input.effective);
  assertCodexSelection(actual, input);
  // Codex 0.180 omits the mode on start but reports it on resume. Only
  // the exact default without overrides is equivalent to that omission.
  if (
    actual.collaborationMode &&
    canonicalJson(actual.collaborationMode) ===
      canonicalJson({
        mode: "default",
        settings: {
          model: actual.model,
          reasoning_effort: actual.reasoningEffort ?? null,
          developer_instructions: null,
        },
      })
  )
    delete actual.collaborationMode;
  const sandbox =
    input.sandbox === "read-only"
      ? "readOnly"
      : input.sandbox === "workspace-write"
        ? "workspaceWrite"
        : "dangerFullAccess";
  if (
    fs.realpathSync(actual.cwd) !== fs.realpathSync(input.cwd) ||
    actual.sandbox.type !== sandbox
  )
    throw new Error(
      "Codex effective execution configuration does not match the frozen launch",
    );
  const assertIdle = async (): Promise<void> => {
    const { thread } = z.object({ thread: nativeThread }).parse(
      await request("thread/read", {
        threadId: input.threadId,
        includeTurns: false,
      }),
    );
    if (
      thread.id !== input.threadId ||
      thread.status.type !== "idle" ||
      fs.realpathSync(thread.cwd) !== fs.realpathSync(input.cwd)
    )
      throw new Error(
        "Codex native thread changed its identity or working directory",
      );
  };
  // A new thread has no materialized turn list until its first user message.
  // Only the original thread/start result can establish this empty baseline.
  if (input.fresh) {
    const { thread } = z
      .object({
        thread: nativeThread.extend({ turns: z.array(z.never()).length(0) }),
      })
      .parse(input.effective);
    if (
      thread.id !== input.threadId ||
      thread.status.type !== "idle" ||
      fs.realpathSync(thread.cwd) !== fs.realpathSync(input.cwd)
    )
      throw new Error("Codex did not return a fresh idle thread");
  }
  await assertIdle();
  const tail = input.fresh
    ? undefined
    : await readTail(request, input.threadId, input.interrupted);
  if (tail !== input.previousTurnId)
    throw new Error(
      "Codex native tail does not match the last authorized completed turn",
    );
  if (tail) await assertTerminalItems(request, input.threadId, tail);
  const readConfig = async (): Promise<unknown> =>
    z
      .object({
        config: object,
        layers: z.array(object),
        origins: object,
      })
      .parse(
        await request("config/read", {
          cwd: input.cwd,
          includeLayers: true,
        }),
      );
  const config = await readConfig();
  const servers: {
    name: string;
    environmentId?: string | null;
    pluginId?: string | null;
    runtimeStatus: string | null;
    tools: Record<string, unknown>;
  }[] = [];
  let previous: string | undefined;
  for (;;) {
    servers.length = 0;
    let starting = false;
    const registrations = new Set<string>();
    let next: string | undefined;
    const seen = new Set<string>();
    for (let page = 0; ; page++) {
      if (page === 100)
        throw new Error("Codex MCP catalogue exceeds 100 native pages");
      const response = z
        .object({
          data: z
            .array(
              z.object({
                name: text,
                environmentId: text.nullable().optional(),
                pluginId: text.nullable().optional(),
                httpOrigin: text.nullable().optional(),
                serverInfo: object.nullable().optional(),
                serverCapabilities: z.unknown().optional(),
                authStatus: text,
                tools: object,
                resources: z.array(z.unknown()),
                resourceTemplates: z.array(z.unknown()),
                runtimeStatus: z
                  .enum([
                    "notStarted",
                    "starting",
                    "connected",
                    "authenticationRequired",
                    "failed",
                    "cancelled",
                    "disabled",
                  ])
                  .nullable(),
                toolsError: z.string().nullable().optional(),
              }),
            )
            .max(100),
          nextCursor: cursor,
        })
        .parse(
          await request("mcpServerStatus/list", {
            threadId: input.threadId,
            limit: 100,
            ...(next ? { cursor: next } : {}),
          }),
        );
      for (const server of response.data) {
        const registration = JSON.stringify([
          server.name,
          server.environmentId ?? null,
          server.pluginId ?? null,
        ]);
        if (registrations.has(registration))
          throw new Error("Codex MCP catalogue repeated a native registration");
        registrations.add(registration);
        const name = /^[\w.-]{1,80}$/.test(server.name)
          ? server.name
          : "<invalid name>";
        if (server.runtimeStatus === "starting") {
          starting = true;
        } else if (
          server.toolsError != null ||
          !["connected", "disabled"].includes(server.runtimeStatus ?? "")
        ) {
          throw new Error(
            `Codex MCP ${name}: ${server.runtimeStatus ?? "unknown"}${server.toolsError != null ? " (tool discovery failed)" : ""}`,
          );
        }
        servers.push({
          name: server.name,
          environmentId: server.environmentId,
          pluginId: server.pluginId,
          runtimeStatus: server.runtimeStatus,
          tools: server.tools,
        });
      }
      if (!response.nextCursor) break;
      if (seen.has(response.nextCursor))
        throw new Error("Codex MCP catalogue repeated its cursor");
      seen.add(response.nextCursor);
      next = response.nextCursor;
    }
    const identity = JSON.stringify([...registrations].sort());
    if (previous !== undefined && identity !== previous)
      throw new Error("Codex MCP registrations changed during startup");
    if (!starting) break;
    previous = identity;
    await sleep(200, undefined, { signal });
  }
  if (canonicalJson(await readConfig()) !== canonicalJson(config))
    throw new Error("Codex configuration changed during admission inspection");
  const instructionSources = actual.instructionSources
    .map(instructionSource)
    .sort((a, b) => a.path.localeCompare(b.path));
  await assertIdle();
  if (
    !input.fresh &&
    (await readTail(request, input.threadId, input.interrupted)) !== tail
  )
    throw new Error("Codex native tail changed during admission inspection");
  signal.throwIfAborted();
  // Persist only the original configuration integrity digest, not config or credential values.
  return {
    threadId: input.threadId,
    ...(tail ? { turnId: tail } : {}),
    configurationSha256: createHash("sha256")
      .update(
        canonicalJson({
          initialized,
          actual: { ...actual, cwd: fs.realpathSync(actual.cwd) },
          config,
          servers: servers.sort(
            (a, b) =>
              a.name.localeCompare(b.name) ||
              (a.environmentId ?? "").localeCompare(b.environmentId ?? "") ||
              (a.pluginId ?? "").localeCompare(b.pluginId ?? ""),
          ),
          instructionSources,
        }),
      )
      .digest("hex"),
  };
}
