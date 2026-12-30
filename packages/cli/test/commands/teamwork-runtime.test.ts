import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";

import { afterEach, describe, expect, it, vi } from "vitest";

import type { WorkerChild } from "../../src/commands/teamwork/adapters/index.js";
import { createCliCoordinatorRuntime } from "../../src/commands/teamwork/runtime.js";
import type { TeammateDispatchContext } from "../../src/commands/teamwork/coordinator.js";
import { readCoordinationConfig } from "../../src/commands/teamwork/coordination.js";
import { writeTeammateClaim } from "../../src/commands/teamwork/artifact.js";
import { createTeamworkSession } from "../../src/commands/teamwork/create.js";
import { readTeamworkEvents } from "@pennixrv/trellis-core/teamwork";
import * as adapters from "../../src/commands/teamwork/adapters/index.js";
import * as lineage from "../../src/commands/teamwork/lineage.js";

const { spawnMock, appendEventMock, execFileMock, execFileSyncMock } =
  vi.hoisted(() => ({
    spawnMock: vi.fn(),
    appendEventMock: vi.fn(),
    execFileMock: vi.fn(),
    execFileSyncMock: vi.fn(),
  }));

vi.mock("node:child_process", () => ({
  spawn: spawnMock,
  execFile: execFileMock,
  execFileSync: execFileSyncMock,
}));
vi.mock("../../src/commands/teamwork/store/events.js", () => ({
  appendEvent: appendEventMock,
}));
vi.mock("../../src/commands/teamwork/supervisor.js", () => ({
  resolveProviderPath: () => ({ command: "claude", prefixArgs: [] }),
}));

const temporary: string[] = [];

function publishClaim(
  taskRoot: string,
  context: TeammateDispatchContext,
): void {
  context.claim = writeTeammateClaim({
    taskRoot,
    briefPath: context.assignment.briefPath,
    identity: {
      taskId: context.plan.taskId,
      batchId: context.plan.batchId,
      assignmentId: context.assignment.assignmentId,
      attemptId: context.attemptId,
      teammateId: context.teammateId,
    },
    planHash: context.plan.planHash,
    sourceDigest: context.assignment.sourceDigest,
    briefDigest: context.assignment.briefDigest,
    slot: 0,
  });
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
  vi.unstubAllEnvs();
  for (const root of temporary.splice(0))
    fs.rmSync(root, { recursive: true, force: true });
});

