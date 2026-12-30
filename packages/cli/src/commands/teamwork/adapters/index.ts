/**
 * Worker adapter factory.
 *
 * Each provider (claude, codex, future: opencode, gemini, …) implements a
 * `WorkerAdapter` describing how to:
 *
 *   - launch the worker CLI (`buildArgs`)
 *   - create a per-worker mutable context (`createCtx`)
 *   - optionally run a handshake before user messages flow (`handshake`)
 *   - report readiness for user input (`isReady`)
 *   - parse a line of stdout into Teamwork Session events (`parseLine`)
 *   - encode a Teamwork Session user message for stdin (`encodeUserMessage`)
 *
 * `getAdapter(name)` returns the right adapter. supervisor.ts and spawn.ts
 * stay provider-agnostic — adding a new provider means writing a new
 * `<name>.ts` adapter and registering it here.
 */

import type { ChildProcessByStdio } from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { isDeepStrictEqual } from "node:util";

import { z } from "zod";

import type { InterruptOutcome } from "@pennixrv/trellis-core/teamwork";

import type { ReasoningEffort } from "../profiles.js";
import { createAcpAdapter } from "./acp.js";
import {
  inspectCodexSession,
  assertCodexSelection,
  type CodexSessionState,
} from "./codex-session.js";

import {
  buildClaudeArgs,
  encodeClaudeInterruptMessage,
  encodeClaudeUserMessage,
  parseClaudeLine,
  type ClaudeCtx,
} from "./claude.js";
import {
  buildCodexArgs,
  buildCodexThreadStartParams,
  createCodexCtx,
  encodeCodexInterruptMessage,
  encodeCodexRequest,
  encodeCodexUserMessage,
  parseCodexLine,
  type CodexCtx,
  type CodexSandboxMode,
} from "./codex.js";
import type { AdapterEvent, ParseResult } from "./types.js";

// `Provider` is derived from REGISTRY at the bottom of this file, so
// adding a new adapter to REGISTRY automatically widens the type and
// the CLI accepts the new value without further edits.

export type WorkerChild = ChildProcessByStdio<Writable, Readable, Readable>;

/** Per-worker handshake / RPC state. Each adapter owns its shape. */
export type AdapterCtx = unknown;

export interface SupervisorView {
  /** Args passed to `buildArgs`. Adapters read what they need (model, resume, systemPrompt). */
  resume?: string;
  model?: string;
  reasoningEffort?: ReasoningEffort;
  options?: Record<string, string | number | boolean>;
  systemPrompt: string;
  /**
   * Path to a file containing the system prompt (written by the supervisor).
   * When set, adapters that support file-based prompt flags (claude:
   * `--append-system-prompt-file`) SHOULD use it instead of inlining the
   * prompt on the command line — long command lines exceed OS limits
   * (Windows CreateProcess: 32,767 chars → spawn ENAMETOOLONG).
   */
  systemPromptFile?: string;
  cwd: string;
  /** Codex-only: overrides the `thread/start` sandbox mode (default `danger-full-access`). */
  sandbox?: CodexSandboxMode;
}

export interface ProviderTurnIdentity {
  threadId: string;
  turnId: string;
  requestId: number;
  status?: string;
}

export interface ProviderTurnRejection {
  threadId: string;
  requestId: number;
  code?: number;
  conflictingTurnId?: string;
}

export interface ProviderTurnHooks {
  beforeSend(request: {
    threadId: string;
    requestId: number;
    wire: string;
  }): Promise<void>;
}

