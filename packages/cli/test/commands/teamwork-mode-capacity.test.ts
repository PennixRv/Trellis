import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTeammateAssets } from "../helpers/teammate-assets.js";
import {
  resolveCoordination,
  assertFrozenCoordination,
} from "../../src/commands/teamwork/coordination.js";
import {
  resolveTeammateRuntimeConfig,
  effectiveTeammateCapacity,
} from "../../src/commands/teamwork/teammate-config.js";
import { resolveTeammateGuardConfig } from "../../src/commands/teamwork/guard.js";

describe("unified mode capacity policy", () => {
  let cwd: string;
  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-capacity-"));
    installTeammateAssets(cwd);
  });
  afterEach(() => fs.rmSync(cwd, { recursive: true, force: true }));
  it.each([
    ["general", 1, 8],
    ["advisor", 3, 3],
    ["committee", 3, 3],
  ] as const)(
    "resolves %s independently of member count",
    (mode, members, capacity) => {
      expect(resolveCoordination(cwd, mode)).toMatchObject({
        defaultMembers: members,
        maxConcurrency: capacity,
      });
      const config = resolveTeammateRuntimeConfig(cwd, {}, mode);
      expect(effectiveTeammateCapacity({ config, verifiedHostCap: 32 })).toBe(
        capacity,
      );
      expect(config.guard.maxLiveTeammates).toBe(8);
    },
  );
  it("does not silently let legacy YAML cap a schema-2 project", () => {
    fs.writeFileSync(
      path.join(cwd, ".trellis/config.yaml"),
      "teamwork:\n  teammate:\n    max_concurrency: 1\n  teammate_guard:\n    max_live_teammates: 6\n",
    );
    const config = resolveTeammateRuntimeConfig(cwd, {});
    expect(config.teammate.maxConcurrency).toBe(8);
    expect(config.diagnostics).toEqual(
      expect.arrayContaining([expect.stringContaining("ignored")]),
    );
    expect(resolveTeammateGuardConfig({ cwd, env: {} }).maxLiveWorkers).toBe(8);
  });

  it("reserves only actual assignments without relaxing explicit policy limits", () => {
    const config = resolveTeammateRuntimeConfig(cwd, {});
    expect(
      effectiveTeammateCapacity({
        config,
        verifiedHostCap: 32,
        assignmentCount: 1,
      }),
    ).toBe(1);
    expect(
      effectiveTeammateCapacity({
        config,
        verifiedHostCap: 32,
        assignmentCount: 12,
      }),
    ).toBe(8);
    expect(() =>
      effectiveTeammateCapacity({
        config,
        verifiedHostCap: 32,
        requested: 9,
        assignmentCount: 1,
      }),
    ).toThrow(/exceeds verified limit/);
  });
  it("shares a configured live budget across interactive and managed entry points", () => {
    const file = path.join(cwd, ".trellis/teamwork.json");
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    json.resources.max_live_teammates = 5;
    json.resources.non_batch_reserved = 1;
    fs.writeFileSync(file, JSON.stringify(json));
    const config = resolveTeammateRuntimeConfig(cwd, {});
    expect(effectiveTeammateCapacity({ config, verifiedHostCap: 32 })).toBe(4);
    expect(resolveTeammateGuardConfig({ cwd, env: {} }).maxLiveWorkers).toBe(5);
    expect(() =>
      effectiveTeammateCapacity({ config, requested: 5, verifiedHostCap: 32 }),
    ).toThrow(/exceeds verified limit/);
  });
  it("keeps explicit environment overrides visible", () => {
    const config = resolveTeammateRuntimeConfig(
      cwd,
      { TRELLIS_TEAMWORK_TEAMMATE_MAX_CONCURRENCY: "2" },
      "general",
    );
    expect(config.teammate.maxConcurrency).toBe(2);
    expect(config.diagnostics?.join(" ")).toContain("explicitly overrides");
  });
  it("uses zero consistently to disable only the shared live budget", () => {
    const file = path.join(cwd, ".trellis/teamwork.json");
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    json.resources.max_live_teammates = 0;
    fs.writeFileSync(file, JSON.stringify(json));
    const config = resolveTeammateRuntimeConfig(cwd, {});
    expect(resolveTeammateGuardConfig({ cwd, env: {} }).maxLiveWorkers).toBe(0);
    expect(
      effectiveTeammateCapacity({
        config,
        verifiedHostCap: 32,
        assignmentCount: 12,
      }),
    ).toBe(8);
    expect(
      effectiveTeammateCapacity({
        config,
        verifiedHostCap: 2,
        assignmentCount: 12,
      }),
    ).toBe(2);
  });
  it("rejects damaged policy rather than falling back", () => {
    fs.writeFileSync(path.join(cwd, ".trellis/teamwork.json"), "{");
    expect(() => resolveTeammateRuntimeConfig(cwd, {})).toThrow();
    expect(() => resolveTeammateGuardConfig({ cwd, env: {} })).toThrow();
  });
  it("does not treat a dangling JSON policy as a missing legacy source", () => {
    const file = path.join(cwd, ".trellis/teamwork.json");
    fs.unlinkSync(file);
    fs.symlinkSync(path.join(cwd, "missing-policy.json"), file);
    expect(() => resolveTeammateRuntimeConfig(cwd, {})).toThrow(/symlink/);
    expect(() => resolveTeammateGuardConfig({ cwd, env: {} })).toThrow(
      /symlink/,
    );
  });
  it("rejects environment expansion of the frozen shared budget", () => {
    const frozen = resolveCoordination(cwd);
    expect(() =>
      assertFrozenCoordination(cwd, frozen.configDigest, frozen.snapshot, {
        mode: "general",
        maxConcurrency: 8,
        guard: { maxLiveTeammates: 0, nonBatchReserved: 0 },
      }),
    ).toThrow(/expands frozen/);
    expect(resolveTeammateRuntimeConfig(cwd, {}).sourceDigest).not.toBe(
      resolveTeammateRuntimeConfig(cwd, {
        TRELLIS_TEAMWORK_TEAMMATE_MAX_CONCURRENCY: "2",
      }).sourceDigest,
    );
  });
  it("allows only stricter resource policy after freezing", () => {
    const frozen = resolveCoordination(cwd);
    const file = path.join(cwd, ".trellis/teamwork.json");
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    json.resources.max_live_teammates = 4;
    fs.writeFileSync(file, JSON.stringify(json));
    expect(() =>
      assertFrozenCoordination(cwd, frozen.configDigest, frozen.snapshot),
    ).not.toThrow();
    json.modes.general.default_members = 2;
    fs.writeFileSync(file, JSON.stringify(json));
    expect(() =>
      assertFrozenCoordination(cwd, frozen.configDigest, frozen.snapshot),
    ).not.toThrow();
    json.modes.general.default_members = 1;
    json.resources.max_live_teammates = 0;
    fs.writeFileSync(file, JSON.stringify(json));
    expect(() =>
      assertFrozenCoordination(cwd, frozen.configDigest, frozen.snapshot),
    ).toThrow(/expanded/);
    expect(() => assertFrozenCoordination(cwd, frozen.configDigest)).toThrow(
      /changed/,
    );
  });
  it("freezes only consumed configuration semantics, not comments or another mode", () => {
    const frozen = resolveCoordination(cwd, "general");
    const runtime = resolveTeammateRuntimeConfig(cwd, {}, "general");
    const file = path.join(cwd, ".trellis/teamwork.json");
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    json.default_mode = "advisor";
    json.modes.advisor.default_members = 2;
    json.modes.advisor.max_concurrency = 4;
    fs.writeFileSync(file, JSON.stringify(json));
    fs.appendFileSync(path.join(cwd, ".trellis/config.yaml"), "\n# An unrelated annotation.\n");
    expect(resolveTeammateRuntimeConfig(cwd, {}, "general").sourceDigest).toBe(runtime.sourceDigest);
    expect(() => assertFrozenCoordination(cwd, frozen.configDigest, frozen.snapshot, {
      mode: "general", maxConcurrency: runtime.teammate.maxConcurrency, guard: runtime.guard,
    })).not.toThrow();
    json.modes.general.max_concurrency += 1;
    fs.writeFileSync(file, JSON.stringify(json));
    expect(resolveTeammateRuntimeConfig(cwd, {}, "general").sourceDigest).not.toBe(runtime.sourceDigest);
    expect(() => assertFrozenCoordination(cwd, frozen.configDigest, frozen.snapshot, {
      mode: "general", maxConcurrency: runtime.teammate.maxConcurrency, guard: runtime.guard,
    })).toThrow(/expanded/);
  });

  it.each(["mode", "live", "reserved"] as const)(
    "rejects an override that expands the current %s policy even within the frozen policy",
    (kind) => {
      const frozen = resolveCoordination(cwd);
      const file = path.join(cwd, ".trellis/teamwork.json");
      const policy = JSON.parse(fs.readFileSync(file, "utf8"));
      if (kind === "mode") policy.modes.general.max_concurrency = 4;
      if (kind === "live") policy.resources.max_live_teammates = 4;
      if (kind === "reserved") policy.resources.non_batch_reserved = 2;
      fs.writeFileSync(file, JSON.stringify(policy));
      expect(() =>
        assertFrozenCoordination(cwd, frozen.configDigest, frozen.snapshot, {
          mode: "general",
          maxConcurrency: 8,
          guard: { maxLiveTeammates: 8, nonBatchReserved: 0 },
        }),
      ).toThrow(/current|project/);
    },
  );

  it.each([false, true])(
    "reads the same commented legacy values with schema-1=%s",
    (schemaOne) => {
      const file = path.join(cwd, ".trellis/teamwork.json");
      if (schemaOne)
        fs.writeFileSync(
          file,
          JSON.stringify({
            schema_version: 1,
            default_mode: "general",
            modes: {
              general: { default_members: 1 },
              advisor: { default_members: 1 },
              committee: { default_members: 3 },
            },
          }),
        );
      else fs.unlinkSync(file);
      fs.writeFileSync(
        path.join(cwd, ".trellis/config.yaml"),
        [
          "teamwork: # old policy",
          "  teammate:",
          '    max_concurrency: "4" # local bound',
          "  teammate_guard:",
          "    max_live_teammates: 6 # live",
          "    non_batch_reserved: 1 # reserved",
          "    idle_timeout: 0 # disabled",
        ].join("\n"),
      );
      const config = resolveTeammateRuntimeConfig(cwd, {});
      expect(config).toMatchObject({
        teammate: { maxConcurrency: 4 },
        guard: { maxLiveTeammates: 6, nonBatchReserved: 1 },
      });
      expect(resolveTeammateGuardConfig({ cwd, env: {} })).toEqual({
        idleTimeoutMs: 0,
        maxLiveWorkers: 6,
      });
    },
  );

  it.each(["invalid", "unreadable"] as const)(
    "does not disguise %s project YAML as absent",
    (kind) => {
      const file = path.join(cwd, ".trellis/config.yaml");
      fs.writeFileSync(
        file,
        kind === "invalid" ? "teamwork: [" : "teamwork: {}\n",
      );
      const read = fs.readFileSync.bind(fs);
      const spy =
        kind === "unreadable"
          ? vi
              .spyOn(fs, "readFileSync")
              .mockImplementation((target, options) => {
                if (target === file)
                  throw Object.assign(new Error("permission denied"), {
                    code: "EACCES",
                  });
                return read(target, options);
              })
          : undefined;
      try {
        expect(() => resolveTeammateRuntimeConfig(cwd, {})).toThrow();
        expect(() => resolveTeammateGuardConfig({ cwd, env: {} })).toThrow();
      } finally {
        spy?.mockRestore();
      }
    },
  );

  it("ignores invalid retired YAML capacity in schema 2 while still consuming idle policy", () => {
    fs.writeFileSync(
      path.join(cwd, ".trellis/config.yaml"),
      [
        "teamwork:",
        "  teammate:",
        "    max_concurrency: old-value",
        "  teammate_guard:",
        "    max_live_teammates: old-value",
        "    non_batch_reserved: old-value",
        '    idle_timeout: "2m" # retained',
      ].join("\n"),
    );
    expect(resolveTeammateRuntimeConfig(cwd, {}).teammate.maxConcurrency).toBe(
      8,
    );
    expect(resolveTeammateGuardConfig({ cwd, env: {} })).toEqual({
      idleTimeoutMs: 120000,
      maxLiveWorkers: 8,
    });
  });

  it.each(["bad", "-1", "true", "null", "2.5"] as const)(
    "rejects an invalid active legacy capacity %s",
    (value) => {
      fs.unlinkSync(path.join(cwd, ".trellis/teamwork.json"));
      fs.writeFileSync(
        path.join(cwd, ".trellis/config.yaml"),
        `teamwork:\n  teammate_guard:\n    max_live_teammates: ${value}\n`,
      );
      expect(() => resolveTeammateRuntimeConfig(cwd, {})).toThrow(
        /non-negative integer/,
      );
      expect(() => resolveTeammateGuardConfig({ cwd, env: {} })).toThrow(
        /non-negative integer/,
      );
    },
  );
});