describe("CLI Teamwork coordinator runtime", () => {
  it("rechecks same-pack recovery after native inspection and before the original input write", async () => {
    const taskRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-last-send-"),
    );
    temporary.push(taskRoot);
    vi.stubEnv("TRELLIS_TEAMWORK_ROOT", path.join(taskRoot, "runtime"));
    const executable = path.join(taskRoot, "claude");
    fs.writeFileSync(executable, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${taskRoot}${path.delimiter}${process.env.PATH ?? ""}`);
    await createTeamworkSession("last-send", { cwd: taskRoot, quiet: true });
    const context = {
      plan: {
        schemaVersion: 4,
        sessionId: "last-send",
        coordinationMode: "general",
        coordinationDigest: readCoordinationConfig(taskRoot).configDigest,
        batchId: "batch",
        taskId: "task",
        planHash: "a".repeat(64),
        resumeOf: { codexSessionId: "thread-1" },
      },
      assignment: {
        briefPath: "brief.json",
        assignmentId: "work",
        sourceDigest: "b".repeat(64),
        briefDigest: "c".repeat(64),
      },
      attemptId: "attempt",
      teammateId: "worker",
      profile: { provider: "codex", options: {} },
      launch: { instructions: "Read-only review.", context: "" },
    } as unknown as TeammateDispatchContext;
    publishClaim(taskRoot, context);
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    }) as WorkerChild;
    child.kill = vi.fn(() => {
      queueMicrotask(() => child.emit("close", 0, null));
      return true;
    });
    spawnMock.mockReturnValue(child);
    const recovery = vi
      .spyOn(lineage, "readTeamworkResumeAdmission")
      .mockResolvedValueOnce({ turnId: "original-turn", interrupted: true })
      .mockRejectedValueOnce(new Error("original recovery ancestry changed"));
    let delivered = false;
    vi.spyOn(adapters, "getAdapter").mockReturnValue({
      provider: "codex",
      transport: "codex-app-server",
      createCtx: () => ({}),
      buildArgs: () => [],
      isReady: () => true,
      sessionIdentity: () => "thread-1",
      inspectSession: async () => ({
        threadId: "thread-1",
        configurationSha256: "d".repeat(64),
      }),
      parseLine: () => ({ events: [] }),
      encodeUserMessage: () => "",
      encodeInterruptMessage: () => "",
      async deliverMessage(_text, _ctx, _interrupt, hooks) {
        await hooks?.beforeSend({
          threadId: "thread-1",
          requestId: 1,
          wire: "original input",
        });
        delivered = true;
      },
    });
    const runtime = createCliCoordinatorRuntime(taskRoot, taskRoot);
    // Metadata is unchanged; this test isolates the independently mutable ancestry.
    const coordinator =
      await import("../../src/commands/teamwork/coordinator.js");
    vi.spyOn(coordinator, "assertTeamworkPlanCurrent").mockReturnValue();
    await runtime.dispatch(context);
    expect(await runtime.wait(context)).toMatchObject({
      kind: "failed",
      reason: "original recovery ancestry changed",
    });
    expect(recovery).toHaveBeenCalledTimes(2);
    expect(delivered).toBe(false);
    const events = await readTeamworkEvents({
      sessionId: "last-send",
      cwd: taskRoot,
    });
    expect(events).toContainEqual(
      expect.objectContaining({
        kind: "coordination",
        action: "provider_turn_intent",
      }),
    );
    await runtime.shutdown("test complete");
  });

  it.skipIf(
    process.platform !== "linux" ||
      !fs.existsSync("/sys/fs/cgroup/cgroup.controllers"),
  )(
    "records rejected report bytes and a safe category in the original exit fact",
    async () => {
      execFileSyncMock.mockReturnValue("/user.slice/app.slice");
      execFileMock.mockImplementation(
        (
          _command: unknown,
          _args: unknown,
          _options: unknown,
          callback: (error: null, stdout: string) => void,
        ): void =>
          callback(
            null,
            "LoadState=not-found\nActiveState=inactive\nControlGroup=\n",
          ),
      );
      const child = Object.assign(new EventEmitter(), {
        pid: 1234,
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      }) as unknown as WorkerChild;
      child.kill = vi.fn(() => {
        queueMicrotask(() => child.emit("close", 0, null));
        return true;
      });
      spawnMock.mockReturnValue(child);
      const taskRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-rejected-report-"),
      );
      temporary.push(taskRoot);
      vi.stubEnv("TRELLIS_TEAMWORK_ROOT", path.join(taskRoot, "runtime"));
      await createTeamworkSession("rejected-report", {
        cwd: taskRoot,
        quiet: true,
      });
      const context = {
        plan: {
          schemaVersion: 3,
          sessionId: "rejected-report",
          coordinationMode: "general",
          coordinationDigest: readCoordinationConfig(taskRoot).configDigest,
          batchId: "batch",
          taskId: "task",
          planHash: "a".repeat(64),
        },
        assignment: {
          briefPath: "brief.json",
          assignmentId: "work",
          sourceDigest: "b".repeat(64),
          briefDigest: "c".repeat(64),
        },
        attemptId: "attempt",
        teammateId: "worker",
        profile: { provider: "claude", options: {} },
        launch: { instructions: "Read-only review.", context: "" },
      } as unknown as TeammateDispatchContext;
      publishClaim(taskRoot, context);
      const report = path.join(taskRoot, "attempts", "attempt", "report.json");
      fs.writeFileSync(report, "{");
      const runtime = createCliCoordinatorRuntime(taskRoot, taskRoot);
      await runtime.dispatch(context);
      child.stdout.write(
        JSON.stringify({ type: "result", result: "done" }) + "\n",
      );
      expect(await runtime.wait(context)).toMatchObject({
        kind: "report",
        terminal: true,
      });
      const events = await readTeamworkEvents({
        sessionId: "rejected-report",
        cwd: taskRoot,
      });
      expect(events).toContainEqual(
        expect.objectContaining({
          kind: "coordination",
          action: "process_exited",
          payload: expect.objectContaining({
            pid: 1234,
            reportReadFailure: "incomplete",
            reportSha256: crypto.createHash("sha256").update("{").digest("hex"),
            observedAt: expect.any(Number),
          }),
        }),
      );
      await runtime.shutdown("test complete");
    },
  );

  it("closes admission when policy changes after reservation", () => {
    const runtime = createCliCoordinatorRuntime(
      "/tmp",
      "/tmp/task",
      "stale-policy",
    );
    expect(() =>
      runtime.prepare?.({
        plan: { coordinationMode: "general" },
      } as TeammateDispatchContext),
    ).toThrow(/policy changed/);
    expect(spawnMock).not.toHaveBeenCalled();
  });
  it("does not launch an unproven historical managed Codex resume", async () => {
    const runtime = createCliCoordinatorRuntime("/tmp", "/tmp/task");
    const context = {
      plan: {
        schemaVersion: 3,
        coordinationMode: "general",
        coordinationDigest: readCoordinationConfig("/tmp").configDigest,
        resumeOf: { codexSessionId: "historical-thread" },
      },
      launch: { instructions: "", context: "" },
      profile: { provider: "codex", options: {} },
      attemptId: "historical-resume",
    } as unknown as TeammateDispatchContext;
    expect(() => runtime.prepare?.(context)).toThrow(
      /no original native turn\/configuration admission proof/,
    );
    expect(await runtime.dispatch(context)).toMatchObject({
      result: {
        kind: "failed",
        terminal: true,
        reason: expect.stringContaining("Historical managed resume"),
      },
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it("does not spawn a provider once the frozen deadline has elapsed", async () => {
    const runtime = createCliCoordinatorRuntime("/tmp", "/tmp/task");
    const context = {
      plan: {
        deadline: new Date(0).toISOString(),
        coordinationMode: "general",
        coordinationDigest: readCoordinationConfig("/tmp").configDigest,
      },
      attemptId: "expired-attempt",
      profile: { provider: "claude", options: {} },
      launch: { instructions: "Read-only review." },
    } as unknown as TeammateDispatchContext;
    expect(await runtime.dispatch(context)).toMatchObject({
      result: { kind: "failed", terminal: true },
    });
    expect(await runtime.wait(context)).toMatchObject({
      kind: "failed",
      terminal: true,
      reason: expect.stringMatching(/deadline elapsed before provider start/),
    });
    expect(spawnMock).not.toHaveBeenCalled();
  });
  it("continues waiting on the same process without resending work or extending the deadline", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      stderr: new PassThrough(),
    }) as unknown as WorkerChild;
    child.kill = vi.fn(() => {
      queueMicrotask(() => child.emit("close", 0, null));
      return true;
    });
    spawnMock.mockReturnValue(child);

    const context = {
      plan: {
        sessionId: "session-runtime-test",
        deadline: new Date(Date.now() + 40).toISOString(),
        taskId: "task-runtime-test",
        batchId: "batch-runtime-test",
        planHash: "a".repeat(64),
        phaseId: "decision_space_construction_and_merging",
        taskRouteRevision: "1",
        inputRevision: "1",
        coordinationMode: "general",
        coordinationDigest: readCoordinationConfig("/tmp").configDigest,
      },
      assignment: {
        assignmentId: "work-runtime-test",
        briefPath: "teammates/batch-runtime-test/work-runtime-test/brief.json",
        taskInput: "Return a cited finding.",
        acceptance: ["Provide cited findings"],
        lens: "Inspect the assigned source",
        sourceDigest: "b".repeat(64),
        briefDigest: "c".repeat(64),
      },
      attemptId: "attempt-runtime-test",
      teammateId: "teammate-runtime-test",
      retryCount: 0,
      profile: { provider: "claude", model: "test-model", options: {} },
      launch: { instructions: "Read-only review.", context: "source context" },
    } as unknown as TeammateDispatchContext;
    const stdin: string[] = [];
    child.stdin.on("data", (chunk: Buffer) => stdin.push(chunk.toString()));
    const taskRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-runtime-claim-"),
    );
    temporary.push(taskRoot);
    publishClaim(taskRoot, context);
    const intentFile = path.join(
      taskRoot,
      path.dirname(context.assignment.briefPath),
      "attempts",
      context.attemptId,
      "launch-intent.json",
    );
    spawnMock.mockImplementation(() => {
      expect(JSON.parse(fs.readFileSync(intentFile, "utf8"))).toMatchObject({
        status: "dispatch_intent",
        claim_sha256: context.claim?.sha256,
        process_scope: null,
        plan_hash: context.plan.planHash,
      });
      return child;
    });
    const runtime = createCliCoordinatorRuntime("/tmp", taskRoot);

    // Keep setup time out of the deadline check, then expire the original window.
    const deadline = Date.parse(context.plan.deadline);
    const clock = vi.spyOn(Date, "now").mockReturnValue(deadline - 40);
    await runtime.dispatch(context);
    const firstPrompt = stdin.join("");
    expect(firstPrompt).not.toBe("");
    clock.mockReturnValue(deadline);
    expect(await runtime.wait(context)).toMatchObject({ kind: "timeout" });
    expect(await runtime.continue(context)).toMatchObject({ kind: "timeout" });
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(stdin.join("")).toBe(firstPrompt);
    await expect(runtime.dispatch(context)).rejects.toThrow(
      "already entered dispatch",
    );
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(await runtime.cancel(context)).toMatchObject({
      kind: "cancelled",
      terminal: true,
    });
    expect(child.kill).toHaveBeenCalledWith("SIGTERM");
  });

  it.each([false, true])(
    "retains provider evidence before terminal settlement (error=%s)",
    async (isError) => {
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(),
        stdout: new PassThrough(),
        stderr: new PassThrough(),
      }) as unknown as WorkerChild;
      child.kill = vi.fn(() => {
        queueMicrotask(() => child.emit("close", 0, null));
        return true;
      });
      spawnMock.mockReturnValue(child);
      const taskRoot = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-stderr-"),
      );
      temporary.push(taskRoot);
      fs.mkdirSync(path.join(taskRoot, ".trellis"), { recursive: true });
      const context = {
        plan: {
          sessionId: "diagnostic-session",
          deadline: new Date(Date.now() + 5000).toISOString(),
          coordinationMode: "general",
          coordinationDigest: readCoordinationConfig(taskRoot).configDigest,
          batchId: "diagnostic-batch",
          taskId: "diagnostic-task",
          planHash: "a".repeat(64),
        },
        assignment: {
          briefPath: "brief.json",
          assignmentId: "diagnostic-work",
          sourceDigest: "b".repeat(64),
          briefDigest: "c".repeat(64),
        },
        attemptId: "diagnostic-attempt",
        teammateId: "diagnostic-worker",
        profile: { provider: "claude", options: {} },
        launch: { instructions: "Read-only review.", context: "" },
      } as unknown as TeammateDispatchContext;
      const attemptRoot = path.join(taskRoot, "attempts", "diagnostic-attempt");
      fs.mkdirSync(attemptRoot, { recursive: true });
      publishClaim(taskRoot, context);
      const runtime = createCliCoordinatorRuntime(
        taskRoot,
        taskRoot,
        undefined,
        "diagnostic-project",
      );
      await runtime.dispatch(context);
      const restarted = createCliCoordinatorRuntime(
        taskRoot,
        taskRoot,
        undefined,
        "diagnostic-project",
      );
      await expect(restarted.dispatch(context)).rejects.toThrow(
        "artifact already exists",
      );
      expect(spawnMock).toHaveBeenCalledTimes(1);
      child.stdout.write(
        JSON.stringify({
          type: "system",
          subtype: "init",
          session_id: "provider-session",
        }) + "\n",
      );
      child.stderr.write("x".repeat(70000) + "provider authentication failed");
      child.stdout.write(
        JSON.stringify({
          type: "assistant",
          message: {
            content: [
              { type: "tool_use", name: "Read", input: { file: "brief.json" } },
              { type: "text", text: "report artifact was not written" },
            ],
          },
        }) + "\n",
      );
      child.stdout.write(
        JSON.stringify({
          type: "result",
          is_error: isError,
          result: "provider refused",
        }) + "\n",
      );
      expect(await runtime.wait(context)).toMatchObject({
        kind: "failed",
        terminal: true,
        ...(!isError ? { reason: "teammate report is missing" } : {}),
      });
      expect(appendEventMock).toHaveBeenCalledWith(
        "diagnostic-session",
        {
          kind: "session_bound",
          attemptId: "diagnostic-attempt",
          by: "diagnostic-worker",
          worker: "diagnostic-worker",
          sessionId: "provider-session",
          batchId: "diagnostic-batch",
          idempotencyKey:
            "session:diagnostic-batch:diagnostic-worker:provider-session",
        },
        "diagnostic-project",
      );
      expect(appendEventMock).toHaveBeenCalledWith(
        "diagnostic-session",
        {
          kind: "progress",
          by: "diagnostic-worker",
          origin: "worker",
          batchId: "diagnostic-batch",
          attemptId: "diagnostic-attempt",
          detail: { tool: "Read", input_summary: '{"file":"brief.json"}' },
        },
        "diagnostic-project",
      );
      expect(appendEventMock).toHaveBeenCalledWith(
        "diagnostic-session",
        {
          kind: "message",
          by: "diagnostic-worker",
          origin: "worker",
          batchId: "diagnostic-batch",
          attemptId: "diagnostic-attempt",
          text: "report artifact was not written",
        },
        "diagnostic-project",
      );
      if (isError)
        expect(appendEventMock).toHaveBeenCalledWith(
          "diagnostic-session",
          expect.objectContaining({
            kind: "error",
            message: "provider refused",
          }),
          "diagnostic-project",
        );
      expect(child.kill).toHaveBeenCalledWith("SIGTERM");
      const diagnostic = path.join(attemptRoot, "provider-stderr.log");
      expect(fs.statSync(diagnostic).size).toBe(64 * 1024);
      expect(fs.readFileSync(diagnostic, "utf8")).toContain(
        "provider authentication failed",
      );
      if (process.platform !== "win32")
        expect(fs.statSync(diagnostic).mode & 0o777).toBe(0o600);
      await runtime.shutdown("test complete");
    },
  );
});