export interface WorkerAdapter<Ctx = AdapterCtx> {
  /** Display + binary name. */
  readonly provider: Provider;
  readonly transport: "claude-cli" | "codex-app-server" | "acp";
  turnIdentity?(ctx: Ctx): ProviderTurnIdentity | undefined;
  turnRejection?(ctx: Ctx): ProviderTurnRejection | undefined;
  inspectSession?(
    ctx: Ctx,
    previousTurnId?: string,
    interrupted?: boolean,
    signal?: AbortSignal,
  ): Promise<CodexSessionState>;
  /** Build the CLI args used to start the teammate process. */
  buildArgs(view: SupervisorView): string[];
  /** Fresh per-teammate context (e.g. JSON-RPC pending map). */
  createCtx(): Ctx;
  /** SDK transports own stdout and expose their normalized event stream here. */
  output?(child: WorkerChild, ctx: Ctx): Readable;
  /** Return an outcome only after the provider confirms the old turn terminal. */
  interrupt?(ctx: Ctx): Promise<InterruptOutcome>;
  deliverMessage?(
    text: string,
    ctx: Ctx,
    interrupt: boolean,
    hooks?: ProviderTurnHooks,
  ): void | Promise<void>;
  /**
   * Optional one-time setup AFTER the worker is spawned and stdout is piped,
   * BEFORE user messages flow. Adapters that need handshake (codex) do their
   * `initialize` + `thread/start` here. Claude has none.
   */
  handshake?(args: {
    child: WorkerChild;
    ctx: Ctx;
    view: SupervisorView;
  }): Promise<void>;
  /**
   * Returns true when the adapter can accept a user message via stdin.
   * Codex requires completed admission; Claude can send immediately after spawn
   * unless a later identity/configuration contradiction fences the stream.
   */
  isReady(ctx: Ctx): boolean;
  sessionIdentity?(ctx: Ctx): string | undefined;
  /** Parse one line of worker stdout into Teamwork Session events + side effects. */
  parseLine(line: string, ctx: Ctx): ParseResult;
  /**
   * Encode a Teamwork Session user message into the bytes that should be
   * written to the worker's stdin (may include multiple lines).
   */
  encodeUserMessage(text: string, ctx: Ctx): string;
  /**
   * Encode an interrupt redirect. Adapters may add provider-specific
   * control frames before the replacement user message.
   */
  encodeInterruptMessage(text: string, ctx: Ctx): string;
}

/** Claude adapter — stream-json over stdio, no native handshake. */
const claudeAdapter: WorkerAdapter<ClaudeCtx> = {
  provider: "claude",
  transport: "claude-cli",
  buildArgs(view) {
    return buildClaudeArgs({
      resumeSessionId: view.resume,
      model: view.model,
      reasoningEffort: view.reasoningEffort,
      systemPrompt: view.systemPrompt,
      systemPromptFile: view.systemPromptFile,
    });
  },
  createCtx() {
    return {};
  },
  async handshake({ ctx, view }) {
    ctx.requestedModel = view.model;
    ctx.sessionId = view.resume;
    ctx.violated = false;
  },
  isReady(ctx) {
    return !ctx.violated;
  },
  parseLine(line, ctx) {
    return parseClaudeLine(line, ctx);
  },
  encodeUserMessage(text) {
    return encodeClaudeUserMessage(text);
  },
  encodeInterruptMessage() {
    return encodeClaudeInterruptMessage();
  },
};

/** Codex adapter — JSON-RPC 2.0 via `app-server`, requires handshake. */
interface CodexRpcContext extends CodexCtx {
  startResponses: Map<
    number,
    { turnId?: string; rejected: boolean; code?: number }
  >;
  protocolConflict?: boolean;
  waiters: Map<
    number,
    { resolve: (value: unknown) => void; reject: (error: Error) => void }
  >;
  child?: WorkerChild;
  turnId?: string;
  turnEnd?: Promise<void>;
  finishTurn?: () => void;
  interrupting?: boolean;
  terminalStatus?: string;
  startPending?: Promise<void>;
  retiredTurns: Set<string>;
  startRequestId?: number;
  earlyDone?: boolean;
  earlyErrors?: AdapterEvent[];
  rejectedStart?: ProviderTurnRejection;
  confirmedRequestId?: number;
  initialized?: unknown;
  effective?: unknown;
  view?: SupervisorView;
  fresh?: boolean;
  ready?: boolean;
}

