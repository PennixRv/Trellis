#!/usr/bin/env node
/**
 * Shared release / publish preflight.
 *
 * One source of truth for:
 *   1. Version match between `@pennixrv/trellis` and
 *      `@pennixrv/trellis-core`, the Paseo adapter (and the current git tag when checked from
 *      a tag context).
 *   2. The npm dist-tag derived from the shared version (`beta`, `rc`,
 *      `alpha`, or `latest`).
 *   3. An idempotent publish plan that checks npm for each package + version
 *      and reports whether a fresh publish is needed.
 *
 * Used by both `packages/cli` release scripts (humans) and
 * `.github/workflows/publish.yml` (CI) so the rules cannot drift.
 *
 * Commands:
 *   check-versions [--require-tag]   Verify core/cli (and optional GITHUB_REF
 *                                    tag) all agree on the exact version.
 *   npm-tag                          Print the computed npm dist-tag.
 *   publish-plan [--json|--github]   Decide which packages still need a
 *                                    publish. Idempotent: if a package
 *                                    version already exists on npm it is
 *                                    skipped (but version mismatches still
 *                                    fail loudly).
 *   verify-packed-cli                Pack the CLI and assert its dependency
 *                                    on @pennixrv/trellis-core resolves
 *                                    to the exact shared version (not
 *                                    "workspace:*" or a loose range).
 *   verify-npm [--package all|core|cli|adapter]
 *                                    Verify the published package version and
 *                                    dist-tag are visible on the public npm
 *                                    registry. Used after CI publish so a
 *                                    registry visibility problem fails the
 *                                    release pipeline instead of being fixed
 *                                    by a local publish.
 *
 * Idempotency rule: a CI rerun on the same tag must not republish an
 * already-published version, but must also never silently paper over a
 * version/tag mismatch. Version equality is checked first; npm existence
 * decides per-package skip.
 */
import { execFileSync, execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "../../..");
const CORE_PKG = path.join(REPO_ROOT, "packages/core/package.json");
const CLI_PKG = path.join(REPO_ROOT, "packages/cli/package.json");
const ADAPTER_PKG = path.join(REPO_ROOT, "packages/paseo-adapter/package.json");

const RED = "\x1b[31m";
const YELLOW = "\x1b[33m";
const GREEN = "\x1b[32m";
const DIM = "\x1b[2m";
const RESET = "\x1b[0m";

export function checkSubmodules(repoRoot = REPO_ROOT) {
  const status = execFileSync("git", ["submodule", "status", "--recursive"], {
    cwd: repoRoot, encoding: "utf-8",
  });
  if (status.split("\n").some((line) => line && line[0] !== " ")) {
    throw new Error("Submodules must be initialized, clean and match committed pointers before release");
  }
  execFileSync("git", ["submodule", "foreach", "--recursive", "--quiet",
    'git fetch --prune origin --quiet && test -n "$(git for-each-ref --contains HEAD --format="%(refname)" refs/remotes/origin/)"',
  ], { cwd: repoRoot, stdio: "pipe" });
}

function readJSON(p) {
  return JSON.parse(fs.readFileSync(p, "utf-8"));
}

function readVersions() {
  const core = readJSON(CORE_PKG);
  const cli = readJSON(CLI_PKG);
  const adapter = readJSON(ADAPTER_PKG);
  return {
    coreName: core.name,
    coreVersion: core.version,
    cliName: cli.name,
    cliVersion: cli.version,
    adapterName: adapter.name,
    adapterVersion: adapter.version,
  };
}

function tagVersionFromEnv() {
  // GITHUB_REF for `push: tags: v*` looks like `refs/tags/v0.6.0-beta.12`.
  // GITHUB_REF_NAME on `release.published` is the tag name.
  const ref = process.env.GITHUB_REF_NAME || process.env.GITHUB_REF || "";
  const m = ref.match(/^(?:refs\/tags\/)?v(\d+\.\d+\.\d+(?:-[A-Za-z0-9.+-]+)?)$/);
  return m ? m[1] : null;
}

export function computeNpmTag(version) {
  if (/-beta\./.test(version)) return "beta";
  if (/-rc\./.test(version)) return "rc";
  if (/-alpha\./.test(version)) return "alpha";
  return "latest";
}

export function npmVersionMatches(raw, version) {
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return false;
  }
  return (
    parsed === version ||
    (Array.isArray(parsed) && parsed.length === 1 && parsed[0] === version)
  );
}

export function npmVersionValue(value) {
  return Array.isArray(value) && value.length === 1 ? value[0] : value;
}

export const registry = "https://registry.npmjs.org/";

