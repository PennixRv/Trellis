/**
 * Shared ownership-aware removal planning used by `uninstall` and `ablate`.
 *
 * The template hash manifest is the ownership boundary. This module deliberately
 * keeps planning pure with respect to mutations: it reads manifest-listed files,
 * runs the existing pure scrubbers, and returns the exact post-removal content.
 */

import fs from "node:fs";
import path from "node:path";
import { readManagedMarkdown } from "./managed-markdown.js";
import { writeFileAtomic } from "./atomic-write.js";
import { assertLiteralTarget } from "./file-writer.js";
import {
  CODEX_CONFIG_PATH,
  ownedCodexConfig,
  readCodexConfig,
  stripCodexConfigPrefix,
} from "./codex-config-ownership.js";

import { DIR_NAMES, FILE_NAMES } from "../constants/paths.js";
import {
  ALL_MANAGED_DIRS,
  collectPlatformTemplates,
  getPlatformManagedPaths,
  PLATFORM_IDS,
} from "../configurators/index.js";
import { injectStatusLine } from "../configurators/claude.js";
import { retiredHookRegistrations } from "../migrations/retired-native-paths.js";
import {
  COPILOT_INSTRUCTIONS_BLOCK_END,
  COPILOT_INSTRUCTIONS_BLOCK_START,
  COPILOT_INSTRUCTIONS_PATH,
} from "../templates/copilot/index.js";
import {
  scrubHooksJson,
  scrubManagedMarkdownBlock,
  scrubOpencodePackageJson,
  scrubPiSettings,
  type ScrubResult,
} from "./uninstall-scrubbers.js";
import {
  cleanupEmptyDirs,
  isProtectedAssetPath,
  TRELLIS_BLOCK_END,
  TRELLIS_BLOCK_START,
} from "./managed-paths.js";

export interface StructuredFileSpec {
  /** Manifest path (POSIX). */
  posixPath: string;
  /** Human-readable reason for the mixed-file edit. */
  reason: string;
  /** Pure scrubber for this path. */
  scrub: (content: string, deletedPaths: readonly string[]) => ScrubResult;
}

export interface PlannedDeletion {
  posixPath: string;
  absPath: string;
  missing: boolean;
  originalContent?: string;
}

export interface PlannedModification {
  posixPath: string;
  absPath: string;
  reason: string;
  result: ScrubResult;
  originalContent?: string;
}

export interface ManagedRemovalPlan {
  deletions: PlannedDeletion[];
  modifications: PlannedModification[];
  removeTrellisDir: boolean;
  allPosixPaths: string[];
}

export interface BuildManagedRemovalPlanOptions {
  originalPaths?: readonly string[];
  /** Strict path/symlink handling required by reversible ablation. */
  strictPaths?: boolean;
}

/** A safe lstat that distinguishes an absent path from a filesystem error. */
export function lstatIfPresent(absPath: string): fs.Stats | null {
  try {
    return fs.lstatSync(absPath);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

function isMissingPathError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    (error as NodeJS.ErrnoException).code === "ENOENT"
  );
}

function assertWithinProject(projectRoot: string, absPath: string): void {
  let root = path.resolve(projectRoot);
  let resolved = path.resolve(absPath);
  if (process.platform === "win32") {
    root = root.toLowerCase();
    resolved = resolved.toLowerCase();
  }
  if (resolved !== root && !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`Managed path escapes project root: ${absPath}`);
  }
}

/**
 * Validate a manifest key before it reaches path.join/path.resolve.
 * Manifest keys are intentionally stricter than generic relative paths: empty,
 * dot, dotdot, NUL, absolute, and Windows-separator segments are not ownership
 * claims that Trellis can safely act on.
 */
