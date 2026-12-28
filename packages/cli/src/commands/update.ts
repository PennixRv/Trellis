import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import inquirer from "inquirer";
import {
  managedBlock,
  mergeManagedMarkdown,
  readManagedMarkdown,
} from "../utils/managed-markdown.js";
import { writeFileAtomic } from "../utils/atomic-write.js";
import {
  fingerprintPath,
  fingerprintsEqual,
  expectedFileFingerprint,
  type PathFingerprint,
} from "../utils/ablation-store.js";
import {
  assertSafeManagedPath,
  lstatIfPresent,
} from "../utils/managed-removal.js";
import {
  patchProjectConfigScalar,
  parseProjectConfig,
  readProjectConfig,
} from "../utils/project-config.js";
import { resolveSupportedPython } from "../utils/python-command.js";
import {
  CODEX_CONFIG_PATH,
  ownedCodexConfig,
  readCodexConfig,
  splitCodexConfig,
} from "../utils/codex-config-ownership.js";

import { DIR_NAMES, FILE_NAMES, PATHS } from "../constants/paths.js";
import type { AITool } from "../types/ai-tools.js";
import { VERSION, PACKAGE_NAME } from "../constants/version.js";
import {
  getMigrationsForVersion,
  getAllMigrations,
  getMigrationMetadata,
  getConfigSectionsAddedBetween,
} from "../migrations/index.js";
import type {
  ConfigSectionAdded,
  MigrationItem,
  ClassifiedMigrations,
  MigrationResult,
  MigrationAction,
  TemplateHashes,
} from "../types/migration.js";
import {
  loadHashes,
  saveHashes,
  updateHashes,
  isTemplateModified,
  removeHash,
  renameHash,
  computeHash,
  serializeHashes,
  shouldExcludeFromHash,
} from "../utils/template-hash.js";
import { compareVersions } from "../utils/compare-versions.js";
import { toPosix } from "../utils/posix.js";
import { setupProxy } from "../utils/proxy.js";
import {
  applyMigrationTask,
  prepareMigrationTask,
} from "../utils/migration-task.js";
import {
  assetBackupScope,
  bindAssetUpdate,
  createAssetBackup,
  withAssetMaintenance,
  prepareAssetUpdate,
  executeAssetUpdate,
  type AssetUpdateStep,
} from "../utils/asset-backup.js";

// Import templates for comparison
import {
  getAllScripts,
  getAllAgents,
  // Configuration
  configYamlTemplate,
  teamworkConfigTemplate,
  gitignoreTemplate,
  workflowMdTemplate,
} from "../templates/trellis/index.js";
import { agentsMdContent } from "../templates/markdown/index.js";
import {
  COPILOT_INSTRUCTIONS_BLOCK_END,
  COPILOT_INSTRUCTIONS_BLOCK_START,
  COPILOT_INSTRUCTIONS_PATH,
  getCopilotInstructions,
} from "../templates/copilot/index.js";

import {
  getConfiguredPlatforms,
  collectPlatformTemplates,
} from "../configurators/index.js";
import { replacePythonCommandLiterals } from "../configurators/shared.js";
import { printZcodeSetupHint } from "../configurators/zcode.js";
import {
  ensureGitattributes,
  planGitattributes,
  withMarkdownFormatGate,
} from "../configurators/workflow.js";
import { pruneOrphanManifestKeys } from "../utils/manifest-prune.js";
import {
  planNativeRetirement,
  executeNativeRetirement,
  assertCurrentExecutionTree,
  assertNativeRetirementWrites,
  mixedNativeAssets,
} from "../utils/retired-native-assets.js";
import {
  fetchRegistrySpecTemplates,
  collectDirectoryFiles,
  removeDirectory,
  parseRegistrySource,
  probeRegistryIndex,
  downloadTemplateById,
  type RegistrySource,
} from "../utils/template-fetcher.js";
import { loadSpecRegistryConfig } from "../utils/registry-config.js";
import {
  cleanupEmptyDirs,
  TRELLIS_BLOCK_END,
  TRELLIS_BLOCK_START,
} from "../utils/managed-paths.js";

export {
  cleanupEmptyDirs,
  TRELLIS_BLOCK_END,
  TRELLIS_BLOCK_START,
} from "../utils/managed-paths.js";

export interface UpdateOptions {
  dryRun?: boolean;
  force?: boolean;
  skipAll?: boolean;
  createNew?: boolean;
  allowDowngrade?: boolean;
  migrate?: boolean;
}

interface FileChange {
  path: string;
  relativePath: string;
  newContent: string;
  previousContent?: string | null;
  templateContent?: string;
  status: "new" | "unchanged" | "changed";
}
interface UpdateDeletion {
  path: string;
  before: PathFingerprint;
  cacheSource?: AssetUpdateStep["cacheSource"];
}

