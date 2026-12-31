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
import * as teamwork from "@pennixrv/trellis-core/teamwork";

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
  it
    .skipIf(
      process.platform !== "linux" ||
        !fs.existsSync("/sys/fs/cgroup/cgroup.controllers"),
    )
    .each([
      "confirmed",
      "start-write-failed",
      "rejected",
      "conflicting-rejection",
      "unanswered",
      "exit-unconfirmed",
      "drain-timeout",
      "protocol-conflict",
      "recoverable-repeat",
      "recoverable-progress",
      "resumed-repeat",
    ] as const)(
    "settles native input and captured output from its original evidence: %s",
    async (condition) => {
      const root = fs.mkdtempSync(
        path.join(os.tmpdir(), "trellis-native-settle-"),
      );
      temporary.push(root);
      vi.stubEnv("TRELLIS_TEAMWORK_ROOT", path.join(root, "runtime"));
      fs.writeFileSync(path.join(root, "claude"), "#!/bin/sh\nexit 0\n", {
        mode: 0o755,
      });
      vi.stubEnv("PATH", `${root}${path.delimiter}${process.env.PATH ?? ""}`);
      execFileSyncMock.mockReturnValue("/user.slice/app.slice");
      if (condition === "exit-unconfirmed")
        execFileSyncMock.mockImplementation(() => {
          throw new Error("no verified provider scope");
        });
      execFileMock.mockImplementation((_command, _args, _options, callback) =>
        callback(
          null,
          "LoadState=not-found\nActiveState=inactive\nControlGroup=\n",
        ),
      );
      await createTeamworkSession("native-settle", { cwd: root, quiet: true });
      const context = {
        plan: {
          schemaVersion: 4,
          sessionId: "native-settle",
          coordinationMode: "general",
          coordinationDigest: readCoordinationConfig(root).configDigest,
          batchId: "batch",
          taskId: "task",
          planHash: "a".repeat(64),
        },
        assignment: {
          briefPath: "brief.json",
          assignmentId: "work",
          sourceDigest: "b".repeat(64),
          briefDigest: "c".repeat(64),
          executionBudgetSeconds: 2400,
        },
        attemptId: "attempt",
        teammateId: "worker",
        profile: { provider: "codex", options: {} },
        launch: { instructions: "Read-only review", context: "" },
      } as unknown as TeammateDispatchContext;
      publishClaim(root, context);
      if (condition === "resumed-repeat") {
        context.automaticResumeFrom = "old-attempt";
        context.automaticResumeThread = "thread-1";
        vi.spyOn(lineage, "readAutomaticResumeAdmission").mockReturnValue({
          threadId: "thread-1", turnId: "old-turn", interrupted: true, remainingMs: 2400000,
        });
        for (const state of ["ASSIGNED", "FAILED"] as const) await teamwork.recordCoordinationEvent({
          sessionId: "native-settle", cwd: root, by: "main", batchId: "batch",
          entity: "attempt", action: "state_transition", state, terminal: state === "FAILED",
          assignmentId: "work", attemptId: "old-attempt", teammateId: "old-worker",
          planHash: context.plan.planHash, payload: { failureCategory: "unavailable" },
        });
      }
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
      const coordinator =
        await import("../../src/commands/teamwork/coordinator.js");
      vi.spyOn(coordinator, "assertTeamworkPlanCurrent").mockReturnValue();
      const append = teamwork.recordCoordinationEvent;
      if (condition === "start-write-failed")
        vi.spyOn(teamwork, "recordCoordinationEvent").mockImplementation(
          (input) =>
            input.action === "provider_turn_started"
              ? Promise.reject(new Error("native start publication failed"))
              : append(input),
        );
      let parsed = false;
      let protocolConflict = false;
      const confirmed = [
        "confirmed",
        "start-write-failed",
        "exit-unconfirmed",
        "drain-timeout",
        "protocol-conflict",
        "recoverable-repeat",
        "recoverable-progress",
        "resumed-repeat",
      ].includes(condition);
      let releaseDrain: (() => void) | undefined;
      if (condition === "drain-timeout") {
        const blocked = new Promise<void>((resolve) => {
          releaseDrain = resolve;
        });
        appendEventMock.mockImplementation((_session, event) =>
          event.kind === "error" ? blocked : Promise.resolve(),
        );
      }
      let lateBindingObserved = false;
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
        turnIdentity: () =>
          parsed && confirmed && !protocolConflict
            ? { threadId: "thread-1", turnId: "turn-1", requestId: 1 }
            : undefined,
        turnRejection: () =>
          parsed &&
          (condition === "conflicting-rejection" || condition === "rejected")
            ? {
                threadId: "thread-1",
                requestId: 1,
                code: -32602,
                ...(condition === "conflicting-rejection"
                  ? { conflictingTurnId: "foreign-evidence" }
                  : {}),
              }
            : undefined,
        parseLine(line) {
          if (line === "recoverable") {
            parsed = true;
            return { events: [{ kind: "progress",
              payload: { willRetry: true, detail: { kind: "recoverable_error", message: "fixture 503" } },
              failure: { category: "unavailable" } }] };
          }
          if (line === "real progress") {
            return { events: [{ kind: "progress", payload: { detail: { kind: "mcp_progress" } } }] };
          }
          if (line === "warning") {
            return { events: [{ kind: "progress", payload: { detail: { kind: "warning", message: "ordinary warning" } } }] };
          }
          if (line === "protocol conflict") {
            protocolConflict = true;
            return {
              events: [
                {
                  kind: "error",
                  payload: {
                    message: "contradictory start response",
                    requiresReconciliation: true,
                  },
                },
              ],
            };
          }
          if (line === "late binding") {
            lateBindingObserved = true;
            return { events: [], side: { persistSessionId: "late-session" } };
          }
          parsed = true;
          if (condition === "protocol-conflict")
            return {
              events: [
                { kind: "progress", payload: { message: "confirmed turn" } },
              ],
            };
          return {
            events: [
              {
                kind: "error",
                payload: { message: "original provider failure" },
              },
            ],
          };
        },
        encodeUserMessage: () => "",
        encodeInterruptMessage: () => "",
        async deliverMessage(_text, _ctx, _interrupt, hooks) {
          await hooks?.beforeSend({
            threadId: "thread-1",
            requestId: 1,
            wire: "original input",
          });
          if (condition === "resumed-repeat") {
            child.stdout.write("recoverable\n");
            return;
          }
          if (condition === "recoverable-repeat" || condition === "recoverable-progress") {
            child.stdout.write("recoverable\n");
            await vi.waitFor(() => expect(appendEventMock).toHaveBeenCalledWith(
              "native-settle", expect.objectContaining({ kind: "progress", willRetry: true }), undefined,
            ));
            await new Promise((resolve) => setImmediate(resolve));
            expect(child.kill).not.toHaveBeenCalled();
            if (condition === "recoverable-progress") {
              child.stdout.write("real progress\nrecoverable\n");
              await vi.waitFor(() => expect(appendEventMock).toHaveBeenCalledWith(
                "native-settle", expect.objectContaining({ kind: "progress", detail: { kind: "mcp_progress" } }), undefined,
              ));
              await new Promise((resolve) => setImmediate(resolve));
              expect(child.kill).not.toHaveBeenCalled();
            }
            child.stdout.write("warning\nrecoverable\n");
            return;
          }
          child.stdout.write(
            condition === "drain-timeout"
              ? "captured failure\nlate binding\n"
              : condition === "protocol-conflict"
                ? "confirmed start\nprotocol conflict\n"
                : "captured failure\n",
          );
          if (!confirmed)
            throw new Error("original response unavailable to delivery");
        },
      });
      const onStarted = vi.fn(async () => undefined);
      const runtime = createCliCoordinatorRuntime(root, root);
      await runtime.dispatch(context, undefined, onStarted);
      if (condition === "drain-timeout") {
        await vi.waitFor(() =>
          expect(appendEventMock).toHaveBeenCalledWith(
            "native-settle",
            expect.objectContaining({ kind: "error" }),
            undefined,
          ),
        );
        await runtime.cancel(context);
        releaseDrain?.();
        await new Promise((resolve) => setImmediate(resolve));
      }
      const result = await runtime.wait(context);
      const events = await readTeamworkEvents({
        sessionId: "native-settle",
        cwd: root,
      });
      const starts = events.filter(
        (event) =>
          event.kind === "coordination" &&
          event.action === "provider_turn_started",
      );
      const clock = events.filter(
        (event) =>
          event.kind === "coordination" && event.action === "execution_started",
      );
      const exit = events.find(
        (event) =>
          event.kind === "coordination" && event.action === "process_exited",
      );
      if (condition === "exit-unconfirmed" || condition === "drain-timeout") {
        expect(exit).toBeUndefined();
        expect(result).toMatchObject({
          kind: "reconciliation",
          reason: expect.stringMatching(
            condition === "exit-unconfirmed"
              ? /process exit could not be confirmed/
              : /captured output did not finish committing/,
          ),
        });
        expect(clock).toHaveLength(1);
        expect(lateBindingObserved).toBe(false);
      } else {
        expect(exit).toBeDefined();
      }
      if (condition === "protocol-conflict") {
        expect(result).toMatchObject({
          kind: "reconciliation",
          reason: expect.stringContaining("contradictory"),
        });
        expect(starts).toHaveLength(1);
        expect(clock).toHaveLength(1);
        expect(onStarted).toHaveBeenCalledOnce();
      } else if (condition === "confirmed" || condition === "recoverable-repeat" || condition === "recoverable-progress"
          || condition === "resumed-repeat") {
        expect(result).toMatchObject({ kind: "failed", terminal: true });
        if (condition !== "confirmed") expect(result).toMatchObject({
          failure: { category: "unavailable" }, reason: expect.stringContaining("native retry did not recover"),
        });
        expect(starts).toHaveLength(1);
        expect(clock).toHaveLength(1);
        expect(onStarted).toHaveBeenCalledOnce();
        expect(starts[0].seq).toBeLessThan(clock[0].seq);
        expect(clock[0].seq).toBeLessThan(exit?.seq ?? 0);
        if (exit?.kind === "coordination") {
          expect(exit.payload?.consumedMs).toEqual(expect.any(Number));
          expect(Number(exit.payload?.consumedMs)).toBeGreaterThanOrEqual(0);
        }
      } else if (
        condition !== "exit-unconfirmed" &&
        condition !== "drain-timeout"
      ) {
        expect(result.kind).toBe("reconciliation");
        expect(clock).toEqual([]);
        expect(onStarted).not.toHaveBeenCalled();
        expect(result).toMatchObject({
          reason: expect.stringMatching(
            condition === "start-write-failed"
              ? /start fact/
              : condition === "unanswered"
                ? /no matching turn\/start response/
                : condition === "rejected"
                  ? /explicitly rejected.*no confirmed native turn/
                  : /explicitly rejected.*conflicting turn evidence/,
          ),
        });
      }
      const settled = await readTeamworkEvents({
        sessionId: "native-settle",
        cwd: root,
      });
      if (exit) expect(settled.at(-1)?.seq).toBe(exit.seq);
      expect(spawnMock).toHaveBeenCalledOnce();
      await runtime.shutdown("test complete");
    },
  );

  it.each(["manual", "automatic"] as const)("rechecks %s same-pack recovery after inspection and before input", async (mode) => {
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
        ...(mode === "manual" ? { resumeOf: { codexSessionId: "thread-1" } } : {}),
      },
      assignment: {
        briefPath: "brief.json",
        assignmentId: "work",
        sourceDigest: "b".repeat(64),
        briefDigest: "c".repeat(64),
        executionBudgetSeconds: 2400,
      },
      ...(mode === "automatic" ? { automaticResumeFrom: "old-attempt", automaticResumeThread: "thread-1" } : {}),
      attemptId: "attempt",
      teammateId: "worker",
      profile: { provider: "codex", options: {} },
      launch: { instructions: "Read-only review.", context: "" },
    } as unknown as TeammateDispatchContext;
    publishClaim(taskRoot, context);
    if (mode === "automatic") {
      for (const state of ["ASSIGNED", "FAILED"] as const) await teamwork.recordCoordinationEvent({
        sessionId: "last-send", cwd: taskRoot, by: "main", batchId: "batch",
        entity: "attempt", action: "state_transition", state, terminal: state === "FAILED",
        assignmentId: "work", attemptId: "old-attempt", teammateId: "old-worker",
        planHash: context.plan.planHash, payload: { failureCategory: "unavailable" },
      });
    }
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
    const recovery = mode === "manual" ? vi
      .spyOn(lineage, "readTeamworkResumeAdmission")
      .mockResolvedValueOnce({ turnId: "original-turn", interrupted: true })
      .mockRejectedValueOnce(new Error("original recovery ancestry changed"))
      : vi.spyOn(lineage, "readAutomaticResumeAdmission")
        .mockReturnValueOnce({ threadId: "thread-1", turnId: "original-turn", interrupted: true, remainingMs: 2400000 })
        .mockImplementationOnce(() => { throw new Error("original recovery ancestry changed"); });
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
