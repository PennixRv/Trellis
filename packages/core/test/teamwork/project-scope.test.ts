import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  createTeamworkSession,
  readTeamworkEvents,
  resolveTeamworkSession,
  projectKey,
  eventsPath,
  ensureBucketMarker,
} from "../../src/teamwork/index.js";
import { setupTeamworkSessionTmp, type TmpEnv } from "./setup.js";
import { listSessionIdsInProject } from "../../src/teamwork/internal/store/paths.js";

describe("project identity and historical buckets", () => {
  let env: TmpEnv;
  let child: string;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    child = path.join(env.projectDir, "child");
    fs.mkdirSync(child);
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  it("discovers the same valid dot-prefixed names accepted by creation", async () => {
    await createTeamworkSession({ sessionId: ".visible", by: "main" });
    expect(listSessionIdsInProject(projectKey(env.projectDir))).toContain(".visible");
  });

  function legacy(
    name: string,
    cwd: string,
    by: string,
    marker = true,
  ): string {
    const bucket = path
      .resolve(cwd)
      .replace(/[\\/_]/g, "-")
      .replace(/[^A-Za-z0-9.-]/g, "-");
    if (marker) ensureBucketMarker(bucket);
    const file = eventsPath(name, bucket);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        kind: "create",
        seq: 1,
        ts: "2026-01-01T00:00:00Z",
        by,
        cwd,
        description: "中文".repeat(3000),
      }) + "\n",
    );
    return bucket;
  }

  it("does not redirect later project creation after a global session lookup", async () => {
    await createTeamworkSession({ sessionId: "global", by: "global", scope: "global" });
    await readTeamworkEvents({ sessionId: "global", scope: "global" });
    expect(process.env.TRELLIS_TEAMWORK_PROJECT).toBeUndefined();
    await createTeamworkSession({ sessionId: "local", by: "local" });
    expect(fs.existsSync(eventsPath("local", projectKey(env.projectDir)))).toBe(true);
    expect(fs.existsSync(eventsPath("local", "_global"))).toBe(false);
  });

  it("keeps an explicit ambient bucket unchanged when another cwd is queried", async () => {
    await createTeamworkSession({ sessionId: "root", by: "root" });
    await createTeamworkSession({ sessionId: "child", by: "child", cwd: child });
    const bucket = projectKey(env.projectDir);
    process.env.TRELLIS_TEAMWORK_PROJECT = bucket;
    expect((await readTeamworkEvents({ sessionId: "child", cwd: child }))[0]?.by).toBe("child");
    expect(process.env.TRELLIS_TEAMWORK_PROJECT).toBe(bucket);
    expect((await readTeamworkEvents({ sessionId: "root" }))[0]?.by).toBe("root");
  });

  it("honors explicit child cwd without scope, even with an ambient root bucket", async () => {
    await createTeamworkSession({ sessionId: "same", by: "root" });
    await createTeamworkSession({ sessionId: "same", by: "child", cwd: child });
    process.env.TRELLIS_TEAMWORK_PROJECT = projectKey(env.projectDir);
    const fromChild = await readTeamworkEvents({
      sessionId: "same",
      cwd: child,
    });
    expect(fromChild[0]?.by).toBe("child");
    expect(
      (
        await readTeamworkEvents({
          sessionId: "same",
          cwd: env.projectDir,
        })
      )[0]?.by,
    ).toBe("root");
    expect(() =>
      resolveTeamworkSession({
        sessionId: "same",
        cwd: path.join(env.tmpDir, "missing"),
      }),
    ).toThrow(/not found/);
  });

  it("treats explicit cwd as project scope instead of choosing a global homonym", async () => {
    await createTeamworkSession({
      sessionId: "homonym",
      by: "global",
      scope: "global",
    });
    await expect(
      readTeamworkEvents({
        sessionId: "homonym",
        cwd: child,
      }),
    ).rejects.toThrow(/not found/);
    await createTeamworkSession({
      sessionId: "homonym",
      by: "unrelated",
      cwd: env.projectDir,
    });
    await expect(
      readTeamworkEvents({
        sessionId: "homonym",
        cwd: child,
      }),
    ).rejects.toThrow(/not found/);
    await createTeamworkSession({
      sessionId: "homonym",
      by: "child",
      cwd: child,
    });
    expect(
      (
        await readTeamworkEvents({
          sessionId: "homonym",
          cwd: child,
        })
      )[0]?.by,
    ).toBe("child");
    expect(
      (
        await readTeamworkEvents({
          sessionId: "homonym",
          cwd: child,
          scope: "global",
        })
      )[0]?.by,
    ).toBe("global");
    await expect(
      readTeamworkEvents({
        sessionId: "homonym",
      }),
    ).rejects.toThrow(/global and project scopes/);
  });

  it("does not attach creation to a differently owned session in a lossy bucket", async () => {
    const first = path.join(env.tmpDir, "a_b");
    const other = path.join(env.tmpDir, "a-b");
    fs.mkdirSync(first);
    fs.mkdirSync(other);
    await createTeamworkSession({
      sessionId: "occupied",
      by: "first",
      cwd: first,
    });
    expect(projectKey(first)).toBe(projectKey(other));
    const file = eventsPath("occupied", projectKey(first));
    const before = fs.readFileSync(file);
    await expect(
      createTeamworkSession({
        sessionId: "occupied",
        by: "other",
        cwd: other,
      }),
    ).rejects.toThrow(/already exists/);
    await expect(
      readTeamworkEvents({
        sessionId: "occupied",
        cwd: other,
      }),
    ).rejects.toThrow(/not found/);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(
      (
        await readTeamworkEvents({
          sessionId: "occupied",
          cwd: other,
          projectKey: projectKey(first),
        })
      )[0]?.by,
    ).toBe("first");
  });

  it("creates the same bucket through absolute/relative aliases and real cd", async () => {
    const alias = path.join(env.tmpDir, "alias");
    fs.symlinkSync(
      child,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    await createTeamworkSession({
      sessionId: "alias",
      by: "owner",
      cwd: alias,
    });
    expect(projectKey(alias)).toBe(projectKey(child));
    expect(projectKey(path.join("..", "alias"))).toBe(projectKey(child));
    vi.mocked(process.cwd).mockReturnValue(child);
    expect((await readTeamworkEvents({ sessionId: "alias" }))[0]?.by).toBe(
      "owner",
    );
    expect(() =>
      resolveTeamworkSession({
        sessionId: "alias",
        cwd: alias,
        forCreate: true,
      }),
    ).not.toThrow();
    await expect(
      createTeamworkSession({
        sessionId: "alias",
        by: "duplicate",
        cwd: alias,
      }),
    ).rejects.toThrow(/already exists/);
  });

  it("locates the right old alias bucket among multiple roots without moving it", async () => {
    const other = path.join(env.tmpDir, "other");
    const alias = path.join(env.tmpDir, "old-alias");
    fs.mkdirSync(other);
    fs.symlinkSync(
      child,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const oldBucket = legacy("old", alias, "child-owner");
    legacy("old", other, "other-owner");
    for (const cwd of [alias, child]) {
      for (const scope of [undefined, "project"] as const) {
        const ref = resolveTeamworkSession({ sessionId: "old", cwd, scope });
        expect(ref.project).toBe(oldBucket);
        expect(
          (
            await readTeamworkEvents({
              sessionId: "old",
              cwd,
              scope,
            })
          )[0]?.by,
        ).toBe("child-owner");
      }
    }
    expect(fs.existsSync(eventsPath("old", projectKey(child)))).toBe(false);
    await expect(
      createTeamworkSession({
        sessionId: "old",
        by: "duplicate",
        cwd: child,
      }),
    ).rejects.toThrow(/already exists/);
  });

  it("rejects two historical buckets for the same physical owner", () => {
    const aliases = ["alias-a", "alias-b"].map((name) =>
      path.join(env.tmpDir, name),
    );
    for (const alias of aliases) {
      fs.symlinkSync(
        child,
        alias,
        process.platform === "win32" ? "junction" : "dir",
      );
      legacy("dupe", alias, alias);
    }
    expect(() =>
      resolveTeamworkSession({
        sessionId: "dupe",
        cwd: child,
        scope: "project",
      }),
    ).toThrow(/multiple project buckets/);
  });

  it("keeps missing-directory and markerless legacy queries usable", async () => {
    const removed = path.join(env.tmpDir, "removed-project");
    const bucket = legacy("removed", removed, "historical-owner", false);
    expect(fs.existsSync(removed)).toBe(false);
    expect(
      resolveTeamworkSession({
        sessionId: "removed",
        cwd: removed,
        scope: "project",
      }).project,
    ).toBe(bucket);
    expect(
      (
        await readTeamworkEvents({
          sessionId: "removed",
          cwd: removed,
        })
      )[0]?.by,
    ).toBe("historical-owner");
  });

  it("retains unique cross-project lookup and rejects genuinely ambiguous roots", async () => {
    await createTeamworkSession({
      sessionId: "unique",
      by: "child",
      cwd: child,
    });
    expect((await readTeamworkEvents({ sessionId: "unique" }))[0]?.by).toBe(
      "child",
    );
    delete process.env.TRELLIS_TEAMWORK_PROJECT;
    const other = path.join(env.tmpDir, "other");
    fs.mkdirSync(other);
    await createTeamworkSession({
      sessionId: "unique",
      by: "other",
      cwd: other,
    });
    expect(() => resolveTeamworkSession({ sessionId: "unique" })).toThrow(
      /multiple project buckets/,
    );
  });
});