function writeUpdateFile(cwd: string, file: FileChange): boolean {
  assertSafeManagedPath(cwd, file.relativePath);
  if (file.relativePath === CODEX_CONFIG_PATH) {
    if (readCodexConfig(file.path) === file.previousContent) {
      try {
        writeFileAtomic(
          file.path,
          file.newContent,
          file.previousContent === null
            ? undefined
            : fs.statSync(file.path).mode,
          file.previousContent === null,
        );
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
    console.log(
      chalk.yellow(
        "  ○ Preserved shared Codex configuration: changed after preview",
      ),
    );
    return false;
  }
  if (file.previousContent === undefined)
    throw new Error(`Missing update snapshot: ${file.relativePath}`);
  if (readManagedMarkdown(file.path) !== file.previousContent) {
    throw new Error(`Managed asset changed before write: ${file.relativePath}`);
  }
  writeFileAtomic(
    file.path,
    file.newContent,
    file.previousContent === null ? undefined : fs.statSync(file.path).mode,
    file.previousContent === null,
  );
  return true;
}

interface ChangeAnalysis {
  newFiles: FileChange[];
  unchangedFiles: FileChange[];
  autoUpdateFiles: FileChange[]; // Template updated, user didn't modify
  changedFiles: FileChange[]; // User modified, needs confirmation
  userDeletedFiles: FileChange[]; // User deleted (hash exists but file missing)
  protectedPaths: string[];
}

interface ClassifiedMigrationPlan extends ClassifiedMigrations {
  fileSnapshots?: Map<
    MigrationItem,
    { source: PathFingerprint; target?: PathFingerprint }
  >;
}

type ConflictAction = "overwrite" | "skip" | "create-new";

const CLAUDE_SETTINGS_PATH = ".claude/settings.json";

// Paths that should never be touched (true user data)
// spec/ is user-customized content created during init; update should never modify it
const PROTECTED_PATHS = [
  `${DIR_NAMES.WORKFLOW}/${DIR_NAMES.WORKSPACE}`, // workspace/
  `${DIR_NAMES.WORKFLOW}/${DIR_NAMES.TASKS}`, // tasks/
  `${DIR_NAMES.WORKFLOW}/${DIR_NAMES.SPEC}`, // spec/
  `${DIR_NAMES.WORKFLOW}/.developer`,
  `${DIR_NAMES.WORKFLOW}/.current-task`,
];

function getManagedBlock(
  content: string,
  startMarker: string,
  endMarker: string,
): string | null {
  return managedBlock(content, startMarker, endMarker);
}

function replaceManagedBlock(
  existingContent: string,
  templateContent: string,
  startMarker: string,
  endMarker: string,
): string | null {
  const previous = managedBlock(existingContent, startMarker, endMarker);
  if (!previous) {
    return null;
  }
  const existingStart = existingContent.indexOf(startMarker);
  const existingEnd = existingStart + previous.length - endMarker.length;

  const templateBlock = getManagedBlock(
    templateContent,
    startMarker,
    endMarker,
  );
  if (!templateBlock) {
    return null;
  }

  return (
    existingContent.slice(0, existingStart) +
    templateBlock +
    existingContent.slice(existingEnd + endMarker.length)
  );
}

function mergeManagedBlockContent(
  existingContent: string,
  templateContent: string,
  startMarker: string,
  endMarker: string,
): string {
  const replaced = replaceManagedBlock(
    existingContent,
    templateContent,
    startMarker,
    endMarker,
  );
  if (replaced !== null) {
    return replaced;
  }

  const templateBlock = getManagedBlock(
    templateContent,
    startMarker,
    endMarker,
  );
  if (!templateBlock) {
    return templateContent;
  }

  return mergeManagedMarkdown(
    existingContent,
    templateContent,
    startMarker,
    endMarker,
  );
}

function buildManagedBlockTemplate(
  cwd: string,
  relativePath: string,
  templateContent: string,
  startMarker: string,
  endMarker: string,
): string {
  const fullPath = path.join(cwd, ...relativePath.split("/"));
  const existingContent = readManagedMarkdown(fullPath);
  if (existingContent === null) {
    return templateContent;
  }
  return mergeManagedBlockContent(
    existingContent,
    templateContent,
    startMarker,
    endMarker,
  );
}

function buildAgentsMdTemplate(cwd: string): string {
  return buildManagedBlockTemplate(
    cwd,
    FILE_NAMES.AGENTS,
    replacePythonCommandLiterals(agentsMdContent),
    TRELLIS_BLOCK_START,
    TRELLIS_BLOCK_END,
  );
}

function buildCopilotInstructionsTemplate(cwd: string): string {
  return buildManagedBlockTemplate(
    cwd,
    COPILOT_INSTRUCTIONS_PATH,
    replacePythonCommandLiterals(getCopilotInstructions()),
    COPILOT_INSTRUCTIONS_BLOCK_START,
    COPILOT_INSTRUCTIONS_BLOCK_END,
  );
}

function isSafeUntrackedCopilotInstructionsMerge(
  relativePath: string,
  existingContent: string,
  newContent: string,
): boolean {
  if (relativePath !== COPILOT_INSTRUCTIONS_PATH) {
    return false;
  }

  if (
    getManagedBlock(
      existingContent,
      COPILOT_INSTRUCTIONS_BLOCK_START,
      COPILOT_INSTRUCTIONS_BLOCK_END,
    )
  ) {
    return false;
  }

  return (
    mergeManagedBlockContent(
      existingContent,
      getCopilotInstructions(),
      COPILOT_INSTRUCTIONS_BLOCK_START,
      COPILOT_INSTRUCTIONS_BLOCK_END,
    ) === newContent
  );
}

/**
 * Check if a path is blocked by PROTECTED_PATHS
 */
function isProtectedPath(filePath: string): boolean {
  return PROTECTED_PATHS.some(
    (pp) =>
      filePath === pp || filePath.startsWith(pp.endsWith("/") ? pp : pp + "/"),
  );
}

/** Classified safe-file-delete item with reason */
interface SafeFileDeleteClassified {
  item: MigrationItem;
  before?: PathFingerprint;
  cacheSource?: { path: string; before: PathFingerprint };
  action:
    | "delete"
    | "skip-missing"
    | "skip-modified"
    | "skip-protected"
    | "skip-update-skip";
}

/**
 * Collect and classify safe-file-delete migrations
 *
 * safe-file-delete auto-executes (no --migrate needed) when:
 * - File exists
 * - Content hash matches allowed_hashes
 * - Path is not protected or in update.skip
 * - Path is not owned by the current template set
 */
function collectSafeFileDeletes(
  migrations: MigrationItem[],
  cwd: string,
  skipPaths: string[],
  currentTemplatePaths: ReadonlySet<string>,
  /**
   * Bypass `update.skip` for safe-file-delete. Enable this for breaking releases
   * where honoring skip would leave the project half-migrated (old files at
   * protected paths sitting next to the new architecture forever). The hash
   * check in `allowed_hashes` is still the ultimate safety net — user-modified
   * files still stay put with a "skip-modified" warning.
   */
  bypassUpdateSkip = false,
): SafeFileDeleteClassified[] {
  // Historical migrations are loaded forever, so current template ownership
  // must win when a later release intentionally restores a retired path.
  const safeDeletes = migrations.filter(
    (m) => m.type === "safe-file-delete" && !currentTemplatePaths.has(m.from),
  );
  const results: SafeFileDeleteClassified[] = [];

  for (const item of safeDeletes) {
    const fullPath = assertSafeManagedPath(cwd, item.from);

    // Check: file exists?
    const stat = lstatIfPresent(fullPath);
    if (!stat) {
      results.push({ item, action: "skip-missing" });
      continue;
    }
    if (!stat.isFile() || stat.isSymbolicLink()) {
      results.push({ item, action: "skip-modified" });
      continue;
    }

    // Check: protected path? (user data dirs — always protected, never bypassed)
    if (isProtectedPath(item.from)) {
      results.push({ item, action: "skip-protected" });
      continue;
    }

    // Check: update.skip? (can be bypassed for breaking releases)
    if (
      !bypassUpdateSkip &&
      skipPaths.some(
        (skip) =>
          item.from === skip ||
          item.from.startsWith(skip.endsWith("/") ? skip : skip + "/"),
      )
    ) {
      results.push({ item, action: "skip-update-skip" });
      continue;
    }

    // Check: hash matches allowed_hashes?
    if (!item.allowed_hashes || item.allowed_hashes.length === 0) {
      // No allowed hashes defined — skip for safety
      results.push({ item, action: "skip-modified" });
      continue;
    }

    try {
      const content = fs.readFileSync(fullPath, "utf-8");
      const fileHash = computeHash(content);
      if (item.allowed_hashes.includes(fileHash)) {
        results.push({
          item,
          action: "delete",
          before: fingerprintPath(fullPath),
        });
      } else {
        results.push({ item, action: "skip-modified" });
      }
    } catch {
      results.push({ item, action: "skip-missing" });
    }
  }

  for (const { item, action, before } of [...results]) {
    if (
      !item.from.startsWith(".trellis/scripts/") ||
      !item.from.endsWith(".py") ||
      !item.allowed_hashes?.length ||
      (action !== "delete" &&
        !(
          action === "skip-missing" && !fs.existsSync(path.join(cwd, item.from))
        ))
    )
      continue;
    const sourceBefore = fingerprintPath(assertSafeManagedPath(cwd, item.from));
    if (
      action === "delete"
        ? !before || !fingerprintsEqual(sourceBefore, before)
        : sourceBefore.kind !== "absent"
    ) {
      throw new Error(
        `Retired script changed during cache classification: ${item.from}`,
      );
    }
    const cacheDir = path.join(path.dirname(item.from), "__pycache__");
    try {
      const fullCacheDir = path.join(cwd, cacheDir);
      if (fs.lstatSync(fullCacheDir).isSymbolicLink()) continue;
      if (fs.realpathSync(fullCacheDir) !== path.resolve(fullCacheDir))
        continue;
      for (const entry of fs.readdirSync(fullCacheDir, {
        withFileTypes: true,
      })) {
        const parts = entry.name.split(".");
        if (
          !entry.isFile() ||
          parts[0] !== path.basename(item.from, ".py") ||
          !/^cpython-\d+$/.test(parts[1] ?? "") ||
          !(
            (parts.length === 3 && parts[2] === "pyc") ||
            (parts.length === 4 &&
              /^opt-[12]$/.test(parts[2] ?? "") &&
              parts[3] === "pyc")
          )
        )
          continue;
        const from = toPosix(path.join(cacheDir, entry.name));
        const skipped =
          !bypassUpdateSkip &&
          skipPaths.some((skip) =>
            [item.from, from].some(
              (file) =>
                file === skip ||
                file.startsWith(skip.endsWith("/") ? skip : skip + "/"),
            ),
          );
        results.push({
          item: {
            type: "safe-file-delete",
            from,
            description: "Bytecode cache of a retired generated script",
          },
          before: fingerprintPath(path.join(fullCacheDir, entry.name)),
          cacheSource: { path: item.from, before: sourceBefore },
          action: skipped ? "skip-update-skip" : "delete",
        });
      }
    } catch {
      // Missing or unreadable caches are not cleanup candidates.
    }
  }

  return results;
}

/**
 * Print safe-file-delete summary
 */
function printSafeFileDeleteSummary(
  classified: SafeFileDeleteClassified[],
): void {
  const toDelete = classified.filter((c) => c.action === "delete");
  const modified = classified.filter((c) => c.action === "skip-modified");
  const updateSkip = classified.filter((c) => c.action === "skip-update-skip");

  if (
    toDelete.length === 0 &&
    modified.length === 0 &&
    updateSkip.length === 0
  ) {
    return;
  }

  console.log(chalk.cyan("  Deprecated commands cleanup:"));

  if (toDelete.length > 0) {
    for (const c of toDelete) {
      console.log(
        chalk.green(
          `    ✕ ${c.item.from}${c.item.description ? ` (${c.item.description})` : ""}`,
        ),
      );
    }
  }

  if (modified.length > 0) {
    for (const c of modified) {
      console.log(chalk.yellow(`    ? ${c.item.from} (modified, skipped)`));
    }
  }

  if (updateSkip.length > 0) {
    for (const c of updateSkip) {
      console.log(chalk.gray(`    ○ ${c.item.from} (skipped, update.skip)`));
    }
  }

  console.log("");
}

/**
 * Execute safe-file-delete items (delete files + clean up empty dirs)
 */
function executeSafeFileDeletes(
  classified: SafeFileDeleteClassified[],
  cwd: string,
): number {
  const toDelete = classified.filter((c) => c.action === "delete");
  let deleted = 0;
  const removed = new Set<string>();

  for (const c of toDelete) {
    const fullPath = assertSafeManagedPath(cwd, c.item.from);
    const actual = fingerprintPath(fullPath);
    if (actual.kind === "absent") continue;
    if (c.cacheSource) {
      const source = fingerprintPath(
        assertSafeManagedPath(cwd, c.cacheSource.path),
      );
      if (
        removed.has(c.cacheSource.path)
          ? source.kind !== "absent"
          : !fingerprintsEqual(source, c.cacheSource.before)
      ) {
        throw new Error(
          `Retired script changed before cache deletion: ${c.cacheSource.path}`,
        );
      }
    }
    if (
      c.before?.kind !== "file" ||
      !fingerprintsEqual(actual, c.before) ||
      (c.item.allowed_hashes &&
        !c.item.allowed_hashes.includes(
          computeHash(readManagedMarkdown(fullPath) ?? ""),
        ))
    ) {
      throw new Error(
        `Deprecated asset changed before deletion: ${c.item.from}`,
      );
    }
    fs.unlinkSync(fullPath);
    removed.add(c.item.from);
    removeHash(cwd, c.item.from);
    cleanupEmptyDirs(cwd, path.dirname(c.item.from));
    deleted++;
  }

  return deleted;
}

/**
 * Load update.skip paths from .trellis/config.yaml
 *
 * Parses simple YAML structure:
 *   update:
 *     skip:
 *       - path1
 *       - path2
 *
 * @internal Exported for testing only
 */
export function loadUpdateSkipPaths(cwd: string): string[] {
  const configPath = path.join(cwd, DIR_NAMES.WORKFLOW, "config.yaml");
  if (!fs.existsSync(configPath)) return [];

  try {
    const content = fs.readFileSync(configPath, "utf-8");
    const lines = content.split("\n");
    const paths: string[] = [];
    let inUpdate = false;
    let inSkip = false;

    for (const line of lines) {
      const trimmed = line.trimEnd();

      // Check for "update:" section (no indentation or at root level)
      if (/^update:\s*$/.test(trimmed)) {
        inUpdate = true;
        inSkip = false;
        continue;
      }

      // Check for "skip:" under update (indented)
      if (inUpdate && /^\s+skip:\s*$/.test(trimmed)) {
        inSkip = true;
        continue;
      }

      // Collect list items under skip
      if (inSkip) {
        const match = trimmed.match(/^\s+-\s+(.+)$/);
        if (match) {
          paths.push(match[1].trim().replace(/^['"]|['"]$/g, ""));
          continue;
        }
        // If line is non-empty and not a list item, we've left the skip section
        if (trimmed !== "" && !trimmed.startsWith("#")) {
          inSkip = false;
          inUpdate = false;
        }
      }

      // If we're in update but hit a non-indented line, we've left the update section
      if (
        inUpdate &&
        trimmed !== "" &&
        !trimmed.startsWith(" ") &&
        !trimmed.startsWith("#")
      ) {
        inUpdate = false;
        inSkip = false;
      }
    }

    return paths;
  } catch {
    // Config exists but failed to parse — warn user that skip rules won't apply
    console.warn(
      `Warning: failed to parse ${configPath}, update.skip rules will not be applied`,
    );
    return [];
  }
}

/**
 * Extract a "section" from a config.yaml-style template by sectionHeading.
 *
 * A section is delimited by `#---...---` separator lines (the same pattern
 * used in the bundled `config.yaml` template). The first line inside the
 * separator block whose `# ` content matches `sectionHeading` identifies the
 * section; the section spans from that opening separator block through the
 * line preceding the next `#---` separator block (or EOF).
 *
 * Returns the extracted text including its leading separator block, or `null`
 * when no matching section is found.
 *
 * @internal Exported for testing only.
 */
export function extractConfigSection(
  template: string,
  sectionHeading: string,
): string | null {
  const lines = template.split("\n");
  const isSeparator = (line: string): boolean =>
    /^#-{3,}\s*$/.test(line.trimEnd());

  for (let i = 0; i < lines.length; i++) {
    if (!isSeparator(lines[i])) continue;
    // Look ahead for `# <heading>` then another separator that closes the
    // heading block.
    const headingLine = lines[i + 1];
    const closingSeparator = lines[i + 2];
    if (headingLine === undefined || closingSeparator === undefined) continue;
    if (!headingLine.startsWith("# ")) continue;
    if (!isSeparator(closingSeparator)) continue;
    if (headingLine.slice(2).trim() !== sectionHeading) continue;

    // Section starts at i; find the next separator block to bound it.
    let end = lines.length;
    for (let j = i + 3; j < lines.length; j++) {
      if (isSeparator(lines[j])) {
        end = j;
        break;
      }
    }
    return lines.slice(i, end).join("\n").replace(/\n+$/, "");
  }
  return null;
}

/**
 * Apply additive config.yaml sections introduced between two versions.
 *
 * Walks the supplied entries, dedupes by `file+sentinel`, and for each unique
 * entry: if the user file exists and lacks the sentinel, extracts the named
 * section from `templateContent` and appends it. Idempotent — re-running the
 * step on a file that already contains the sentinel is a no-op.
 *
 * @internal Exported for testing only.
 */
export function applyConfigSectionsAdded(
  entries: ConfigSectionAdded[],
  cwd: string,
  bundledTemplates: Map<string, string>,
): { appended: number } {
  const seen = new Set<string>();
  let appended = 0;

  for (const entry of entries) {
    const dedupeKey = `${entry.file}::${entry.sentinel}`;
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);

    const targetPath = assertSafeManagedPath(cwd, entry.file);
    const userContent = readManagedMarkdown(targetPath);
    if (userContent === null) continue;
    if (userContent.includes(entry.sentinel)) continue;

    const template = bundledTemplates.get(entry.file);
    if (!template) continue;

    const section = extractConfigSection(template, entry.sectionHeading);
    if (!section) continue;

    const newline = userContent.includes("\r\n") ? "\r\n" : "\n";
    const separator = userContent.endsWith("\n") ? newline : newline + newline;
    const newContent =
      userContent + separator + section.replaceAll("\n", newline) + newline;
    if (entry.file === ".trellis/config.yaml") parseProjectConfig(newContent);
    if (readManagedMarkdown(targetPath) !== userContent) {
      throw new Error(
        `Configuration changed before section append: ${entry.file}`,
      );
    }
    writeFileAtomic(targetPath, newContent, fs.statSync(targetPath).mode);
    if (readManagedMarkdown(targetPath) !== newContent) {
      throw new Error(
        `Configuration section failed verification: ${entry.file}`,
      );
    }
    console.log(
      chalk.green(
        `  + Added config section "${entry.sectionHeading}" to ${entry.file}`,
      ),
    );
    appended++;
  }

  return { appended };
}

/**
 * Collect all template files that should be managed by update
 * Only collects templates for platforms that are already configured (have directories)
 */
/**
 * Detect if legacy Codex upgrade is needed.
 *
 * Old Trellis versions used `.agents/skills/` as codex's configDir.
 * New versions use `.codex/` for Codex-specific config and `.agents/skills/`
 * as a shared layer.
 *
 * Detection: Trellis-tracked hashes contain `.agents/skills/` entries
 * but `.codex/` does not exist. This avoids misclassifying repos that
 * have `.agents/skills/` from other tools (Kimi CLI, Amp, etc.).
 *
 * Returns true if upgrade is needed. Does NOT perform the upgrade —
 * caller should run configurePlatform("codex") after backup/confirm.
 */
function needsCodexUpgrade(cwd: string): boolean {
  if (fs.existsSync(path.join(cwd, ".codex"))) {
    return false;
  }

  // Legacy Codex marker: old Codex installs tracked command-as-skill files
  // under `.agents/skills/` before `.codex/` existed as a separate config dir.
  // A current or future non-Codex platform may own those paths too, so do not
  // trigger the Codex backfill when a configured non-Codex platform declares
  // the marker paths in its templates.
  const hashes = loadHashes(cwd);
  const legacyMarkers = [
    ".agents/skills/trellis-continue/SKILL.md",
    ".agents/skills/trellis-finish-work/SKILL.md",
  ];
  const hasLegacyMarker = legacyMarkers.some(
    (key) => hashes[key] !== undefined,
  );
  if (!hasLegacyMarker) {
    return false;
  }

  for (const platformId of getConfiguredPlatforms(cwd)) {
    if (platformId === "codex") {
      continue;
    }
    const platformFiles = collectPlatformTemplates(platformId);
    if (platformFiles && legacyMarkers.some((key) => platformFiles.has(key))) {
      return false;
    }
  }

  return true;
}

function preserveExistingClaudeStatusLine(
  cwd: string,
  templates: Map<string, string>,
): void {
  const newSettingsContent = templates.get(CLAUDE_SETTINGS_PATH);
  if (!newSettingsContent) return;

  const settingsPath = path.join(cwd, CLAUDE_SETTINGS_PATH);
  if (!fs.existsSync(settingsPath)) return;

  try {
    const existingSettings = JSON.parse(
      fs.readFileSync(settingsPath, "utf-8"),
    ) as Record<string, unknown>;

    if (!Object.prototype.hasOwnProperty.call(existingSettings, "statusLine")) {
      return;
    }

    const newSettings = JSON.parse(newSettingsContent) as Record<
      string,
      unknown
    >;

    if (Object.prototype.hasOwnProperty.call(newSettings, "statusLine")) {
      return;
    }

    newSettings.statusLine = existingSettings.statusLine;
    templates.set(
      CLAUDE_SETTINGS_PATH,
      `${JSON.stringify(newSettings, null, 2)}\n`,
    );
  } catch {
    // Invalid local JSON is handled by the normal conflict path.
  }
}

function nativeProjectConfigTemplate(cwd: string): string {
  const template = withMarkdownFormatGate(cwd, configYamlTemplate);
  const selected = readProjectConfig(cwd).document.get("python_command");
  return typeof selected === "string"
    ? patchProjectConfigScalar(template, "python_command", selected)
    : template;
}

const RUNTIME_IGNORE_RULES = [
  "session-handoffs/",
  "tasks/**/provider-stderr.log",
];

function runtimeIgnoreContent(existing: string): string {
  const lines = existing.split(/\r?\n/).map((line) => line.trim());
  const missing = RUNTIME_IGNORE_RULES.filter((rule) => {
    const index = lines.lastIndexOf(rule);
    return (
      index < 0 || lines.slice(index + 1).some((line) => line.startsWith("!"))
    );
  });
  return missing.length
    ? existing +
        (existing.endsWith("\n") ? "\n" : "\n\n") +
        "# Private Trellis handoff and provider diagnostics\n" +
        missing.join("\n") +
        "\n"
    : existing;
}

async function collectRegistrySpecTemplates(
  cwd: string,
): Promise<Map<string, string>> {
  const config = loadSpecRegistryConfig(cwd);
  if (!config) return new Map();

  let registry: RegistrySource;
  try {
    registry = parseRegistrySource(config.source);
  } catch (error) {
    console.log(
      chalk.yellow(
        `Warning: invalid registry.spec.source in .trellis/config.yaml: ${
          error instanceof Error ? error.message : String(error)
        }`,
      ),
    );
    return new Map();
  }

  const probe = await probeRegistryIndex(
    `${registry.rawBaseUrl}/index.json`,
    registry,
  );
  if (probe.templates.length > 0) {
    if (!config.template) {
      console.log(
        chalk.gray(
          "Registry spec update skipped: marketplace registries require registry.spec.template.",
        ),
      );
      return new Map();
    }
    const template = probe.templates.find(
      (candidate) => candidate.id === config.template,
    );
    if (!template) {
      console.log(
        chalk.yellow(
          `Warning: registry spec update skipped: template "${config.template}" was not found in registry index.`,
        ),
      );
      return new Map();
    }
    const tempRoot = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "trellis-registry-template-"),
    );
    try {
      const result = await downloadTemplateById(
        tempRoot,
        config.template,
        "overwrite",
        template,
        registry,
        undefined,
        probe.backend,
      );
      if (!result.success) {
        console.log(
          chalk.yellow(
            `Warning: registry spec update skipped: ${result.message}`,
          ),
        );
        return new Map();
      }
      return collectDirectoryFiles(path.join(tempRoot, PATHS.SPEC), PATHS.SPEC);
    } finally {
      await removeDirectory(tempRoot);
    }
  }
  if (!probe.isNotFound) {
    console.log(
      chalk.yellow(
        `Warning: registry spec update skipped: ${
          probe.error?.message ?? "could not reach registry"
        }`,
      ),
    );
    return new Map();
  }

  const result = await fetchRegistrySpecTemplates(registry, probe.backend);
  if (!result.success) {
    console.log(
      chalk.yellow(
        `Warning: registry spec update skipped: ${result.message ?? "download failed"}`,
      ),
    );
    return new Map();
  }
  return result.files;
}

async function collectTemplateFiles(
  cwd: string,
  extraPlatforms?: Set<AITool>,
  /**
   * Bypass `update.skip` when collecting templates. Enable this for breaking
   * releases so new files (e.g. `continue.md` added in 0.5.0) and template
   * updates can land even under skip-protected paths. Without this, users with
   * `.claude/commands/` in their skip list would silently miss new commands.
   * Existing user customizations are still guarded at WRITE time via the
   * "Modified by you" conflict prompt — they can skip per-file there.
   */
  bypassUpdateSkip = false,
): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const platforms = getConfiguredPlatforms(cwd);
  if (extraPlatforms) {
    for (const p of extraPlatforms) {
      platforms.add(p);
    }
  }

  // Python scripts (single source of truth: getAllScripts())
  for (const [scriptPath, content] of getAllScripts()) {
    files.set(`${PATHS.SCRIPTS}/${scriptPath}`, content);
  }

  // Teamwork runtime agent definitions (single source of truth: getAllAgents()).
  // Backfilled by `trellis update` if missing so users who installed before the
  // bundled agents existed pick them up. Edited files take the standard
  // modified-file prompt path.
  for (const [agentFile, content] of getAllAgents()) {
    files.set(`${PATHS.AGENTS}/${agentFile}`, content);
  }

  // Configuration
  files.set(`${DIR_NAMES.WORKFLOW}/teamwork.json`, teamworkConfigTemplate);
  files.set(
    `${DIR_NAMES.WORKFLOW}/config.yaml`,
    readProjectConfig(cwd).content ??
      withMarkdownFormatGate(cwd, configYamlTemplate),
  );
  const ignorePath = `${DIR_NAMES.WORKFLOW}/.gitignore`;
  const existingIgnore = path.join(cwd, ignorePath);
  files.set(
    ignorePath,
    fs.existsSync(existingIgnore)
      ? runtimeIgnoreContent(fs.readFileSync(existingIgnore, "utf8"))
      : gitignoreTemplate,
  );
  // workflow.md is included here because it is runtime-parsed by
  // get_context.py and shared hooks. Keep it on the normal template update
  // path: if the installed file still matches the tracked hash, update the
  // whole file. If the user edited it, the standard modified-file prompt /
  // --force behavior applies. Partial tag-block merging is unsafe because
  // platform routing markers outside [workflow-state:*] blocks are also
  // script-consumed.
  files.set(`${DIR_NAMES.WORKFLOW}/workflow.md`, workflowMdTemplate);
  // workspace/index.md stays excluded — it's runtime-appended by add_session.py
  // (journal index) and has no script-parsed structure.
  files.set(FILE_NAMES.AGENTS, buildAgentsMdTemplate(cwd));

  // Platform-specific templates (only for configured platforms)
  for (const platformId of platforms) {
    const platformFiles = collectPlatformTemplates(platformId);
    if (platformFiles) {
      for (const [filePath, content] of platformFiles) {
        files.set(filePath, content);
      }
      if (platformId === "copilot") {
        files.set(
          COPILOT_INSTRUCTIONS_PATH,
          buildCopilotInstructionsTemplate(cwd),
        );
      }
    }
  }

  // Render native templates before adding any user-owned mixed-file content.
  for (const [filePath, content] of files) {
    if (
      [
        FILE_NAMES.AGENTS,
        COPILOT_INSTRUCTIONS_PATH,
        ".trellis/config.yaml",
        ".trellis/.gitignore",
      ].includes(filePath)
    )
      continue;
    files.set(filePath, replacePythonCommandLiterals(content));
  }
  preserveExistingClaudeStatusLine(cwd, files);

  for (const [filePath, content] of await collectRegistrySpecTemplates(cwd)) {
    files.set(filePath, content);
  }

  // Apply update.skip from config.yaml (unless bypassed for breaking release)
  if (!bypassUpdateSkip) {
    const skipPaths = loadUpdateSkipPaths(cwd);
    if (skipPaths.length > 0) {
      for (const [filePath] of [...files]) {
        if (
          skipPaths.some(
            (skip) =>
              filePath === skip ||
              filePath.startsWith(skip.endsWith("/") ? skip : skip + "/"),
          )
        ) {
          files.delete(filePath);
        }
      }
    }
  }

  return files;
}

/**
 * Analyze changes between current files and templates
 *
 * Uses hash tracking to distinguish between:
 * - User didn't modify + template same = skip (unchangedFiles)
 * - User didn't modify + template updated = auto-update (autoUpdateFiles)
 * - User modified = needs confirmation (changedFiles)
 */
function analyzeChanges(
  cwd: string,
  hashes: TemplateHashes,
  templates: Map<string, string>,
): ChangeAnalysis {
  const result: ChangeAnalysis = {
    newFiles: [],
    unchangedFiles: [],
    autoUpdateFiles: [],
    changedFiles: [],
    userDeletedFiles: [],
    protectedPaths: PROTECTED_PATHS,
  };

  for (const [relativePath, newContent] of templates) {
    const fullPath = assertSafeManagedPath(cwd, relativePath);
    if (relativePath === CODEX_CONFIG_PATH) {
      const current = readCodexConfig(fullPath);
      const seed = splitCodexConfig(newContent);
      if (!seed || seed.suffix)
        throw new Error("Invalid bundled Codex configuration prefix");
      const stored = hashes[relativePath];
      if (current === null && !stored) {
        result.newFiles.push({
          path: fullPath,
          relativePath,
          newContent,
          previousContent: null,
          status: "new",
        });
      } else if (current !== null) {
        const owned =
          typeof current === "string"
            ? ownedCodexConfig(current, stored)
            : undefined;
        if (!owned) {
          console.log(
            chalk.gray(
              `  ○ Preserved shared ${relativePath}: no matching Trellis ownership receipt`,
            ),
          );
        } else if (owned.prefix !== newContent) {
          result.autoUpdateFiles.push({
            path: fullPath,
            relativePath,
            newContent: newContent + owned.suffix,
            previousContent: current,
            templateContent: newContent,
            status: "changed",
          });
        }
      }
      continue;
    }
    const current = readManagedMarkdown(fullPath);
    const exists = current !== null;

    const change: FileChange = {
      path: fullPath,
      relativePath,
      newContent,
      previousContent: current,
      status: "new",
    };

    if (!exists) {
      const storedHash = hashes[relativePath];
      if (storedHash) {
        // Previously installed but user deleted — respect deletion
        result.userDeletedFiles.push(change);
      } else {
        change.status = "new";
        result.newFiles.push(change);
      }
    } else {
      const existingContent = current;
      if (existingContent === newContent) {
        // Content same as template - already up to date
        change.status = "unchanged";
        result.unchangedFiles.push(change);
      } else {
        // Content differs - check if user modified or template updated
        const storedHash = hashes[relativePath];
        const currentHash = computeHash(existingContent);

        if (
          (storedHash && storedHash === currentHash) ||
          (relativePath === `${DIR_NAMES.WORKFLOW}/.gitignore` &&
            newContent.startsWith(existingContent) &&
            newContent === runtimeIgnoreContent(existingContent)) ||
          (!storedHash &&
            isSafeUntrackedCopilotInstructionsMerge(
              relativePath,
              existingContent,
              newContent,
            ))
        ) {
          // Either the tracked hash matches, or this is a known pristine template
          // from before the path was hash-tracked. Safe to auto-update.
          change.status = "changed";
          result.autoUpdateFiles.push(change);
        } else {
          // Hash differs (or no stored hash) - user modified the file
          // Needs confirmation
          change.status = "changed";
          result.changedFiles.push(change);
        }
      }
    }
  }

  return result;
}

/**
 * Receipt entries that are wrong or missing for a file that is already
 * byte-identical to its template.
 *
 * Nothing else repairs these. `analyzeChanges` classifies such a file
 * `unchanged`, and the write-back draws only from `newFiles`,
 * `autoUpdateFiles` and overwritten `changedFiles` — so a poisoned or absent
 * entry beside a pristine file survives every subsequent `trellis update`,
 * however many times it is run. Identical template content across versions is
 * not what saves such an entry from going stale; it is precisely what freezes
 * it, because the file never leaves the `unchanged` bucket.
 *
 * Recording the template's hash here cannot bless a local edit. Membership in
 * `unchangedFiles` means the file on disk already *is* the template, byte for
 * byte, so the value written is the one a correct receipt would already hold.
 * A genuinely customized file differs from its template, lands in
 * `changedFiles`, and is never seen by this function.
 *
 * That also leaves the mixed-ownership paths — `AGENTS.md`,
 * `.github/copilot-instructions.md`, `.trellis/config.yaml` — free to differ
 * from their recorded hash, which for them is the correct state: once the
 * repository has appended its own content they are no longer `unchanged`.
 */
function collectUnchangedFileHashRepairs(
  changes: ChangeAnalysis,
  hashes: TemplateHashes,
): Map<string, string> {
  const files = new Map<string, string>();

  for (const file of changes.unchangedFiles) {
    const key = toPosix(file.relativePath);
    // Existing YAML remains mixed user data, not a freshly emitted template.
    if (key === ".trellis/config.yaml") continue;
    const recorded = hashes[key];
    const markdownTemplate =
      key === FILE_NAMES.AGENTS
        ? agentsMdContent
        : key === COPILOT_INSTRUCTIONS_PATH
          ? getCopilotInstructions()
          : undefined;
    // Merged Markdown can be unchanged while containing unreceipted user text.
    if (
      markdownTemplate !== undefined &&
      file.newContent !== replacePythonCommandLiterals(markdownTemplate)
    )
      continue;

    if (recorded === undefined) {
      if (key === FILE_NAMES.AGENTS) continue;
      // A missing entry is only an omission for a path the receipt is meant
      // to carry. `EXCLUDE_FROM_HASH` holds paths deliberately left out —
      // `.trellis/.gitignore` among them — and adding those here would put
      // this path in disagreement with `initializeHashes` about what the
      // receipt tracks at all.
      if (!shouldExcludeFromHash(key)) {
        files.set(key, file.newContent);
      }
      continue;
    }

    // An entry that already exists and disagrees with the file is repaired
    // whatever the path: a wrong value is strictly worse than an absent one,
    // because it reads as a real local modification.
    if (recorded !== computeHash(file.newContent)) {
      files.set(key, file.newContent);
    }
  }

  return files;
}

/**
 * Print change summary
 */
function printChangeSummary(changes: ChangeAnalysis): void {
  console.log("\nScanning for changes...\n");

  if (changes.newFiles.length > 0) {
    console.log(chalk.green("  New files (will add):"));
    for (const file of changes.newFiles) {
      console.log(chalk.green(`    + ${file.relativePath}`));
    }
    console.log("");
  }

  if (changes.autoUpdateFiles.length > 0) {
    console.log(chalk.cyan("  Template updated (will auto-update):"));
    for (const file of changes.autoUpdateFiles) {
      console.log(chalk.cyan(`    ↑ ${file.relativePath}`));
    }
    console.log("");
  }

  if (changes.unchangedFiles.length > 0) {
    console.log(chalk.gray("  Unchanged files (will skip):"));
    for (const file of changes.unchangedFiles.slice(0, 5)) {
      console.log(chalk.gray(`    ○ ${file.relativePath}`));
    }
    if (changes.unchangedFiles.length > 5) {
      console.log(
        chalk.gray(`    ... and ${changes.unchangedFiles.length - 5} more`),
      );
    }
    console.log("");
  }

  if (changes.changedFiles.length > 0) {
    console.log(chalk.yellow("  Modified by you (need your decision):"));
    for (const file of changes.changedFiles) {
      console.log(chalk.yellow(`    ? ${file.relativePath}`));
    }
    console.log("");
  }

  if (changes.userDeletedFiles.length > 0) {
    console.log(chalk.gray("  Deleted by you (preserved):"));
    for (const file of changes.userDeletedFiles) {
      console.log(chalk.gray(`    \u2715 ${file.relativePath}`));
    }
    console.log("");
  }

  // Only show protected paths that actually exist
  const existingProtectedPaths = changes.protectedPaths.filter((p) => {
    const fullPath = path.join(process.cwd(), p);
    return fs.existsSync(fullPath);
  });

  if (existingProtectedPaths.length > 0) {
    console.log(chalk.gray("  User data (preserved):"));
    for (const protectedPath of existingProtectedPaths) {
      console.log(chalk.gray(`    ○ ${protectedPath}/`));
    }
    console.log("");
  }
}

/**
 * Prompt user for conflict resolution
 */
async function promptConflictResolution(
  file: FileChange,
  options: UpdateOptions,
  applyToAll: { action: ConflictAction | null },
): Promise<ConflictAction> {
  // If we have a batch action, use it
  if (applyToAll.action) {
    return applyToAll.action;
  }

  // Check command-line options
  if (options.force) {
    return "overwrite";
  }
  if (options.skipAll) {
    return "skip";
  }
  if (options.createNew) {
    return "create-new";
  }

  // Interactive prompt
  const { action } = await inquirer.prompt<{ action: string }>([
    {
      type: "list",
      name: "action",
      message: `${file.relativePath} has changes.`,
      choices: [
        {
          name: "[1] Overwrite - Replace with new version",
          value: "overwrite",
        },
        { name: "[2] Skip - Keep your current version", value: "skip" },
        {
          name: "[3] Create copy - Save new version as .new",
          value: "create-new",
        },
        { name: "[a] Apply Overwrite to all", value: "overwrite-all" },
        { name: "[s] Apply Skip to all", value: "skip-all" },
        { name: "[n] Apply Create copy to all", value: "create-new-all" },
      ],
      default: "skip",
    },
  ]);

  if (action === "overwrite-all") {
    applyToAll.action = "overwrite";
    return "overwrite";
  }
  if (action === "skip-all") {
    applyToAll.action = "skip";
    return "skip";
  }
  if (action === "create-new-all") {
    applyToAll.action = "create-new";
    return "create-new";
  }

  return action as ConflictAction;
}

/**
 * Patterns to exclude from backup (user data that shouldn't be backed up)
 */
const BACKUP_EXCLUDE_PATTERNS = [
  ".backup-", // Previous backups
  "/node_modules", // Installed dependencies; restore via package manager
  "/workspace/", // Developer workspace (user data)
  "/tasks/", // Task data (user data)
  "/spec/", // Spec files (user-customized content)
  "/backlog/", // Backlog data (user data)
  "/agent-traces/", // Agent traces (user data, legacy name)
  "/session-handoffs/",
  "/sessions/",
  // Platform-native worktree dirs — these are full sub-repos the CLI
  // spawns for parallel sessions. Backing them up on every update would
  // snapshot the entire nested working tree. Confirmed conventions:
  //   Claude Code: .claude/worktrees/
  //   Cursor CLI:  .cursor/worktrees/
  //   Gemini CLI:  .gemini/worktrees/
  // Matches any platform using the same convention (future-proof).
  "/worktrees/",
  "/worktree/",
];

/**
 * Check if a path should be excluded from backup
 * @internal Exported for testing only
 */
export function shouldExcludeFromBackup(relativePath: string): boolean {
  // Normalize Windows backslashes to forward slashes so patterns like
  // "/worktrees/" / "/tasks/" match regardless of host OS. Without this,
  // Windows `path.relative` returns `.claude\worktrees\...` and none of
  // the slash-prefixed exclude patterns trigger — which causes
  // `collectAllFiles` to descend into platform worktrees (full nested
  // project copies) and explode the scan. Same normalization pattern
  // used by `isManagedPath` in configurators/index.ts.
  const normalized = relativePath.replace(/\\/g, "/");
  for (const pattern of BACKUP_EXCLUDE_PATTERNS) {
    if (normalized.includes(pattern)) {
      return true;
    }
  }
  return false;
}

/**
 * Snapshot only positively owned assets and the current update scope.
 */
function createFullBackup(cwd: string, scope: Iterable<string>): string {
  const backup = createAssetBackup(cwd, "update", assetBackupScope(cwd, scope));
  return path.join(cwd, DIR_NAMES.WORKFLOW, backup.id);
}

/**
 * Update version file
 */
function updateVersionFile(cwd: string): void {
  const versionPath = assertSafeManagedPath(cwd, ".trellis/.version");
  const previous = readManagedMarkdown(versionPath);
  writeFileAtomic(
    versionPath,
    VERSION,
    previous === null ? undefined : fs.statSync(versionPath).mode,
    previous === null,
  );
  if (readManagedMarkdown(versionPath) !== VERSION) {
    throw new Error("Update version stamp failed verification");
  }
}

/**
 * Get current installed version
 */
function getInstalledVersion(cwd: string): string {
  const versionPath = path.join(cwd, DIR_NAMES.WORKFLOW, ".version");
  if (fs.existsSync(versionPath)) {
    return fs.readFileSync(versionPath, "utf-8").trim();
  }
  return "unknown";
}

/**
 * Fetch latest version from npm registry
 */
async function getLatestNpmVersion(): Promise<string | null> {
  try {
    const response = await fetch(
      `https://registry.npmjs.org/${PACKAGE_NAME}/latest`,
    );
    if (!response.ok) {
      return null;
    }
    const data = (await response.json()) as { version?: string };
    return data.version ?? null;
  } catch {
    return null;
  }
}

/**
 * Collect files and opaque non-file/excluded objects without following links.
 */
function collectAllFiles(dirPath: string, cwd = process.cwd()): string[] {
  const rootStat = fs.lstatSync(dirPath, { throwIfNoEntry: false });
  if (!rootStat) return [];
  if (
    !rootStat.isDirectory() ||
    shouldExcludeFromBackup(`${toPosix(path.relative(cwd, dirPath))}/`)
  ) {
    return [dirPath];
  }

  const files: string[] = [];
  const stack = [dirPath];

  while (stack.length > 0) {
    const currentDir = stack.pop();
    if (!currentDir) continue;

    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relativePath = path.relative(cwd, fullPath);

      // Never follow symlinks / Windows directory junctions — a junction
      // pointing at an ancestor would loop the scan forever. Node's
      // `isSymbolicLink()` returns true for NTFS junctions since v12.
      if (entry.isDirectory() && !shouldExcludeFromBackup(`${relativePath}/`)) {
        stack.push(fullPath);
      } else {
        // An omitted subtree is not an empty directory or proof of ownership.
        files.push(fullPath);
      }
    }
  }

  return files;
}

