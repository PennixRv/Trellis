import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  readTeamworkEvents,
  resolveTeamworkSession,
} from "@pennixrv/trellis-core/teamwork";
import { createTeamworkSession } from "../../src/commands/teamwork/create.js";
import { teamworkSessionMessages } from "../../src/commands/teamwork/messages.js";
import { teamworkSessionList } from "../../src/commands/teamwork/list.js";
import { teamworkSessionPrune } from "../../src/commands/teamwork/rm.js";
import {
  ensureBucketMarker,
  eventsPath,
  projectKey,
} from "../../src/commands/teamwork/store/paths.js";

describe("CLI and SDK project identity", () => {
  let tmp: string;
  let root: string;
  let child: string;
  let logs: string[];
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-cli-scope-"));
    root = path.join(tmp, "root");
    child = path.join(root, "child");
    fs.mkdirSync(child, { recursive: true });
    vi.stubEnv("TRELLIS_TEAMWORK_ROOT", path.join(tmp, "teamwork"));
    vi.stubEnv("TRELLIS_TEAMWORK_PROJECT", "");
    vi.spyOn(process, "cwd").mockReturnValue(root);
    logs = [];
    vi.spyOn(console, "log").mockImplementation((text: unknown) =>
      logs.push(String(text)),
    );
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("reads the same child owner through explicit SDK cwd and actual CLI cd", async () => {
    await createTeamworkSession("same", { by: "root", quiet: true });
    await createTeamworkSession("same", {
      by: "child",
      cwd: child,
      quiet: true,
    });
    expect(
      (await readTeamworkEvents({ sessionId: "same", cwd: child }))[0]?.by,
    ).toBe("child");
    delete process.env.TRELLIS_TEAMWORK_PROJECT;
    vi.mocked(process.cwd).mockReturnValue(child);
    await teamworkSessionMessages("same", { raw: true });
    expect(logs.map((line) => (JSON.parse(line) as { by: string }).by)).toEqual(
      ["child"],
    );
  });

  it("rejects a corrupt session summary instead of presenting an unchecked prefix as complete", async () => {
    await createTeamworkSession("bad-summary", { by: "main", quiet: true });
    fs.appendFileSync(eventsPath("bad-summary"), '{"seq":2,"kind":"message"');
    await expect(teamworkSessionList({ json: true })).rejects.toThrow(
      "event log",
    );
    expect(logs).toEqual([]);
  });

  it("lists valid dot-prefixed sessions without treating them as private storage markers", async () => {
    await createTeamworkSession(".visible", { by: "main", quiet: true });
    await teamworkSessionList({ json: true });
    expect(JSON.parse(logs.at(-1) ?? "[]")).toMatchObject([
      { name: ".visible" },
    ]);
  });

  it("creates via a relative alias and reads from its physical directory", async () => {
    const alias = path.join(tmp, "alias");
    fs.symlinkSync(
      child,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    await createTeamworkSession("alias", {
      by: "owner",
      cwd: "../alias",
      quiet: true,
    });
    expect(projectKey(alias)).toBe(projectKey(child));
    const ref = resolveTeamworkSession({ sessionId: "alias", cwd: child });
    expect(ref.project).toBe(projectKey(child));
    expect(
      (await readTeamworkEvents({ sessionId: "alias", cwd: child }))[0]?.cwd,
    ).toBe(fs.realpathSync(child));
    delete process.env.TRELLIS_TEAMWORK_PROJECT;
    vi.mocked(process.cwd).mockReturnValue(child);
    await teamworkSessionMessages("alias", { raw: true });
    expect(logs.map((line) => (JSON.parse(line) as { by: string }).by)).toEqual(
      ["owner"],
    );
  });

  it("reads legacy alias ownership among multiple buckets through the shared resolver", async () => {
    const alias = path.join(tmp, "legacy-alias");
    fs.symlinkSync(
      child,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    for (const [cwd, by] of [
      [alias, "old-child"],
      [root, "old-root"],
    ]) {
      const bucket = path
        .resolve(cwd)
        .replace(/[\\/_]/g, "-")
        .replace(/[^A-Za-z0-9.-]/g, "-");
      ensureBucketMarker(bucket);
      const file = eventsPath("old", bucket);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(
        file,
        JSON.stringify({
          kind: "create",
          seq: 1,
          ts: "2026-01-01T00:00:00Z",
          by,
          cwd,
        }) + "\n",
      );
    }
    vi.mocked(process.cwd).mockReturnValue(child);
    await teamworkSessionList({ json: true });
    const listed = JSON.parse(logs.join("\n")) as {
      name: string;
      project: string;
    }[];
    expect(listed.map((session) => session.name)).toEqual(["old"]);
    logs.length = 0;
    await teamworkSessionMessages("old", { raw: true });
    expect(logs.map((line) => (JSON.parse(line) as { by: string }).by)).toEqual(
      ["old-child"],
    );
  });

  it.each(["current", "historical"])(
    "filters each session in a mixed-owner %s bucket for list and scoped prune previews",
    async (spelling) => {
      const ours = path.join(tmp, "a_b");
      const theirs = path.join(tmp, "a-b");
      fs.mkdirSync(ours);
      fs.mkdirSync(theirs);
      expect(projectKey(ours)).toBe(projectKey(theirs));
      const bucket =
        spelling === "current" ? projectKey(ours) : "historical-mixed";
      ensureBucketMarker(bucket);
      for (const [name, cwd] of [
        ["ours", ours],
        ["theirs", theirs],
      ]) {
        const file = eventsPath(name, bucket);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(
          file,
          JSON.stringify({
            kind: "create",
            seq: 1,
            ts: "2026-01-01T00:00:00Z",
            by: name,
            cwd,
          }) + "\n",
        );
      }
      const foreignFile = eventsPath("theirs", bucket);
      const original = fs.readFileSync(foreignFile);
      vi.mocked(process.cwd).mockReturnValue(ours);
      await teamworkSessionList({ json: true });
      expect(
        (JSON.parse(logs.join("\n")) as { name: string }[]).map((s) => s.name),
      ).toEqual(["ours"]);
      const preview = await teamworkSessionPrune({
        scope: "project",
        all: true,
        dryRun: true,
      });
      expect(preview?.candidates.map((s) => s.name)).toEqual(["ours"]);
      expect(preview?.removed).toBe(0);
      expect(fs.readFileSync(foreignFile)).toEqual(original);

      delete process.env.TRELLIS_TEAMWORK_PROJECT;
      logs.length = 0;
      await teamworkSessionList({ allProjects: true, json: true });
      expect(
        (JSON.parse(logs.join("\n")) as { name: string }[])
          .map((s) => s.name)
          .sort(),
      ).toEqual(["ours", "theirs"]);
      const unscoped = await teamworkSessionPrune({ all: true, dryRun: true });
      expect(unscoped?.candidates.map((s) => s.name).sort()).toEqual([
        "ours",
        "theirs",
      ]);

      process.env.TRELLIS_TEAMWORK_PROJECT = bucket;
      logs.length = 0;
      await teamworkSessionList({ json: true });
      expect(
        (JSON.parse(logs.join("\n")) as { name: string }[])
          .map((s) => s.name)
          .sort(),
      ).toEqual(["ours", "theirs"]);
      const pinned = await teamworkSessionPrune({
        scope: "project",
        all: true,
        dryRun: true,
      });
      expect(pinned?.candidates.map((s) => s.name).sort()).toEqual([
        "ours",
        "theirs",
      ]);
      expect(fs.readFileSync(foreignFile)).toEqual(original);
    },
  );

  it("preserves markerless current-bucket discovery and the bounded old identity fallback", async () => {
    const bucket = projectKey(root);
    const file = eventsPath("old", bucket);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(
      file,
      JSON.stringify({
        kind: "create",
        seq: 1,
        ts: "2026-01-01T00:00:00Z",
        by: "old",
      }) + "\n",
    );
    await teamworkSessionList({ json: true });
    expect(
      (JSON.parse(logs.join("\n")) as { name: string }[]).map((s) => s.name),
    ).toEqual(["old"]);
    expect(
      (await readTeamworkEvents({ sessionId: "old", cwd: root }))[0]?.by,
    ).toBe("old");
  });
});
