import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTeamworkSession } from "../../src/commands/teamwork/create.js";
import {
  DEFAULT_IDLE_TTL_MS,
  DEFAULT_MAX_LIVE_TEAMMATES,
  ENV_IDLE_TIMEOUT,
  ENV_MAX_LIVE_TEAMMATES,
  cleanupExpiredIdleWorkers,
  enforceSpawnBudget,
  formatBudgetOverflowError,
  hasWaitingFirstAdmission,
  isIdleCleanupEligible,
  parseTeammateGuardSection,
  resolveTeammateGuardConfig,
  scanLiveWorkers,
  withFirstAdmission,
  type LiveWorker,
} from "../../src/commands/teamwork/guard.js";
import { appendEvent } from "../../src/commands/teamwork/store/events.js";
import { workerScopeSuffix } from "../../src/commands/teamwork/process-scope.js";
import {
  projectKey,
  workerFile,
} from "../../src/commands/teamwork/store/paths.js";
import * as supervisorIdentity from "../../src/commands/teamwork/supervisor-identity.js";

const noop = (): void => undefined;
const verifySupervisor = (): boolean => true;

interface TmpEnv {
  tmpDir: string;
  projectDir: string;
  teamworkRoot: string;
  projectKey: string;
  oldRoot: string | undefined;
  oldProject: string | undefined;
}

function setup(): TmpEnv {
  const tmpDir = fs.mkdtempSync(
    path.join(os.tmpdir(), "trellis-teamwork-guard-test-"),
  );
  const projectDir = path.join(tmpDir, "project");
  fs.mkdirSync(projectDir);
  const teamworkRoot = path.join(tmpDir, "teamwork");
  const oldRoot = process.env.TRELLIS_TEAMWORK_ROOT;
  const oldProject = process.env.TRELLIS_TEAMWORK_PROJECT;
  process.env.TRELLIS_TEAMWORK_ROOT = teamworkRoot;
  delete process.env.TRELLIS_TEAMWORK_PROJECT;
  return {
    tmpDir,
    projectDir,
    teamworkRoot,
    projectKey: projectKey(projectDir),
    oldRoot,
    oldProject,
  };
}

function teardown(env: TmpEnv): void {
  if (env.oldRoot === undefined) delete process.env.TRELLIS_TEAMWORK_ROOT;
  else process.env.TRELLIS_TEAMWORK_ROOT = env.oldRoot;
  if (env.oldProject === undefined) delete process.env.TRELLIS_TEAMWORK_PROJECT;
  else process.env.TRELLIS_TEAMWORK_PROJECT = env.oldProject;
  fs.rmSync(env.tmpDir, { recursive: true, force: true });
}

/**
 * Write a fake supervisor pid file pointing at the current node process
 * so OS liveness checks pass without actually forking a child.
 */
function writeLivePid(
  teamworkRoot: string,
  projectKey: string,
  sessionId: string,
  worker: string,
): void {
  const file = path.join(teamworkRoot, projectKey, sessionId, `${worker}.pid`);
  fs.writeFileSync(file, String(process.pid));
}

function writeReservation(
  teamworkRoot: string,
  projectKey: string,
  sessionId: string,
  worker: string,
): void {
  const file = path.join(
    teamworkRoot,
    projectKey,
    sessionId,
    `${worker}.reservation`,
  );
  fs.writeFileSync(file, JSON.stringify({ sessionId, worker }));
}

