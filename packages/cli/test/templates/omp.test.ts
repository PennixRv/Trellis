import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

import { createRequire } from "node:module";
import vm from "node:vm";
import ts from "typescript";
import { getExtensionTemplate } from "../../src/templates/omp/index.js";
import { collectOmpTemplates } from "../../src/configurators/omp.js";

type OmpEventHandler = (event: unknown, ctx?: unknown) => unknown;
type OmpExtension = (pi: {
  on: (event: string, handler: OmpEventHandler) => void;
  sendMessage?: (message: unknown) => Promise<void>;
}) => void;

function loadOmpExtension(): OmpExtension {
  const compiled = ts.transpileModule(getExtensionTemplate(), {
    compilerOptions: {
      esModuleInterop: true,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const require = createRequire(import.meta.url);
  const moduleObject: { exports: { default?: OmpExtension } } = { exports: {} };
  const sandboxProcess = Object.create(process) as NodeJS.Process;
  const sandboxEnv = { ...process.env };
  delete sandboxEnv.TRELLIS_CONTEXT_ID;
  delete sandboxEnv.TRELLIS_NATIVE_IDENTITY;
  Object.defineProperty(sandboxProcess, "env", { value: sandboxEnv });
  const sandbox = vm.createContext({
    Buffer,
    console,
    exports: moduleObject.exports,
    module: moduleObject,
    process: sandboxProcess,
    require,
  });
  vm.runInContext(compiled, sandbox);
  const extension = moduleObject.exports.default;
  if (!extension) throw new Error("OMP extension template has no default export");
  return extension;
}

function captureOmpHandlers(): Map<string, OmpEventHandler> {
  const handlers = new Map<string, OmpEventHandler>();
  loadOmpExtension()({
    on: (event, handler) => handlers.set(event, handler),
  });
  return handlers;
}

function requiredHandler(handlers: Map<string, OmpEventHandler>, name: string): OmpEventHandler {
  const handler = handlers.get(name);
  if (!handler) throw new Error(`OMP extension did not register ${name}`);
  return handler;
}

function nativeSession(value: string) {
  const identity = { platform: "omp", kind: "session", value };
  const key =
    "ctx2_" +
    createHash("sha256")
      .update(JSON.stringify(["omp", "session", value]))
      .digest("hex");
  return { identity, key };
}

function makeOmpProject(): { root: string; taskDir: string; sessionId: string } {
  const root = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "trellis-omp-") );
  const taskDir = path.join(root, ".trellis", "tasks", "08-13-context-limits");
  const sessionId = "context_limits";
  fs.mkdirSync(path.join(root, ".trellis", ".runtime", "sessions"), { recursive: true });
  fs.mkdirSync(taskDir, { recursive: true });
  fs.writeFileSync(path.join(taskDir, "task.json"), JSON.stringify({ status: "in_progress", title: "Context limits" }));
  fs.writeFileSync(
    path.join(
      root,
      ".trellis",
      ".runtime",
      "sessions",
      `${nativeSession(sessionId).key}.json`,
    ),
    JSON.stringify({
      current_task: ".trellis/tasks/08-13-context-limits",
      native_identity: nativeSession(sessionId).identity,
    }),
  );
  return { root, taskDir, sessionId };
}

async function runSessionStart(root: string, sessionId: string): Promise<string> {
  const messages: { customType?: string; content?: string }[] = [];
  const handlers = new Map<string, OmpEventHandler>();
  loadOmpExtension()({
    on: (event, handler) => handlers.set(event, handler),
    sendMessage: async (message: { customType?: string; content?: string }) => {
      messages.push(message);
    },
  } as never);
  const handler = handlers.get("session_start");
  if (!handler) throw new Error("OMP extension did not register session_start");
  await handler({}, {
    cwd: root,
    sessionManager: { getSessionId: () => sessionId },
    ui: { notify: () => undefined },
  });
  return messages.find((message) => message.customType === "trellis-task-context")?.content ?? "";
}

describe("omp templates", () => {

  it.each([".developer", "config.yaml", "workflow.md"])(
    "rejects invalid UTF-8 in workflow source %s",
    async (name) => {
      const { root, sessionId } = makeOmpProject();
      try {
        fs.writeFileSync(
          path.join(root, ".trellis", name),
          Buffer.from([0xff]),
        );
        const handlers = captureOmpHandlers();
        const ctx = {
          cwd: root,
          sessionManager: { getSessionId: () => sessionId },
        };
        const result = (await requiredHandler(handlers, "before_agent_start")(
          {},
          ctx,
        )) as { message: { content: string } };
        expect(result.message.content).toContain("Invalid UTF-8");
        expect(result.message.content).toContain(name);
        expect(result.message.content).not.toContain("Guidance source:");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([
    "|\n  native",
    "*default",
    "[native]",
    "{id: native}",
    "\n  id: native",
    "native\ndefault_workflow: tdd",
  ])(
    "diagnoses a malformed team workflow default instead of substituting global: %s",
    async (value) => {
      const { root, sessionId } = makeOmpProject();
      try {
        fs.writeFileSync(
          path.join(root, ".trellis/config.yaml"),
          `default_workflow: ${value}\n`,
        );
        fs.writeFileSync(
          path.join(root, ".trellis/workflow.md"),
          "[workflow-state:in_progress]\nGLOBAL FALLBACK\n[/workflow-state:in_progress]\n",
        );
        const handlers = captureOmpHandlers();
        const ctx = {
          cwd: root,
          sessionManager: { getSessionId: () => sessionId },
        };
        const result = (await requiredHandler(handlers, "before_agent_start")(
          {},
          ctx,
        )) as { message: { content: string } };
        expect(result.message.content).toContain("Workflow source unavailable");
        expect(result.message.content).toContain("default_workflow");
        expect(result.message.content).not.toContain("GLOBAL FALLBACK");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each(["{", "[]", "null", '{"workflow":false}', "missing"])(
    "does not load fallback guidance for damaged task metadata: %s",
    async (body) => {
      const { root, taskDir, sessionId } = makeOmpProject();
      try {
        const file = path.join(taskDir, "task.json");
        if (body === "missing") fs.unlinkSync(file);
        else fs.writeFileSync(file, body);
        fs.writeFileSync(
          path.join(root, ".trellis/workflow.md"),
          "[workflow-state:no_task]\nGLOBAL FALLBACK\n[/workflow-state:no_task]\n",
        );
        const handlers = captureOmpHandlers();
        const ctx = {
          cwd: root,
          sessionManager: { getSessionId: () => sessionId },
        };
        const result = (await requiredHandler(handlers, "before_agent_start")(
          {},
          ctx,
        )) as { message: { content: string } };
        expect(result.message.content).toContain("Workflow source unavailable");
        expect(result.message.content).toContain("task.json");
        expect(result.message.content).not.toContain("GLOBAL FALLBACK");
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it.each([1, 250, 4096])("reports actionable task-context degradation without exceeding a %i-byte content budget", async (cap) => {
    const { root, taskDir, sessionId } = makeOmpProject();
    try {
      fs.writeFileSync(path.join(taskDir, "prd.md"), "# Authoritative task\nRequired behavior.\n");
      fs.writeFileSync(path.join(root, ".trellis/config.yaml"), `context_injection:\n  max_total_bytes: ${cap}\n`);
      fs.writeFileSync(path.join(root, ".trellis/workflow.md"), "[workflow-state:in_progress]\nCurrent guidance\n[/workflow-state:in_progress]\n");
      const messages: { customType?: string; content?: string }[] = [];
      const warnings: string[] = [];
      const handlers = new Map<string, OmpEventHandler>();
      loadOmpExtension()({
        on: (event, handler) => handlers.set(event, handler),
        sendMessage: async (message) => { messages.push(message as { customType?: string; content?: string }); },
      });
      const ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId }, ui: { notify: (text: string, level: string) => { if (level === "warning") warnings.push(text); } } };
      await requiredHandler(handlers, "session_start")({}, ctx);
      const taskContext = messages.find((message) => message.customType === "trellis-task-context")?.content ?? "";
      expect(Buffer.byteLength(taskContext)).toBeLessThanOrEqual(cap);
      const before = await requiredHandler(handlers, "before_agent_start")({}, ctx) as { message: { content: string } };
      if (cap < 4096) {
        expect(taskContext).toBe("");
        expect(warnings.join("\n")).toContain(`max_total_bytes=${cap}`);
        expect(before.message.content).toContain("Task context was not projected");
        expect(before.message.content).toContain(".trellis/tasks/08-13-context-limits/task.json");
        expect(before.message.content).toContain("required_read");
      } else {
        expect(taskContext).toContain("Required behavior");
        expect(warnings).toEqual([]);
        expect(before.message.content).not.toContain("Task context was not projected");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("uses the selected live guidance, reports its changed revision, and diagnoses missing/rejected sources", async () => {
    const { root, taskDir, sessionId } = makeOmpProject();
    try {
      fs.writeFileSync(path.join(taskDir, "task.json"), JSON.stringify({ status: "in_progress", workflow: "live" }));
      const originalTask = fs.readFileSync(path.join(taskDir, "task.json"));
      fs.mkdirSync(path.join(root, ".trellis/workflows"), { recursive: true });
      const source = path.join(root, ".trellis/workflows/live.md");
      fs.writeFileSync(path.join(root, ".trellis/workflow.md"), "[workflow-state:in_progress]\nGLOBAL FALLBACK\n[/workflow-state:in_progress]\n");
      fs.writeFileSync(source, "[workflow-state:in_progress]\nLIVE FIRST\n[/workflow-state:in_progress]\n");
      const handlers = captureOmpHandlers();
      const ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId } };
      const turn = async () => {
        await requiredHandler(handlers, "input")({ text: "continue" }, ctx);
        return (await requiredHandler(handlers, "before_agent_start")({}, ctx) as { message: { content: string } }).message.content;
      };
      const first = await turn();
      expect(first).toContain(source);
      expect(first).toContain("LIVE FIRST");
      fs.writeFileSync(source, "[workflow-state:in_progress]\nLIVE UPDATED\n[/workflow-state:in_progress]\n");
      const second = await turn();
      expect(second).toContain("LIVE UPDATED");
      expect(second.match(/Guidance revision \(sha256\): (\w+)/)?.[1]).not.toBe(first.match(/Guidance revision \(sha256\): (\w+)/)?.[1]);
      expect(second).toContain("accepted task contracts and authorization remain authoritative");
      for (const rejected of [false, true]) {
        if (rejected) fs.writeFileSync(source, "<!-- planning-inline -->");
        else fs.unlinkSync(source);
        const text = await turn();
        expect(text).toContain("Workflow source unavailable");
        expect(text).toContain(source);
        expect(text).not.toContain("GLOBAL FALLBACK");
      }
      expect(fs.readFileSync(path.join(taskDir, "task.json"))).toEqual(originalTask);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("refreshes the actionable diagnostic when a live task budget shrinks and recovers", async () => {
    const { root, taskDir, sessionId } = makeOmpProject();
    try {
      const config = path.join(root, ".trellis/config.yaml");
      fs.writeFileSync(config, "context_injection:\n  max_total_bytes: 4096\n");
      fs.writeFileSync(path.join(taskDir, "prd.md"), "Required task behavior.\n");
      fs.writeFileSync(path.join(root, ".trellis/workflow.md"), "[workflow-state:in_progress]\nLive guidance\n[/workflow-state:in_progress]\n");
      const handlers = captureOmpHandlers();
      const ctx = { cwd: root, sessionManager: { getSessionId: () => sessionId } };
      await requiredHandler(handlers, "input")({ text: "continue" }, ctx);
      const first = await requiredHandler(handlers, "before_agent_start")({}, ctx) as { message: { content: string } };
      const oldWorkflow = { role: "custom", customType: "trellis-workflow-state", content: first.message.content };
      const originalMessages = [oldWorkflow];
      fs.writeFileSync(config, "context_injection:\n  max_total_bytes: 1\n");
      const degraded = await requiredHandler(handlers, "context")({ messages: originalMessages }, ctx) as { messages: typeof originalMessages };
      expect(degraded.messages.find((message) => message.customType === "trellis-workflow-state")?.content).toContain("max_total_bytes=1");
      expect(degraded.messages.some((message) => message.customType === "trellis-task-context")).toBe(false);
      expect(oldWorkflow.content).not.toContain("Task context was not projected");
      fs.writeFileSync(config, "context_injection:\n  max_total_bytes: 4096\n");
      const restored = await requiredHandler(handlers, "context")({ messages: degraded.messages }, ctx) as { messages: typeof originalMessages };
      expect(restored.messages.find((message) => message.customType === "trellis-task-context")?.content).toContain("Required task behavior");
      expect(restored.messages.find((message) => message.customType === "trellis-workflow-state")?.content).not.toContain("Task context was not projected");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("getExtensionTemplate returns a non-empty string", () => {
    const extension = getExtensionTemplate();
    expect(extension.length).toBeGreaterThan(0);
  });

  it("extension template contains key markers for OMP integration", () => {
    const extension = getExtensionTemplate();
    expect(extension).toContain("before_agent_start");
    expect(extension).toContain("input");
    expect(extension).toContain("session_start");
    expect(extension).toContain("ExtensionAPI");
  });

  it("extension template avoids known runtime and context-safety regressions", () => {
    const extension = getExtensionTemplate();

    expect(extension).not.toContain("pi.setLabel(");
    expect(extension).not.toContain("process.env.TRELLIS_CONTEXT_ID =");
    expect(extension).toContain(
      'nativeIdentity("omp", sessionId ? "session" : "transcript"',
    );
    expect(extension).toContain("realpathSync");
    expect(extension).toContain("resolveProjectFile(projectRoot, file, trustedRoots)");
    expect(extension).toContain("readFilePrefix(targetPath");
    expect(extension).toContain("TRELLIS_NATIVE_IDENTITY");
    expect(extension).not.toContain("currentContextKey");
  });

  it("injects the derived context key into the original Bash params", () => {
    const handler = captureOmpHandlers().get("tool_call");
    if (!handler) throw new Error("OMP extension did not register tool_call");
    const params: { command: string; env?: Record<string, string> } = {
      command: "python3 ./.trellis/scripts/task.py current",
      env: { EXISTING: "kept" },
    };

    handler(
      { type: "tool_call", toolName: "bash", toolCallId: "call-1", input: params },
      { sessionManager: { getSessionId: () => "session/a" } },
    );

    expect(params.env?.TRELLIS_CONTEXT_ID).toBe(nativeSession("session/a").key);
    expect(params.env?.TRELLIS_NATIVE_IDENTITY).toBe(
      JSON.stringify(nativeSession("session/a").identity),
    );
    expect(params.env?.EXISTING).toBe("kept");
  });

  it("preserves an explicit Bash env override and leaves inline assignments untouched", () => {
    const handler = captureOmpHandlers().get("tool_call");
    if (!handler) throw new Error("OMP extension did not register tool_call");
    const command =
      "TRELLIS_CONTEXT_ID=inline python3 ./.trellis/scripts/task.py current";
    const params: { command: string; env?: Record<string, string> } = {
      command,
      env: { TRELLIS_CONTEXT_ID: "explicit" },
    };

    handler(
      {
        type: "tool_call",
        toolName: "bash",
        toolCallId: "call-2",
        input: params,
      },
      { sessionManager: { getSessionId: () => "session/b" } },
    );

    expect(params.command).toBe(command);
    expect(params.env?.TRELLIS_CONTEXT_ID).toBe("explicit");
    expect(params.env?.TRELLIS_NATIVE_IDENTITY).toBe("");
  });

  it.each([" 原生/会话' ", "x".repeat(300)])(
    "forwards the raw identity to a real Python child: %s",
    (value) => {
      const handler = requiredHandler(captureOmpHandlers(), "tool_call");
      const params: { env?: Record<string, string> } = {};
      const manager = {
        value,
        getSessionId() {
          return this.value;
        },
      };
      handler({ toolName: "bash", input: params }, { sessionManager: manager });
      const result = spawnSync(
        "python3",
        [
          "-c",
          "import json;from common.active_task import resolve_session_context;print(json.dumps(resolve_session_context(),ensure_ascii=False))",
        ],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            ...params.env,
            PYTHONPATH: path.resolve("src/templates/trellis/scripts"),
          },
        },
      );
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual([
        nativeSession(value).key,
        nativeSession(value).identity,
      ]);
    },
  );

  it("refuses invalid native identity rather than running an unscoped Bash tool", () => {
    const handler = requiredHandler(captureOmpHandlers(), "tool_call");
    expect(() =>
      handler(
        { toolName: "bash", input: {} },
        {
          sessionManager: { getSessionId: () => "\ud800" },
        },
      ),
    ).toThrow("UTF-8");
  });

  it.each([
    "known-miss",
    "unproven-legacy",
    "proven-legacy",
    "conflicting-original",
  ])("keeps exact session ownership for %s", async (scenario) => {
    const { root, taskDir, sessionId } = makeOmpProject();
    try {
      fs.writeFileSync(path.join(taskDir, "prd.md"), "OWN TASK BODY");
      const session = nativeSession(sessionId);
      const canonical = path.join(
        root,
        ".trellis",
        ".runtime",
        "sessions",
        `${session.key}.json`,
      );
      const legacy = path.join(
        path.dirname(canonical),
        "omp_context_limits.json",
      );
      const pointer = { current_task: ".trellis/tasks/08-13-context-limits" };
      if (scenario === "conflicting-original") {
        fs.writeFileSync(
          canonical,
          JSON.stringify({
            ...pointer,
            native_identity: nativeSession("other").identity,
          }),
        );
      } else {
        fs.unlinkSync(canonical);
        fs.writeFileSync(
          scenario === "known-miss"
            ? path.join(path.dirname(canonical), "unrelated.json")
            : legacy,
          JSON.stringify({
            ...pointer,
            ...(scenario === "proven-legacy"
              ? { platform: "omp", session_id: sessionId }
              : {}),
          }),
        );
      }
      const original = fs.readFileSync(
        scenario === "conflicting-original"
          ? canonical
          : scenario === "known-miss"
            ? path.join(path.dirname(canonical), "unrelated.json")
            : legacy,
        "utf8",
      );
      const body = await runSessionStart(root, sessionId);
      expect(body.includes("OWN TASK BODY")).toBe(scenario === "proven-legacy");
      if (scenario === "unproven-legacy" || scenario === "proven-legacy") {
        expect(fs.readFileSync(legacy, "utf8")).toBe(original);
        expect(fs.existsSync(canonical)).toBe(false);
      }
      const result = (await requiredHandler(
        captureOmpHandlers(),
        "before_agent_start",
      )(
        {},
        {
          cwd: root,
          sessionManager: { getSessionId: () => sessionId },
        },
      )) as { message: { content: string } };
      if (scenario === "unproven-legacy") {
        expect(result.message.content).toContain(legacy);
        expect(result.message.content).toContain("--rebind-session");
      }
      if (scenario === "conflicting-original")
        expect(result.message.content).toContain("identity");
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not mutate non-Bash tool params", () => {
    const handler = captureOmpHandlers().get("tool_call");
    if (!handler) throw new Error("OMP extension did not register tool_call");
    const params: Record<string, unknown> = { path: "README.md" };

    handler(
      { type: "tool_call", toolName: "read", toolCallId: "call-3", input: params },
      { sessionManager: { getSessionId: () => "session/c" } },
    );

    expect(params).toEqual({ path: "README.md" });
  });

  it("does not pair an inline context override with the SDK's unrelated identity", () => {
    const handler = requiredHandler(captureOmpHandlers(), "tool_call");
    const command =
      "TRELLIS_CONTEXT_ID=manual python3 .trellis/scripts/task.py current";
    const params: { command: string; env?: Record<string, string> } = {
      command,
    };
    handler(
      { toolName: "bash", input: params },
      {
        sessionManager: {
          getSessionId() {
            throw new Error("must not read SDK for explicit override");
          },
        },
      },
    );
    expect(params.command).toBe(command);
    expect(params.env).toEqual({ TRELLIS_NATIVE_IDENTITY: "" });
  });

  it("proves OMP's original untrimmed hash address for a non-ASCII legacy ID", async () => {
    const { root, taskDir } = makeOmpProject();
    try {
      const value = " 中文 ";
      const filename = `omp_${createHash("sha256").update(value).digest("hex").slice(0, 24)}.json`;
      const file = path.join(root, ".trellis/.runtime/sessions", filename);
      const original = JSON.stringify({
        platform: "omp",
        session_id: value,
        current_task: ".trellis/tasks/08-13-context-limits",
      });
      fs.writeFileSync(file, original);
      fs.writeFileSync(
        path.join(taskDir, "prd.md"),
        "ORIGINAL OMP LEGACY TASK",
      );
      expect(await runSessionStart(root, value)).toContain(
        "ORIGINAL OMP LEGACY TASK",
      );
      expect(fs.readFileSync(file, "utf8")).toBe(original);
      expect(
        fs.existsSync(
          path.join(path.dirname(file), `${nativeSession(value).key}.json`),
        ),
      ).toBe(false);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
  it("extension template contains session context injection markers", () => {
    const extension = getExtensionTemplate();
    // R1: Session start rich injection via get_context.py
    expect(extension).toContain("buildSessionContext");
    expect(extension).toContain("trellis-session-context");
    expect(extension).toContain("get_context.py");
    expect(extension).toContain("session-context");
  });

  it("deduplicates files referenced by both main-session manifests", async () => {
    const projectRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-omp-dedupe-"),
    );
    const taskDir = path.join(projectRoot, ".trellis", "tasks", "demo-task");
    const sessionDir = path.join(
      projectRoot,
      ".trellis",
      ".runtime",
      "sessions",
    );
    const sharedFile = path.join(projectRoot, "docs", "shared.md");
    const checkOnlyFile = path.join(projectRoot, "docs", "check-only.md");
    const session = nativeSession("session/dedupe");
    const taskRef = ".trellis/tasks/demo-task";
    const messages: { customType?: string; content?: string }[] = [];

    try {
      fs.mkdirSync(path.join(taskDir, "research"), { recursive: true });
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.mkdirSync(path.dirname(sharedFile), { recursive: true });
      fs.writeFileSync(
        path.join(taskDir, "task.json"),
        JSON.stringify({
          title: "OMP context dedupe",
          status: "in_progress",
        }),
      );
      fs.writeFileSync(sharedFile, "shared context body");
      fs.writeFileSync(checkOnlyFile, "check-only context body");
      fs.writeFileSync(
        path.join(taskDir, "implement.jsonl"),
        `${JSON.stringify({ file: "docs/shared.md" })}\n`,
      );
      fs.writeFileSync(
        path.join(taskDir, "check.jsonl"),
        `${JSON.stringify({ file: "./docs/../docs/shared.md" })}\n${JSON.stringify({ file: "docs/check-only.md" })}\n`,
      );
      fs.writeFileSync(
        path.join(sessionDir, `${session.key}.json`),
        JSON.stringify({
          current_task: taskRef,
          native_identity: session.identity,
        }),
      );

      const handlers = new Map<string, OmpEventHandler>();
      loadOmpExtension()({
        on: (event, handler) => handlers.set(event, handler),
        sendMessage: async (message) =>
          messages.push(message as { customType?: string; content?: string }),
      });
      const sessionStart = handlers.get("session_start");
      if (!sessionStart)
        throw new Error("OMP extension did not register session_start");

      await sessionStart(
        {},
        {
          cwd: projectRoot,
          sessionManager: { getSessionId: () => "session/dedupe" },
          ui: { notify: () => undefined },
        },
      );

      const taskContext = messages.find(
        (message) => message.customType === "trellis-task-context",
      );
      expect(taskContext?.content).toContain("## implement.jsonl");
      expect(taskContext?.content).toContain("## check.jsonl");
      expect(taskContext?.content?.match(/shared context body/g)).toHaveLength(
        1,
      );
      expect(taskContext?.content).toContain("check-only context body");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("refreshes task context when a referenced file changes mid-session", async () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-omp-refresh-"));
    const taskDir = path.join(projectRoot, ".trellis", "tasks", "demo-task");
    const sessionsDir = path.join(projectRoot, ".trellis", ".runtime", "sessions");
    const referencedFile = path.join(projectRoot, "docs", "changing.md");
    const messages: { customType?: string; content?: string }[] = [];

    try {
      fs.mkdirSync(taskDir, { recursive: true });
      fs.mkdirSync(sessionsDir, { recursive: true });
      fs.mkdirSync(path.dirname(referencedFile), { recursive: true });
      fs.writeFileSync(path.join(taskDir, "task.json"), JSON.stringify({ status: "in_progress" }));
      fs.writeFileSync(referencedFile, "old context body");
      fs.writeFileSync(
        path.join(taskDir, "implement.jsonl"),
        `${JSON.stringify({ file: "docs/changing.md" })}\n${JSON.stringify({ file: "docs/created-later.md" })}\n`,
      );
      fs.writeFileSync(
        path.join(sessionsDir, `${nativeSession("session/refresh").key}.json`),
        JSON.stringify({
          current_task: ".trellis/tasks/demo-task",
          native_identity: nativeSession("session/refresh").identity,
        }),
      );

      const handlers = new Map<string, OmpEventHandler>();
      loadOmpExtension()({
        on: (event, handler) => handlers.set(event, handler),
        sendMessage: async (message) => messages.push(message as { customType?: string; content?: string }),
      });
      const sessionStart = handlers.get("session_start");
      const context = handlers.get("context");
      if (!sessionStart || !context) throw new Error("OMP extension did not register required handlers");
      const ctx = {
        cwd: projectRoot,
        sessionManager: { getSessionId: () => "session/refresh" },
        ui: { notify: () => undefined },
      };

      await sessionStart({}, ctx);
      const initial = messages.find((message) => message.customType === "trellis-task-context");
      expect(initial?.content).toContain("old context body");
      expect(initial?.content).not.toContain("created later body");

      fs.writeFileSync(referencedFile, "new context body with changed size");
      fs.writeFileSync(path.join(projectRoot, "docs", "created-later.md"), "created later body");
      const result = await context(
        {
          messages: [
            { role: "custom", customType: "trellis-task-context", content: initial?.content },
            { role: "custom", customType: "trellis-workflow-state", content: "workflow" },
          ],
        },
        ctx,
      ) as { messages?: { customType?: string; content?: string }[] } | undefined;

      const refreshed = result?.messages?.filter(
        (message) => message.customType === "trellis-task-context",
      ) ?? [];
      expect(refreshed).toHaveLength(1);
      expect(refreshed[0]?.content).toContain("new context body with changed size");
      expect(refreshed[0]?.content).toContain("created later body");
      expect(refreshed[0]?.content).not.toContain("old context body");

      const unchanged = await context({ messages: result?.messages }, ctx);
      expect(unchanged).toBeUndefined();
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("re-evaluates later budgeted files when an earlier file shrinks mid-session", async () => {
    const project = makeOmpProject();
    const messages: { customType?: string; content?: string }[] = [];

    try {
      fs.writeFileSync(
        path.join(project.root, ".trellis", "config.yaml"),
        "context_injection:\n  max_file_bytes: 0\n  max_artifact_bytes: 64\n  max_total_bytes: 900\n",
      );
      const earlierFile = path.join(project.root, "earlier.md");
      fs.writeFileSync(earlierFile, "a".repeat(450));
      fs.writeFileSync(path.join(project.root, "later.md"), "later content ".repeat(25));
      fs.writeFileSync(
        path.join(project.taskDir, "implement.jsonl"),
        [
          JSON.stringify({ file: "earlier.md", reason: "earlier budget consumer" }),
          JSON.stringify({ file: "later.md", reason: "later candidate" }),
        ].join("\n") + "\n",
      );

      const handlers = new Map<string, OmpEventHandler>();
      loadOmpExtension()({
        on: (event, handler) => handlers.set(event, handler),
        sendMessage: async (message) =>
          messages.push(message as { customType?: string; content?: string }),
      });
      const sessionStart = handlers.get("session_start");
      const context = handlers.get("context");
      if (!sessionStart || !context)
        throw new Error("OMP extension did not register required handlers");
      const ctx = {
        cwd: project.root,
        sessionManager: { getSessionId: () => project.sessionId },
        ui: { notify: () => undefined },
      };

      await sessionStart({}, ctx);
      const initial = messages.find(
        (message) => message.customType === "trellis-task-context",
      );
      expect(initial?.content).toContain("earlier.md [inline]");
      expect(initial?.content).toContain("later.md [omitted]");

      fs.writeFileSync(earlierFile, "short earlier content");
      const result = (await context(
        {
          messages: [
            {
              role: "custom",
              customType: "trellis-task-context",
              content: initial?.content,
            },
            {
              role: "custom",
              customType: "trellis-workflow-state",
              content: "workflow",
            },
          ],
        },
        ctx,
      )) as
        | { messages?: { customType?: string; content?: string }[] }
        | undefined;

      const refreshed = result?.messages?.filter(
        (message) => message.customType === "trellis-task-context",
      );
      expect(refreshed).toHaveLength(1);
      expect(refreshed?.[0]?.content).toContain("short earlier content");
      expect(refreshed?.[0]?.content).toContain("later.md [inline]");
      expect(refreshed?.[0]?.content).toContain("later content");
      expect(refreshed?.[0]?.content).not.toContain("later.md [omitted]");
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });

  it("bounds referenced files and marks truncated content as recoverable", async () => {
    const project = makeOmpProject();
    try {
      fs.writeFileSync(path.join(project.taskDir, "prd.md"), "requirements");
      fs.writeFileSync(path.join(project.root, "large.md"), "x".repeat(40_000));
      fs.writeFileSync(
        path.join(project.taskDir, "implement.jsonl"),
        JSON.stringify({ file: "large.md", reason: "large reference" }) + "\n",
      );

      const context = await runSessionStart(project.root, project.sessionId);
      expect(context).toContain("large.md [truncated]");
      expect(context).toContain("read large.md for the full content");
      expect(context).toContain("Context is bounded by .trellis/config.yaml");
      expect(Buffer.byteLength(context, "utf-8")).toBeLessThan(140_000);
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });

  it.each(["", "'", '"'])("uses %s config keys and continues after an earlier file exceeds the total budget", async (quote) => {
    const project = makeOmpProject();
    try {
      fs.writeFileSync(
        path.join(project.root, ".trellis", "config.yaml"),
        `${quote}context_injection${quote}:\n  ${quote}max_file_bytes${quote}: 0\n  ${quote}max_total_bytes${quote}: 500\n`,
      );
      fs.writeFileSync(path.join(project.root, "large.md"), "x".repeat(800));
      fs.writeFileSync(path.join(project.root, "small.md"), "small reference");
      fs.writeFileSync(
        path.join(project.taskDir, "implement.jsonl"),
        [
          JSON.stringify({ file: "large.md", reason: "large first" }),
          JSON.stringify({ file: "small.md", reason: "small later" }),
        ].join("\n") + "\n",
      );

      const context = await runSessionStart(project.root, project.sessionId);
      expect(context).toContain("large.md [omitted]");
      expect(context).toContain("required_read: large.md");
      expect(context).toContain("small.md [inline]");
      expect(context).toContain("small reference");
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });

  it("reports an oversized JSONL manifest instead of silently truncating it", async () => {
    const project = makeOmpProject();
    try {
      fs.writeFileSync(
        path.join(project.taskDir, "implement.jsonl"),
        " ".repeat(1024 * 1024 + 1),
      );
      const context = await runSessionStart(project.root, project.sessionId);
      expect(context).toContain(".trellis/tasks/08-13-context-limits/implement.jsonl [omitted]");
      expect(context).toContain("required_read: .trellis/tasks/08-13-context-limits/implement.jsonl");
      expect(context).toContain("manifest exceeds 1048576 byte parse limit");
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });

  it("omits a file when an invalid UTF-8 byte is exactly at the file limit", async () => {
    const project = makeOmpProject();
    try {
      fs.writeFileSync(
        path.join(project.root, ".trellis", "config.yaml"),
        "context_injection:\n  max_file_bytes: 3\n  max_artifact_bytes: 64\n  max_total_bytes: 2000\n",
      );
      fs.writeFileSync(path.join(project.root, "invalid.md"), Buffer.from([0x61, 0x62, 0x63, 0x80, 0x64]));
      fs.writeFileSync(
        path.join(project.taskDir, "implement.jsonl"),
        JSON.stringify({ file: "invalid.md", reason: "invalid boundary" }) + "\n",
      );

      const context = await runSessionStart(project.root, project.sessionId);
      expect(context).toContain("invalid.md [omitted]");
      expect(context).toContain("binary or non-UTF-8 file");
      expect(context).not.toContain("invalid.md [truncated]");
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });

  it("omits invalid UTF-8 second-byte boundary pairs", async () => {
    for (const [name, bytes] of [
      ["invalid-e0.md", [0x61, 0xe0, 0x80, 0x62]],
      ["invalid-ed.md", [0x61, 0xed, 0xa0, 0x80, 0x62]],
    ] as const) {
      const project = makeOmpProject();
      try {
        fs.writeFileSync(
          path.join(project.root, ".trellis", "config.yaml"),
          "context_injection:\n  max_file_bytes: 3\n  max_artifact_bytes: 64\n  max_total_bytes: 2000\n",
        );
        fs.writeFileSync(path.join(project.root, name), Buffer.from(bytes));
        fs.writeFileSync(
          path.join(project.taskDir, "implement.jsonl"),
          JSON.stringify({ file: name, reason: "invalid second-byte boundary" }) + "\n",
        );

        const context = await runSessionStart(project.root, project.sessionId);
        expect(context).toContain(`${name} [omitted]`);
        expect(context).not.toContain(`${name} [truncated]`);
      } finally {
        fs.rmSync(project.root, { recursive: true, force: true });
      }
    }
  });

  it("truncates a valid multibyte character that crosses the file limit", async () => {
    const project = makeOmpProject();
    try {
      fs.writeFileSync(
        path.join(project.root, ".trellis", "config.yaml"),
        "context_injection:\n  max_file_bytes: 3\n  max_artifact_bytes: 64\n  max_total_bytes: 2000\n",
      );
      fs.writeFileSync(path.join(project.root, "unicode.md"), "a€tail");
      fs.writeFileSync(
        path.join(project.taskDir, "implement.jsonl"),
        JSON.stringify({ file: "unicode.md", reason: "unicode boundary" }) + "\n",
      );

      const context = await runSessionStart(project.root, project.sessionId);
      expect(context).toContain("unicode.md [truncated]");
      expect(context).toContain("### unicode.md [truncated]\n\na\n[Trellis: truncated at 3 bytes");
      expect(context).not.toContain("€");
      expect(context).not.toContain("unicode.md [omitted]");
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });

  it("keeps a valid multibyte character when it ends at the file limit", async () => {
    const project = makeOmpProject();
    try {
      fs.writeFileSync(
        path.join(project.root, ".trellis", "config.yaml"),
        "context_injection:\n  max_file_bytes: 4\n  max_artifact_bytes: 64\n  max_total_bytes: 2000\n",
      );
      fs.writeFileSync(path.join(project.root, "unicode-end.md"), "a€tail");
      fs.writeFileSync(
        path.join(project.taskDir, "implement.jsonl"),
        JSON.stringify({ file: "unicode-end.md", reason: "unicode end boundary" }) + "\n",
      );

      const context = await runSessionStart(project.root, project.sessionId);
      expect(context).toContain("unicode-end.md [truncated]");
      expect(context).toContain("a€");
      expect(context).not.toContain("unicode-end.md [omitted]");
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });

  it("never exceeds the total context byte limit with repeated omitted entries", async () => {
    const project = makeOmpProject();
    const maxTotalBytes = 700;
    try {
      fs.writeFileSync(
        path.join(project.root, ".trellis", "config.yaml"),
        `context_injection:\n  max_file_bytes: 0\n  max_artifact_bytes: 64\n  max_total_bytes: ${maxTotalBytes}\n`,
      );
      const rows: string[] = [];
      for (let index = 0; index < 20; index++) {
        const file = `oversized-${index}.md`;
        fs.writeFileSync(path.join(project.root, file), "x".repeat(2000));
        rows.push(JSON.stringify({ file, reason: "budget regression" }));
      }
      fs.writeFileSync(path.join(project.taskDir, "implement.jsonl"), `${rows.join("\n")}\n`);

      const context = await runSessionStart(project.root, project.sessionId);
      expect(Buffer.byteLength(context, "utf-8")).toBeLessThanOrEqual(maxTotalBytes);
      const omittedCount = context.match(/\[omitted\]/g)?.length ?? 0;
      expect(omittedCount).toBeGreaterThan(0);
      expect(omittedCount).toBeLessThan(20);
      expect(context).toContain("context limit reached");
      expect(context).toMatch(/<\/task-context>$/);
    } finally {
      fs.rmSync(project.root, { recursive: true, force: true });
    }
  });
});

describe("omp command frontmatter", () => {
  it("collectOmpTemplates produces commands with YAML frontmatter", () => {
    const templates = collectOmpTemplates();
    const continueCmd = templates.get(".omp/commands/trellis-continue.md");
    const finishCmd = templates.get(".omp/commands/trellis-finish-work.md");

    expect(continueCmd).toBeDefined();
    expect(finishCmd).toBeDefined();

    // Both must start with YAML frontmatter
    expect(continueCmd).toMatch(/^---\ndescription: .+\n---\n\n/);
    expect(finishCmd).toMatch(
      /^---\ndescription: .+\nargument-hint: .+\n---\n\n/,
    );

    // Neither should retain the H1 heading from the source template
    expect(continueCmd).not.toMatch(/^---[\s\S]*?---\n\n# /);
    expect(finishCmd).not.toMatch(/^---[\s\S]*?---\n\n# /);
  });

  it("collectOmpTemplates does not emit a start command", () => {
    const templates = collectOmpTemplates();
    expect(templates.has(".omp/commands/trellis-start.md")).toBe(false);
  });
});