export function npmVersions(pkgName) {
  const result = npmView(pkgName, "versions");
  const versions = Array.isArray(result) ? result : [result];
  if (!versions.length || !versions.every(v => typeof v === "string" &&
      /^\d+\.\d+\.\d+(?:-[a-zA-Z0-9.-]+)?(?:\+[a-zA-Z0-9.-]+)?$/.test(v)))
    throw new Error(`Unknown registry state for ${pkgName}`);
  return versions;
}

export function npmVersionExists(pkgName, version) {
  return npmVersions(pkgName).includes(version);
}

export function npmView(spec, field) {
  if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:@[a-zA-Z0-9._+-]+)?$/.test(spec))
    throw new Error("Invalid npm release spec");
  return npmJson(["view", spec, field]);
}

function npmJson(args, cwd) {
  args.push("--json", "--prefer-online", `--registry=${registry}`);
  const options = { cwd, encoding: "utf-8", stdio: ["pipe", "pipe", "pipe"], timeout: 30_000 };
  const out = (process.platform === "win32"
    ? execSync(`npm ${args.join(" ")}`, options)
    : execFileSync("npm", args, options)).trim();
  return out ? JSON.parse(out) : null;
}

export function withPublishedArchive(name, version, inspect) {
  const spec = `${name}@${version}`;
  const dist = npmVersionValue(npmView(spec, "dist"));
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-published-"));
  try {
    const packages = Object.values(npmJson(["pack", spec, "--ignore-scripts"], tmp));
    const pkg = packages?.[0];
    if (packages?.length !== 1 || pkg?.name !== name || pkg?.version !== version ||
        pkg.filename !== `${name.slice(1).replace("/", "-")}-${version}.tgz` ||
        dist?.tarball !== `${registry}${name}/-/${name.split("/")[1]}-${version}.tgz` ||
        !pkg.integrity?.startsWith("sha512-") || pkg.integrity !== dist.integrity)
      throw new Error(`Unverified npm artifact: ${name}@${version}`);
    return inspect(path.join(tmp, pkg.filename), pkg, dist);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function npmViewVersion(spec) {
  return npmView(spec, "version");
}

async function checkManifest() {
  const { cliVersion } = checkVersions({ requireTag: false });
  const { getAllMigrationVersions } = await import("../dist/migrations/index.js");
  if (!getAllMigrationVersions().includes(cliVersion))
    fail(`Missing target migration manifest: ${cliVersion}`);
  console.log(`Validated migration manifests through ${cliVersion}`);
}

async function sleep(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export async function retry(label, fn) {
  // npm publication can take longer than the original 50-second window to
  // reach the public registry. Keep the verification bound while allowing
  // the normal propagation delay observed in CI.
  const attempts = 18;
  let lastError;
  for (let i = 1; i <= attempts; i += 1) {
    try {
      return await fn();
    } catch (err) {
      lastError = err;
      if (i === attempts) break;
      console.error(
        `${YELLOW}! ${label} not visible yet; retrying (${i}/${attempts})${RESET}`,
      );
      await sleep(10_000);
    }
  }
  throw lastError;
}

function fail(msg) {
  console.error(`${RED}x ${msg}${RESET}`);
  process.exit(1);
}

function checkVersions({ requireTag, quiet = false }) {
  const v = readVersions();
  if (v.coreVersion !== v.cliVersion || v.adapterVersion !== v.cliVersion) {
    fail(
      `Version mismatch:\n` +
        `  ${v.coreName}: ${v.coreVersion}\n` +
        `  ${v.cliName}:  ${v.cliVersion}\n` +
        `  ${v.adapterName}: ${v.adapterVersion}\n` +
        `All three packages must share the exact same version. Re-run the release\n` +
        `bump script so they move together.`,
    );
  }
  const tagVersion = tagVersionFromEnv();
  if (requireTag) {
    if (!tagVersion) {
      fail(
        `Expected a git tag like v${v.cliVersion} via GITHUB_REF / GITHUB_REF_NAME but found "${
          process.env.GITHUB_REF_NAME || process.env.GITHUB_REF || ""
        }".`,
      );
    }
    if (tagVersion !== v.cliVersion) {
      fail(
        `Git tag version (${tagVersion}) does not match package version (${v.cliVersion}).\n` +
          `Refusing to publish: the tag, core package, and CLI package must agree.`,
      );
    }
  } else if (tagVersion && tagVersion !== v.cliVersion) {
    fail(
      `Git tag version (${tagVersion}) does not match package version (${v.cliVersion}).`,
    );
  }
  if (!quiet) {
    console.log(
      `${GREEN}ok${RESET} versions match: ${v.coreName}@${v.coreVersion} = ${v.cliName}@${v.cliVersion} = ${v.adapterName}@${v.adapterVersion}` +
        (tagVersion ? ` = git tag v${tagVersion}` : ""),
    );
  }
  return { ...v, tagVersion };
}

async function verifyPublished(name, version, tag) {
  const spec = `${name}@${version}`;
  if (npmVersionValue(npmViewVersion(`${name}@${tag}`)) !== version)
    throw new Error(`Unexpected ${tag} tag for ${spec}`);
  const { dist, manifest } = withPublishedArchive(name, version, (archive, _, dist) => ({
    dist,
    manifest: JSON.parse(execFileSync("tar", ["-xOf", archive, "package/package.json"], { encoding: "utf8" })),
  }));
  const repo = "https://github.com/PennixRv/Trellis";
  if (manifest.name !== name || manifest.version !== version || manifest.repository?.url !== `${repo}.git` ||
      (name === "@pennixrv/trellis" && manifest.dependencies?.["@pennixrv/trellis-core"] !== version))
    throw new Error(`Published package identity differs: ${spec}`);
  const url = `${registry}-/npm/v1/attestations/${name.replace("/", "%2f")}@${version}`;
  if (dist.attestations?.url !== url) throw new Error(`Missing registry provenance for ${spec}`);
  const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(`Cannot read provenance for ${spec}: ${response.status}`);
  const evidence = (await response.json()).attestations?.find(a => a.predicateType === "https://slsa.dev/provenance/v1");
  if (!evidence) throw new Error(`Missing SLSA provenance for ${spec}`);
  const statement = JSON.parse(Buffer.from(evidence.bundle.dsseEnvelope.payload, "base64").toString("utf8"));
  const source = statement.predicate?.buildDefinition?.resolvedDependencies?.find(
    entry => entry.uri === `git+${repo}@refs/tags/v${version}`,
  );
  const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: REPO_ROOT, encoding: "utf8" }).trim();
  const digest = Buffer.from(dist.integrity.slice("sha512-".length), "base64").toString("hex");
  if (statement.predicateType !== evidence.predicateType || source?.digest?.gitCommit !== head ||
      statement.subject?.length !== 1 || statement.subject[0].name !== `pkg:npm/${spec.replace("@", "%40")}` ||
      statement.subject[0].digest?.sha512 !== digest)
    throw new Error(`Published source or artifact differs from ${head}: ${spec}`);
}

async function publishPlan({ output }) {
  const v = checkVersions({ requireTag: false, quiet: output === "json" });
  const tag = computeNpmTag(v.cliVersion);
  const coreExists = npmVersionExists(v.coreName, v.coreVersion);
  const cliExists = npmVersionExists(v.cliName, v.cliVersion);
  const adapterExists = npmVersionExists(v.adapterName, v.adapterVersion);
  const plan = {
    version: v.cliVersion,
    tag,
    core: { name: v.coreName, publish: !coreExists, alreadyOnNpm: coreExists },
    cli: { name: v.cliName, publish: !cliExists, alreadyOnNpm: cliExists },
    adapter: { name: v.adapterName, publish: !adapterExists, alreadyOnNpm: adapterExists },
  };
  // Check every occupied version before exposing any publish decision to CI.
  for (const pkg of [plan.core, plan.cli, plan.adapter])
    if (pkg.alreadyOnNpm) await verifyPublished(pkg.name, plan.version, tag);
  if (output === "json") {
    process.stdout.write(JSON.stringify(plan, null, 2) + "\n");
    return plan;
  }
  if (output === "github") {
    const gh = process.env.GITHUB_OUTPUT;
    if (!gh) fail(`--github requested but GITHUB_OUTPUT is not set.`);
    fs.appendFileSync(
      gh,
      [
        `version=${plan.version}`,
        `tag=${plan.tag}`,
        `core_publish=${plan.core.publish}`,
        `cli_publish=${plan.cli.publish}`,
        `adapter_publish=${plan.adapter.publish}`,
        `core_already_on_npm=${plan.core.alreadyOnNpm}`,
        `cli_already_on_npm=${plan.cli.alreadyOnNpm}`,
        `adapter_already_on_npm=${plan.adapter.alreadyOnNpm}`,
      ].join("\n") + "\n",
    );
  }
  const status = (pkg) =>
    pkg.publish
      ? `${GREEN}publish${RESET}`
      : `${YELLOW}skip (already on npm)${RESET}`;
  console.log(
    `${DIM}plan for v${plan.version} -> npm tag "${plan.tag}":${RESET}\n` +
      `  ${plan.core.name}@${plan.version}: ${status(plan.core)}\n` +
      `  ${plan.cli.name}@${plan.version}:  ${status(plan.cli)}\n` +
      `  ${plan.adapter.name}@${plan.version}: ${status(plan.adapter)}`,
  );
  return plan;
}

function verifyPackedCli() {
  const v = checkVersions({ requireTag: false });
  const tmp = fs.mkdtempSync(path.join(REPO_ROOT, ".pack-verify-"));
  let packed;
  try {
    const out = execSync(`pnpm pack --pack-destination ${tmp}`, {
      cwd: path.join(REPO_ROOT, "packages/cli"),
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    });
    // pnpm prints the resulting tarball path on its last non-empty line.
    const last = out.trim().split("\n").filter(Boolean).pop() || "";
    packed = last.startsWith("/") ? last : path.join(tmp, last);
    if (!fs.existsSync(packed)) {
      // Fall back to scanning the tmp dir.
      const tgz = fs.readdirSync(tmp).find((f) => f.endsWith(".tgz"));
      if (!tgz) fail(`pnpm pack did not produce a tarball in ${tmp}`);
      packed = path.join(tmp, tgz);
    }
    const extractDir = path.join(tmp, "extract");
    fs.mkdirSync(extractDir);
    execSync(`tar -xzf ${packed} -C ${extractDir} package/package.json`, {
      stdio: ["pipe", "pipe", "pipe"],
    });
    const packedPkg = readJSON(path.join(extractDir, "package/package.json"));
    const dep = packedPkg.dependencies?.["@pennixrv/trellis-core"];
    if (!dep) {
      fail(`packed CLI is missing dependency on @pennixrv/trellis-core.`);
    }
    if (dep !== v.cliVersion) {
      fail(
        `packed CLI depends on @pennixrv/trellis-core@"${dep}" but expected exact "${v.cliVersion}".\n` +
          `pnpm should rewrite workspace:* to the exact published version; got "${dep}" instead.`,
      );
    }
    console.log(
      `${GREEN}ok${RESET} packed CLI pins @pennixrv/trellis-core to exact ${v.cliVersion}.`,
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function verifyNpm({ packageFilter }) {
  const v = checkVersions({ requireTag: false });
  const tag = computeNpmTag(v.cliVersion);
  const packages = [
    { key: "core", name: v.coreName },
    { key: "cli", name: v.cliName },
    { key: "adapter", name: v.adapterName },
  ].filter((pkg) => packageFilter === "all" || pkg.key === packageFilter);

  for (const pkg of packages) {
    await retry(`${pkg.name}@${v.cliVersion}`, async () => {
      const version = npmVersionValue(
        npmViewVersion(`${pkg.name}@${v.cliVersion}`),
      );
      if (version !== v.cliVersion) {
        throw new Error(
          `${pkg.name}@${v.cliVersion} is not visible on the public npm registry.`,
        );
      }
      await verifyPublished(pkg.name, v.cliVersion, tag);
      console.log(
        `${GREEN}ok${RESET} ${pkg.name}@${v.cliVersion} visible on npm tag "${tag}".`,
      );
    });
  }
}

async function main() {
  const [cmd, ...rest] = process.argv.slice(2);
  if (!cmd || cmd === "--help" || cmd === "-h") {
    console.log(
      `release-preflight <command>\n\n` +
        `commands:\n` +
        `  check-versions [--require-tag]\n` +
        `  npm-tag\n` +
        `  publish-plan [--json|--github]\n` +
        `  verify-packed-cli\n` +
        `  check-manifest\n` +
        `  verify-npm [--package all|core|cli|adapter]\n`,
    );
    return;
  }
  if (cmd === "check-versions") {
    checkVersions({ requireTag: rest.includes("--require-tag") });
    return;
  }
  if (cmd === "check-manifest") return checkManifest();
  if (cmd === "npm-tag") {
    const v = readVersions();
    process.stdout.write(computeNpmTag(v.cliVersion) + "\n");
    return;
  }
  if (cmd === "publish-plan") {
    const output = rest.includes("--json")
      ? "json"
      : rest.includes("--github")
        ? "github"
        : "text";
    await publishPlan({ output });
    return;
  }
  if (cmd === "verify-packed-cli") {
    verifyPackedCli();
    return;
  }
  if (cmd === "verify-npm") {
    const packageIndex = rest.indexOf("--package");
    const packageArg = packageIndex >= 0 ? rest[packageIndex + 1] : "all";
    if (!["all", "core", "cli", "adapter"].includes(packageArg)) {
      fail(`--package must be one of: all, core, cli, adapter`);
    }
    await verifyNpm({ packageFilter: packageArg });
    return;
  }
  fail(`unknown command: ${cmd}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => fail(error instanceof Error ? error.message : String(error)));
}