describe("resolveTeammateGuardConfig precedence", () => {
  it("falls back to built-in defaults when nothing is set", () => {
    const cfg = resolveTeammateGuardConfig({
      cwd: "/nonexistent",
      env: {},
    });
    expect(cfg.idleTimeoutMs).toBe(DEFAULT_IDLE_TTL_MS);
    expect(cfg.maxLiveWorkers).toBe(DEFAULT_MAX_LIVE_TEAMMATES);
  });

  it("honors explicit flag overrides above env / config / default", () => {
    const cfg = resolveTeammateGuardConfig({
      cwd: "/nonexistent",
      env: {
        [ENV_IDLE_TIMEOUT]: "10m",
        [ENV_MAX_LIVE_TEAMMATES]: "9",
      },
      flagIdleTimeoutMs: 1_000,
      flagMaxLiveWorkers: 2,
    });
    expect(cfg.idleTimeoutMs).toBe(1_000);
    expect(cfg.maxLiveWorkers).toBe(2);
  });

  it("honors env values when no flag is given", () => {
    const cfg = resolveTeammateGuardConfig({
      cwd: "/nonexistent",
      env: {
        [ENV_IDLE_TIMEOUT]: "30s",
        [ENV_MAX_LIVE_TEAMMATES]: "3",
      },
    });
    expect(cfg.idleTimeoutMs).toBe(30_000);
    expect(cfg.maxLiveWorkers).toBe(3);
  });

  it("rejects negative flag values", () => {
    expect(() =>
      resolveTeammateGuardConfig({
        cwd: "/nonexistent",
        env: {},
        flagIdleTimeoutMs: -1,
      }),
    ).toThrow(/non-negative duration/);
    expect(() =>
      resolveTeammateGuardConfig({
        cwd: "/nonexistent",
        env: {},
        flagMaxLiveWorkers: -1,
      }),
    ).toThrow(/non-negative integer/);
  });

  it("zero values pass through as 'disabled' for both guards", () => {
    const cfg = resolveTeammateGuardConfig({
      cwd: "/nonexistent",
      env: {},
      flagIdleTimeoutMs: 0,
      flagMaxLiveWorkers: 0,
    });
    expect(cfg.idleTimeoutMs).toBe(0);
    expect(cfg.maxLiveWorkers).toBe(0);
  });
});

describe("parseTeammateGuardSection", () => {
  it("parses idle_timeout + max_live_teammates", () => {
    const parsed = parseTeammateGuardSection(
      [
        "teamwork:",
        "  teammate_guard:",
        "    idle_timeout: 5m",
        "    max_live_teammates: 6",
      ].join("\n"),
    );
    expect(parsed?.idleTimeoutMs).toBe(5 * 60_000);
    expect(parsed?.maxLiveWorkers).toBe(6);
  });

  it("ignores commented values", () => {
    const parsed = parseTeammateGuardSection(
      ["# teamwork:", "#   teammate_guard:", "#     idle_timeout: 5m"].join(
        "\n",
      ),
    );
    expect(parsed).toBeUndefined();
  });

  it("supports bare-integer 0 as disabled", () => {
    const parsed = parseTeammateGuardSection(
      [
        "teamwork:",
        "  teammate_guard:",
        "    idle_timeout: 0",
        "    max_live_teammates: 0",
      ].join("\n"),
    );
    expect(parsed?.idleTimeoutMs).toBe(0);
    expect(parsed?.maxLiveWorkers).toBe(0);
  });

  it("supports quoted values with inline comments", () => {
    const parsed = parseTeammateGuardSection(
      [
        "teamwork:",
        "  teammate_guard:",
        "    idle_timeout: '5m' # default idle TTL",
        '    max_live_teammates: "6" # default live budget',
      ].join("\n"),
    );
    expect(parsed?.idleTimeoutMs).toBe(5 * 60_000);
    expect(parsed?.maxLiveWorkers).toBe(6);
  });

  it("rejects malformed values", () => {
    expect(() =>
      parseTeammateGuardSection(
        [
          "teamwork:",
          "  teammate_guard:",
          "    max_live_teammates: not-a-number",
        ].join("\n"),
      ),
    ).toThrow(/non-negative integer/);
  });
});