async function codexRequest(
  child: WorkerChild,
  ctx: CodexRpcContext,
  method: string,
  params: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<unknown> {
  const frame = encodeCodexRequest(
    ctx,
    method,
    params,
    method === "initialize" ||
      method === "thread/start" ||
      method === "turn/interrupt"
      ? method
      : "other",
  );
  return waitCodexFrame(child, ctx, frame, method, signal);
}

function waitCodexFrame(
  child: WorkerChild,
  ctx: CodexRpcContext,
  frame: { id: number; line: string },
  method: string,
  signal?: AbortSignal,
): Promise<unknown> {
  signal?.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = (): void => {
      cleanup();
      reject(new Error(`Codex ${method} admission cancelled or timed out`));
    };
    const cleanup = (): void => {
      signal?.removeEventListener("abort", abort);
      clearTimeout(timer);
      child.off("exit", fail);
      ctx.waiters.delete(frame.id);
      ctx.pending.delete(frame.id);
    };
    const fail = (): void => {
      cleanup();
      reject(new Error(`Codex ${method} connection closed`));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Codex ${method} timed out after 30s`));
    }, 30_000);
    child.once("exit", fail);
    signal?.addEventListener("abort", abort, { once: true });
    ctx.waiters.set(frame.id, {
      resolve: (value) => {
        cleanup();
        resolve(value);
      },
      reject: (error) => {
        cleanup();
        reject(error);
      },
    });
    child.stdin.write(frame.line);
  });
}

const codexModelPage = z.object({
  data: z.array(
    z.object({
      id: z.string(),
      model: z.string().optional(),
      supportedReasoningEfforts: z
        .array(z.object({ reasoningEffort: z.string() }))
        .optional(),
    }),
  ),
  nextCursor: z.string().min(1).nullable().optional(),
});

async function interruptCodexTurn(
  ctx: CodexRpcContext,
): Promise<InterruptOutcome> {
  const child = ctx.child;
  if (!child) throw new Error("Codex transport is not ready");
  await ctx.startPending;
  if (!ctx.turnId || !ctx.turnEnd || !ctx.finishTurn) return "no-active-turn";
  ctx.terminalStatus = undefined;
  ctx.interrupting = true;
  try {
    const turnEnd = ctx.turnEnd;
    try {
      await codexRequest(child, ctx, "turn/interrupt", {
        threadId: ctx.threadId,
        turnId: ctx.turnId,
      });
    } catch (error) {
      if (ctx.terminalStatus !== "completed") throw error;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        turnEnd,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error("Codex interrupt did not reach a terminal turn"),
              ),
            30_000,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (ctx.terminalStatus === "interrupted") return "interrupted";
    if (ctx.terminalStatus === "completed") return "no-active-turn";
    throw new Error(
      `Codex interrupt ended with status ${ctx.terminalStatus ?? "unknown"}`,
    );
  } finally {
    ctx.interrupting = false;
  }
}

const codexAdapter: WorkerAdapter<CodexRpcContext> = {
  provider: "codex",
  transport: "codex-app-server",
  buildArgs(view) {
    return buildCodexArgs({
      model: view.model,
      reasoningEffort: view.reasoningEffort,
    });
  },
  createCtx() {
    return {
      ...createCodexCtx(),
      waiters: new Map(),
      retiredTurns: new Set(),
      startResponses: new Map(),
    };
  },
  async handshake({ child, ctx, view }) {
    ctx.ready = false;
    ctx.child = child;
    ctx.initialized = await codexRequest(child, ctx, "initialize", {
      clientInfo: { name: "trellis-teamwork", version: "1" },
      capabilities: {},
    });
    child.stdin.write(
      `${JSON.stringify({ jsonrpc: "2.0", method: "initialized", params: {} })}\n`,
    );
    if (view.model) {
      let cursor: string | undefined;
      let matched = false;
      const seen = new Set<string>();
      do {
        const page = codexModelPage.parse(
          await codexRequest(child, ctx, "model/list", {
            limit: 100,
            includeHidden: false,
            ...(cursor ? { cursor } : {}),
          }),
        );
        const model = page.data.find(
          (item) => item.id === view.model || item.model === view.model,
        );
        if (model) {
          if (
            view.reasoningEffort &&
            !model.supportedReasoningEfforts?.some(
              (effort) => effort.reasoningEffort === view.reasoningEffort,
            )
          )
            throw new Error(
              `Codex model '${view.model}' does not advertise effort '${view.reasoningEffort}'`,
            );
          matched = true;
          break;
        }
        cursor = page.nextCursor ?? undefined;
        if (cursor && seen.has(cursor))
          throw new Error("Codex model/list repeated a cursor");
        if (cursor) seen.add(cursor);
      } while (cursor);
      if (!matched)
        throw new Error(`Codex model '${view.model}' is unavailable`);
    }
    const params = buildCodexThreadStartParams(
      view.cwd,
      view.systemPrompt,
      view.sandbox,
      view.model,
      view.reasoningEffort,
    );
    if (view.resume) {
      params.threadId = view.resume;
      params.excludeTurns = true;
    }
    ctx.view = view;
    ctx.effective = await codexRequest(
      child,
      ctx,
      view.resume ? "thread/resume" : "thread/start",
      params,
    );
    const response = z
      .object({ thread: z.object({ id: z.string().min(1) }) })
      .parse(ctx.effective);
    assertCodexSelection(ctx.effective, view);
    ctx.threadId = response.thread.id;
    if (view.resume && ctx.threadId !== view.resume)
      throw new Error("Codex returned a different thread for thread/resume");
    ctx.fresh = !view.resume;
    ctx.ready = true;
  },
  isReady(ctx) {
    return ctx.ready === true;
  },
  sessionIdentity(ctx) {
    return ctx.threadId;
  },
  async inspectSession(ctx, previousTurnId, interrupted, signal) {
    const { child, view, threadId } = ctx;
    if (!child || !view || !threadId)
      throw new Error(
        "Codex session inspection requires its original handshake",
      );
    if (previousTurnId) ctx.retiredTurns.add(previousTurnId);
    return inspectCodexSession({
      request: (method, params, deadline) =>
        codexRequest(child, ctx, method, params, deadline),
      signal,
      initialized: ctx.initialized,
      effective: ctx.effective,
      threadId,
      ...view,
      fresh: ctx.fresh,
      previousTurnId,
      interrupted,
    });
  },
  turnIdentity(ctx) {
    return !ctx.protocolConflict &&
      ctx.threadId &&
      ctx.turnId &&
      ctx.confirmedRequestId !== undefined
      ? {
          threadId: ctx.threadId,
          turnId: ctx.turnId,
          requestId: ctx.confirmedRequestId,
          ...(ctx.terminalStatus === undefined
            ? {}
            : { status: ctx.terminalStatus }),
        }
      : undefined;
  },
  turnRejection(ctx) {
    return (
      ctx.rejectedStart && {
        ...ctx.rejectedStart,
        ...(ctx.turnId ? { conflictingTurnId: ctx.turnId } : {}),
      }
    );
  },
  parseLine(line, ctx) {
    const suppress = ctx.interrupting;
    let frame:
      | {
          id?: number;
          result?: { turn?: { id?: string } };
          error?: { code?: number };
          method?: string;
          params?: {
            threadId?: string;
            turnId?: string;
            turn?: { id?: string; status?: string };
          };
        }
      | undefined;
    try {
      frame = JSON.parse(line) ?? undefined;
    } catch {
      /* The parser reports malformed input below. */
    }
    if (
      typeof frame?.id === "number" &&
      (frame.id === ctx.startRequestId || ctx.startResponses.has(frame.id))
    ) {
      const identity = {
        ...(typeof frame.result?.turn?.id === "string"
          ? { turnId: frame.result.turn.id }
          : {}),
        rejected: frame.error !== undefined,
        ...(typeof frame.error?.code === "number"
          ? { code: frame.error.code }
          : {}),
      };
      const original = ctx.startResponses.get(frame.id);
      if (original) {
        if (isDeepStrictEqual(original, identity) || ctx.protocolConflict)
          return { events: [] };
        ctx.protocolConflict = true;
        ctx.ready = false;
        return {
          events: [
            {
              kind: "error",
              payload: {
                message:
                  "Codex connection returned conflicting turn/start responses for one original request",
                requestId: frame.id,
                ...(original.turnId ? { nativeTurnId: original.turnId } : {}),
                requiresReconciliation: true,
              },
            },
          ],
        };
      }
      ctx.startResponses.set(frame.id, identity);
    }
    const method = frame?.method;
    const ending = frame?.params?.turn?.id ?? frame?.params?.turnId;
    const turnNotification =
      method !== undefined &&
      (method.startsWith("turn/") || method.startsWith("item/"));
    if (turnNotification && !ctx.finishTurn) return { events: [] };
    if (
      method !== undefined &&
      [
        "turn/started",
        "turn/completed",
        "turn/aborted",
        "item/started",
        "item/completed",
        "item/agentMessage/delta",
      ].includes(method) &&
      (typeof frame?.params?.threadId !== "string" ||
        !frame.params.threadId ||
        typeof ending !== "string" ||
        !ending ||
        (frame.params.turnId !== undefined &&
          frame.params.turn?.id !== undefined &&
          frame.params.turnId !== frame.params.turn.id))
    )
      return {
        events: [
          {
            kind: "error",
            payload: {
              message:
                "Codex turn notification has no unambiguous native identity",
            },
          },
        ],
      };
    if (turnNotification && ending && ctx.retiredTurns.has(ending))
      return { events: [] };
    if (
      method &&
      ((frame?.params?.threadId && frame.params.threadId !== ctx.threadId) ||
        (ctx.turnId && ending && ending !== ctx.turnId))
    )
      return { events: [] };
    if (turnNotification && ending && !ctx.turnId) ctx.turnId = ending;
    if (method === "turn/completed" || method === "turn/aborted") {
      ctx.terminalStatus =
        method === "turn/aborted" ? "interrupted" : frame?.params?.turn?.status;
    }
    const result = parseCodexLine(line, ctx);
    for (const response of result.side?.resolved ?? []) {
      const waiter = ctx.waiters.get(response.id);
      if (response.id === ctx.startRequestId) {
        if (response.error && ctx.threadId) {
          const error = response.error as { code?: unknown };
          ctx.rejectedStart = {
            threadId: ctx.threadId,
            requestId: response.id,
            ...(typeof error.code === "number" &&
            Number.isSafeInteger(error.code)
              ? { code: error.code }
              : {}),
          };
        }
        const turn = z
          .object({ turn: z.object({ id: z.string().min(1) }) })
          .safeParse(response.result);
        if (
          !response.error &&
          (!turn.success ||
            ctx.retiredTurns.has(turn.data.turn.id) ||
            (ctx.turnId !== undefined && ctx.turnId !== turn.data.turn.id))
        ) {
          const payload = {
            message:
              "Codex turn/start response does not match its native turn identity",
          };
          response.error = payload;
          result.events.push({ kind: "error", payload });
        }
        if (!response.error && turn.success) {
          ctx.turnId = turn.data.turn.id;
          ctx.confirmedRequestId = response.id;
          if (ctx.earlyDone) result.events.push({ kind: "done", payload: {} });
          result.events.push(...(ctx.earlyErrors ?? []));
        }
        ctx.earlyDone = false;
        ctx.earlyErrors = undefined;
        ctx.startRequestId = undefined;
      }
      if (response.error)
        waiter?.reject(new Error(JSON.stringify(response.error)));
      else waiter?.resolve(response.result);
    }
    if (ctx.startRequestId !== undefined) {
      if (result.events.some((event) => event.kind === "done"))
        ctx.earlyDone = true;
      result.events = result.events.filter((event) => event.kind !== "done");
      if (
        (method === "turn/completed" || method === "turn/aborted") &&
        ctx.terminalStatus !== "completed"
      ) {
        const errors = result.events.filter((event) => event.kind === "error");
        if (errors.length)
          ctx.earlyErrors = [...(ctx.earlyErrors ?? []), ...errors];
        result.events = result.events.filter((event) => event.kind !== "error");
      }
    }
    if (
      ctx.startRequestId === undefined &&
      ctx.terminalStatus !== undefined &&
      (ctx.terminalStatus !== "completed" ||
        result.events.some((event) => event.kind === "done"))
    ) {
      ctx.finishTurn?.();
      ctx.finishTurn = undefined;
      if (ctx.turnId) ctx.retiredTurns.add(ctx.turnId);
    }
    return suppress && ctx.terminalStatus === "interrupted"
      ? {
          ...result,
          events: result.events.filter((event) => event.kind !== "error"),
        }
      : result;
  },
  interrupt: interruptCodexTurn,
  async deliverMessage(text, ctx, interrupt, hooks) {
    const child = ctx.child;
    if (!child) throw new Error("Codex transport is not ready");
    const threadId = ctx.threadId;
    if (!ctx.ready || !threadId) throw new Error("Codex thread is not ready");
    if (interrupt) {
      await interruptCodexTurn(ctx);
    } else if (ctx.finishTurn)
      throw new Error("Codex prompt turn is already active");
    ctx.terminalStatus = undefined;
    ctx.turnId = undefined;
    ctx.confirmedRequestId = undefined;
    ctx.rejectedStart = undefined;
    ctx.turnEnd = new Promise((resolve) => {
      ctx.finishTurn = resolve;
    });
    const request = encodeCodexUserMessage(ctx, text);
    ctx.startRequestId = request.id;
    ctx.earlyDone = false;
    ctx.earlyErrors = undefined;
    ctx.startPending = (async () => {
      await hooks?.beforeSend({
        threadId,
        requestId: request.id,
        wire: request.line,
      });
      // A reserved request ID is not a wire write. Consume freshness only here.
      ctx.fresh = false;
      await waitCodexFrame(child, ctx, request, "turn/start");
    })();
    await ctx.startPending;
  },
  encodeUserMessage(text, ctx) {
    return encodeCodexUserMessage(ctx, text).line;
  },
  encodeInterruptMessage(text, ctx) {
    return encodeCodexInterruptMessage(ctx, text).line;
  },
};

/**
 * Single source of truth for known providers. Adding a new adapter:
 *   1. write `adapters/<name>.ts`
 *   2. add `<name>: <name>Adapter` here
 * No other file in the runtime needs to change.
 */
const REGISTRY = {
  claude: claudeAdapter,
  codex: codexAdapter,
  copilot: createAcpAdapter("copilot"),
  dsh: createAcpAdapter("dsh"),
} as const;

export type Provider = keyof typeof REGISTRY;

/** Runtime list of registered providers — used by CLI validation. */
export function listProviders(): Provider[] {
  return Object.keys(REGISTRY) as Provider[];
}

export function isProvider(value: string): value is Provider {
  return Object.hasOwn(REGISTRY, value);
}

export function getAdapter(provider: Provider): WorkerAdapter<AdapterCtx> {
  const a = REGISTRY[provider];
  if (!a) {
    throw new Error(
      `Unknown provider '${provider}' (registered: ${listProviders().join(", ")})`,
    );
  }
  return a as WorkerAdapter<AdapterCtx>;
}