export function validateManagedRelativePath(posixPath: string): void {
  if (
    posixPath.length === 0 ||
    posixPath.includes("\0") ||
    posixPath.includes("\\") ||
    path.posix.isAbsolute(posixPath) ||
    path.win32.isAbsolute(posixPath) ||
    /^[A-Za-z]:/.test(posixPath)
  ) {
    throw new Error(
      `Invalid managed manifest path: ${JSON.stringify(posixPath)}`,
    );
  }

  const segments = posixPath.split("/");
  if (
    segments.some(
      (segment) => segment.length === 0 || segment === "." || segment === "..",
    )
  ) {
    throw new Error(
      `Invalid managed manifest path: ${JSON.stringify(posixPath)}`,
    );
  }
}

/**
 * Reject parent symlink traversal outside the project while allowing a leaf
 * symlink to be treated as an opaque managed entry.
 */
export function assertSafeManagedPath(
  projectRoot: string,
  posixPath: string,
): string {
  validateManagedRelativePath(posixPath);
  const root = path.resolve(projectRoot);
  const segments = posixPath.split("/");
  let current = root;

  for (let index = 0; index < segments.length; index += 1) {
    current = path.join(current, segments[index] ?? "");
    assertWithinProject(root, current);
    const stat = lstatIfPresent(current);
    if (!stat || index === segments.length - 1) continue;
    if (stat.isSymbolicLink()) {
      const realParent = fs.realpathSync(current);
      assertWithinProject(root, realParent);
      if (
        !isProtectedAssetPath(posixPath) &&
        isProtectedAssetPath(path.relative(root, realParent))
      ) {
        throw new Error(
          `Managed path alias enters protected data: ${posixPath}`,
        );
      }
    }
    if (!stat.isDirectory() && !stat.isSymbolicLink()) {
      throw new Error(`Managed path parent is not a directory: ${posixPath}`);
    }
  }

  return current;
}

/**
 * Reuse the platform's emitted config, plus explicitly recorded old native
 * registrations. Unknown event/matcher combinations do not establish ownership.
 */
export function managedHookConfig(
  relative: string,
  mode: "nested" | "flat" | "zcode",
  retiredOnly = false,
): string {
  const platform = PLATFORM_IDS.find((id) =>
    getPlatformManagedPaths(id).some((dir) => relative.startsWith(`${dir}/`)),
  );
  let content = retiredOnly
    ? "{}"
    : platform && collectPlatformTemplates(platform)?.get(relative);
  if (!content) throw new Error(`Missing managed hook template: ${relative}`);
  if (!retiredOnly && relative === ".claude/settings.json") {
    content = injectStatusLine(content);
  }
  const root = JSON.parse(content) as Record<string, unknown>;
  const hooks = (root.hooks ??= {}) as Record<string, unknown>;
  const events = (mode === "zcode" ? (hooks.events ??= {}) : hooks) as Record<
    string,
    unknown[]
  >;
  for (const registration of retiredHookRegistrations[relative] ?? []) {
    const entries = (events[registration.event] ??= []);
    entries.push(
      mode === "flat"
        ? registration.entry
        : {
            ...(registration.matcher === undefined
              ? {}
              : { matcher: registration.matcher }),
            hooks: [registration.entry],
          },
    );
  }
  return JSON.stringify(root);
}

/**
 * Build the one structured-file registry shared by permanent uninstall and
 * reversible ablation. Keep path ownership here; scrubber behavior remains in
 * `uninstall-scrubbers.ts`.
 */