/**
 * Whether every file under `dirRelativePath` byte-matches the CURRENT
 * template content for its path. Stricter than {@link isDirectorySafeToReplace},
 * which also accepts files that are merely unmodified relative to an old
 * stored hash (i.e. stale-but-untouched). Used to decide the safe *direction*
 * of a rename-dir merge when both source and target exist: if the target
 * already holds canonical current-version bytes, the source (however it got
 * there) must not be allowed to overwrite it with older/differently-flavored
 * content (#447 — a legacy `.pi/skills/` copy rendered with the Pi-specific
 * resolver must not clobber the shared, neutral `.agents/skills/` content
 * Codex/Gemini already wrote).
 */
function dirMatchesCurrentTemplates(
  cwd: string,
  dirRelativePath: string,
  templates: Map<string, string>,
): boolean {
  const dirFullPath = path.join(cwd, dirRelativePath);
  if (!fs.existsSync(dirFullPath)) return false;

  const files = collectAllFiles(dirFullPath, cwd);
  if (files.length === 0) return false;

  for (const fullPath of files) {
    const relativePath = toPosix(path.relative(cwd, fullPath));
    if (
      !fs.lstatSync(fullPath).isFile() ||
      isProtectedPath(relativePath) ||
      shouldExcludeFromBackup(relativePath)
    )
      return false;
    const templateContent = templates.get(relativePath);
    if (templateContent === undefined) return false;
    if (fs.readFileSync(fullPath, "utf-8") !== templateContent) return false;
  }

  return true;
}

