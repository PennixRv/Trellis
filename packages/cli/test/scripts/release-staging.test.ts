import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const RELEASE_SCRIPT = path.resolve(__dirname, "../../scripts/release.js");
const PRE_RELEASE_ADD_PATHS = [
  ".",
  ":!docs-site",
  ":(exclude,glob).trellis/**",
  ":(exclude,glob)**/.trellis-delegation/**",
];

function git(cwd: string, ...args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf-8" });
  if (result.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
  }
  return result.stdout.trim();
}

describe("release pre-commit staging", () => {
  let tmp: string;

  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-release-stage-"));
    git(tmp, "init", "-q", "-b", "main");
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it.each([false, true])(
    "does not stage Trellis task or delegation artifacts (ignored: %s)",
    (ignored) => {
      if (ignored) {
        fs.appendFileSync(
          path.join(tmp, ".git", "info", "exclude"),
          "\n/.trellis-delegation/\n",
        );
      }
      fs.writeFileSync(path.join(tmp, "README.md"), "release change\n");
      const taskDir = path.join(tmp, ".trellis", "tasks", "active-task");
      fs.mkdirSync(taskDir, { recursive: true });
      fs.writeFileSync(path.join(taskDir, "prd.md"), "active task\n");
      const reportDir = path.join(tmp, ".trellis-delegation", "attempt");
      fs.mkdirSync(reportDir, { recursive: true });
      fs.writeFileSync(
        path.join(reportDir, "result.json"),
        '{"private":"report"}\n',
      );

      expect(fs.readFileSync(RELEASE_SCRIPT, "utf-8")).toContain(
        "git add -A -- . ':!docs-site' ':(exclude,glob).trellis/**' ':(exclude,glob)**/.trellis-delegation/**'",
      );
      git(tmp, "add", "-A", "--", ...PRE_RELEASE_ADD_PATHS);

      expect(git(tmp, "diff", "--cached", "--name-only").split("\n")).toEqual([
        "README.md",
      ]);
    },
  );

  it("ignores unstaged excluded changes when deciding whether a pre-commit exists", () => {
    git(tmp, "config", "user.email", "test@example.com");
    git(tmp, "config", "user.name", "test");
    fs.mkdirSync(path.join(tmp, ".trellis"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "docs-site"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "README.md"), "base\n");
    fs.writeFileSync(path.join(tmp, ".trellis", "task.md"), "base\n");
    fs.writeFileSync(path.join(tmp, "docs-site", "page.md"), "base\n");
    git(tmp, "add", ".");
    git(tmp, "commit", "-qm", "base");
    fs.writeFileSync(path.join(tmp, ".trellis", "task.md"), "changed\n");
    fs.writeFileSync(path.join(tmp, "docs-site", "page.md"), "changed\n");

    git(tmp, "add", "-A", "--", ...PRE_RELEASE_ADD_PATHS);

    expect(git(tmp, "diff", "--cached", "--quiet", "HEAD")).toBe("");
    expect(fs.readFileSync(RELEASE_SCRIPT, "utf-8")).toContain(
      'execSync("git diff --cached --quiet HEAD"',
    );
  });

  it.each([
    ".trellis/task.md",
    ".trellis-delegation/attempt/result.json",
    "docs-site/page.md",
  ])(
    "refuses pre-staged %s instead of committing it with the release",
    (excluded) => {
      git(tmp, "config", "user.email", "test@example.com");
      git(tmp, "config", "user.name", "test");
      fs.mkdirSync(path.dirname(path.join(tmp, excluded)), { recursive: true });
      fs.writeFileSync(path.join(tmp, "README.md"), "base\n");
      fs.writeFileSync(path.join(tmp, excluded), "base\n");
      git(tmp, "add", ".");
      git(tmp, "commit", "-qm", "base");
      fs.writeFileSync(path.join(tmp, excluded), "staged record\n");
      git(tmp, "add", excluded);

      const release = fs.readFileSync(RELEASE_SCRIPT, "utf-8");
      const guard = release.match(
        /function assertNoExcludedStagedChanges\(\) \{([\s\S]*?)\n\}/,
      )?.[1];
      if (!guard) throw new Error("release staging guard is missing");
      const command = guard.match(/execSync\(\s*"([^"]+)"/)?.[1];
      if (!command) throw new Error("release staging command is missing");
      const result = spawnSync("git", command.split(" ").slice(1), {
        cwd: tmp,
        encoding: "utf-8",
      });

      expect(result.status).toBe(1);
      expect(guard).toContain('cwd: path.resolve(CLI_DIR, "../..")');
      expect(release).toContain(
        "Refusing to release with staged .trellis/, .trellis-delegation/ or docs-site/ changes; commit approved source separately and keep runtime reports unstaged.",
      );
      expect(release.indexOf("assertNoExcludedStagedChanges();")).toBeLessThan(
        release.indexOf("git add -A -- . ':!docs-site'"),
      );
    },
  );

  it("requires a manifest for the computed target version before releasing", () => {
    const release = fs.readFileSync(RELEASE_SCRIPT, "utf-8");

    expect(release).toContain("function assertNextVersionManifest(type)");
    expect(release).toContain("Missing target migration manifest");
    expect(release.indexOf("assertNextVersionManifest(type);")).toBeLessThan(
      release.indexOf("node scripts/check-manifest-continuity.js"),
    );
  });

  it("checks both manifests and continuity on direct tag publication before any package writes", () => {
    const workflow = fs.readFileSync(
      path.resolve(__dirname, "../../../../.github/workflows/publish.yml"),
      "utf8",
    );
    const firstPublish = workflow.indexOf("run: pnpm publish");
    expect(firstPublish).toBeGreaterThan(0);
    const gate = workflow.slice(0, firstPublish);
    expect(gate).toContain("check-manifest-continuity.js --strict");
    expect(gate).toContain("release-preflight.js check-manifest");
  });

  it("pushes the exact release tag rather than every local tag", () => {
    const release = fs.readFileSync(RELEASE_SCRIPT, "utf-8");

    expect(release).toContain('"refs/tags/v${version}"');
    expect(release).not.toContain('git push origin "HEAD:${branch}" --tags');
  });

  it("publishes to the branch when an existing tag has the same name", () => {
    const remote = path.join(tmp, "remote.git");
    git(tmp, "init", "--bare", "-q", remote);
    git(tmp, "config", "user.email", "test@example.com");
    git(tmp, "config", "user.name", "test");
    fs.writeFileSync(path.join(tmp, "README.md"), "first\n");
    git(tmp, "add", "README.md");
    git(tmp, "commit", "-qm", "first");
    git(tmp, "branch", "-m", "v0.7.1");
    git(tmp, "tag", "v0.7.1");
    git(tmp, "remote", "add", "origin", remote);
    git(
      tmp,
      "push",
      "-q",
      "origin",
      "HEAD:refs/heads/v0.7.1",
      "refs/tags/v0.7.1",
    );
    fs.writeFileSync(path.join(tmp, "README.md"), "release\n");
    git(tmp, "commit", "-qam", "release");
    git(tmp, "tag", "v0.7.1-beta.6");

    const release = fs.readFileSync(RELEASE_SCRIPT, "utf-8");
    const branchQuery = release.match(
      /function currentBranch\(\)\s*\{\s*return output\("([^"]+)"\)/,
    );
    if (!branchQuery) throw new Error("release branch query is missing");
    const branchArgs = branchQuery[1].split(" ").slice(1);
    const branch = git(tmp, ...branchArgs);
    expect(branch).toBe("v0.7.1");
    const command = release.match(/run\(`(git push origin [^`]+)`\);/);
    if (!command) throw new Error("release push command is missing");
    const tokens = command[1]
      .replaceAll("${branch}", branch)
      .replaceAll("${version}", "0.7.1-beta.6")
      .match(/[^\s"]+/g);
    if (!tokens) throw new Error("release push command is empty");
    const [executable, ...args] = tokens;
    const result = spawnSync(executable, args, { cwd: tmp, encoding: "utf-8" });
    expect(result.status, result.stderr).toBe(0);
    const head = git(tmp, "rev-parse", "HEAD");
    expect(
      git(tmp, "--git-dir", remote, "rev-parse", "refs/heads/v0.7.1"),
    ).toBe(head);
    expect(
      git(tmp, "--git-dir", remote, "rev-parse", "refs/tags/v0.7.1-beta.6"),
    ).toBe(head);
  });
});
