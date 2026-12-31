import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createTeamworkSession } from "../../src/commands/teamwork/create.js";
import { teamworkSessionKill } from "../../src/commands/teamwork/kill.js";
import { readProcessIdentity } from "../../src/commands/teamwork/process-identity.js";
import { supervisorIdentitySuffix, writeSupervisorIdentity } from "../../src/commands/teamwork/supervisor-identity.js";
import {
  teamworkSessionPrune,
  teamworkSessionRm,
} from "../../src/commands/teamwork/rm.js";
import { appendEvent, readTeamworkEvents } from "../../src/commands/teamwork/store/events.js";
import {
  acquireLock,
  releaseLock,
} from "../../src/commands/teamwork/store/lock.js";
import {
  eventsPath,
  lockPath,
  projectDir,
  projectKey,
  sessionDir,
  workerFile,
} from "../../src/commands/teamwork/store/paths.js";
import { isCleanupEligibleState } from "../../src/commands/teamwork/cleanup-policy.js";
import * as processScope from "../../src/commands/teamwork/process-scope.js";
import * as sessionEvents from "../../src/commands/teamwork/store/events.js";
import {
  acquireProviderSessionGuard,
  releaseProviderSessionGuard,
} from "../../src/commands/teamwork/provider-session-guard.js";