export function buildStructuredFileSpecs(): Map<string, StructuredFileSpec> {
  const specs: StructuredFileSpec[] = [
    ...(
      [
        ".claude/settings.json",
        ".gemini/settings.json",
        ".factory/settings.json",
        ".codebuddy/settings.json",
        ".qoder/settings.json",
        ".codex/hooks.json",
        ".trae/hooks.json",
      ] as const
    ).map(
      (posixPath): StructuredFileSpec => ({
        posixPath,
        reason: "Strip trellis hooks; preserve user fields",
        scrub: (content, deletedPaths) =>
          scrubHooksJson(
            content,
            deletedPaths,
            "nested",
            managedHookConfig(posixPath, "nested"),
          ),
      }),
    ),
    ...([".cursor/hooks.json", ".github/copilot/hooks.json"] as const).map(
      (posixPath): StructuredFileSpec => ({
        posixPath,
        reason: "Strip trellis hooks; preserve user fields",
        scrub: (content, deletedPaths) =>
          scrubHooksJson(
            content,
            deletedPaths,
            "flat",
            managedHookConfig(posixPath, "flat"),
          ),
      }),
    ),
    {
      posixPath: ".zcode/config.json",
      reason: "Strip trellis hooks; preserve ZCode user fields",
      scrub: (content, deletedPaths) =>
        scrubHooksJson(
          content,
          deletedPaths,
          "zcode",
          managedHookConfig(".zcode/config.json", "zcode"),
        ),
    },
    {
      posixPath: ".opencode/package.json",
      reason: "Remove @opencode-ai/plugin dep; preserve other deps",
      scrub: (content) => scrubOpencodePackageJson(content),
    },
    {
      posixPath: ".pi/settings.json",
      reason:
        "Strip trellis extension/skills/prompts entries; preserve user fields",
      scrub: (content) => scrubPiSettings(content),
    },
    {
      posixPath: COPILOT_INSTRUCTIONS_PATH,
      reason: "Remove Trellis Copilot guidance; preserve repo instructions",
      scrub: (content) =>
        scrubManagedMarkdownBlock(
          content,
          COPILOT_INSTRUCTIONS_BLOCK_START,
          COPILOT_INSTRUCTIONS_BLOCK_END,
        ),
    },
    {
      posixPath: FILE_NAMES.AGENTS,
      reason: "Strip Trellis managed block; preserve user instructions",
      scrub: (content) =>
        scrubManagedMarkdownBlock(
          content,
          TRELLIS_BLOCK_START,
          TRELLIS_BLOCK_END,
        ),
    },
  ];

  return new Map(specs.map((spec) => [spec.posixPath, spec]));
}

/**
 * Build a removal plan from the authoritative v2 manifest. Structured files
 * are scrubbed only when they are regular files; a leaf symlink is opaque and
 * is therefore unlinked rather than dereferenced.
 */
export function buildManagedRemovalPlan(
  cwd: string,
  hashes: Record<string, string>,
  options: BuildManagedRemovalPlanOptions = {},
): ManagedRemovalPlan {
  const structured = buildStructuredFileSpecs();
  const allPosixPaths = Object.keys(hashes);
  const deletions: PlannedDeletion[] = [];
  const modifications: PlannedModification[] = [];

  for (const posixPath of allPosixPaths) {
    const absPath = assertSafeManagedPath(cwd, posixPath);
    assertLiteralTarget(cwd, path.dirname(absPath), true);
    if (posixPath === CODEX_CONFIG_PATH) {
      const originalContent = readCodexConfig(absPath);
      const owned =
        typeof originalContent === "string"
          ? ownedCodexConfig(originalContent, hashes[posixPath])
          : undefined;
      if (!owned || typeof originalContent !== "string") {
        if (originalContent !== null)
          console.log(
            `  ○ Preserved shared ${posixPath}: no matching Trellis ownership receipt`,
          );
        continue;
      }
      const content = stripCodexConfigPrefix(owned.suffix);
      if (content === "")
        deletions.push({ posixPath, absPath, missing: false, originalContent });
      else
        modifications.push({
          posixPath,
          absPath,
          originalContent,
          reason: "Remove the attributed Trellis prefix",
          result: { content, fullyEmpty: false },
        });
      continue;
    }
    if (posixPath === FILE_NAMES.AGENTS)
      readManagedMarkdown(path.join(cwd, FILE_NAMES.AGENTS));
    const stat = lstatIfPresent(absPath);
    const spec = structured.get(posixPath);

    if (!spec) {
      deletions.push({
        posixPath,
        absPath,
        missing: stat === null,
      });
      continue;
    }

    if (options.strictPaths) {
      if (!stat || stat.isSymbolicLink() || !stat.isFile()) {
        deletions.push({ posixPath, absPath, missing: stat === null });
        continue;
      }
    } else if (!stat) {
      deletions.push({ posixPath, absPath, missing: true });
      continue;
    } else if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(
        `Structured configuration must be a regular file: ${posixPath}`,
      );
    }

    const content = fs.readFileSync(absPath, "utf-8");
    const result = spec.scrub(content, options.originalPaths ?? allPosixPaths);
    if (
      options.strictPaths &&
      !result.fullyEmpty &&
      result.content === content
    ) {
      throw new Error(
        `Cannot prove Trellis content was removed from structured file: ${posixPath}`,
      );
    }
    if (result.fullyEmpty) {
      deletions.push({
        posixPath,
        absPath,
        missing: false,
        originalContent: content,
      });
    } else {
      modifications.push({
        posixPath,
        absPath,
        reason: spec.reason,
        result,
        originalContent: content,
      });
    }
  }

  return {
    deletions,
    modifications,
    removeTrellisDir: true,
    allPosixPaths,
  };
}