describe("isIdleCleanupEligible", () => {
  const now = Date.parse("2026-05-17T00:10:00.000Z");

  function liveAt(
    extra: Partial<LiveWorker["state"]>,
    state: "idle" | "mid-turn" = "idle",
  ): LiveWorker {
    return {
      sessionId: "c",
      workerId: "w",
      supervisorPid: process.pid,
      state: {
        workerId: "w",
        lifecycle: "running",
        terminal: false,
        activity: state,
        pendingMessageCount: 0,
        inboxPolicy: "explicitOnly",
        updatedAt: "2026-05-17T00:00:00.000Z",
        lastSeq: 1,
        ...extra,
      } as LiveWorker["state"],
    };
  }

  it("kills idle workers past TTL", () => {
    const live = liveAt({ idleSince: "2026-05-17T00:04:00.000Z" });
    expect(isIdleCleanupEligible(live, 5 * 60_000, now)).toBe(true);
  });

  it("spares idle workers still inside TTL", () => {
    const live = liveAt({ idleSince: "2026-05-17T00:09:00.000Z" });
    expect(isIdleCleanupEligible(live, 5 * 60_000, now)).toBe(false);
  });

  it("never kills mid-turn workers", () => {
    const live = liveAt({ idleSince: "2026-05-17T00:01:00.000Z" }, "mid-turn");
    expect(isIdleCleanupEligible(live, 5 * 60_000, now)).toBe(false);
  });

  it("skips workers with no idleSince projection", () => {
    const live = liveAt({});
    expect(isIdleCleanupEligible(live, 5 * 60_000, now)).toBe(false);
  });

  it("idle TTL of 0 disables eligibility entirely", () => {
    const live = liveAt({ idleSince: "2026-05-17T00:00:00.000Z" });
    expect(isIdleCleanupEligible(live, 0, now)).toBe(false);
  });
});