/**
 * Check if a directory only contains unmodified template files
 * Returns true if safe to delete:
 * - All files are tracked and unmodified, OR
 * - All files match current template content (even if not tracked)
 */
function isDirectorySafeToReplace(
  cwd: string,
  dirRelativePath: string,
  hashes: TemplateHashes,
  templates: Map<string, string>,
): boolean {
  const dirFullPath = path.join(cwd, dirRelativePath);
  if (!fs.existsSync(dirFullPath)) return true;

  const files = collectAllFiles(dirFullPath, cwd);
  if (files.length === 0) return true; // Empty directory is safe

  for (const fullPath of files) {
    // POSIX-normalize: hashes/templates keys are persisted as POSIX, but
    // `path.relative` returns OS-native separators (backslash on Windows).
    const relativePath = toPosix(path.relative(cwd, fullPath));
    if (
      !fs.lstatSync(fullPath).isFile() ||
      isProtectedPath(relativePath) ||
      shouldExcludeFromBackup(relativePath)
    )
      return false;
    const storedHash = hashes[relativePath];
    const templateContent = templates.get(relativePath);

    // Check if file matches template content (handles untracked files)
    if (templateContent !== undefined) {
      const currentContent = fs.readFileSync(fullPath, "utf-8");
      if (currentContent === templateContent) {
        // File matches template - safe
        continue;
      }
    }

    // Check if file is tracked and unmodified
    if (storedHash && !isTemplateModified(cwd, relativePath, hashes)) {
      // Tracked and unmodified - safe
      continue;
    }

    // File is either user-created or user-modified - not safe
    return false;
  }

  return true;
}

/**
 * Recursively delete a directory
 */
function removeDirectoryRecursive(dirPath: string): void {
  if (!fs.existsSync(dirPath)) return;
  fs.rmSync(dirPath, { recursive: true, force: true });
}

/**
 * Check if a file is safe to overwrite (matches template content)
 */
function isFileSafeToReplace(
  cwd: string,
  relativePath: string,
  templates: Map<string, string>,
): boolean {
  const fullPath = path.join(cwd, relativePath);
  if (!fs.existsSync(fullPath)) return true;

  const templateContent = templates.get(relativePath);
  if (!templateContent) return false; // Not a template file

  const currentContent = fs.readFileSync(fullPath, "utf-8");
  return currentContent === templateContent;
}

/**
 * Classify migrations based on file state and user modifications
 */
/**
 * Whether the manifest records any file under `dirRelativePath` — i.e. whether
 * Trellis actually created this directory. Used to gate rename-dir migrations:
 * a directory Trellis never wrote (e.g. a user's own `.windsurf/` editor
 * config that merely shares a path with a retired Trellis platform dir) must
 * not be auto-moved.
 */
export function dirHasManifestEntries(
  dirRelativePath: string,
  hashes: TemplateHashes,
): boolean {
  const prefix = dirRelativePath.endsWith("/")
    ? dirRelativePath
    : dirRelativePath + "/";
  return Object.keys(hashes).some(
    (key) => key === dirRelativePath || key.startsWith(prefix),
  );
}

export function classifyMigrations(
  migrations: MigrationItem[],
  cwd: string,
  hashes: TemplateHashes,
  templates: Map<string, string>,
): ClassifiedMigrationPlan {
  const fileSnapshots = new Map<
    MigrationItem,
    { source: PathFingerprint; target?: PathFingerprint }
  >();
  const result: ClassifiedMigrationPlan = {
    auto: [],
    confirm: [],
    conflict: [],
    skip: [],
    fileSnapshots,
  };
  const seen = new Set<string>();

  for (const item of migrations) {
    const key = JSON.stringify([item.type, item.from, item.to ?? null]);
    if (seen.has(key)) continue;
    seen.add(key);
    // safe-file-delete handled separately (not via --migrate)
    if (item.type === "safe-file-delete") continue;

    // Enforce PROTECTED_PATHS — never migrate FROM protected paths (prevents moving/deleting user data)
    if (isProtectedPath(item.from)) {
      result.skip.push(item);
      continue;
    }
    // For non-rename types, also block writing TO protected paths
    // rename/rename-dir are allowed to target protected paths (e.g., 0.2.0 renames into .trellis/workspace)
    if (
      item.to &&
      isProtectedPath(item.to) &&
      item.type !== "rename" &&
      item.type !== "rename-dir"
    ) {
      result.skip.push(item);
      continue;
    }

    const oldPath = path.join(cwd, item.from);
    const oldExists = fs.existsSync(oldPath);

    if (!oldExists) {
      // Old file doesn't exist, nothing to migrate
      const producedByPlan = [
        ...result.auto,
        ...result.confirm,
        ...result.skip.filter((previous) => fileSnapshots.has(previous)),
      ].some(
        (previous) =>
          previous.to &&
          (previous.type === "rename" || previous.type === "rename-dir") &&
          (item.from === previous.to ||
            (previous.type === "rename-dir" &&
              item.from.startsWith(previous.to.replace(/\/+$/, "") + "/"))),
      );
      if (producedByPlan) {
        fileSnapshots.set(item, {
          source: { kind: "absent" },
          ...(item.to
            ? { target: fingerprintPath(assertSafeManagedPath(cwd, item.to)) }
            : {}),
        });
      }
      result.skip.push(item);
      continue;
    }

    const snapshot =
      item.type === "rename" || item.type === "delete"
        ? {
            source: fingerprintPath(assertSafeManagedPath(cwd, item.from)),
            ...(item.to
              ? { target: fingerprintPath(assertSafeManagedPath(cwd, item.to)) }
              : {}),
          }
        : undefined;
    if (
      snapshot &&
      (snapshot.source.kind !== "file" ||
        (snapshot.target && !["file", "absent"].includes(snapshot.target.kind)))
    ) {
      throw new Error(`Unsafe migration file object: ${item.from}`);
    }

    if (item.type === "rename" && item.to) {
      const newPath = path.join(cwd, item.to);
      const newExists = fs.existsSync(newPath);

      if (newExists) {
        // Both exist - check if new file matches template (safe to overwrite)
        if (isFileSafeToReplace(cwd, item.to, templates)) {
          // New file is just template content - safe to delete and rename
          result.auto.push(item);
        } else {
          // New file has user content - conflict
          result.conflict.push(item);
        }
      } else if (isTemplateModified(cwd, item.from, hashes)) {
        // User has modified the file - needs confirmation
        result.confirm.push(item);
      } else {
        // Unmodified template - safe to auto-migrate
        result.auto.push(item);
      }
    } else if (item.type === "rename-dir" && item.to) {
      const newPath = path.join(cwd, item.to);
      const newExists = fs.existsSync(newPath);

      if (newExists) {
        // Target exists - check if it only contains unmodified template files
        if (
          isDirectorySafeToReplace(cwd, item.to, hashes, templates) &&
          (!dirMatchesCurrentTemplates(cwd, item.to, templates) ||
            isDirectorySafeToReplace(cwd, item.from, hashes, templates))
        ) {
          // Safe to delete target and rename source
          result.auto.push(item);
        } else {
          // Target has user modifications - conflict
          result.conflict.push(item);
        }
      } else if (dirHasManifestEntries(item.from, hashes)) {
        // Trellis created this directory (the manifest tracks files under it),
        // so the rename is ours to make.
        result.auto.push(item);
      } else {
        // Target absent and the source has no manifest record: this is very
        // likely a user-owned directory that merely shares a path with a
        // retired Trellis platform dir (e.g. a real `.windsurf/` editor
        // config). Skipping avoids silently moving the user's data out from
        // under their editor — even under --force, since skip never executes.
        result.skip.push(item);
      }
    } else if (item.type === "delete") {
      if (isTemplateModified(cwd, item.from, hashes)) {
        // User has modified - needs confirmation before delete
        result.confirm.push(item);
      } else {
        // Unmodified - safe to auto-delete
        result.auto.push(item);
      }
    }
    if (snapshot) {
      if (
        !fingerprintsEqual(fingerprintPath(oldPath), snapshot.source) ||
        (item.to &&
          snapshot.target &&
          !fingerprintsEqual(
            fingerprintPath(path.join(cwd, item.to)),
            snapshot.target,
          ))
      ) {
        throw new Error(
          `Migration changed during classification: ${item.from}`,
        );
      }
      fileSnapshots.set(item, snapshot);
    }
  }

  return result;
}

function assertMigrationFileSnapshot(
  cwd: string,
  item: MigrationItem,
  snapshots: ClassifiedMigrationPlan["fileSnapshots"],
): void {
  if (!snapshots || item.type === "rename-dir") return;
  const expected = snapshots.get(item);
  if (
    !expected ||
    !fingerprintsEqual(
      fingerprintPath(assertSafeManagedPath(cwd, item.from)),
      expected.source,
    ) ||
    (item.to &&
      expected.target &&
      !fingerprintsEqual(
        fingerprintPath(assertSafeManagedPath(cwd, item.to)),
        expected.target,
      ))
  ) {
    throw new Error(
      `Migration changed after preview: ${item.from}; preserve both sides and preview again`,
    );
  }
}

/** Follow declared missing sources only, not files that appeared independently. */
function followingMigrations(
  classified: ClassifiedMigrationPlan,
  moves: MigrationResult["renamedPaths"],
): MigrationItem[] {
  const following: MigrationItem[] = [];
  const reachable = [...moves];
  for (const move of reachable) {
    for (const item of classified.skip) {
      if (
        following.includes(item) ||
        isProtectedPath(item.from) ||
        classified.fileSnapshots?.get(item)?.source.kind !== "absent" ||
        !(
          item.from === move.to ||
          (move.directory &&
            item.from.startsWith(move.to.replace(/\/+$/, "") + "/"))
        )
      )
        continue;
      following.push(item);
      if (item.to && (item.type === "rename" || item.type === "rename-dir")) {
        reachable.push({
          from: item.from,
          to: item.to,
          directory: item.type === "rename-dir",
        });
      }
    }
  }
  return following;
}

/**
 * Print migration summary
 */
function printMigrationSummary(classified: ClassifiedMigrations): void {
  const total =
    classified.auto.length +
    classified.confirm.length +
    classified.conflict.length +
    classified.skip.length;

  if (total === 0) {
    console.log(chalk.gray("  No migrations to apply.\n"));
    return;
  }

  if (classified.auto.length > 0) {
    console.log(chalk.green("  ✓ Auto-migrate (unmodified):"));
    for (const item of classified.auto) {
      if (item.type === "rename") {
        console.log(chalk.green(`    ${item.from} → ${item.to}`));
      } else if (item.type === "rename-dir") {
        console.log(chalk.green(`    [dir] ${item.from}/ → ${item.to}/`));
      } else {
        console.log(chalk.green(`    ✕ ${item.from}`));
      }
    }
    console.log("");
  }

  if (classified.confirm.length > 0) {
    console.log(chalk.yellow("  ⚠ Requires confirmation (modified by user):"));
    for (const item of classified.confirm) {
      if (item.type === "rename") {
        console.log(chalk.yellow(`    ${item.from} → ${item.to}`));
      } else {
        console.log(chalk.yellow(`    ✕ ${item.from}`));
      }
    }
    console.log("");
  }

  if (classified.conflict.length > 0) {
    console.log(chalk.red("  ⊘ Conflict (both old and new exist):"));
    for (const item of classified.conflict) {
      if (item.type === "rename-dir") {
        console.log(chalk.red(`    [dir] ${item.from}/ ↔ ${item.to}/`));
      } else {
        console.log(chalk.red(`    ${item.from} ↔ ${item.to}`));
      }
    }
    console.log(
      chalk.gray(
        "    → Resolve manually: merge or delete one, then re-run update",
      ),
    );
    console.log("");
  }

  if (classified.skip.length > 0) {
    console.log(
      chalk.gray("  ○ Skipping (not found, protected, or not Trellis-owned):"),
    );
    for (const item of classified.skip.slice(0, 3)) {
      console.log(chalk.gray(`    ${item.from}`));
    }
    if (classified.skip.length > 3) {
      console.log(chalk.gray(`    ... and ${classified.skip.length - 3} more`));
    }
    console.log("");
  }
}

