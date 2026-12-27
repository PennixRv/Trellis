import fs from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createTeamworkSession, readTeamworkEvents, sendMessage } from "../../src/teamwork/index.js";
import {
  assertSafeName,
  sessionDir,
  isSafeName,
  listSessionIdsInProject,
  projectDir,
  projectKey,
  eventsPath,
  workerFile,
} from "../../src/teamwork/internal/store/paths.js";
import { setupTeamworkSessionTmp, type TmpEnv } from "./setup.js";

describe("sessionId name path-traversal guard", () => {
  let env: TmpEnv;
  beforeEach(() => {
    env = setupTeamworkSessionTmp();
    vi.spyOn(process, "cwd").mockReturnValue(env.projectDir);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    env.cleanup();
  });

  const traversal = ["..", ".", "../x", "../../x", "a/b", "a\\b", "x/../y"];

  it("assertSafeName rejects traversal and separators", () => {
    for (const bad of traversal) {
      expect(() => assertSafeName(bad)).toThrow(/Invalid Teamwork Session name/);
    }
  });

  it("assertSafeName accepts valid Teamwork Session names", () => {
    for (const ok of ["a", "chat-only", "ch1", "legacy_thread", "a.b", "R"]) {
      expect(() => assertSafeName(ok)).not.toThrow();
    }
  });

  it("sessionDir throws instead of resolving outside the store", () => {
    expect(() => sessionDir("../../escape")).toThrow(/Invalid Teamwork Session name/);
    expect(() => projectDir("../../escape")).toThrow(/Invalid project bucket name/);
    expect(() => workerFile("session", "worker", "../../escape")).toThrow(/Invalid worker file suffix name/);
  });

  it.each([
    "bucket",
    "session",
    "events",
    "events-hardlink",
    "events-directory",
  ] as const)(
    "refuses a storage %s alias instead of giving the same evidence another lock identity",
    async (alias) => {
      await createTeamworkSession({ sessionId: "original", by: "main" });
      const project = projectKey(env.projectDir);
      const originalDir = sessionDir("original", project);
      const file = eventsPath("original", project);
      const original = fs.readFileSync(file);
      let sessionId = "original";
      let bucket = project;
      if (alias === "bucket") {
        bucket = "alias-bucket";
        fs.symlinkSync(projectDir(project), projectDir(bucket), "dir");
      } else if (alias === "session") {
        sessionId = "alias";
        fs.symlinkSync(originalDir, sessionDir(sessionId, project), "dir");
      } else {
        const saved = `${file}.original`;
        fs.renameSync(file, saved);
        if (alias === "events-directory") fs.mkdirSync(file);
        else if (alias === "events-hardlink") fs.linkSync(saved, file);
        else fs.symlinkSync(saved, file);
      }
      await expect(
        readTeamworkEvents({ sessionId, projectKey: bucket }),
      ).rejects.toThrow(/alias|symlink/);
      await expect(
        sendMessage({
          sessionId,
          projectKey: bucket,
          by: "main",
          text: "do not write",
        }),
      ).rejects.toThrow(/alias|symlink/);
      expect(
        fs
          .readFileSync(
            alias === "events-directory" ? `${file}.original` : file,
          )
          .equals(original),
      ).toBe(true);
      expect(fs.readdirSync(originalDir)).not.toContain("alias.lock");
    },
  );

  it("allows an explicitly selected storage root alias without aliasing session names", async () => {
    await createTeamworkSession({ sessionId: "original", by: "main" });
    const root = process.env.TRELLIS_TEAMWORK_ROOT;
    if (!root) throw new Error("missing test root");
    const alias = path.join(env.tmpDir, "root-alias");
    fs.symlinkSync(root, alias, "dir");
    process.env.TRELLIS_TEAMWORK_ROOT = alias;
    await sendMessage({
      sessionId: "original",
      by: "main",
      text: "same root and lock",
    });
    expect(
      (await readTeamworkEvents({ sessionId: "original" })).at(-1)?.text,
    ).toBe("same root and lock");
  });

  it("listSessionIdsInProject skips legacy dirs with pre-validation names", async () => {
    await createTeamworkSession({ sessionId: "good-one", by: "main" });

    // A dir created before name validation existed. Returning it would make
    // the watcher's sessionDir/eventsPath calls throw mid-discovery.
    const bucket = projectDir();
    const legacyDir = path.join(bucket, "坏 名字");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "events.jsonl"), "");

    const names = listSessionIdsInProject(path.basename(bucket));
    expect(names).toContain("good-one");
    expect(names).not.toContain("坏 名字");
    for (const name of names) expect(isSafeName(name)).toBe(true);
  });

  it("createTeamworkSession --force cannot delete a directory outside the store", async () => {
    // A user directory that lives outside the sessionId store, reachable via `..`.
    const victim = path.join(env.tmpDir, "victim");
    fs.mkdirSync(victim, { recursive: true });
    const marker = path.join(victim, "keep.txt");
    fs.writeFileSync(marker, "important");

    // Without the guard, `../../victim` would let path.join resolve out of
    // the store and force-wipe delete it. The guard throws before any path
    // resolution, so the external directory is never reached.
    await expect(
      createTeamworkSession({ sessionId: "../../victim", by: "main", force: true }),
    ).rejects.toThrow(/Invalid Teamwork Session name/);

    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.readFileSync(marker, "utf-8")).toBe("important");
  });
});