describe("scanLiveWorkers + enforceSpawnBudget (integration)", () => {
  let env: TmpEnv;

  beforeEach(() => {
    env = setup();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
    vi.spyOn(console, "log").mockImplementation(noop);
    vi.spyOn(console, "error").mockImplementation(noop);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    teardown(env);
  });

  it.skipIf(process.platform !== "linux")(
    "makes first admission visible before it obtains the shared lock",
    async () => {
      await createTeamworkSession("first", { by: "main" });
      const bucket = path.join(env.teamworkRoot, env.projectKey);
      expect(hasWaitingFirstAdmission(bucket)).toBe(false);
      let allow!: () => void;
      const wait = new Promise<void>((resolve) => {
        allow = resolve;
      });
      const admission = withFirstAdmission(bucket, () => wait);
      expect(hasWaitingFirstAdmission(bucket)).toBe(true);
      allow();
      await admission;
      expect(hasWaitingFirstAdmission(bucket)).toBe(false);
    },
  );

  it("scans live workers that have a non-terminal projection + alive pid", async () => {
    await createTeamworkSession("c1", { by: "main" });
    await appendEvent(
      "c1",
      { kind: "spawned", by: "main", as: "w1", provider: "claude" },
      env.projectKey,
    );
    writeLivePid(env.teamworkRoot, env.projectKey, "c1", "w1");

    const live = scanLiveWorkers({
      projectKey: env.projectKey,
      isSupervisorProcess: verifySupervisor,
    });
    expect(live).toHaveLength(1);
    expect(live[0].workerId).toBe("w1");
    expect(live[0].state.activity).toBe("idle");
    expect(typeof live[0].state.idleSince).toBe("string");
  });

  it("counts an EPERM liveness probe as an existing process for the spawn budget", async () => {
    await createTeamworkSession("eperm", { by: "main" });
    await appendEvent(
      "eperm",
      { kind: "spawned", by: "main", as: "w1", provider: "claude" },
      env.projectKey,
    );
    writeLivePid(env.teamworkRoot, env.projectKey, "eperm", "w1");
    vi.spyOn(process, "kill").mockImplementation(() => {
      throw Object.assign(new Error("permission denied"), { code: "EPERM" });
    });

    const result = await enforceSpawnBudget({
      projectKey: env.projectKey,
      policy: { idleTimeoutMs: 0, maxLiveWorkers: 1 },
      isSupervisorProcess: verifySupervisor,
    });

    expect(result.remaining).toHaveLength(1);
    expect(result.allowed).toBe(false);
  });

  it("skips legacy sessionId dirs with pre-validation names instead of throwing", async () => {
    await createTeamworkSession("c-ok", { by: "main" });
    await appendEvent(
      "c-ok",
      { kind: "spawned", by: "main", as: "w1", provider: "claude" },
      env.projectKey,
    );
    writeLivePid(env.teamworkRoot, env.projectKey, "c-ok", "w1");

    // A store from before name validation: a sessionId dir whose name fails
    // SAFE_SEGMENT_RE. Without the skip, readReservationWorkers → sessionDir
    // throws and the whole scan dies.
    const legacyDir = path.join(env.teamworkRoot, env.projectKey, "bad name");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "events.jsonl"), "");

    const live = scanLiveWorkers({
      projectKey: env.projectKey,
      isSupervisorProcess: verifySupervisor,
    });
    expect(live).toHaveLength(1);
    expect(live[0].sessionId).toBe("c-ok");
  });

  it("counts spawn reservations before spawned is durable", async () => {
    await createTeamworkSession("c1b", { by: "main" });
    writeReservation(env.teamworkRoot, env.projectKey, "c1b", "reserved");
    writeLivePid(env.teamworkRoot, env.projectKey, "c1b", "reserved");

    const live = scanLiveWorkers({
      projectKey: env.projectKey,
      isSupervisorProcess: verifySupervisor,
    });
    expect(live).toHaveLength(1);
    expect(live[0].workerId).toBe("reserved");
    expect(live[0].state.lifecycle).toBe("starting");
  });

  it.each([".visible", "ordinary"])(
    "retains capacity for an unresolved %s launch even without a PID",
    async (session) => {
      await createTeamworkSession(session, { by: "main" });
      writeReservation(env.teamworkRoot, env.projectKey, session, "reserved");
      const result = await enforceSpawnBudget({
        projectKey: env.projectKey,
        policy: { idleTimeoutMs: 0, maxLiveWorkers: 1 },
        isSupervisorProcess: verifySupervisor,
      });
      expect(result.allowed).toBe(false);
      expect(result.remaining).toMatchObject([
        {
          sessionId: session,
          workerId: "reserved",
          state: { lifecycle: "starting" },
        },
      ]);
    },
  );

  it("counts a live worker in a valid dot-prefixed session against the same project budget", async () => {
    await createTeamworkSession(".visible", { by: "main" });
    await appendEvent(".visible", { kind: "spawned", by: "main", as: "w1" });
    writeLivePid(env.teamworkRoot, env.projectKey, ".visible", "w1");
    const result = await enforceSpawnBudget({
      projectKey: env.projectKey,
      policy: { idleTimeoutMs: 0, maxLiveWorkers: 1 },
      isSupervisorProcess: verifySupervisor,
    });
    expect(result.allowed).toBe(false);
    expect(result.remaining).toMatchObject([
      { sessionId: ".visible", workerId: "w1" },
    ]);
  });

  it("charges terminal workers for capacity until the native process exits", async () => {
    await createTeamworkSession("c2", { by: "main" });
    await appendEvent(
      "c2",
      { kind: "spawned", by: "main", as: "w1" },
      env.projectKey,
    );
    await appendEvent(
      "c2",
      {
        kind: "killed",
        by: "cli:kill",
        worker: "w1",
        reason: "explicit-kill",
      },
      env.projectKey,
    );
    writeLivePid(env.teamworkRoot, env.projectKey, "c2", "w1");

    const live = scanLiveWorkers({
      projectKey: env.projectKey,
      isSupervisorProcess: verifySupervisor,
    });
    expect(live).toHaveLength(1);
    expect(live[0].state.terminal).toBe(true);
  });

  it("still charges a scoped interactive worker after both direct PIDs disappear", async () => {
    await createTeamworkSession("scope-held", { by: "main" });
    await appendEvent(
      "scope-held",
      { kind: "spawned", by: "main", as: "worker" },
      env.projectKey,
    );
    await appendEvent(
      "scope-held",
      { kind: "killed", by: "main", worker: "worker" },
      env.projectKey,
    );
    const record = workerFile(
      "scope-held",
      "worker",
      workerScopeSuffix,
      env.projectKey,
    );
    fs.writeFileSync(
      record,
      JSON.stringify({
        unit: "trellis-provider-00000000-0000-4000-8000-000000000000.scope",
        boot: "00000000-0000-4000-8000-000000000000",
      }),
    );
    expect(scanLiveWorkers({ projectKey: env.projectKey })).toMatchObject([
      {
        sessionId: "scope-held",
        workerId: "worker",
        supervisorVerified: false,
      },
    ]);
    fs.unlinkSync(path.join(path.dirname(record), "events.jsonl"));
    expect(scanLiveWorkers({ projectKey: env.projectKey })).toMatchObject([
      {
        sessionId: "scope-held",
        workerId: "worker",
        supervisorVerified: false,
      },
    ]);
    fs.unlinkSync(record);
    expect(scanLiveWorkers({ projectKey: env.projectKey })).toEqual([]);
  });

  it("cleanupExpiredIdleWorkers writes shutdown-reason sidecar and signals SIGTERM", async () => {
    vi.spyOn(supervisorIdentity, "verifySupervisorProcess").mockReturnValue(true);
    await createTeamworkSession("c3", { by: "main" });
    await appendEvent(
      "c3",
      {
        kind: "spawned",
        by: "main",
        as: "w1",
        ts: "2026-05-17T00:00:00.000Z",
      },
      env.projectKey,
    );
    writeLivePid(env.teamworkRoot, env.projectKey, "c3", "w1");

    const sentSignals: NodeJS.Signals[] = [];
    const killSpy = vi
      .spyOn(process, "kill")
      .mockImplementation((_pid: number, sig?: number | NodeJS.Signals) => {
        if (sig === 0 || sig === undefined) return true;
        sentSignals.push(sig);
        return true;
      });

    const live = scanLiveWorkers({
      projectKey: env.projectKey,
      isSupervisorProcess: verifySupervisor,
    });
    const result = await cleanupExpiredIdleWorkers(live, 60_000, {
      project: env.projectKey,
      now: Date.parse("2026-05-17T01:00:00.000Z"),
    });

    expect(result.killed).toHaveLength(1);
    expect(sentSignals).toContain("SIGTERM");

    killSpy.mockRestore();

    expect(
      fs.readFileSync(
        workerFile("c3", "w1", "shutdown-reason", env.projectKey),
        "utf-8",
      ),
    ).toBe("idle-timeout\n");
    const events =
      await import("../../src/commands/teamwork/store/events.js").then((m) =>
        m.readTeamworkEvents("c3", env.projectKey),
      );
    expect(events.some((e) => e.kind === "killed")).toBe(false);
  });

  it("enforceSpawnBudget requests idle shutdown without spending its slot before exit", async () => {
    vi.spyOn(supervisorIdentity, "verifySupervisorProcess").mockReturnValue(true);
    await createTeamworkSession("c4", { by: "main" });
    await appendEvent(
      "c4",
      {
        kind: "spawned",
        by: "main",
        as: "stale",
        ts: "2026-05-17T00:00:00.000Z",
      },
      env.projectKey,
    );
    writeLivePid(env.teamworkRoot, env.projectKey, "c4", "stale");

    vi.spyOn(process, "kill").mockReturnValue(true as never);
    const result = await enforceSpawnBudget({
      projectKey: env.projectKey,
      policy: { idleTimeoutMs: 60_000, maxLiveWorkers: 1 },
      now: Date.parse("2026-05-17T01:00:00.000Z"),
      isSupervisorProcess: verifySupervisor,
    });
    expect(result.cleaned).toHaveLength(1);
    expect(result.allowed).toBe(false);
  });

  it("cleanupExpiredIdleWorkers removes shutdown-reason sidecar when SIGTERM fails", async () => {
    vi.spyOn(supervisorIdentity, "verifySupervisorProcess").mockReturnValue(true);
    await createTeamworkSession("c4b", { by: "main" });
    await appendEvent(
      "c4b",
      {
        kind: "spawned",
        by: "main",
        as: "stale",
        ts: "2026-05-17T00:00:00.000Z",
      },
      env.projectKey,
    );
    writeLivePid(env.teamworkRoot, env.projectKey, "c4b", "stale");

    vi.spyOn(process, "kill").mockImplementation(
      (_pid: number, sig?: number | NodeJS.Signals) => {
        if (sig === 0 || sig === undefined) return true;
        throw new Error("kill failed");
      },
    );

    const live = scanLiveWorkers({
      projectKey: env.projectKey,
      isSupervisorProcess: verifySupervisor,
    });
    const result = await cleanupExpiredIdleWorkers(live, 60_000, {
      project: env.projectKey,
      now: Date.parse("2026-05-17T01:00:00.000Z"),
    });

    expect(result.killed).toHaveLength(0);
    expect(result.failed).toHaveLength(1);
    expect(
      fs.existsSync(
        workerFile("c4b", "stale", "shutdown-reason", env.projectKey),
      ),
    ).toBe(false);
  });

  it.each([false, true])("cleanupExpiredIdleWorkers rejects absent or stale supervisor proof (previously verified=%s)", async (previouslyVerified) => {
    vi.spyOn(supervisorIdentity, "verifySupervisorProcess").mockReturnValue(false);
    const live = {
      sessionId: "c4c",
      workerId: "stale",
      supervisorPid: process.pid,
      supervisorVerified: previouslyVerified,
      state: {
        workerId: "stale",
        lifecycle: "running",
        terminal: false,
        activity: "idle",
        idleSince: "2026-05-17T00:00:00.000Z",
        pendingMessageCount: 0,
        inboxPolicy: "explicitOnly",
        updatedAt: "2026-05-17T00:00:00.000Z",
        lastSeq: 1,
      },
    } satisfies LiveWorker;
    const killSpy = vi.spyOn(process, "kill").mockReturnValue(true);

    const result = await cleanupExpiredIdleWorkers([live], 60_000, {
      project: env.projectKey,
      now: Date.parse("2026-05-17T01:00:00.000Z"),
    });

    expect(result.killed).toHaveLength(0);
    expect(result.failed).toHaveLength(0);
    if (previouslyVerified)
      expect(killSpy.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
    else expect(killSpy).not.toHaveBeenCalled();
  });

  it("enforceSpawnBudget rejects when budget is still exhausted post-cleanup", async () => {
    await createTeamworkSession("c5", { by: "main" });
    // Two fresh idle workers (not past TTL) — budget=1 must reject.
    await appendEvent(
      "c5",
      {
        kind: "spawned",
        by: "main",
        as: "w1",
        ts: new Date().toISOString(),
      },
      env.projectKey,
    );
    await appendEvent(
      "c5",
      {
        kind: "spawned",
        by: "main",
        as: "w2",
        ts: new Date().toISOString(),
      },
      env.projectKey,
    );
    writeLivePid(env.teamworkRoot, env.projectKey, "c5", "w1");
    writeLivePid(env.teamworkRoot, env.projectKey, "c5", "w2");

    const result = await enforceSpawnBudget({
      projectKey: env.projectKey,
      policy: { idleTimeoutMs: 5 * 60_000, maxLiveWorkers: 1 },
      isSupervisorProcess: verifySupervisor,
    });
    expect(result.cleaned).toHaveLength(0);
    expect(result.remaining.length).toBeGreaterThanOrEqual(1);
    expect(result.allowed).toBe(false);

    const msg = formatBudgetOverflowError({
      projectKey: env.projectKey,
      live: result.remaining,
      limit: 1,
    });
    expect(msg).toContain("Live teammate budget exhausted");
    expect(msg).toContain("session='c5'");
    expect(msg).toContain("trellis teamwork kill");
    expect(msg).toContain("--max-live-teammates");
  });

  it("maxLiveWorkers=0 allows spawn regardless of live count", async () => {
    await createTeamworkSession("c6", { by: "main" });
    await appendEvent(
      "c6",
      { kind: "spawned", by: "main", as: "w" },
      env.projectKey,
    );
    writeLivePid(env.teamworkRoot, env.projectKey, "c6", "w");

    const result = await enforceSpawnBudget({
      projectKey: env.projectKey,
      policy: { idleTimeoutMs: 0, maxLiveWorkers: 0 },
      isSupervisorProcess: verifySupervisor,
    });
    expect(result.allowed).toBe(true);
  });
});