/**
 * Prompt user for migration action on a single item.
 *
 * Design notes:
 * - Default is `backup-rename`: safest — preserves user's content as a .backup
 *   alongside the rename, so Enter-to-continue never destroys work or leaves
 *   stale paths behind.
 * - "Skip" leaves a stale old path that won't be cleaned by later updates —
 *   warn explicitly so users understand the consequence.
 * - Show manifest description + why-flagged so users can make an informed
 *   choice without needing to dig through the diff.
 */
async function promptMigrationAction(
  item: MigrationItem,
): Promise<MigrationAction> {
  const headline =
    item.type === "rename"
      ? `${chalk.cyan(item.from)} → ${chalk.green(item.to)}`
      : `${chalk.red("Delete")} ${chalk.cyan(item.from)}`;

  const description =
    item.description ?? "No description provided in manifest.";

  // Actions with inline guidance so users see the trade-off per choice.
  const renameLabel =
    item.type === "rename"
      ? "[r] Rename anyway — use if the file is unchanged, or any edits are fine to move as-is"
      : "[d] Delete anyway — use if you don't need this file (already migrated to replacement)";
  const backupLabel =
    item.type === "rename"
      ? "[b] Backup original, then proceed — SAFEST: writes <new-path>.backup with your current content, then renames"
      : "[b] Backup original, then proceed — SAFEST: writes <path>.backup with your current content, then deletes";
  const skipLabel =
    item.type === "rename"
      ? "[s] Skip — leaves the old path in place (you'll see it flagged on future updates until cleaned up manually)"
      : "[s] Skip — keeps the deprecated file (you'll see it flagged on future updates until cleaned up manually)";

  // Prefer the per-migration `reason` (version-specific context authored in the
  // manifest) over a generic fallback. Hardcoding version-specific hints here
  // rots fast — every release gets a new set of edge cases.
  const whyFlagged = item.reason
    ? chalk.gray(
        item.reason
          .split("\n")
          .map((line) => `  ${line}`)
          .join("\n"),
      )
    : chalk.gray(
        `  Why prompted: file content doesn't match the Trellis template hash\n` +
          `  for this path — usually local customization. If unsure, pick [b].`,
      );

  const message = [
    headline,
    "",
    chalk.bold("  What:") + " " + description,
    whyFlagged,
    "",
    chalk.bold("  Choose:"),
  ].join("\n");

  const { choice } = await inquirer.prompt<{ choice: MigrationAction }>([
    {
      type: "list",
      name: "choice",
      message,
      choices: [
        { name: backupLabel, value: "backup-rename" as MigrationAction },
        { name: renameLabel, value: "rename" as MigrationAction },
        { name: skipLabel, value: "skip" as MigrationAction },
      ],
      default: "backup-rename",
    },
  ]);

  return choice;
}

/**
 * Sort migrations for safe execution order
 * - rename-dir with deeper paths first (to handle nested directories)
 * - rename-dir before rename/delete
 */
/** @internal Exported for testing only */
export function sortMigrationsForExecution(
  migrations: MigrationItem[],
): MigrationItem[] {
  return [...migrations].sort((a, b) => {
    // rename-dir should be sorted by path depth (deeper first)
    if (a.type === "rename-dir" && b.type === "rename-dir") {
      const aDepth = a.from.split("/").length;
      const bDepth = b.from.split("/").length;
      return bDepth - aDepth; // Deeper paths first
    }
    // rename-dir before rename/delete (directories first)
    if (a.type === "rename-dir" && b.type !== "rename-dir") return -1;
    if (a.type !== "rename-dir" && b.type === "rename-dir") return 1;
    return 0;
  });
}

/**
 * Execute classified migrations
 *
 * @param options.force - Force migrate modified files without asking
 * @param options.skipAll - Skip all modified files without asking
 * If neither is set, prompts interactively for modified files
 */
export async function executeMigrations(
  classified: ClassifiedMigrationPlan,
  cwd: string,
  options: { force?: boolean; skipAll?: boolean },
  templates: Map<string, string>,
): Promise<MigrationResult> {
  const result: MigrationResult = {
    renamed: 0,
    renamedPaths: [],
    deleted: 0,
    skipped: 0,
    conflicts: classified.conflict.length,
  };
  const admitted = [
    ...classified.auto,
    ...(options.skipAll ? [] : classified.confirm),
  ];
  const potentialMoves = admitted.flatMap((item) =>
    item.to && (item.type === "rename" || item.type === "rename-dir")
      ? [
          {
            from: item.from,
            to: item.to,
            directory: item.type === "rename-dir",
          },
        ]
      : [],
  );
  for (const item of [
    ...admitted,
    ...followingMigrations(classified, potentialMoves),
  ]) {
    assertMigrationFileSnapshot(cwd, item, classified.fileSnapshots);
  }

  // Sort migrations for safe execution order
  const sortedAuto = sortMigrationsForExecution(classified.auto);
  const produced = new Map<string, PathFingerprint>();

  // 1. Execute auto migrations (unmodified files and directories)
  for (const item of sortedAuto) {
    assertMigrationFileSnapshot(cwd, item, classified.fileSnapshots);
    if (item.type === "rename" && item.to) {
      const oldPath = path.join(cwd, item.from);
      const newPath = path.join(cwd, item.to);
      const before = fingerprintPath(oldPath);

      // Ensure target directory exists
      fs.mkdirSync(path.dirname(newPath), { recursive: true });
      fs.renameSync(oldPath, newPath);

      // Update hash tracking
      renameHash(cwd, item.from, item.to);

      // Make executable if it's a script
      if (item.to.endsWith(".sh") || item.to.endsWith(".py")) {
        fs.chmodSync(newPath, "755");
      }
      const expected =
        before.kind === "file" &&
        process.platform !== "win32" &&
        (item.to.endsWith(".sh") || item.to.endsWith(".py"))
          ? { ...before, mode: 0o755 }
          : before;
      if (!fingerprintsEqual(fingerprintPath(newPath), expected))
        throw new Error(`Migration failed verification: ${item.to}`);
      produced.set(item.to, expected);

      // Clean up empty source directory
      cleanupEmptyDirs(cwd, path.dirname(item.from));

      result.renamed++;
      result.renamedPaths.push({
        from: item.from,
        to: item.to,
        directory: false,
      });
    } else if (item.type === "rename-dir" && item.to) {
      const oldPath = path.join(cwd, item.from);
      const newPath = path.join(cwd, item.to);
      const before = fingerprintPath(oldPath);
      const oldPrefix = item.from.endsWith("/") ? item.from : item.from + "/";
      const newPrefix = item.to.endsWith("/") ? item.to : item.to + "/";
      const hashes = loadHashes(cwd);

      // Classification may predate a prompt; prove the actual deletion side again.
      if (
        fs.existsSync(newPath) &&
        !isDirectorySafeToReplace(cwd, item.to, hashes, templates)
      ) {
        throw new Error(
          `Migration target changed: ${item.to}; preserving both directories`,
        );
      }

      // Target already exists and already holds canonical, current-version
      // content (e.g. Codex/Gemini already wrote the shared `.agents/skills/`
      // root before Pi's legacy `.pi/skills/` copy gets retired). Renaming
      // the source in would clobber good content with older/differently-
      // flavored bytes, so just drop the now-redundant source instead (#447).
      if (
        fs.existsSync(newPath) &&
        dirMatchesCurrentTemplates(cwd, item.to, templates)
      ) {
        if (!isDirectorySafeToReplace(cwd, item.from, hashes, templates)) {
          throw new Error(
            `Migration source changed: ${item.from}; preserving both directories`,
          );
        }
        removeDirectoryRecursive(oldPath);

        const updatedHashes: TemplateHashes = {};
        for (const [hashPath, hashValue] of Object.entries(hashes)) {
          if (hashPath.startsWith(oldPrefix)) continue; // source retired
          updatedHashes[hashPath] = hashValue;
        }
        saveHashes(cwd, updatedHashes);

        result.deleted++;
        continue;
      }

      // The target was rechecked above, not merely during classification.
      // delete it first before renaming
      if (fs.existsSync(newPath)) {
        removeDirectoryRecursive(newPath);
      }

      // Ensure parent directory exists
      fs.mkdirSync(path.dirname(newPath), { recursive: true });

      // Rename the entire directory (includes all user files)
      fs.renameSync(oldPath, newPath);
      if (!fingerprintsEqual(fingerprintPath(newPath), before))
        throw new Error(`Migration failed verification: ${item.to}`);
      produced.set(item.to, before);

      // Batch update hash tracking for all files in the directory
      const updatedHashes: TemplateHashes = {};
      for (const [hashPath, hashValue] of Object.entries(hashes)) {
        if (hashPath.startsWith(oldPrefix)) {
          // Rename path: old prefix -> new prefix
          const newHashPath = newPrefix + hashPath.slice(oldPrefix.length);
          updatedHashes[newHashPath] = hashValue;
        } else if (hashPath.startsWith(newPrefix)) {
          // Skip old hashes from deleted target directory
          // (they will be replaced by renamed source files)
          continue;
        } else {
          // Keep unchanged
          updatedHashes[hashPath] = hashValue;
        }
      }
      saveHashes(cwd, updatedHashes);

      result.renamed++;
      result.renamedPaths.push({
        from: item.from,
        to: item.to,
        directory: true,
      });
    } else if (item.type === "delete") {
      const filePath = path.join(cwd, item.from);
      fs.unlinkSync(filePath);

      // Remove from hash tracking
      removeHash(cwd, item.from);

      // Clean up empty directory
      cleanupEmptyDirs(cwd, path.dirname(item.from));

      result.deleted++;
    }
  }

  // 2. Handle confirm items (modified files)
  // Note: All files are already backed up by createMigrationBackup before execution
  for (const item of classified.confirm) {
    let action: MigrationAction;

    if (options.force) {
      // Force mode: proceed (already backed up)
      action = "rename";
    } else if (options.skipAll) {
      // Skip mode: skip all modified files
      action = "skip";
    } else {
      // Default: interactive prompt
      action = await promptMigrationAction(item);
    }

    if (action === "skip") {
      result.skipped++;
      continue;
    }
    assertMigrationFileSnapshot(cwd, item, classified.fileSnapshots);

    // For `backup-rename`, leave an inline .backup copy of the user's modified
    // original next to the new location (for rename) or in place (for delete).
    // This is in addition to the full project snapshot at .trellis/.backup-*/;
    // the inline copy is more discoverable when the user wants to diff or merge
    // their customizations against the new template.
    if (item.type === "rename" && item.to) {
      const oldPath = path.join(cwd, item.from);
      const newPath = path.join(cwd, item.to);
      const before = fingerprintPath(oldPath);

      fs.mkdirSync(path.dirname(newPath), { recursive: true });

      if (action === "backup-rename") {
        // Copy original alongside the new path before the rename overwrites nothing
        // (target dir is guaranteed fresh since `conflict` is handled elsewhere).
        fs.copyFileSync(
          oldPath,
          newPath + ".backup",
          fs.constants.COPYFILE_EXCL,
        );
      }

      fs.renameSync(oldPath, newPath);
      renameHash(cwd, item.from, item.to);

      if (item.to.endsWith(".sh") || item.to.endsWith(".py")) {
        fs.chmodSync(newPath, "755");
      }
      const expected =
        before.kind === "file" &&
        process.platform !== "win32" &&
        (item.to.endsWith(".sh") || item.to.endsWith(".py"))
          ? { ...before, mode: 0o755 }
          : before;
      if (!fingerprintsEqual(fingerprintPath(newPath), expected))
        throw new Error(`Migration failed verification: ${item.to}`);
      produced.set(item.to, expected);

      // Clean up empty source directory
      cleanupEmptyDirs(cwd, path.dirname(item.from));

      result.renamed++;
      result.renamedPaths.push({
        from: item.from,
        to: item.to,
        directory: false,
      });
    } else if (item.type === "delete") {
      const filePath = path.join(cwd, item.from);

      if (action === "backup-rename") {
        // Keep a .backup copy in place before deletion so the user can recover
        // inline without digging through .trellis/.backup-*/.
        fs.copyFileSync(
          filePath,
          filePath + ".backup",
          fs.constants.COPYFILE_EXCL,
        );
      }

      fs.unlinkSync(filePath);
      removeHash(cwd, item.from);

      // Clean up empty directory
      cleanupEmptyDirs(cwd, path.dirname(item.from));

      result.deleted++;
    }
  }

  // Only our verified moves may expose an initially absent source.
  const following = followingMigrations(classified, result.renamedPaths);
  for (const item of following) {
    for (const [target, expected] of produced) {
      if (
        (item.from === target ||
          item.from.startsWith(target.replace(/\/+$/, "") + "/")) &&
        !fingerprintsEqual(
          fingerprintPath(assertSafeManagedPath(cwd, target)),
          expected,
        )
      ) {
        throw new Error(
          `Migration changed before the next declared hop: ${target}`,
        );
      }
    }
    const target = classified.fileSnapshots?.get(item)?.target;
    if (
      item.to &&
      target &&
      !fingerprintsEqual(
        fingerprintPath(assertSafeManagedPath(cwd, item.to)),
        target,
      )
    ) {
      throw new Error(
        `Migration target changed before the next declared hop: ${item.to}`,
      );
    }
  }
  if (following.length > 0) {
    const next = await executeMigrations(
      classifyMigrations(following, cwd, loadHashes(cwd), templates),
      cwd,
      options,
      templates,
    );
    result.renamed += next.renamed;
    result.deleted += next.deleted;
    result.skipped += next.skipped;
    result.conflicts += next.conflicts;
    result.renamedPaths.push(...next.renamedPaths);
  }
  result.skipped += classified.skip.length - following.length;

  return result;
}

/**
 * Print migration result summary
 */
function printMigrationResult(result: MigrationResult): void {
  const parts: string[] = [];

  if (result.renamed > 0) {
    parts.push(`${result.renamed} renamed`);
  }
  if (result.deleted > 0) {
    parts.push(`${result.deleted} deleted`);
  }
  if (result.skipped > 0) {
    parts.push(`${result.skipped} skipped`);
  }
  if (result.conflicts > 0) {
    parts.push(
      `${result.conflicts} conflict${result.conflicts > 1 ? "s" : ""}`,
    );
  }

  if (parts.length > 0) {
    console.log(chalk.cyan(`Migration complete: ${parts.join(", ")}`));
  }
}

/**
 * One-time 0.2.0 migration: rename `traces-*.md` → `journal-*.md` in every
 * developer workspace directory.
 *
 * Never overwrites an existing `journal-N.md`: a newer session may already
 * have created it, and `.trellis/workspace/` is excluded from the update
 * backup (see `BACKUP_EXCLUDE_PATTERNS`), so clobbering it would be
 * unrecoverable data loss. Conflicting `traces-N.md` files are left in place
 * and reported instead.
 */
