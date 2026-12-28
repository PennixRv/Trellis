#!/usr/bin/env node
/**
 * Release orchestrator for the CLI + core pair.
 *
 * This keeps package.json as a thin command table while the release sequence
 * stays in one place:
 *   manifest/docs guards -> tests -> pre-release commit -> synchronized bump
 *   -> version check -> version commit -> tag -> push
 */
import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { computeNext } from "./bump-versions.js";
import { checkSubmodules } from "./release-preflight.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI_DIR = path.resolve(__dirname, "..");

const RELEASE_TYPES = new Set([
  "patch",
  "minor",
  "major",
  "beta",
  "rc",
  "promote",
]);

function fail(message) {
  console.error(`x ${message}`);
  process.exit(1);
}

function run(command, options = {}) {
  execSync(command, {
    cwd: options.cwd ?? CLI_DIR,
    env: process.env,
    stdio: options.capture ? ["pipe", "pipe", "pipe"] : "inherit",
    encoding: "utf-8",
  });
}

function output(command, options = {}) {
  return execSync(command, {
    cwd: options.cwd ?? CLI_DIR,
    env: process.env,
    stdio: ["pipe", "pipe", "pipe"],
    encoding: "utf-8",
  }).trim();
}

function hasGitDiff() {
  try {
    execSync("git diff --cached --quiet HEAD", {
      cwd: CLI_DIR,
      stdio: ["pipe", "pipe", "pipe"],
    });
    return false;
  } catch (error) {
    if (error.status === 1) return true;
    throw error;
  }
}

function assertNoExcludedStagedChanges() {
  try {
    execSync(
      "git diff --cached --quiet HEAD -- .trellis .trellis-delegation docs-site",
      {
        cwd: path.resolve(CLI_DIR, "../.."),
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
  } catch (error) {
    if (error.status === 1) {
      fail(
        "Refusing to release with staged .trellis/, .trellis-delegation/ or docs-site/ changes; commit approved source separately and keep runtime reports unstaged.",
      );
    }
    throw error;
  }
}

function docsGuard(type) {
  if (type === "beta" || type === "rc" || type === "promote") {
    run(`node scripts/check-docs-changelog.js --type ${type}`);
  }
}

function assertNextVersionManifest(type) {
  const current = JSON.parse(
    fs.readFileSync(path.join(CLI_DIR, "package.json"), "utf-8"),
  ).version;
  const next = computeNext(current, type);
  const manifestPath = path.join(
    CLI_DIR,
    "src",
    "migrations",
    "manifests",
    `${next}.json`,
  );
  if (!fs.existsSync(manifestPath)) {
    fail(
      `Missing target migration manifest: ${path.relative(CLI_DIR, manifestPath)}. ` +
        "Create it before releasing so trellis update has a complete version chain.",
    );
  }
}

const PRERELEASE_TYPES = new Set(["beta", "rc"]);

function currentBranch() {
  return output("git branch --show-current") || "HEAD";
}

/**
 * Refuse to release from a branch whose name does not match the release type.
 *
 * Both push forms used here are silent when the branch is wrong, which is why
 * this runs before any commit or tag:
 *
 * - Stable pushed `main`, meaning the *local main ref*. Releasing from any
 *   other branch pushed an unchanged `main` while still publishing the tag —
 *   the tag exists, the code never lands.
 * - Prerelease pushed `HEAD`, which git resolves to a remote branch of the
 *   same name. Releasing from a sync or topic branch created that branch on
 *   the remote and left the real release line without its version bump, so
 *   the next release from it computed the wrong next version. Hit for real on
 *   v0.7.0-beta.2, released from `sync/v0.7-beta-0.6.13`.
 */
function assertBranchMatchesType(type, branch) {
  if (branch === "HEAD") {
    fail("detached HEAD: check out the release branch before releasing");
  }
  if (PRERELEASE_TYPES.has(type)) {
    if (branch === "main") {
      fail(`${type} releases do not come from main (on "${branch}")`);
    }
    return;
  }
  if (branch !== "main") {
    fail(
      `${type} releases come from main, not "${branch}". ` +
        `Merge this branch into main first, or use release:beta / release:rc.`,
    );
  }
}

/**
 * Confirm the tag commit is reachable from the branch we just pushed.
 *
 * The push itself exits 0 in the failure modes above, so success is only
 * observable after the fact.
 */
function assertPushLanded(branch, tag) {
  run("git fetch origin --quiet");
  try {
    run(`git merge-base --is-ancestor "${tag}" "origin/${branch}"`, {
      capture: true,
    });
  } catch {
    fail(
      `tag ${tag} is not reachable from origin/${branch} after push. ` +
        `The tag may already be published — inspect before re-running.`,
    );
  }
}

function main() {
  const [type = "patch"] = process.argv.slice(2);
  if (!RELEASE_TYPES.has(type)) {
    fail(`usage: release.js <patch|minor|major|beta|rc|promote>`);
  }

  const branch = currentBranch();
  assertBranchMatchesType(type, branch);
  console.log(`releasing ${type} from branch "${branch}"`);

  assertNextVersionManifest(type);
  checkSubmodules();
  run("node scripts/check-manifest-continuity.js --strict");
  docsGuard(type);
  assertNoExcludedStagedChanges();
  run("pnpm build");
  run("pnpm test");

  // Exclude task/workspace and delegation records from the pre-release sweep:
  // (parallel in-progress work, runtime artifacts) must never be swept into
  // "chore: pre-release updates" (#303). Staging .trellis/ only ever goes
  // through safe_commit.py's precise allowlist, never a blanket `git add -A`.
  run(
    "git add -A -- . ':!docs-site' ':(exclude,glob).trellis/**' ':(exclude,glob)**/.trellis-delegation/**'",
    {
      cwd: path.resolve(CLI_DIR, "../.."),
    },
  );
  if (hasGitDiff()) {
    run("git commit -m 'chore: pre-release updates'");
  }

  const version = output(`node scripts/bump-versions.js ${type}`);
  run("node scripts/release-preflight.js check-versions");
  run("node scripts/release-preflight.js check-manifest");
  run(
    "git add package.json ../core/package.json ../paseo-adapter/package.json",
  );
  run(`git commit -m "${version}"`);
  run(`git tag "v${version}"`);
  // Fully qualify the target: release branches can share a name with a stable tag.
  run(`git push origin "HEAD:refs/heads/${branch}" "refs/tags/v${version}"`);
  assertPushLanded(branch, `v${version}`);
}

main();
