/**
 * `trellis uninstall` — remove every file written by `trellis init` / `update`
 * from the current project, plus the `.trellis/` directory itself.
 *
 * The single source of truth for "what trellis wrote" is
 * `.trellis/.template-hashes.json`. Files outside that manifest are never
 * touched (e.g. user-added hooks under `.cursor/hooks/`).
 *
 * Manifest-listed files split into two groups:
 *   A. Opaque content files (`.py` / `.md` / `.ts` / etc.) — unlinked outright.
 *   B. Structured config files (settings.json / hooks.json / config.toml /
 *      package.json) — passed through a scrubber that strips just the trellis
 *      fields, leaving user-added neighbors intact. If the scrubber says the
 *      file is fully empty afterwards, we delete it.
 *
 * Whether the user has modified a manifest-listed file or not, it is removed
 * (per the PRD: "全删"). The `.trellis/` tree is removed after platform work
 * settles; an interrupted uninstall retains its exact remaining scope.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  listAssetBackups,
  withAssetMaintenance,
} from "../utils/asset-backup.js";
import path from "node:path";
import readline from "node:readline";
import chalk from "chalk";
import inquirer from "inquirer";

import { DIR_NAMES } from "../constants/paths.js";
import { loadHashes } from "../utils/template-hash.js";
import {
  canonicalProjectRoot,
  fingerprintPath,
  fingerprintsEqual,
  projectKey,
  getTransactionPaths,
  loadAblationTransaction,
  withAblationProjectLock,
  loadUninstallRecovery,
  saveUninstallRecovery,
  deleteUninstallRecovery,
  type UninstallRecovery,
} from "../utils/ablation-store.js";
import { getConfiguredPlatforms } from "../configurators/index.js";
import { pruneOrphanManifestKeys } from "../utils/manifest-prune.js";
import {
  isCwdHomedir,
  homedirGuardMessage,
  homedirBypassEnabled,
} from "../utils/cwd-guard.js";
import {
  buildManagedRemovalPlan,
  executeManagedRemovalPlan,
  lstatIfPresent,
  type ManagedRemovalPlan,
} from "../utils/managed-removal.js";

export interface UninstallOptions {
  yes?: boolean;
  dryRun?: boolean;
}

type UninstallPlan = ManagedRemovalPlan;

/**
 * Render the two-column uninstall plan to stdout.
 */
function renderPlan(cwd: string, plan: UninstallPlan): void {
  const trellisDir = path.join(cwd, DIR_NAMES.WORKFLOW);

  console.log(chalk.bold("\nTrellis uninstall plan\n"));

  const deletePaths = plan.deletions
    .filter((d) => !d.missing)
    .map((d) => d.posixPath);

  console.log(
    chalk.red.bold(
      `Will be deleted (${deletePaths.length + Number(plan.removeTrellisDir && !!lstatIfPresent(trellisDir))} entries):`,
    ),
  );
  for (const p of deletePaths) {
    console.log(`  ${chalk.red("-")} ${p}`);
  }
  if (plan.removeTrellisDir && fs.existsSync(trellisDir)) {
    console.log(
      `  ${chalk.red("-")} ${DIR_NAMES.WORKFLOW}/  ${chalk.gray(
        "(entire directory — including your specs, task PRDs, journals, and memory)",
      )}`,
    );
  }

  if (plan.modifications.length > 0) {
    console.log();
    console.log(
      chalk.yellow.bold(
        `Will be modified (${plan.modifications.length} files):`,
      ),
    );
    for (const m of plan.modifications) {
      console.log(
        `  ${chalk.yellow("~")} ${m.posixPath}  ${chalk.gray(`(${m.reason})`)}`,
      );
    }
  }

  const skipped = plan.deletions.filter((d) => d.missing);
  if (skipped.length > 0) {
    console.log();
    console.log(
      chalk.gray(
        `(${skipped.length} manifest entries already missing on disk — skipped.)`,
      ),
    );
  }

  console.log();
}

/**
 * Prompt `Continue? [Y/n]` with default = yes. Returns true if user agrees.
 *
 * We use `inquirer` to match update.ts so the CLI behaves consistently and
 * tests can mock the same library.
 */