describe("Teamwork cleanup preserves unverified process evidence", () => {
  let root: string;
  let child: ChildProcess | undefined;
  let previousRoot: string | undefined;
  let previousProject: string | undefined;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-cleanup-test-"));
    previousRoot = process.env.TRELLIS_TEAMWORK_ROOT;
    previousProject = process.env.TRELLIS_TEAMWORK_PROJECT;
    process.env.TRELLIS_TEAMWORK_ROOT = path.join(root, "teamwork");
    delete process.env.TRELLIS_TEAMWORK_PROJECT;
    vi.spyOn(process, "cwd").mockReturnValue(root);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await createTeamworkSession("cleanup", { by: "main" });
  });
  afterEach(async () => {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, "exit");
      child.kill("SIGKILL");
      await exited;
    }
    child = undefined;
    if (previousRoot === undefined) delete process.env.TRELLIS_TEAMWORK_ROOT;
    else process.env.TRELLIS_TEAMWORK_ROOT = previousRoot;
    if (previousProject === undefined)
      delete process.env.TRELLIS_TEAMWORK_PROJECT;
    else process.env.TRELLIS_TEAMWORK_PROJECT = previousProject;
    vi.restoreAllMocks();
    fs.rmSync(root, { recursive: true, force: true });
  });
  async function orphan(): Promise<number> {
    child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      stdio: "ignore",
    });
    await once(child, "spawn");
    if (!child.pid) throw new Error("test child has no PID");
    fs.writeFileSync(workerFile("cleanup", "teammate", "pid"), "2147483647");
    fs.writeFileSync(
      workerFile("cleanup", "teammate", "worker-pid"),
      String(child.pid),
    );
    return child.pid;
  }
  it("previews and removes a session beyond the old byte and member ceilings through native continuation", async () => {
    const dir = sessionDir("cleanup");
    const file = eventsPath("cleanup");
    const body = "x".repeat(1024 * 1024);
    for (let index = 0; index < 129; index += 1) {
      fs.appendFileSync(file, JSON.stringify({
        seq: index + 2, ts: new Date().toISOString(), kind: "message", by: "main", text: body,
      }) + "\n");
    }
    for (let index = 0; index < 2049; index += 1)
      fs.writeFileSync(path.join(dir, `worker-${index}.log`), "");
    expect(fs.statSync(file).size).toBeGreaterThan(128 * 1024 * 1024);
    let preview = await teamworkSessionRm("cleanup");
    while (!preview.scan?.complete && preview.scan?.next_cursor)
      preview = await teamworkSessionRm("cleanup", { continue: preview.scan.next_cursor });
    expect(preview.eligible, preview.blockers.join("; ")).toBe(true);
    expect(preview.files.length).toBeGreaterThan(2048);
    let result = await teamworkSessionRm("cleanup", {
      confirm: preview.digest, exclusiveWindow: "fixture: all external writers paused",
    });
    while (result.continuation && result.scan?.next_cursor)
      result = await teamworkSessionRm("cleanup", {
        confirm: preview.digest, continue: result.scan.next_cursor,
        exclusiveWindow: "fixture: all external writers paused",
      });
    expect(result.status).toBe("removed");
    expect(fs.existsSync(dir)).toBe(false);
  }, 60_000);

  it("includes a valid dot-prefixed session in prune without touching it during preview", async () => {
    await createTeamworkSession(".hidden-session", { by: "main" });
    const preview = await teamworkSessionPrune({ all: true, dryRun: true, scope: "project" });
    expect(preview?.candidates.some((item) => item.name === ".hidden-session")).toBe(true);
    expect(fs.existsSync(sessionDir(".hidden-session"))).toBe(true);
  });
  it("refuses kill and rm for a live unrelated supervisor PID", async () => {
    fs.writeFileSync(
      workerFile("cleanup", "teammate", "pid"),
      String(process.pid),
    );
    const signal = vi.spyOn(process, "kill");
    await expect(
      teamworkSessionKill("cleanup", { as: "teammate", force: true }),
    ).rejects.toThrow("Cannot verify supervisor process identity");
    const preview = await teamworkSessionRm("cleanup");
    expect(preview.eligible).toBe(false);
    await expect(
      teamworkSessionRm("cleanup", { confirm: preview.digest }),
    ).rejects.toThrow("Session evidence protected");
    expect(signal.mock.calls.every(([, value]) => value === 0)).toBe(true);
    expect(fs.existsSync(workerFile("cleanup", "teammate", "pid"))).toBe(true);
  });
  it("rejects malformed PIDs before probing or signalling a process group", async () => {
    const signal = vi.spyOn(process, "kill");
    for (const value of ["-1", "0", "invalid"]) {
      fs.writeFileSync(workerFile("cleanup", "teammate", "pid"), value);
      await expect(
        teamworkSessionKill("cleanup", { as: "teammate" }),
      ).rejects.toThrow("Cannot verify supervisor PID");
    }
    expect(signal).not.toHaveBeenCalled();
  });
  it.skipIf(process.platform === "win32").each([false, true])(
    "stops a verified supervisor and retains evidence until its exit is durable (write failure=%s)",
    async (writeFailure) => {
      const launchId = randomUUID();
      const configPath = workerFile("cleanup", "teammate", "config");
      child = spawn(
        process.execPath,
        [
          "-e",
          "setInterval(() => {}, 1000)",
          "--",
          "teamwork",
          "__supervisor",
          "cleanup",
          "teammate",
          configPath,
          launchId,
        ],
        { stdio: "ignore" },
      );
      await once(child, "spawn");
      if (!child.pid) throw new Error("missing fixture supervisor PID");
      writeSupervisorIdentity("cleanup", "teammate", { pid: child.pid, configPath, launchId });
      fs.writeFileSync(
        workerFile("cleanup", "teammate", "pid"),
        String(child.pid),
      );
      const spawned = await appendEvent("cleanup", {
        kind: "spawned", by: "main", as: "teammate", pid: child.pid,
        meta: { supervisorLaunchId: launchId },
      });
      fs.writeFileSync(workerFile("cleanup", "teammate", processScope.workerScopeSuffix), JSON.stringify({
        unit: `trellis-provider-${randomUUID()}.scope`,
        boot: randomUUID(),
      }));
      vi.spyOn(processScope, "providerScopeState").mockResolvedValue("exited");
      const append = sessionEvents.appendEvent;
      const writer = vi.spyOn(sessionEvents, "appendEvent").mockImplementation(async (...args) => {
        if (writeFailure && args[1].processExit === true)
          throw new Error("fixture: exit persistence failed");
        return append(...args);
      });
      if (writeFailure) {
        await expect(teamworkSessionKill("cleanup", { as: "teammate" })).rejects.toThrow("exit persistence failed");
        expect(fs.existsSync(workerFile("cleanup", "teammate", "pid"))).toBe(true);
        expect(fs.existsSync(workerFile("cleanup", "teammate", supervisorIdentitySuffix))).toBe(true);
        expect((await readTeamworkEvents("cleanup")).some((event) => event.processExit === true)).toBe(false);
        writer.mockRestore();
      }
      await teamworkSessionKill("cleanup", { as: "teammate" });
      expect(child.signalCode).toBe("SIGTERM");
      expect(fs.existsSync(workerFile("cleanup", "teammate", "pid"))).toBe(
        false,
      );
      expect(fs.existsSync(workerFile("cleanup", "teammate", supervisorIdentitySuffix))).toBe(false);
      expect((await readTeamworkEvents("cleanup")).at(-1)).toMatchObject({
        worker: "teammate", spawnSeq: spawned.seq, processExit: true,
      });
    },
  );
  it.skipIf(process.platform !== "linux")(
    "preserves a matching supervisor name when the recorded birth belongs to another incarnation",
    async () => {
      const launchId = randomUUID();
      const configPath = workerFile("cleanup", "teammate", "config");
      child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--",
        "teamwork", "__supervisor", "cleanup", "teammate", configPath, launchId], { stdio: "ignore" });
      await once(child, "spawn");
      if (!child.pid) throw new Error("missing fixture PID");
      writeSupervisorIdentity("cleanup", "teammate", { pid: child.pid, configPath, launchId });
      const file = workerFile("cleanup", "teammate", supervisorIdentitySuffix);
      const proof = JSON.parse(fs.readFileSync(file, "utf8"));
      proof.processIdentity = `${child.pid}:00000000-0000-4000-8000-000000000000:1`;
      fs.writeFileSync(file, JSON.stringify(proof));
      fs.writeFileSync(workerFile("cleanup", "teammate", "pid"), String(child.pid));
      const signals = vi.spyOn(process, "kill");
      await expect(teamworkSessionKill("cleanup", { as: "teammate" })).rejects.toThrow(/supervisor process identity/);
      expect(signals.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
      expect(child.exitCode).toBeNull();
      expect(fs.existsSync(file)).toBe(true);
    },
  );
  it.skipIf(process.platform === "win32")(
    "does not signal another project's same-named supervisor from a stale PID and copied proof",
    async () => {
      const launchId = randomUUID();
      const configPath = workerFile("cleanup", "teammate", "config");
      child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--",
        "teamwork", "__supervisor", "cleanup", "teammate", configPath, launchId], { stdio: "ignore" });
      await once(child, "spawn");
      if (!child.pid) throw new Error("missing fixture supervisor PID");
      writeSupervisorIdentity("cleanup", "teammate", { pid: child.pid, configPath, launchId });
      const other = path.join(root, "other-project");
      fs.mkdirSync(other);
      await createTeamworkSession("cleanup", { cwd: other, quiet: true });
      const project = projectKey(other);
      fs.writeFileSync(workerFile("cleanup", "teammate", "pid", project), String(child.pid));
      fs.copyFileSync(
        workerFile("cleanup", "teammate", supervisorIdentitySuffix),
        workerFile("cleanup", "teammate", supervisorIdentitySuffix, project),
      );
      const signals = vi.spyOn(process, "kill");
      await expect(teamworkSessionKill("cleanup", { as: "teammate", project })).rejects.toThrow(/supervisor process identity/);
      expect(signals.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
      expect(child.exitCode).toBeNull();
    },
  );
  it("preserves an orphan when its birth identity is missing or mismatched", async () => {
    await orphan();
    for (const identity of [undefined, "wrong-birth-identity"]) {
      if (identity)
        fs.writeFileSync(
          workerFile("cleanup", "teammate", "worker-identity"),
          identity,
        );
      await expect(
        teamworkSessionKill("cleanup", { as: "teammate" }),
      ).rejects.toThrow("Cannot verify orphan teammate process identity");
      expect(child?.signalCode).toBeNull();
      expect(
        fs.existsSync(workerFile("cleanup", "teammate", "worker-pid")),
      ).toBe(true);
    }
    expect(
      (await readTeamworkEvents("cleanup")).some(
        (event) => event.kind === "error",
      ),
    ).toBe(false);
  });
  it("does not attribute a new launch's scope to an older spawned generation", async () => {
    await appendEvent("cleanup", {
      kind: "spawned", by: "main", as: "teammate", pid: 2147483646,
      meta: { supervisorLaunchId: randomUUID() },
    });
    const launchId = randomUUID();
    writeSupervisorIdentity("cleanup", "teammate", {
      pid: 2147483647,
      configPath: workerFile("cleanup", "teammate", "config"),
      launchId,
    });
    fs.writeFileSync(workerFile("cleanup", "teammate", "pid"), "2147483647");
    fs.writeFileSync(workerFile("cleanup", "teammate", "reservation"), JSON.stringify({ sessionId: "cleanup", worker: "teammate", launchId }));
    fs.writeFileSync(workerFile("cleanup", "teammate", processScope.workerScopeSuffix), JSON.stringify({
      unit: `trellis-provider-${randomUUID()}.scope`, boot: randomUUID(),
    }));
    const scope = vi.spyOn(processScope, "providerScopeState").mockResolvedValue("active");
    await expect(teamworkSessionKill("cleanup", { as: "teammate" })).rejects.toThrow("matching worker generation");
    expect(scope).not.toHaveBeenCalled();
    expect((await readTeamworkEvents("cleanup")).some((event) => event.processExit === true)).toBe(false);
    expect(fs.existsSync(workerFile("cleanup", "teammate", "reservation"))).toBe(true);
  });
  it.skipIf(process.platform !== "linux")(
    "preserves missing group proof after terminating an exact orphan until independent exit confirmation",
    async () => {
      const pid = await orphan();
      const spawned = await appendEvent("cleanup", { kind: "spawned", by: "main", as: "teammate", pid });
      const identity = readProcessIdentity(pid);
      if (!identity) throw new Error("test child birth identity unavailable");
      fs.writeFileSync(
        workerFile("cleanup", "teammate", "worker-identity"),
        identity,
      );
      await expect(teamworkSessionKill("cleanup", { as: "teammate" })).rejects.toThrow("Provider group exit unverified");
      expect(child?.signalCode).toBe("SIGKILL");
      expect(fs.existsSync(workerFile("cleanup", "teammate", "worker-pid"))).toBe(true);
      expect((await readTeamworkEvents("cleanup")).some((event) => event.processExit === true)).toBe(false);
      const unlink = fs.unlinkSync;
      const lockDuringCleanup: boolean[] = [];
      vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
        if (String(file) === workerFile("cleanup", "teammate", "reservation"))
          lockDuringCleanup.push(fs.existsSync(workerFile("cleanup", "teammate", "spawnlock")));
        return unlink(file);
      });
      await teamworkSessionKill("cleanup", {
        as: "teammate",
        confirmUnknownProcessExit: "fixture: independently confirmed no descendant remains",
      });
      expect(
        fs.existsSync(workerFile("cleanup", "teammate", "worker-pid")),
      ).toBe(false);
      expect((await readTeamworkEvents("cleanup")).at(-1)).toMatchObject({
        kind: "killed",
        worker: "teammate",
        processExit: true,
        spawnSeq: spawned.seq,
      });
      expect(lockDuringCleanup).toEqual([true]);
    },
  );
  it("prune retains pending launches, child-only PIDs, and corrupt events", async () => {
    fs.writeFileSync(workerFile("cleanup", "teammate", "spawnlock"), "pending");
    await confirmPrune();
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
    fs.unlinkSync(workerFile("cleanup", "teammate", "spawnlock"));
    fs.writeFileSync(
      workerFile("cleanup", "teammate", "worker-pid"),
      String(process.pid),
    );
    await confirmPrune();
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
    fs.unlinkSync(workerFile("cleanup", "teammate", "worker-pid"));
    fs.appendFileSync(eventsPath("cleanup"), "invalid JSON\n");
    await confirmPrune();
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
  });
  it("prune rechecks changed event content even when its timestamp is unchanged", async () => {
    const preview = await teamworkSessionPrune({ all: true });
    if (!preview) throw new Error("missing prune preview");
    const file = eventsPath("cleanup");
    const first = JSON.parse(fs.readFileSync(file, "utf-8").trim()) as {
      ts: string;
    };
    vi.mocked(console.log).mockImplementationOnce(() => {
      fs.appendFileSync(
        file,
        JSON.stringify({
          kind: "message",
          by: "main",
          seq: 2,
          ts: first.ts,
          text: "new evidence",
        }) + "\n",
      );
    });
    await teamworkSessionPrune({
      all: true,
      yes: true,
      confirm: preview.digest,
      exclusiveWindow: "fixture: all external writers paused",
    });
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
    expect(console.log).toHaveBeenCalledWith(
      "\nRemoved 0/1 Teamwork session(s)",
    );
  });
  it("prune previews then deletes a settled session with an accurate count", async () => {
    const preview = await teamworkSessionPrune({
      all: true,
      dryRun: true,
      yes: true,
    });
    if (!preview) throw new Error("missing prune preview");
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
    await expect(
      teamworkSessionPrune({ all: true, yes: true }),
    ).rejects.toThrow("exact current");
    await teamworkSessionPrune({
      all: true,
      yes: true,
      confirm: preview.digest,
      exclusiveWindow: "fixture: all external writers paused",
    });
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(false);
    expect(console.log).toHaveBeenCalledWith(
      "\nRemoved 1/1 Teamwork session(s)",
    );
  });
  it("returns and prints each confirmation checkpoint when prune only partially removes one session", async () => {
    await createTeamworkSession("neighbor", { by: "main" });
    const dir = sessionDir("cleanup");
    fs.writeFileSync(workerFile("cleanup", "teammate", "log"), "Original diagnostic.");
    const preview = await teamworkSessionPrune({ all: true });
    const original = preview?.candidates.find(item => item.name === "cleanup");
    if (!preview || !original) throw new Error("missing original prune preview");
    const second = original.files.filter(item => item.path !== "events.jsonl")
      .map(item => item.path).sort()[1];
    if (!second) throw new Error("fixture lacks a second non-log file");
    const unlink = fs.unlinkSync.bind(fs);
    const fault = vi.spyOn(fs, "unlinkSync").mockImplementation(file => {
      if (String(file) === path.join(dir, second))
        throw Object.assign(new Error("second removal failed"), { code: "EIO" });
      unlink(file);
    });
    const confirmed = await teamworkSessionPrune({
      all: true, yes: true, confirm: preview.digest,
      exclusiveWindow: "fixture: external writers paused",
    });
    fault.mockRestore();
    expect(confirmed?.removed).toBe(1);
    const partial = confirmed?.results?.find(item => item.name === "cleanup")?.result;
    expect(partial?.status).toBe("partial");
    expect(partial?.failed).toContainEqual({ path: second, reason: "second removal failed" });
    expect(partial?.continuation?.argv).toEqual(expect.arrayContaining([
      "--confirm", original.digest, "--continue", partial?.scan?.next_cursor,
    ]));
    const printed = vi.mocked(console.log).mock.calls
      .filter(([value]) => typeof value === "string" && value.includes('"results"'))
      .map(([value]) => JSON.parse(String(value)));
    expect(printed.at(-1)?.results).toContainEqual(expect.objectContaining({
      name: "cleanup", result: expect.objectContaining({ status: "partial" }),
    }));
    expect(fs.existsSync(sessionDir("neighbor"))).toBe(false);
    expect(fs.existsSync(dir)).toBe(true);
    const resumed = await teamworkSessionRm("cleanup", {
      confirm: original.digest, continue: partial?.scan?.next_cursor ?? undefined,
      exclusiveWindow: "fixture: external writers paused",
    });
    expect(resumed.status).toBe("removed");
  });
  it("keeps protected sessions out of prune deletion counts", async () => {
    const docs = path.join(root, "docs");
    fs.mkdirSync(docs);
    fs.writeFileSync(
      path.join(docs, "result.json"),
      JSON.stringify({
        kind: "trellis_result",
        association: { sessionId: "cleanup" },
        reports: [],
      }),
    );
    const preview = await teamworkSessionPrune({
      all: true,
      dryRun: true,
      yes: true,
    });
    if (!preview) throw new Error("missing prune preview");
    expect(preview.candidates[0]?.eligible).toBe(false);
    expect(console.log).toHaveBeenCalledWith(
      "\n(dry-run) would remove 0 Teamwork session(s)",
    );
    await teamworkSessionPrune({
      all: true,
      yes: true,
      confirm: preview.digest,
    });
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
    expect(console.log).toHaveBeenCalledWith(
      "\nRemoved 0/0 Teamwork session(s)",
    );
  });
  it("prune waits for an event writer and preserves its new evidence", async () => {
    const preview = await teamworkSessionPrune({ all: true });
    if (!preview) throw new Error("missing prune preview");
    const lock = lockPath("cleanup");
    const handle = await acquireLock(lock);
    const pruning = expect(
      teamworkSessionPrune({ all: true, yes: true, confirm: preview.digest }),
    ).rejects.toThrow("exact current");
    try {
      await vi.waitFor(() => {
        expect(
          fs.existsSync(path.join(projectDir(), ".worker-guard.lock")),
        ).toBe(true);
      });
      expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
      fs.appendFileSync(
        eventsPath("cleanup"),
        JSON.stringify({
          kind: "message",
          ts: new Date().toISOString(),
          seq: 2,
          by: "main",
          text: "in-flight evidence",
        }) + "\n",
      );
    } finally {
      releaseLock(lock, handle);
      await pruning;
    }
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
  });

  async function confirmPrune(): Promise<void> {
    const preview = await teamworkSessionPrune({ all: true });
    if (preview)
      await teamworkSessionPrune({
        all: true,
        yes: true,
        confirm: preview.digest,
      });
  }

  it("rm defaults to preview and rejects stale or protected confirmations", async () => {
    const preview = await teamworkSessionRm("cleanup", { force: true });
    expect(preview.eligible).toBe(true);
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
    await expect(
      teamworkSessionRm("cleanup", { confirm: "old" }),
    ).rejects.toThrow("preview changed");
    const docs = path.join(root, "docs");
    fs.mkdirSync(docs);
    fs.writeFileSync(
      path.join(docs, "result.json"),
      JSON.stringify({
        kind: "trellis_result",
        association: { sessionId: "cleanup" },
        reports: [],
      }),
    );
    await expect(
      teamworkSessionRm("cleanup", { confirm: preview.digest }),
    ).rejects.toThrow("preview changed");
    const protectedPreview = await teamworkSessionRm("cleanup");
    expect(protectedPreview.eligible).toBe(false);
    expect(protectedPreview.references.protected).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ role: "result-or-control" }),
      ]),
    );
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
  });

  it("does not turn an inventory mention into permanent retention", async () => {
    fs.writeFileSync(
      path.join(root, "inventory.md"),
      `Inventory: ${eventsPath("cleanup")}\n`,
    );
    const preview = await teamworkSessionRm("cleanup");
    expect(preview.references.mentions).not.toHaveLength(0);
    expect(preview.eligible).toBe(true);
    await teamworkSessionRm("cleanup", {
      confirm: preview.digest,
      exclusiveWindow: "fixture: all external writers paused",
    });
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(false);
  });

  it("keeps an eligible session when confirmation has no exclusive writer agreement", async () => {
    const preview = await teamworkSessionRm("cleanup");
    const confirmed = await teamworkSessionRm("cleanup", {
      confirm: preview.digest,
    });
    expect(confirmed.status).toBe("preview");
    expect(confirmed.cleanupWindow).toEqual({
      required: true,
      agreement: null,
    });
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
    const prune = await teamworkSessionPrune({ all: true });
    if (!prune) throw new Error("missing preview");
    const result = await teamworkSessionPrune({
      all: true,
      yes: true,
      confirm: prune.digest,
    });
    expect(result?.removed).toBe(0);
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
  });

  it.each(["original", "foreign"] as const)(
    "keeps the original evidence of an %s native provider lease without making other owners permanent",
    async (owner) => {
      const guard = await acquireProviderSessionGuard(
        "native-thread",
        {
          kind: "interactive",
          project: root,
          sessionId: owner === "original" ? "cleanup" : "other-session",
          workerId: "teammate",
        },
        randomUUID(),
      );
      try {
        const preview = await teamworkSessionRm("cleanup");
        expect(preview.eligible).toBe(owner === "foreign");
        if (owner === "original") {
          expect(preview.blockers.join(" ")).toContain(
            "Native provider lease still owns",
          );
          await expect(
            teamworkSessionRm("cleanup", { confirm: preview.digest }),
          ).rejects.toThrow("Session evidence protected");
        } else {
          const result = await teamworkSessionRm("cleanup", {
            confirm: preview.digest,
            exclusiveWindow: "fixture exclusive window",
          });
          expect(result.status).toBe("removed");
          expect(fs.existsSync(guard.file)).toBe(true);
        }
      } finally {
        releaseProviderSessionGuard(guard);
      }
    },
  );

  it.each(["second-file", "directory"] as const)(
    "resumes native session retirement after a %s failure without reconstructing its creation log",
    async (failure) => {
      const dir = sessionDir("cleanup");
      fs.writeFileSync(
        workerFile("cleanup", "teammate", "log"),
        "retained diagnostic",
      );
      const preview = await teamworkSessionRm("cleanup");
      const ordered = preview.files
        .filter((item) => item.path !== "events.jsonl")
        .map((item) => item.path)
        .sort()
        .concat("events.jsonl");
      const second = ordered[1];
      if (!second || second === "events.jsonl")
        throw new Error("fixture lacks a dependent creation-log tail");
      const unlink = fs.unlinkSync;
      const rmdir = fs.rmdirSync;
      const removeFile = vi
        .spyOn(fs, "unlinkSync")
        .mockImplementation((file) => {
          if (
            failure === "second-file" &&
            String(file) === path.join(dir, second)
          )
            throw Object.assign(new Error("second file removal failed"), {
              code: "EIO",
            });
          unlink(file);
        });
      const removeDirectory = vi
        .spyOn(fs, "rmdirSync")
        .mockImplementation((file) => {
          if (failure === "directory" && String(file) === dir)
            throw Object.assign(new Error("empty directory removal failed"), {
              code: "EIO",
            });
          rmdir(file);
        });
      const first = await teamworkSessionRm("cleanup", {
        confirm: preview.digest,
        exclusiveWindow: "fixture exclusive window",
      });
      removeFile.mockRestore();
      removeDirectory.mockRestore();
      expect(first.status).toBe("partial");
      expect(first.failed).toHaveLength(1);
      expect(fs.existsSync(eventsPath("cleanup"))).toBe(
        failure === "second-file",
      );
      if (!first.scan?.next_cursor)
        throw new Error("missing native session continuation");
      const resumed = await teamworkSessionRm("cleanup", {
        project: preview.project,
        confirm: preview.digest,
        continue: first.scan.next_cursor,
        exclusiveWindow: "fixture exclusive window",
      });
      expect(resumed.status).toBe("removed");
      expect(resumed.removed).toHaveLength(preview.files.length);
      expect(resumed.digest).toBe(preview.digest);
      expect(resumed.scan?.next_cursor).toBeNull();
      expect(fs.existsSync(dir)).toBe(false);
    },
  );

  it.each(["creation-log", "directory"] as const)(
    "retains an unknown %s removal when its native after fact could not be published",
    async (failure) => {
      const dir = sessionDir("cleanup");
      const log = eventsPath("cleanup");
      const preview = await teamworkSessionRm("cleanup");
      let afterRemoval = false;
      const unlink = fs.unlinkSync;
      const rmdir = fs.rmdirSync;
      const rename = fs.renameSync;
      const removeFile = vi
        .spyOn(fs, "unlinkSync")
        .mockImplementation((file) => {
          unlink(file);
          if (failure === "creation-log" && String(file) === log)
            afterRemoval = true;
        });
      const removeDirectory = vi
        .spyOn(fs, "rmdirSync")
        .mockImplementation((file) => {
          rmdir(file);
          if (failure === "directory" && String(file) === dir)
            afterRemoval = true;
        });
      const publish = vi
        .spyOn(fs, "renameSync")
        .mockImplementation((from, to) => {
          if (
            afterRemoval &&
            path.basename(path.dirname(String(to))) ===
              "teamwork-evidence-scans"
          )
            throw Object.assign(
              new Error("native after fact publication failed"),
              { code: "EIO" },
            );
          rename(from, to);
        });
      const result = await teamworkSessionRm("cleanup", {
        confirm: preview.digest,
        exclusiveWindow: "fixture exclusive window",
      });
      removeFile.mockRestore();
      removeDirectory.mockRestore();
      publish.mockRestore();
      expect(result.status).toBe("partial");
      expect(result.failed).toHaveLength(1);
      expect(fs.existsSync(log)).toBe(false);
      expect(fs.existsSync(dir)).toBe(failure === "creation-log");
      if (!result.scan?.next_cursor)
        throw new Error("missing original unknown-removal checkpoint");
      await expect(
        teamworkSessionRm("cleanup", {
          project: preview.project,
          confirm: preview.digest,
          continue: result.scan.next_cursor,
          exclusiveWindow: "fixture exclusive window",
        }),
      ).rejects.toThrow("unknown after interruption");
    },
  );

  it("finishes from the exact native completed-directory fact if final checkpoint retirement was interrupted", async () => {
    const dir = sessionDir("cleanup");
    const preview = await teamworkSessionRm("cleanup");
    const unlink = fs.unlinkSync;
    const retire = vi.spyOn(fs, "unlinkSync").mockImplementation((file) => {
      if (
        path.basename(path.dirname(String(file))) ===
          "teamwork-evidence-scans" &&
        String(file).endsWith(".json")
      )
        throw Object.assign(new Error("checkpoint retirement failed"), {
          code: "EIO",
        });
      unlink(file);
    });
    await expect(
      teamworkSessionRm("cleanup", {
        confirm: preview.digest,
        exclusiveWindow: "fixture exclusive window",
      }),
    ).rejects.toThrow("checkpoint retirement failed");
    retire.mockRestore();
    expect(fs.existsSync(dir)).toBe(false);
    const records = fs
      .readdirSync(path.join(root, ".trellis/.runtime/teamwork-evidence-scans"))
      .filter((file) => file.endsWith(".json"));
    expect(records).toHaveLength(1);
    const completed = await teamworkSessionRm("cleanup", {
      project: preview.project,
      confirm: preview.digest,
      continue: `refscan.${records[0].slice(0, -5)}`,
      exclusiveWindow: "fixture exclusive window",
    });
    expect(completed.status).toBe("removed");
    expect(completed.scan?.next_cursor).toBeNull();
    expect(fs.existsSync(dir)).toBe(false);
  });

  it("keeps partial sessions resumable without making prune's eligible single-page digest depend on random cursors", async () => {
    const spec = path.join(root, ".trellis/spec");
    fs.mkdirSync(spec, { recursive: true });
    for (let index = 0; index < 10_050; index++)
      fs.writeFileSync(
        path.join(spec, `${String(index).padStart(5, "0")}.md`),
        "source",
      );
    const ordinary = path.join(root, "ordinary");
    fs.mkdirSync(ordinary);
    await createTeamworkSession("small", { by: "main", cwd: ordinary });
    const preview = await teamworkSessionPrune({ all: true });
    if (!preview) throw new Error("missing mixed preview");
    const partial = preview.candidates.find((item) => item.name === "cleanup");
    expect(partial?.status).toBe("partial");
    expect(partial?.continuation).toEqual({
      cwd: root,
      argv: [
        "trellis",
        "teamwork",
        "rm",
        "cleanup",
        "--project",
        partial?.project,
        "--continue",
        partial?.scan?.next_cursor,
      ],
    });
    const confirmed = await teamworkSessionPrune({
      all: true,
      yes: true,
      confirm: preview.digest,
      exclusiveWindow: "fixture: all external writers paused",
    });
    expect(confirmed?.digest).toBe(preview.digest);
    expect(confirmed?.removed).toBe(1);
    expect(fs.existsSync(sessionDir("cleanup"))).toBe(true);
    expect(
      confirmed?.candidates.find((item) => item.name === "cleanup")?.status,
    ).toBe("partial");
  });
});

it("only fully settled batch states are cleanup eligible", () => {
  expect(isCleanupEligibleState("AWAITING_REVIEW")).toBe(false);
  expect(isCleanupEligibleState("ALL_ACCEPTED")).toBe(true);
  expect(isCleanupEligibleState("SETTLED_WITH_FAILURE")).toBe(true);
});