export function renameTracesToJournal(workspaceDir: string): {
  renamed: number;
  skipped: string[];
} {
  const skipped: string[] = [];
  let renamed = 0;
  const workspace = lstatIfPresent(workspaceDir);
  if (!workspace) return { renamed, skipped };
  if (!workspace.isDirectory())
    throw new Error(
      `Workspace log migration requires a literal directory: ${workspaceDir}`,
    );

  for (const dev of fs.readdirSync(workspaceDir)) {
    const devPath = path.join(workspaceDir, dev);
    const developer = fs.lstatSync(devPath);
    if (developer.isSymbolicLink()) {
      console.warn(`Kept linked developer workspace: ${devPath}`);
      continue;
    }
    if (!developer.isDirectory()) continue;

    for (const file of fs.readdirSync(devPath)) {
      if (!(file.startsWith("traces-") && file.endsWith(".md"))) continue;
      const oldPath = path.join(devPath, file);
      const newPath = path.join(devPath, file.replace("traces-", "journal-"));
      if (!fs.lstatSync(oldPath).isFile()) {
        console.warn(`Kept non-regular trace path: ${oldPath}`);
        continue;
      }
      if (lstatIfPresent(newPath)) {
        skipped.push(oldPath);
        continue;
      }
      fs.renameSync(oldPath, newPath);
      renamed++;
    }
  }
  return { renamed, skipped };
}

/**
 * Main update command
 */
function updateCandidate(): string {
  const source = fileURLToPath(import.meta.url);
  const extension = path.extname(source);
  const digest = createHash("sha256");
  for (const file of [
    source,
    path.resolve(path.dirname(source), `../utils/asset-backup${extension}`),
    path.resolve(path.dirname(source), `../utils/atomic-write${extension}`),
    path.resolve(path.dirname(source), `../utils/migration-task${extension}`),
    path.resolve(path.dirname(source), `../utils/task-skeleton${extension}`),
    path.resolve(path.dirname(source), `../utils/ablation-store${extension}`),
  ])
    digest.update(fs.readFileSync(file));
  return digest.digest("hex");
}