/**
 * Preserve the uninstall execution semantics after planner extraction. Ablate
 * uses the same plan but applies its own backup/rollback transaction around it.
 */
export function executeManagedRemovalPlan(
  cwd: string,
  plan: ManagedRemovalPlan,
  retryDirectories: readonly string[] = [],
  settled?: (relative: string) => void,
): {
  deletedFiles: number;
  modifiedFiles: number;
  deletedDirs: number;
  failures: { path: string; error: string }[];
} {
  let deletedFiles = 0;
  let modifiedFiles = 0;
  const failures: { path: string; error: string }[] = [];

  for (const modification of plan.modifications) {
    assertSafeManagedPath(cwd, modification.posixPath);
    assertLiteralTarget(cwd, modification.absPath);
    if (modification.posixPath === CODEX_CONFIG_PATH) {
      if (
        readCodexConfig(modification.absPath) !== modification.originalContent
      )
        throw new Error(
          "Shared Codex configuration changed after preview; preview again",
        );
      try {
        writeFileAtomic(
          modification.absPath,
          modification.result.content,
          fs.statSync(modification.absPath).mode,
        );
        modifiedFiles += 1;
      } catch (error) {
        failures.push({
          path: modification.posixPath,
          error: error instanceof Error ? error.message : String(error),
        });
        continue;
      }
      settled?.(modification.posixPath);
      continue;
    }
    if (
      modification.posixPath === FILE_NAMES.AGENTS &&
      readManagedMarkdown(modification.absPath) !== modification.originalContent
    ) {
      throw new Error("AGENTS.md changed before removal");
    }
    if (!fs.lstatSync(modification.absPath).isFile()) {
      throw new Error(
        `Structured configuration changed before removal: ${modification.posixPath}`,
      );
    }
    if (
      modification.originalContent !== undefined &&
      fs.readFileSync(modification.absPath, "utf8") !==
        modification.originalContent
    ) {
      throw new Error(
        `Structured configuration changed before removal: ${modification.posixPath}`,
      );
    }
    if (modification.result.content === modification.originalContent) {
      settled?.(modification.posixPath);
      continue;
    }
    try {
      writeFileAtomic(
        modification.absPath,
        modification.result.content,
        fs.statSync(modification.absPath).mode,
      );
      modifiedFiles += 1;
    } catch (error) {
      failures.push({
        path: modification.posixPath,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    settled?.(modification.posixPath);
  }

  const deletedDirCandidates = new Set<string>(retryDirectories);
  for (const deletion of plan.deletions) {
    if (deletion.missing) settled?.(deletion.posixPath);
    if (
      deletion.missing ||
      deletion.posixPath === DIR_NAMES.WORKFLOW ||
      deletion.posixPath.startsWith(`${DIR_NAMES.WORKFLOW}/`)
    )
      continue;
    assertSafeManagedPath(cwd, deletion.posixPath);
    assertLiteralTarget(cwd, path.dirname(deletion.absPath), true);
    if (
      deletion.posixPath === CODEX_CONFIG_PATH &&
      readCodexConfig(deletion.absPath) !== deletion.originalContent
    )
      throw new Error(
        "Shared Codex configuration changed after preview; preview again",
      );
    if (
      deletion.posixPath === FILE_NAMES.AGENTS &&
      deletion.originalContent !== undefined &&
      readManagedMarkdown(deletion.absPath) !== deletion.originalContent
    ) {
      throw new Error("AGENTS.md changed before removal");
    }
    if (
      deletion.originalContent !== undefined &&
      (!fs.lstatSync(deletion.absPath).isFile() ||
        fs.readFileSync(deletion.absPath, "utf8") !== deletion.originalContent)
    ) {
      throw new Error(
        `Structured configuration changed before removal: ${deletion.posixPath}`,
      );
    }
    try {
      fs.unlinkSync(deletion.absPath);
      deletedFiles += 1;
      deletedDirCandidates.add(path.posix.dirname(deletion.posixPath));
    } catch (error) {
      failures.push({
        path: deletion.posixPath,
        error: error instanceof Error ? error.message : String(error),
      });
      continue;
    }
    settled?.(deletion.posixPath);
  }

  let deletedDirs = 0;
  for (const dirPosix of deletedDirCandidates) {
    if (dirPosix === "." || dirPosix === "") continue;
    deletedDirs += cleanupEmptyDirs(cwd, dirPosix, (relative, error) => {
      failures.push({
        path: relative,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  }

  const sortedManagedDirs = [...ALL_MANAGED_DIRS]
    .filter((dir) => dir !== DIR_NAMES.WORKFLOW)
    .sort((left, right) => right.split("/").length - left.split("/").length);
  for (const managedDir of sortedManagedDirs) {
    let activeDir = managedDir;
    try {
      const abs = assertSafeManagedPath(cwd, managedDir);
      const stat = lstatIfPresent(abs);
      if (!stat || !stat.isDirectory() || stat.isSymbolicLink()) continue;
      if (fs.readdirSync(abs).length !== 0) continue;
      fs.rmdirSync(abs);
      deletedDirs += 1;

      let parentPosix = path.posix.dirname(managedDir);
      while (parentPosix !== "." && parentPosix.length > 0) {
        activeDir = parentPosix;
        const parentAbs = assertSafeManagedPath(cwd, parentPosix);
        const parentStat = lstatIfPresent(parentAbs);
        if (
          !parentStat ||
          !parentStat.isDirectory() ||
          parentStat.isSymbolicLink()
        )
          break;
        if (fs.readdirSync(parentAbs).length !== 0) break;
        fs.rmdirSync(parentAbs);
        deletedDirs += 1;
        parentPosix = path.posix.dirname(parentPosix);
      }
    } catch (error) {
      failures.push({
        path: activeDir,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  if (plan.removeTrellisDir && failures.length === 0) {
    try {
      const trellisDir = assertSafeManagedPath(cwd, DIR_NAMES.WORKFLOW);
      if (lstatIfPresent(trellisDir)) {
        fs.rmSync(trellisDir, { recursive: true, force: true });
        deletedDirs += 1;
      }
    } catch (error) {
      failures.push({
        path: DIR_NAMES.WORKFLOW,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return {
    deletedFiles,
    modifiedFiles,
    deletedDirs,
    failures: [
      ...new Map(failures.map((failure) => [failure.path, failure])).values(),
    ],
  };
}