async function promptContinue(): Promise<boolean> {
  const { proceed } = await inquirer.prompt<{ proceed: boolean }>([
    {
      type: "confirm",
      name: "proceed",
      message: "Continue?",
      default: true,
    },
  ]);
  return proceed;
}

/**
 * List uncommitted (modified, staged, or untracked) files under the
 * user-data subdirectories of `.trellis/` — spec/, tasks/, workspace/ — which
 * hold user-authored specs, task PRDs, and journals that `update.ts` marks as
 * PROTECTED. Include ignored files because whole-tree removal deletes them too.
 * A failed status query in a known Git checkout is not evidence of cleanliness.
 */
export function collectUncommittedTrellisData(cwd: string): string[] {
  const w = DIR_NAMES.WORKFLOW;
  const userDataDirs = [
    `${w}/${DIR_NAMES.SPEC}`,
    `${w}/${DIR_NAMES.TASKS}`,
    `${w}/${DIR_NAMES.WORKSPACE}`,
  ];
  try {
    const out = execFileSync(
      "git",
      [
        "--literal-pathspecs",
        "-C",
        cwd,
        "status",
        "--porcelain=v1",
        "-z",
        "--untracked-files=all",
        "--ignored=matching",
        "--",
        ...userDataDirs,
      ],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
    );
    const entries = out.split("\0");
    const paths: string[] = [];
    for (let index = 0; index < entries.length; index++) {
      const entry = entries[index];
      if (!entry) continue;
      paths.push(entry.slice(3));
      if (/[RC]/.test(entry.slice(0, 2))) {
        const previous = entries[++index];
        if (previous) paths.push(previous);
      }
    }
    return [...new Set(paths)];
  } catch (error) {
    let directory = path.resolve(cwd);
    while (true) {
      if (lstatIfPresent(path.join(directory, ".git"))) {
        throw new Error(
          "Cannot verify Git status of Trellis user data; fix Git before uninstalling.",
          { cause: error },
        );
      }
      const parent = path.dirname(directory);
      if (parent === directory) break;
      directory = parent;
    }
    console.warn(
      "Git status is unavailable here. Full-tree uninstall still removes all local task/spec/workspace data; back it up before confirming.",
    );
    return [];
  }
}

/** Whether the uncommitted-data guard has been explicitly overridden. */
function dirtyUninstallBypassEnabled(): boolean {
  return process.env.TRELLIS_ALLOW_DIRTY_UNINSTALL === "1";
}

/**
 * Entry point.
 */