/** Resolve choices and combine same-file edits before publishing any asset. */
async function prepareTemplateUpdate(
  cwd: string,
  changes: ChangeAnalysis,
  options: UpdateOptions,
  hashes: TemplateHashes,
  templates: Map<string, string>,
  repairs: Map<string, string>,
  mixedBaselines: Map<string, string>,
  discardMixedCodexReceipt: boolean,
  configSections: ConfigSectionAdded[],
  deleted: UpdateDeletion[],
  metadataSnapshots: Map<string, string | null>,
): Promise<AssetUpdateStep[]> {
  const writes = new Map<string, string>();
  const expectedContent = new Map(metadataSnapshots);
  const baselines = new Map<string, string>(repairs);
  const applyToAll: { action: ConflictAction | null } = { action: null };
  const stage = (file: FileChange, receipt: string): void => {
    const actual =
      file.relativePath === CODEX_CONFIG_PATH
        ? readCodexConfig(file.path)
        : readManagedMarkdown(file.path);
    if (
      actual !== file.previousContent &&
      file.relativePath === CODEX_CONFIG_PATH
    ) {
      console.log(
        chalk.yellow(
          "  ○ Preserved shared Codex configuration: changed after preview",
        ),
      );
      return;
    }
    if (actual !== file.previousContent)
      throw new Error(
        `Managed asset changed before write: ${file.relativePath}`,
      );
    if (file.previousContent === undefined)
      throw new Error(`Missing update snapshot: ${file.relativePath}`);
    expectedContent.set(file.relativePath, file.previousContent);
    writes.set(file.relativePath, file.newContent);
    if (file.relativePath !== `${DIR_NAMES.WORKFLOW}/.gitignore`)
      baselines.set(file.relativePath, receipt);
  };
  for (const file of [...changes.newFiles, ...changes.autoUpdateFiles])
    stage(file, file.templateContent ?? file.newContent);
  for (const file of changes.changedFiles) {
    const action = await promptConflictResolution(file, options, applyToAll);
    if (action === "overwrite") stage(file, file.newContent);
    else if (action === "create-new") {
      const relative = `${file.relativePath}.new`;
      if (lstatIfPresent(assertSafeManagedPath(cwd, relative)))
        throw new Error(
          `Existing update conflict copy must be preserved: ${relative}`,
        );
      writes.set(relative, file.newContent);
      expectedContent.set(relative, null);
    } else if (readManagedMarkdown(file.path) === file.newContent) {
      baselines.set(file.relativePath, file.newContent);
    }
  }
  const attributesBefore = readManagedMarkdown(
    path.join(cwd, ".gitattributes"),
  );
  const attributes = planGitattributes(cwd);
  if (attributes !== undefined) {
    if (
      readManagedMarkdown(path.join(cwd, ".gitattributes")) !== attributesBefore
    )
      throw new Error("Shared .gitattributes changed during update planning.");
    expectedContent.set(".gitattributes", attributesBefore);
    writes.set(".gitattributes", attributes);
  }
  const seen = new Set<string>();
  for (const entry of configSections) {
    const key = `${entry.file}::${entry.sentinel}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const content =
      writes.get(entry.file) ??
      readManagedMarkdown(assertSafeManagedPath(cwd, entry.file));
    if (content === null || content.includes(entry.sentinel)) continue;
    if (!expectedContent.has(entry.file))
      expectedContent.set(entry.file, content);
    const template =
      entry.file === ".trellis/config.yaml"
        ? configYamlTemplate
        : templates.get(entry.file);
    const section =
      template && extractConfigSection(template, entry.sectionHeading);
    if (!section) continue;
    const newline = content.includes("\r\n") ? "\r\n" : "\n";
    const separator = content.endsWith("\n") ? newline : newline + newline;
    const next =
      content + separator + section.replaceAll("\n", newline) + newline;
    if (entry.file === ".trellis/config.yaml") parseProjectConfig(next);
    writes.set(entry.file, next);
  }
  const removed = new Set(deleted.map((entry) => entry.path));
  const finalHashes = Object.fromEntries(
    Object.entries(hashes).filter(
      ([relative]) =>
        !removed.has(relative) &&
        !(discardMixedCodexReceipt && relative === CODEX_CONFIG_PATH),
    ),
  );
  for (const [relative, content] of [...baselines, ...mixedBaselines])
    finalHashes[relative] = computeHash(content);
  writes.set(".trellis/.template-hashes.json", serializeHashes(finalHashes));
  writes.set(".trellis/.version", VERSION);

  for (const file of [
    ...changes.newFiles,
    ...changes.unchangedFiles,
    ...changes.autoUpdateFiles,
    ...changes.changedFiles,
    ...changes.userDeletedFiles,
  ]) {
    if (file.relativePath === CODEX_CONFIG_PATH) continue;
    if (readManagedMarkdown(file.path) !== file.previousContent)
      throw new Error(
        `Managed asset changed before plan publication: ${file.relativePath}`,
      );
  }
  const steps: AssetUpdateStep[] = [];
  for (const entry of deleted) {
    if (removed.delete(entry.path)) {
      if (writes.has(entry.path))
        throw new Error(`Conflicting update write and deletion: ${entry.path}`);
      if (entry.before.kind !== "file")
        throw new Error(`Invalid update deletion snapshot: ${entry.path}`);
      steps.push({
        path: entry.path,
        before: entry.before,
        after: { kind: "absent" },
        ...(entry.cacheSource ? { cacheSource: entry.cacheSource } : {}),
      });
    }
  }
  for (const [relative, content] of writes) {
    const before = fingerprintPath(assertSafeManagedPath(cwd, relative));
    if (before.kind !== "file" && before.kind !== "absent")
      throw new Error(`Update target is not a regular file: ${relative}`);
    const expected = expectedContent.get(relative);
    if (
      expected !== undefined &&
      !fingerprintsEqual(
        before,
        expected === null
          ? { kind: "absent" }
          : expectedFileFingerprint(
              expected,
              before.kind === "file" ? before.mode : 0,
            ),
      )
    )
      throw new Error(
        `Managed asset changed before plan publication: ${relative}`,
      );
    const mode =
      process.platform === "win32"
        ? 0
        : relative.endsWith(".sh") || relative.endsWith(".py")
          ? 0o755
          : before.kind === "file"
            ? before.mode
            : 0o666 & ~process.umask();
    const after = expectedFileFingerprint(content, mode);
    if (fingerprintsEqual(before, after)) continue;
    const codex = relative === CODEX_CONFIG_PATH;
    const prefix = codex ? splitCodexConfig(content)?.prefix : undefined;
    if (codex && prefix === undefined)
      throw new Error("Invalid frozen Codex configuration prefix");
    steps.push({
      path: relative,
      before,
      after,
      content: prefix ?? content,
      ...(codex ? { codexPrefix: true as const } : {}),
    });
  }
  return steps;
}

export async function update(options: UpdateOptions): Promise<void> {
  const cwd = process.cwd();
  const candidate = updateCandidate();
  return withAssetMaintenance(
    cwd,
    async () => {
      // Check if Trellis is initialized
      if (!fs.existsSync(path.join(cwd, DIR_NAMES.WORKFLOW))) {
        console.log(
          chalk.red("Error: Trellis not initialized in this directory."),
        );
        console.log(chalk.gray("Run 'trellis init' first."));
        process.exitCode = 1;
        return;
      }
      resolveSupportedPython(cwd);

      console.log(chalk.cyan("\nTrellis Update"));
      console.log(chalk.cyan("══════════════\n"));

      // Set up proxy before any network calls (npm version check)
      setupProxy();

      // Get versions
      const projectVersion = getInstalledVersion(cwd);
      const metadataSnapshots = new Map(
        [".trellis/.version", ".trellis/.template-hashes.json"].map(
          (relative) =>
            [
              relative,
              readManagedMarkdown(assertSafeManagedPath(cwd, relative)),
            ] as const,
        ),
      );
      const cliVersion = VERSION;
      const latestNpmVersion = await getLatestNpmVersion();

      // Version comparison
      const cliVsProject = compareVersions(cliVersion, projectVersion);
      const cliVsNpm = latestNpmVersion
        ? compareVersions(cliVersion, latestNpmVersion)
        : 0;

      // Display versions with context
      console.log(`Project version: ${chalk.white(projectVersion)}`);
      console.log(`CLI version:     ${chalk.white(cliVersion)}`);
      if (latestNpmVersion) {
        console.log(`Latest on npm:   ${chalk.white(latestNpmVersion)}`);
      } else {
        console.log(chalk.gray("Latest on npm:   (unable to fetch)"));
      }
      console.log("");

      // Check if CLI is outdated compared to npm
      if (cliVsNpm < 0 && latestNpmVersion) {
        console.log(
          chalk.yellow(
            `⚠️  Your CLI (${cliVersion}) is behind npm (${latestNpmVersion}).`,
          ),
        );
        console.log(chalk.yellow(`   Run: trellis upgrade\n`));
      }

      // Check for downgrade situation
      if (cliVsProject < 0) {
        console.log(
          chalk.red(
            `❌ Cannot update: CLI version (${cliVersion}) < project version (${projectVersion})`,
          ),
        );
        console.log(chalk.red(`   This would DOWNGRADE your project!\n`));

        if (!options.allowDowngrade) {
          console.log(chalk.gray("Solutions:"));
          console.log(chalk.gray(`  1. Update your CLI: trellis upgrade`));
          console.log(
            chalk.gray(
              `  2. Force downgrade: trellis update --allow-downgrade\n`,
            ),
          );
          process.exitCode = 1;
          return;
        }

        console.log(
          chalk.yellow(
            "⚠️  --allow-downgrade flag set. Proceeding with downgrade...\n",
          ),
        );
      }

      // Migration metadata is displayed at the end to prevent scrolling off screen

      // Load template hashes for modification detection
      let hashes = loadHashes(cwd);
      const retirementHashes = { ...hashes };
      // Keep ownership evidence before orphan pruning removes retired paths.
      const nativeRetirement = planNativeRetirement(
        cwd,
        hashes,
        loadUpdateSkipPaths(cwd),
      );
      if (nativeRetirement.deletions.length > 0) {
        console.log(chalk.cyan("Retiring native execution assets:"));
        for (const entry of nativeRetirement.deletions)
          console.log(`  Delete: ${entry.path}`);
      }
      const zcodeConfigured = getConfiguredPlatforms(cwd).has("zcode");
      const isFirstHashTracking = Object.keys(hashes).length === 0;

      // Handle unknown version - skip regular migrations but safe-file-delete still runs
      const isUnknownVersion = projectVersion === "unknown";
      if (isUnknownVersion) {
        console.log(
          chalk.yellow(
            "⚠️  No version file found. Skipping migrations — run trellis init to fix.",
          ),
        );
        console.log(chalk.gray("   Template updates will still be applied."));
        console.log(
          chalk.gray("   Safe file cleanup will still run (hash-verified).\n"),
        );
      }

      // Detect legacy Codex (has .agents/skills/ tracked by Trellis but no .codex/)
      // NOTE: this MUST happen before pruneOrphanManifestKeys below, since the
      // detector reads the raw manifest looking for .agents/skills/ markers that
      // the prune step would otherwise consider orphans (codex hasn't been added
      // to configuredPlatforms yet at this point).
      const codexUpgradeNeeded = needsCodexUpgrade(cwd);
      if (codexUpgradeNeeded) {
        console.log(
          chalk.yellow(
            "  Legacy Codex detected: .agents/skills/ tracked without .codex/ — will create .codex/ directory",
          ),
        );
      }

      // Self-heal poisoned manifests: prune entries that no current platform
      // configurator owns. This silently removes user-owned paths that early
      // buggy versions of `trellis init` over-hashed (e.g. .codex/sessions/*).
      // Include codex in known-platforms when codexUpgradeNeeded so legacy Codex
      // markers under .agents/skills/ survive into the upgrade flow.
      let prunedManifest: TemplateHashes | undefined;
      {
        const configuredPlatforms = new Set<AITool>(
          getConfiguredPlatforms(cwd),
        );
        if (codexUpgradeNeeded) configuredPlatforms.add("codex");
        const prune = pruneOrphanManifestKeys(
          cwd,
          [...configuredPlatforms],
          hashes,
          { persist: false },
        );
        if (prune.pruned.length > 0) {
          console.log(
            chalk.gray(
              `   Will prune ${prune.pruned.length} orphan manifest entries from .template-hashes.json`,
            ),
          );
          hashes = prune.hashes;
          prunedManifest = prune.hashes;
        }
      }

      // For breaking releases with recommendMigrate + --migrate, bypass update.skip
      // across the board (safe-file-delete, new file writes, template updates).
      // Why: honoring skip here leaves users forever half-migrated — old deprecated
      // files persist under skip-protected paths, new commands like `continue.md`
      // never land, and every future update re-flags the same mess. Rename
      // migrations already ignore update.skip; this makes the rest consistent
      // during a breaking upgrade. User customizations are still guarded by the
      // per-file conflict prompt ("Modified by you") at write time.
      const breakingBypass =
        options.migrate === true &&
        cliVsProject > 0 &&
        projectVersion !== "unknown" &&
        (() => {
          const md = getMigrationMetadata(projectVersion, cliVersion);
          return md.breaking && md.recommendMigrate;
        })();

      // Collect templates (used for both migration classification and change analysis)
      const agentsSnapshot = readManagedMarkdown(
        path.join(cwd, FILE_NAMES.AGENTS),
      );
      const templates = await collectTemplateFiles(
        cwd,
        codexUpgradeNeeded ? new Set<AITool>(["codex"]) : undefined,
        breakingBypass,
      );
      const mixedBaselines = new Map<string, string>();
      for (const relative of mixedNativeAssets) {
        const template = templates.get(relative);
        const absolute = path.join(cwd, relative);
        if (template === undefined || !fs.existsSync(absolute)) continue;
        const current = fs.readFileSync(absolute, "utf8");
        const baseline =
          relative === ".trellis/config.yaml"
            ? nativeProjectConfigTemplate(cwd)
            : template;
        if (nativeRetirement.edits.has(relative)) {
          mixedBaselines.set(relative, baseline);
        } else if (
          current !== baseline &&
          hashes[relative] === computeHash(current)
        ) {
          // A mixed-content receipt cannot authorize replacing user fields.
          hashes[relative] = computeHash(baseline);
          mixedBaselines.set(relative, baseline);
        }
      }
      for (const [relative, content] of nativeRetirement.edits) {
        templates.set(relative, content);
      }
      for (const [relative, hash] of nativeRetirement.originalHashes) {
        hashes[relative] = hash;
        retirementHashes[relative] = hash;
      }
      assertNativeRetirementWrites(
        cwd,
        templates,
        retirementHashes,
        nativeRetirement.edits,
      );
      if (
        readManagedMarkdown(path.join(cwd, FILE_NAMES.AGENTS)) !==
        agentsSnapshot
      ) {
        throw new Error(
          "AGENTS.md changed during template collection; preview again",
        );
      }

      // Load update.skip paths (used for both safe-file-delete and template collection)
      const skipPaths = loadUpdateSkipPaths(cwd);

      // Collect safe-file-delete items from ALL manifests (hash match is the safety net)
      // This runs regardless of version — unknown version still gets safe cleanup
      const allMigrations = getAllMigrations();
      const safeFileDeletes = collectSafeFileDeletes(
        allMigrations,
        cwd,
        skipPaths,
        new Set(templates.keys()),
        breakingBypass,
      );
      const hasSafeDeletes =
        safeFileDeletes.filter((c) => c.action === "delete").length > 0;

      // Check for pending regular migrations (skip if unknown version)
      let pendingMigrations = isUnknownVersion
        ? []
        : getMigrationsForVersion(projectVersion, cliVersion);

      // Also check for "orphaned" migrations - where source still exists but version says we shouldn't migrate
      // This handles cases where version was updated but migrations weren't applied
      const orphanedMigrations = allMigrations.filter((item) => {
        // Only check rename and rename-dir migrations
        if (item.type !== "rename" && item.type !== "rename-dir") return false;
        if (!item.from || !item.to) return false;

        const oldPath = path.join(cwd, item.from);
        const newPath = path.join(cwd, item.to);

        // Orphaned if: source exists AND target doesn't exist
        // AND this migration isn't already in pendingMigrations
        const sourceExists = fs.existsSync(oldPath);
        const targetExists = fs.existsSync(newPath);
        const alreadyPending = pendingMigrations.some(
          (m) => m.from === item.from && m.to === item.to,
        );

        return sourceExists && !targetExists && !alreadyPending;
      });

      // Add orphaned migrations to pending (they need to be applied)
      if (orphanedMigrations.length > 0) {
        console.log(
          chalk.yellow(
            "⚠️  Detected incomplete migrations from previous updates:",
          ),
        );
        for (const item of orphanedMigrations) {
          console.log(chalk.yellow(`    ${item.from} → ${item.to}`));
        }
        console.log("");
        pendingMigrations = [...pendingMigrations, ...orphanedMigrations];
      }

      const hasMigrations = pendingMigrations.length > 0;

      // Classify migrations (stored for later backup creation)
      let classifiedMigrations: ClassifiedMigrations | null = null;

      if (hasMigrations) {
        console.log(chalk.cyan("Analyzing migrations...\n"));

        classifiedMigrations = classifyMigrations(
          pendingMigrations,
          cwd,
          hashes,
          templates,
        );

        printMigrationSummary(classifiedMigrations);

        // Hard-stop: pending rename/delete work from a breaking release requires --migrate.
        // Why: without --migrate, those entries are skipped and update()'s later path silently
        // bumps the version stamp, leaving old paths orphaned next to new templates. Force
        // explicit opt-in so the user can't half-migrate by accident.
        const pendingMigrationCount =
          classifiedMigrations.auto.length +
          classifiedMigrations.confirm.length +
          classifiedMigrations.conflict.length;

        if (
          pendingMigrationCount > 0 &&
          !options.migrate &&
          !options.dryRun &&
          cliVsProject > 0 &&
          projectVersion !== "unknown"
        ) {
          const gateMetadata = getMigrationMetadata(projectVersion, cliVersion);
          if (gateMetadata.breaking && gateMetadata.recommendMigrate) {
            console.log(
              chalk.bgRed.white.bold(" ✖ MIGRATION REQUIRED ") +
                chalk.red(
                  ` Breaking changes between ${projectVersion} → ${cliVersion} require --migrate.`,
                ),
            );
            console.log("");
            console.log(chalk.yellow(`  Run: trellis update --migrate`));
            console.log("");
            console.log(
              chalk.gray(
                "  Without --migrate, renamed/relocated files from breaking releases aren't moved,\n" +
                  "  leaving your project with stale paths alongside new templates.\n" +
                  "  Use --dry-run to preview what --migrate will do.",
              ),
            );
            process.exit(1);
          }
        }

        // Soft hint: non-breaking migrations or projects that chose not to set recommendMigrate
        if (!options.migrate) {
          const autoCount = classifiedMigrations.auto.length;
          const confirmCount = classifiedMigrations.confirm.length;

          if (autoCount > 0 || confirmCount > 0) {
            console.log(
              chalk.gray(
                `Tip: Use --migrate to apply migrations (prompts for modified files).`,
              ),
            );
            if (confirmCount > 0) {
              console.log(
                chalk.gray(
                  `     Use --migrate -f to force all, or --migrate -s to skip modified.\n`,
                ),
              );
            } else {
              console.log("");
            }
          }
        }
      }

      // Print safe-file-delete summary (always shown, runs without --migrate)
      if (safeFileDeletes.length > 0) {
        printSafeFileDeleteSummary(safeFileDeletes);
      }

      // Analyze changes (pass hashes for modification detection)
      const changes = analyzeChanges(cwd, hashes, templates);
      const migrationTask =
        cliVsProject > 0 && projectVersion !== "unknown"
          ? prepareMigrationTask(cwd, projectVersion, cliVersion)
          : undefined;
      const sharedCodex = templates.has(CODEX_CONFIG_PATH)
        ? readCodexConfig(path.join(cwd, CODEX_CONFIG_PATH))
        : undefined;
      const discardMixedCodexReceipt =
        typeof sharedCodex === "string" &&
        hashes[CODEX_CONFIG_PATH] === computeHash(sharedCodex) &&
        !ownedCodexConfig(sharedCodex, hashes[CODEX_CONFIG_PATH]);
      const unchangedFileHashRepairs = collectUnchangedFileHashRepairs(
        changes,
        hashes,
      );
      for (const [relative, baseline] of mixedBaselines) {
        if (
          changes.unchangedFiles.some((file) => file.relativePath === relative)
        ) {
          unchangedFileHashRepairs.set(relative, baseline);
        }
      }

      // Print summary
      printChangeSummary(changes);
      if (migrationTask?.kind === "new") {
        console.log(
          chalk.cyan(
            `  Will create migration task: ${migrationTask.relativePath}`,
          ),
        );
      }

      // First-time hash tracking hint
      if (isFirstHashTracking && changes.changedFiles.length > 0) {
        console.log(chalk.cyan("ℹ️  First update with hash tracking enabled."));
        console.log(
          chalk.gray(
            "   Changed files shown above may not be actual user modifications.",
          ),
        );
        console.log(
          chalk.gray(
            "   After this update, hash tracking will accurately detect changes.\n",
          ),
        );
      }

      const gitattributesUpdate = planGitattributes(cwd);
      if (gitattributesUpdate !== undefined)
        console.log(
          chalk.cyan("  Will add journal merge rule: .gitattributes"),
        );
      if (unchangedFileHashRepairs.size > 0)
        console.log(
          chalk.cyan(
            `  Will repair ${unchangedFileHashRepairs.size} template hash receipt(s)`,
          ),
        );
      if (discardMixedCodexReceipt)
        console.log(
          chalk.cyan(
            `  Will remove mixed-content receipt: ${CODEX_CONFIG_PATH}`,
          ),
        );

      // Check if there's anything to do
      const isUpgrade = cliVsProject > 0;
      const isDowngrade = cliVsProject < 0;
      const isSameVersion = cliVsProject === 0;

      // Check if we have pending migrations that need to be applied
      const hasPendingMigrations =
        options.migrate &&
        classifiedMigrations &&
        (classifiedMigrations.auto.length > 0 ||
          classifiedMigrations.confirm.length > 0);

      if (
        changes.newFiles.length === 0 &&
        changes.autoUpdateFiles.length === 0 &&
        changes.changedFiles.length === 0 &&
        !hasPendingMigrations &&
        !hasSafeDeletes &&
        nativeRetirement.deletions.length === 0 &&
        prunedManifest === undefined &&
        gitattributesUpdate === undefined &&
        unchangedFileHashRepairs.size === 0 &&
        !discardMixedCodexReceipt &&
        isSameVersion
      ) {
        assertCurrentExecutionTree(cwd);
        console.log(chalk.green("✓ Already up to date!"));
        if (zcodeConfigured) printZcodeSetupHint();
        return;
      }

      // Show what this operation will do
      if (isUpgrade) {
        console.log(
          chalk.green(`This will UPGRADE: ${projectVersion} → ${cliVersion}\n`),
        );
      } else if (isDowngrade) {
        console.log(
          chalk.red(
            `⚠️  This will DOWNGRADE: ${projectVersion} → ${cliVersion}\n`,
          ),
        );
      }

      // Show breaking change warning before confirm
      if (cliVsProject > 0 && projectVersion !== "unknown") {
        const preConfirmMetadata = getMigrationMetadata(
          projectVersion,
          cliVersion,
        );
        if (preConfirmMetadata.breaking) {
          console.log(chalk.cyan("═".repeat(60)));
          console.log(
            chalk.bgRed.white.bold(" ⚠️  BREAKING CHANGES ") +
              chalk.red.bold(" Review the changes above carefully!"),
          );
          if (preConfirmMetadata.changelog.length > 0) {
            console.log("");
            console.log(chalk.white(preConfirmMetadata.changelog[0]));
          }
          if (preConfirmMetadata.recommendMigrate && !options.migrate) {
            console.log("");
            console.log(
              chalk.bgGreen.black.bold(" 💡 RECOMMENDED ") +
                chalk.green.bold(
                  " Review the migration report and use --migrate for supported migrations",
                ),
            );
          }
          // Notice when update.skip is bypassed so user isn't surprised when
          // skipPaths-protected files get cleaned up during this breaking upgrade.
          if (breakingBypass && skipPaths.length > 0) {
            const willBypass = safeFileDeletes.filter(
              (c) =>
                c.action === "delete" &&
                skipPaths.some(
                  (skip) =>
                    c.item.from === skip ||
                    c.item.from.startsWith(
                      skip.endsWith("/") ? skip : skip + "/",
                    ),
                ),
            );
            if (willBypass.length > 0) {
              console.log("");
              console.log(
                chalk.bgYellow.black.bold(" ⚠ update.skip BYPASSED ") +
                  chalk.yellow.bold(
                    ` Breaking release — ${willBypass.length.toString()} file(s) under your update.skip paths will be cleaned up.`,
                  ),
              );
              console.log(
                chalk.gray(
                  "  Hash-verified: only files matching known Trellis templates are deleted. Your local customizations (hash mismatch) are still preserved.",
                ),
              );
            }
          }
          console.log(chalk.cyan("═".repeat(60)));
          console.log("");
        }
      }

      // Dry run mode
      if (options.dryRun) {
        console.log(chalk.gray("[Dry run] No changes made."));
        return;
      }

      // Batch-resolution flags are explicit consent for non-interactive runs.
      // Prompting here breaks CI and `node ... update --force --migrate` smoke tests.
      if (!options.force && !options.skipAll && !options.createNew) {
        const { proceed } = await inquirer.prompt<{ proceed: boolean }>([
          {
            type: "confirm",
            name: "proceed",
            message: "Proceed?",
            default: true,
          },
        ]);

        if (!proceed) {
          console.log(chalk.yellow("Update cancelled."));
          process.exitCode = 1;
          return;
        }
      }

      if (!options.migrate) {
        const deleted: UpdateDeletion[] = [];
        for (const entry of nativeRetirement.deletions) {
          const absolute = assertSafeManagedPath(cwd, entry.path);
          const before = fingerprintPath(absolute);
          if (
            before.kind !== "file" ||
            computeHash(fs.readFileSync(absolute, "utf8")) !== entry.hash
          )
            throw new Error(
              `Retired asset changed after preflight: ${entry.path}`,
            );
          deleted.push({ path: entry.path, before });
        }
        for (const entry of safeFileDeletes.filter(
          (item) => item.action === "delete",
        )) {
          const absolute = assertSafeManagedPath(cwd, entry.item.from);
          const before = fingerprintPath(absolute);
          if (before.kind === "absent") continue;
          if (
            entry.cacheSource &&
            !fingerprintsEqual(
              fingerprintPath(
                assertSafeManagedPath(cwd, entry.cacheSource.path),
              ),
              entry.cacheSource.before,
            )
          )
            throw new Error(
              `Retired script changed before cache deletion: ${entry.cacheSource.path}`,
            );
          if (!entry.before || !fingerprintsEqual(before, entry.before))
            throw new Error(
              `Deprecated asset changed before deletion: ${entry.item.from}`,
            );
          const source = entry.cacheSource;
          let cacheSource: AssetUpdateStep["cacheSource"];
          if (source) {
            const sourceBefore = source.before;
            if (sourceBefore.kind !== "file" && sourceBefore.kind !== "absent")
              throw new Error(`Invalid retired script witness: ${source.path}`);
            cacheSource = { path: source.path, before: sourceBefore };
          }
          deleted.push({
            path: entry.item.from,
            before,
            ...(cacheSource ? { cacheSource } : {}),
          });
        }
        const steps = await prepareTemplateUpdate(
          cwd,
          changes,
          options,
          hashes,
          templates,
          unchangedFileHashRepairs,
          mixedBaselines,
          discardMixedCodexReceipt,
          cliVsProject > 0 && projectVersion !== "unknown"
            ? getConfigSectionsAddedBetween(projectVersion, cliVersion)
            : [],
          deleted,
          metadataSnapshots,
        );
        const backupDir = createFullBackup(cwd, [
          ...templates.keys(),
          ...steps.map((step) => step.path),
        ]);
        const backup = prepareAssetUpdate(
          cwd,
          path.basename(backupDir),
          candidate,
          steps,
          migrationTask,
          [
            ...changes.newFiles,
            ...changes.unchangedFiles,
            ...changes.autoUpdateFiles,
            ...changes.changedFiles,
            ...changes.userDeletedFiles,
          ]
            .filter((file) => file.relativePath.startsWith(".trellis/spec/"))
            .map((file) => {
              const before = fingerprintPath(
                assertSafeManagedPath(cwd, file.relativePath),
              );
              if (before.kind !== "file" && before.kind !== "absent")
                throw new Error(`Invalid spec object: ${file.relativePath}`);
              if (file.previousContent === undefined)
                throw new Error(`Missing spec snapshot: ${file.relativePath}`);
              return {
                path: file.relativePath,
                before:
                  file.previousContent === null
                    ? { kind: "absent" as const }
                    : expectedFileFingerprint(
                        file.previousContent,
                        before.kind === "file" ? before.mode : 0,
                      ),
              };
            }),
        );
        console.log(
          chalk.gray(`\nBackup created: ${path.relative(cwd, backupDir)}/`),
        );
        executeAssetUpdate(cwd, backup, candidate, () =>
          assertCurrentExecutionTree(cwd),
        );
        console.log(
          chalk.green(
            `\n✅ Update complete! (${projectVersion} → ${cliVersion})`,
          ),
        );
        if (zcodeConfigured) printZcodeSetupHint();
        return;
      }

      const assetMigrations =
        options.migrate && classifiedMigrations
          ? [
              ...classifiedMigrations.auto,
              ...classifiedMigrations.confirm,
              ...classifiedMigrations.conflict,
            ]
          : [];
      const migrationScope = assetMigrations.flatMap((item) => {
        if (item.type !== "rename-dir")
          return [
            item.from,
            `${item.from}.backup`,
            ...(item.to ? [item.to, `${item.to}.backup`] : []),
          ];
        const source = collectAllFiles(path.join(cwd, item.from), cwd).map(
          (file) => toPosix(path.relative(cwd, file)),
        );
        const target = item.to;
        return [
          ...source,
          ...(target
            ? source.map((file) => `${target}${file.slice(item.from.length)}`)
            : []),
          ...(target
            ? collectAllFiles(path.join(cwd, target), cwd).map((file) =>
                toPosix(path.relative(cwd, file)),
              )
            : []),
        ];
      });
      const backupDir = createFullBackup(cwd, [
        ...(gitattributesUpdate !== undefined ? [".gitattributes"] : []),
        ...nativeRetirement.deletions.map((entry) => entry.path),
        ...templates.keys(),
        ...changes.changedFiles.map((file) => `${file.relativePath}.new`),
        ...migrationScope,
        ...migrationScope
          .filter((relative) => templates.has(relative))
          .map((relative) => `${relative}.new`),
        ...safeFileDeletes
          .filter((item) => item.action === "delete")
          .map((item) => item.item.from),
      ]);

      if (backupDir) {
        console.log(
          chalk.gray(`\nBackup created: ${path.relative(cwd, backupDir)}/`),
        );
      }

      // Re-read shared attributes after the prompt so other writers' rules survive.
      ensureGitattributes(cwd);
      if (prunedManifest) saveHashes(cwd, prunedManifest);

      // Execute migrations if --migrate flag is set
      if (options.migrate && classifiedMigrations) {
        const migrationResult = await executeMigrations(
          classifiedMigrations,
          cwd,
          {
            force: options.force,
            skipAll: options.skipAll,
          },
          templates,
        );
        printMigrationResult(migrationResult);

        if (migrationResult.renamedPaths.length > 0) {
          const affected = (relative: string): boolean =>
            migrationResult.renamedPaths.some(
              ({ to, directory }) =>
                relative === to ||
                (directory &&
                  relative.startsWith(to.replace(/\/+$/, "") + "/")),
            );
          const previouslyConflicting = new Set(
            changes.changedFiles.map((file) => file.relativePath),
          );
          const migratedChanges = analyzeChanges(
            cwd,
            loadHashes(cwd),
            new Map([...templates].filter(([relative]) => affected(relative))),
          );
          const newConflicts = migratedChanges.changedFiles.filter(
            (file) => !previouslyConflicting.has(file.relativePath),
          );
          if (newConflicts.length > 0 && !options.skipAll) {
            printChangeSummary(migratedChanges);
            const { proceed } = await inquirer.prompt<{ proceed: boolean }>([
              {
                type: "confirm",
                name: "proceed",
                message:
                  "Migrations exposed new template conflicts. Review this revised scope and continue?",
                default: false,
              },
            ]);
            if (!proceed)
              throw new Error(
                "Migration changed the update plan; original assets are backed up. Review the revised conflicts before continuing.",
              );
          }
          for (const bucket of [
            "newFiles",
            "unchangedFiles",
            "autoUpdateFiles",
            "changedFiles",
            "userDeletedFiles",
          ] as const) {
            changes[bucket] = [
              ...changes[bucket].filter((file) => !affected(file.relativePath)),
              ...migratedChanges[bucket],
            ];
          }
        }

        // Hardcoded: Rename traces-*.md to journal-*.md in workspace directories
        // Why hardcoded: The migration system only supports fixed path renames, not pattern-based.
        // traces-*.md files are in .trellis/workspace/{developer}/ with variable developer names
        // and variable file numbers (traces-1.md, traces-2.md, etc.), so we can't enumerate them
        // in the migration manifest. This is a one-time migration for the 0.2.0 naming redesign.
        const workspaceDir = path.join(cwd, PATHS.WORKSPACE);
        const { renamed: journalRenamed, skipped: journalSkipped } =
          renameTracesToJournal(workspaceDir);
        if (journalRenamed > 0) {
          console.log(
            chalk.cyan(`Renamed ${journalRenamed} traces file(s) to journal`),
          );
        }
        for (const oldPath of journalSkipped) {
          console.warn(
            chalk.yellow(
              `Kept ${path.relative(cwd, oldPath)}: its journal target already exists`,
            ),
          );
        }
      }

      // Execute safe-file-delete (after backup, before template writes)
      executeNativeRetirement(cwd, nativeRetirement);
      let safeDeleted = 0;
      if (hasSafeDeletes) {
        safeDeleted = executeSafeFileDeletes(safeFileDeletes, cwd);
        if (safeDeleted > 0) {
          console.log(
            chalk.cyan(
              `\nCleaned up ${safeDeleted} deprecated command file(s)`,
            ),
          );
        }
      }

      // Track results
      let added = 0;
      let autoUpdated = 0;
      let updated = 0;
      let skipped = 0;
      let createdNew = 0;
      const skippedWrites = new Set<string>();

      // Add new files
      if (changes.newFiles.length > 0) {
        console.log(chalk.blue("\nAdding new files..."));
        for (const file of changes.newFiles) {
          const dir = path.dirname(file.path);
          fs.mkdirSync(dir, { recursive: true });
          if (!writeUpdateFile(cwd, file)) {
            skippedWrites.add(file.relativePath);
            skipped++;
            continue;
          }

          // Make scripts executable
          if (
            file.relativePath.endsWith(".sh") ||
            file.relativePath.endsWith(".py")
          ) {
            fs.chmodSync(file.path, "755");
          }

          console.log(chalk.green(`  + ${file.relativePath}`));
          added++;
        }
      }

      // Auto-update files (template updated, user didn't modify)
      if (changes.autoUpdateFiles.length > 0) {
        console.log(chalk.blue("\nAuto-updating template files..."));
        for (const file of changes.autoUpdateFiles) {
          if (!writeUpdateFile(cwd, file)) {
            skippedWrites.add(file.relativePath);
            skipped++;
            continue;
          }

          // Make scripts executable
          if (
            file.relativePath.endsWith(".sh") ||
            file.relativePath.endsWith(".py")
          ) {
            fs.chmodSync(file.path, "755");
          }

          console.log(chalk.cyan(`  ↑ ${file.relativePath}`));
          autoUpdated++;
        }
      }

      // Handle changed files
      if (changes.changedFiles.length > 0) {
        console.log(chalk.blue("\n--- Resolving conflicts ---\n"));

        const applyToAll: { action: ConflictAction | null } = { action: null };

        for (const file of changes.changedFiles) {
          const action = await promptConflictResolution(
            file,
            options,
            applyToAll,
          );

          if (action === "overwrite") {
            if (!writeUpdateFile(cwd, file)) {
              skippedWrites.add(file.relativePath);
              skipped++;
              continue;
            }
            if (
              file.relativePath.endsWith(".sh") ||
              file.relativePath.endsWith(".py")
            ) {
              fs.chmodSync(file.path, "755");
            }
            console.log(chalk.yellow(`  ✓ Overwritten: ${file.relativePath}`));
            updated++;
          } else if (action === "create-new") {
            const newPath = assertSafeManagedPath(
              cwd,
              `${file.relativePath}.new`,
            );
            if (lstatIfPresent(newPath)) {
              throw new Error(
                `Existing update conflict copy must be preserved: ${file.relativePath}.new`,
              );
            }
            writeFileAtomic(newPath, file.newContent, undefined, true);
            console.log(chalk.blue(`  ✓ Created: ${file.relativePath}.new`));
            createdNew++;
          } else {
            console.log(chalk.gray(`  ○ Skipped: ${file.relativePath}`));
            skipped++;
          }
        }
      }

      // Append additive config.yaml sections introduced between versions.
      // Sentinel-gated, so users keep their customizations and re-running update
      // on already-migrated files is a no-op. Skipped on unknown / downgrade.
      let configSectionsAppended = 0;
      if (cliVsProject > 0 && projectVersion !== "unknown") {
        const sectionEntries = getConfigSectionsAddedBetween(
          projectVersion,
          cliVersion,
        );
        if (sectionEntries.length > 0) {
          const { appended } = applyConfigSectionsAdded(
            sectionEntries,
            cwd,
            new Map([
              ...templates,
              [".trellis/config.yaml", configYamlTemplate],
            ]),
          );
          configSectionsAppended = appended;
        }
      }

      // Update version file
      assertCurrentExecutionTree(cwd);

      // Update template hashes for new, auto-updated, and overwritten files
      const filesToHash = new Map<string, string>(unchangedFileHashRepairs);
      for (const file of changes.newFiles) {
        if (
          file.relativePath === `${DIR_NAMES.WORKFLOW}/.gitignore` ||
          skippedWrites.has(file.relativePath)
        )
          continue;
        filesToHash.set(file.relativePath, file.newContent);
      }
      // Auto-updated files always get new hash
      for (const file of changes.autoUpdateFiles) {
        if (
          file.relativePath === `${DIR_NAMES.WORKFLOW}/.gitignore` ||
          skippedWrites.has(file.relativePath)
        )
          continue;
        filesToHash.set(
          file.relativePath,
          file.templateContent ?? file.newContent,
        );
      }
      // Only hash overwritten files (not skipped or .new copies)
      for (const file of changes.changedFiles) {
        if (file.relativePath === `${DIR_NAMES.WORKFLOW}/.gitignore`) continue;
        const fullPath = path.join(cwd, file.relativePath);
        if (fs.existsSync(fullPath)) {
          const content = fs.readFileSync(fullPath, "utf-8");
          if (content === file.newContent) {
            filesToHash.set(file.relativePath, file.newContent);
          }
        }
      }
      for (const [relative, template] of mixedBaselines) {
        filesToHash.set(relative, template);
      }
      if (filesToHash.size > 0) {
        updateHashes(cwd, filesToHash);
      }
      if (discardMixedCodexReceipt) removeHash(cwd, CODEX_CONFIG_PATH);

      // Print summary
      console.log(chalk.cyan("\n--- Summary ---\n"));
      if (added > 0) {
        console.log(`  Added: ${added} file(s)`);
      }
      if (autoUpdated > 0) {
        console.log(`  Auto-updated: ${autoUpdated} file(s)`);
      }
      if (updated > 0) {
        console.log(`  Updated: ${updated} file(s)`);
      }
      if (skipped > 0) {
        console.log(`  Skipped: ${skipped} file(s)`);
      }
      if (createdNew > 0) {
        console.log(`  Created .new copies: ${createdNew} file(s)`);
      }
      if (safeDeleted > 0) {
        console.log(`  Cleaned up: ${safeDeleted} deprecated file(s)`);
      }
      if (configSectionsAppended > 0) {
        console.log(`  Config sections added: ${configSectionsAppended}`);
      }
      if (backupDir) {
        console.log(`  Backup: ${path.relative(cwd, backupDir)}/`);
      }

      if (createdNew > 0) {
        console.log(
          chalk.gray(
            "\nTip: Review .new files and merge changes manually if needed.",
          ),
        );
      }

      if (migrationTask) {
        const directory = applyMigrationTask(cwd, migrationTask);
        if (migrationTask.kind === "new") {
          console.log(chalk.bgCyan.black.bold(" 📋 MIGRATION TASK CREATED "));
          console.log(
            chalk.cyan(
              "A task has been created to help you complete the migration:",
            ),
          );
          console.log(
            chalk.white(`   ${toPosix(path.relative(cwd, directory))}/`),
          );
          console.log(
            chalk.gray(
              "Use AI to help: Ask Claude/Cursor to read the task and fix your custom files.",
            ),
          );
        }
      }

      updateVersionFile(cwd);
      bindAssetUpdate(cwd, path.basename(backupDir));
      const actionWord = isDowngrade ? "Downgrade" : "Update";
      console.log(
        chalk.green(
          `\n✅ ${actionWord} complete! (${projectVersion} → ${cliVersion})`,
        ),
      );
      if (zcodeConfigured) printZcodeSetupHint();

      // Display breaking change warnings at the very end (so they don't scroll off screen)
      if (cliVsProject > 0 && projectVersion !== "unknown") {
        const finalMetadata = getMigrationMetadata(projectVersion, cliVersion);

        if (finalMetadata.breaking || finalMetadata.changelog.length > 0) {
          console.log("");
          console.log(chalk.cyan("═".repeat(60)));

          if (finalMetadata.breaking) {
            console.log(
              chalk.bgRed.white.bold(" ⚠️  BREAKING CHANGES ") +
                chalk.red.bold(" This update contains breaking changes!"),
            );
            console.log("");
          }

          if (finalMetadata.changelog.length > 0) {
            console.log(chalk.cyan.bold("📋 What's Changed:"));
            for (const entry of finalMetadata.changelog) {
              console.log(chalk.white(`   ${entry}`));
            }
            console.log("");
          }

          if (finalMetadata.recommendMigrate && !options.migrate) {
            console.log(
              chalk.bgGreen.black.bold(" 💡 RECOMMENDED ") +
                chalk.green.bold(
                  " Run with --migrate to complete the migration",
                ),
            );
            console.log(
              chalk.gray(
                "   Retired artifacts may require an explicit cleanup; --migrate does not remove every legacy file.",
              ),
            );
            console.log("");
          }

          console.log(chalk.cyan("═".repeat(60)));
        }
      }
    },
    options.dryRun,
    {
      candidate,
      resume: async (backup) => {
        console.log(chalk.cyan(`Resuming original update: ${backup.id}`));
        if (options.dryRun) {
          for (const step of backup.updatePlan?.steps ?? [])
            console.log(
              `  ${step.complete ? "Completed" : "Pending"}: ${step.path}`,
            );
          executeAssetUpdate(
            cwd,
            backup,
            candidate,
            () => assertCurrentExecutionTree(cwd),
            true,
          );
          console.log(
            chalk.gray(
              "[Dry run] Original frozen plan verified; no changes made.",
            ),
          );
          return;
        }
        executeAssetUpdate(cwd, backup, candidate, () =>
          assertCurrentExecutionTree(cwd),
        );
        console.log(
          chalk.green(
            `\n✅ Update complete! (${backup.sourceVersion} → ${VERSION})`,
          ),
        );
      },
    },
  );
}