export async function uninstall(options: UninstallOptions = {}): Promise<void> {
  const root = process.cwd();
  const resume = loadUninstallRecovery(root);
  const operation = async (): Promise<void> => {
    // Refuse to run in $HOME — same reasoning as init. A manifest poisoned by
    // a prior buggy init would otherwise unlink global platform runtime data
    // (chat history, session JSONLs).
    if (isCwdHomedir() && !homedirBypassEnabled()) {
      console.error(chalk.red(homedirGuardMessage("uninstall")));
      process.exit(1);
    }

    const cwd = process.cwd();
    let recovery = loadUninstallRecovery(cwd);
    const trellisDir = path.join(cwd, DIR_NAMES.WORKFLOW);
    const backups = recovery ? [] : listAssetBackups(cwd);
    const treeBackups = backups.filter((item) =>
      item.path.startsWith(`${DIR_NAMES.WORKFLOW}/`),
    );
    if (backups.length)
      console.log(
        `Uninstall removes ${treeBackups.length} asset backup objects inside .trellis/ (${treeBackups.reduce((total, item) => total + item.bytes, 0)} bytes); tree removal does not cover ${backups.length - treeBackups.length} external sidecar objects. Use ablate for reversible removal.`,
      );

    // Pre-check 1: must have a `.trellis/` directory.
    if (!fs.existsSync(trellisDir) && !recovery) {
      console.log(
        chalk.gray(
          "Trellis is not installed in this project (no .trellis/ directory found).",
        ),
      );
      return;
    }

    // Pre-check 2: must have a manifest. Without it we cannot determine which
    // platform files are trellis-owned vs user-owned.
    const hashes = recovery?.hashes ?? loadHashes(cwd);
    if (Object.keys(hashes).length === 0 && !recovery) {
      console.error(
        chalk.red(
          "Trellis directory found but manifest is missing — cannot determine which platform files to remove. " +
            "You can manually delete .trellis/ if needed.",
        ),
      );
      process.exit(1);
    }

    // Self-heal poisoned manifests from buggy init versions: prune any manifest
    // entry that no current configurator owns. Runs BEFORE buildPlan so the
    // user-owned paths (.codex/sessions/, .claude/projects/, pre-existing
    // AGENTS.md, etc.) never reach the deletion list. See PRD R3.
    //
    // Plan in memory: execution removes the manifest with .trellis/ anyway.
    const { pruned, hashes: prunedHashes } =
      recovery?.stage === "tree"
        ? { pruned: [], hashes: {} }
        : pruneOrphanManifestKeys(
            cwd,
            [...getConfiguredPlatforms(cwd)],
            hashes,
            {
              persist: false,
            },
          );
    if (pruned.length > 0) {
      // Surface counts only — listing every poisoned entry would alarm users
      // without giving them an actionable signal.
      console.log(
        chalk.gray(
          `   Excluding ${pruned.length} orphan manifest entries (user-owned files trellis did not write).`,
        ),
      );
    }

    const plan =
      recovery?.stage === "tree"
        ? {
            deletions: [],
            modifications: [],
            allPosixPaths: [],
            removeTrellisDir: true,
          }
        : buildManagedRemovalPlan(cwd, prunedHashes, {
            originalPaths: recovery?.originalPaths,
          });
    if (recovery)
      console.log(
        "Resuming the recorded uninstall scope; completed platform work is not re-admitted.",
      );
    const platformFiles = [...plan.deletions, ...plan.modifications].filter(
      (item) => !item.posixPath.startsWith(`${DIR_NAMES.WORKFLOW}/`),
    );
    if (recovery?.stage === "platforms") {
      for (const item of platformFiles) {
        const actual = fingerprintPath(item.absPath);
        const before = recovery.before?.[item.posixPath];
        if (
          actual.kind !== "absent" &&
          (!before || !fingerprintsEqual(actual, before))
        )
          throw new Error(
            `Uninstall target changed since the original preview: ${item.posixPath}`,
          );
      }
    }
    renderPlan(cwd, plan);

    // .trellis/ holds user-authored specs, task PRDs, and journals that have no
    // backup here. Surface any uncommitted such files before deleting the tree,
    // and — for scripted `--yes` runs where nobody reads the warning — fail
    // closed unless explicitly overridden.
    const uncommitted = collectUncommittedTrellisData(cwd).filter(
      (relative) =>
        recovery?.stage !== "tree" ||
        fs.lstatSync(path.join(cwd, relative), { throwIfNoEntry: false }),
    );
    if (uncommitted.length > 0) {
      console.warn(
        chalk.red.bold(
          `\n⚠ ${uncommitted.length} uncommitted file(s) under .trellis/ (spec/tasks/workspace) ` +
            `will be permanently deleted with no backup:`,
        ),
      );
      for (const p of uncommitted.slice(0, 20)) {
        console.warn(chalk.red(`    ${p}`));
      }
      if (uncommitted.length > 20) {
        console.warn(chalk.red(`    … and ${uncommitted.length - 20} more`));
      }
      console.warn(
        chalk.yellow("Commit or stash them first if you want to keep them.\n"),
      );
    }

    if (options.dryRun) {
      console.log(chalk.gray("Dry run — no files were modified."));
      return;
    }

    if (
      uncommitted.length > 0 &&
      options.yes &&
      !dirtyUninstallBypassEnabled()
    ) {
      console.error(
        chalk.red(
          "Refusing to uninstall with --yes while .trellis/ has uncommitted user data " +
            "(spec/tasks/workspace). Commit or stash it, re-run without --yes to confirm " +
            "interactively, or set TRELLIS_ALLOW_DIRTY_UNINSTALL=1 to override.",
        ),
      );
      process.exit(1);
    }

    if (!options.yes) {
      // Make sure stdin is in a usable state for the prompt; in scripted
      // environments that closed stdin, inquirer would otherwise raise. We
      // honor the same UX as `trellis update` (which also fails closed in
      // that case).
      if (!process.stdin.isTTY) {
        console.error(
          chalk.red(
            "Refusing to prompt for confirmation in a non-interactive shell. " +
              "Pass --yes/-y to confirm or --dry-run to preview.",
          ),
        );
        // Try to release the readline ref if anything else opened stdin.
        readline.createInterface({ input: process.stdin }).close();
        process.exit(1);
      }

      const ok = await promptContinue();
      if (!ok) {
        console.log(chalk.yellow("Uninstall cancelled. No files modified."));
        process.exitCode = 1;
        return;
      }
    }

    if (!recovery) {
      recovery = {
        schema: 1,
        projectRoot: canonicalProjectRoot(cwd),
        projectKey: projectKey(cwd),
        stage: "platforms",
        hashes: prunedHashes,
        originalPaths: Object.keys(prunedHashes),
        before: Object.fromEntries(
          platformFiles.map((item) => [
            item.posixPath,
            fingerprintPath(item.absPath),
          ]),
        ),
        failures: [],
      } satisfies UninstallRecovery;
      saveUninstallRecovery(cwd, recovery);
    }
    const summary = { deletedFiles: 0, modifiedFiles: 0, deletedDirs: 0 };
    if (recovery.stage === "platforms") {
      const platformResult = executeManagedRemovalPlan(
        cwd,
        { ...plan, removeTrellisDir: false },
        recovery.failures
          .filter((failure) => !Object.hasOwn(recovery.hashes, failure.path))
          .map((failure) => failure.path),
        (relative) => {
          if (!recovery || !Object.hasOwn(recovery.hashes, relative)) return;
          Reflect.deleteProperty(recovery.hashes, relative);
          saveUninstallRecovery(cwd, recovery);
        },
      );
      summary.deletedFiles += platformResult.deletedFiles;
      summary.modifiedFiles += platformResult.modifiedFiles;
      summary.deletedDirs += platformResult.deletedDirs;
      recovery.failures = platformResult.failures;
      recovery.hashes = Object.fromEntries(
        Object.entries(recovery.hashes).filter(([relative]) =>
          platformResult.failures.some((failure) => failure.path === relative),
        ),
      );
      if (platformResult.failures.length === 0) recovery.stage = "tree";
      saveUninstallRecovery(cwd, recovery);
    }
    if (recovery.stage === "tree") {
      const treeResult = executeManagedRemovalPlan(cwd, {
        deletions: [],
        modifications: [],
        allPosixPaths: [],
        removeTrellisDir: true,
      });
      summary.deletedDirs += treeResult.deletedDirs;
      recovery.failures = treeResult.failures;
      saveUninstallRecovery(cwd, recovery);
    }
    if (recovery.failures.length) {
      process.exitCode = 1;
      for (const failure of recovery.failures)
        console.error(`Uninstall retained ${failure.path}: ${failure.error}`);
      console.error(
        "Uninstall is incomplete. Fix the reported filesystem problem, then rerun trellis uninstall; the remaining scope is retained outside .trellis/.",
      );
      return;
    }
    deleteUninstallRecovery(cwd);

    console.log();
    console.log(
      chalk.green(
        `Uninstalled trellis: ${summary.deletedFiles} platform/root files deleted, ` +
          `${summary.modifiedFiles} files modified, ` +
          `${summary.deletedDirs} directories removed.`,
      ),
    );
  };
  if (resume) {
    return withAblationProjectLock(getTransactionPaths(root), () => {
      if (loadAblationTransaction(root))
        throw new Error(
          "An ablation transaction exists; use trellis restore first.",
        );
      if (!loadUninstallRecovery(root))
        throw new Error("Uninstall recovery changed; preview again.");
      return operation();
    });
  }
  return withAssetMaintenance(root, operation, options.dryRun);
}
