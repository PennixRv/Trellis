/**
 * Template hash utilities for detecting user modifications
 *
 * Stores SHA256 hashes of template files at install time.
 * Used to determine if users have modified templates.
 *
 * Cross-platform contract:
 * - All hash dictionary keys are POSIX style (`/`), never `\`.
 * - Hashes are computed against LF-normalized content, so CRLF and LF
 *   versions of the same logical content produce the same hash.
 * - Persisted JSON uses schema `{ __version: 2, hashes: { ... } }`. Old
 *   flat-format files (no `__version`) lack a usable ownership baseline.
 *   Corrupt, unreadable and unknown formats stop mutation.
 */

import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { DIR_NAMES } from "../constants/paths.js";
import type { TemplateHashes } from "../types/migration.js";
import { writeFileAtomic } from "./atomic-write.js";
import { toPosix } from "./posix.js";

/** File name for storing template hashes */
const HASHES_FILE = ".template-hashes.json";

/** Current schema version for `.template-hashes.json` */
const HASHES_SCHEMA_VERSION = 2;

/** Persisted shape of the hashes file (v2). */
interface StoredHashesV2 {
  __version: number;
  hashes: TemplateHashes;
}

/**
 * Compute SHA256 hash of content.
 *
 * Normalizes line endings (CRLF -> LF) before hashing so that the same
 * logical content yields the same hash across platforms.
 */
export function computeHash(content: string): string {
  const normalized = content.replace(/\r\n/g, "\n");
  return createHash("sha256").update(normalized, "utf-8").digest("hex");
}

/**
 * Get path to the hashes file
 */
function getHashesPath(cwd: string): string {
  return path.join(cwd, DIR_NAMES.WORKFLOW, HASHES_FILE);
}

/**
 * Normalize all keys of a hashes record to POSIX form.
 */
function normalizeHashKeys(hashes: TemplateHashes): TemplateHashes {
  const out: TemplateHashes = {};
  for (const [key, value] of Object.entries(hashes)) {
    out[toPosix(key)] = value;
  }
  return out;
}

/**
 * Load stored template hashes.
 *
 * Missing files and known legacy flat maps have no usable ownership baseline.
 * Other read/schema errors must not become an empty manifest and authorize
 * first-install behavior.
 */
export function loadHashes(cwd: string): TemplateHashes {
  const hashesPath = getHashesPath(cwd);
  let content: string;
  try {
    content = fs.readFileSync(hashesPath, "utf-8");
  } catch (error) {
    if (
      (error as NodeJS.ErrnoException).code === "ENOENT" &&
      !fs.lstatSync(hashesPath, { throwIfNoEntry: false })
    )
      return {};
    throw new Error(`Cannot read template ownership manifest: ${hashesPath}`, {
      cause: error,
    });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new Error(`Invalid template ownership manifest JSON: ${hashesPath}`, {
      cause: error,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`Invalid template ownership manifest: ${hashesPath}`);
  }
  if (
    !Object.hasOwn(parsed, "__version") &&
    Object.values(parsed).every((value) => typeof value === "string")
  ) {
    console.warn(
      `Legacy template ownership manifest has no usable baseline: ${hashesPath}`,
    );
    return {};
  }
  const stored = parsed as Partial<StoredHashesV2>;
  if (
    stored.__version !== HASHES_SCHEMA_VERSION ||
    !stored.hashes ||
    typeof stored.hashes !== "object" ||
    Array.isArray(stored.hashes) ||
    Object.values(stored.hashes).some((value) => typeof value !== "string")
  ) {
    throw new Error(
      `Unsupported or invalid template ownership manifest: ${hashesPath}`,
    );
  }
  return normalizeHashKeys(stored.hashes);
}

/**
 * Save template hashes.
 *
 * Always writes the v2 schema with POSIX-normalized keys.
 */
export function saveHashes(cwd: string, hashes: TemplateHashes): void {
  const hashesPath = getHashesPath(cwd);
  writeFileAtomic(hashesPath, serializeHashes(hashes));
}

/** Use the same persisted schema when a bounded restore merges ownership. */
export function serializeHashes(hashes: TemplateHashes): string {
  const payload: StoredHashesV2 = {
    __version: HASHES_SCHEMA_VERSION,
    hashes: normalizeHashKeys(hashes),
  };
  return JSON.stringify(payload, null, 2);
}

/**
 * Update hashes for specific files
 *
 * @param cwd - Working directory
 * @param files - Map of relative paths to file contents
 */
export function updateHashes(cwd: string, files: Map<string, string>): void {
  const hashes = loadHashes(cwd);

  for (const [relativePath, content] of files) {
    hashes[toPosix(relativePath)] = computeHash(content);
  }

  saveHashes(cwd, hashes);
}

/**
 * Update hash for a single file by reading its current content
 */
export function updateHashFromFile(cwd: string, relativePath: string): void {
  const fullPath = path.join(cwd, relativePath);
  if (!fs.existsSync(fullPath)) {
    return;
  }

  const content = fs.readFileSync(fullPath, "utf-8");
  const hashes = loadHashes(cwd);
  hashes[toPosix(relativePath)] = computeHash(content);
  saveHashes(cwd, hashes);
}

/**
 * Remove hash entry for a file (e.g., after deletion)
 */
export function removeHash(cwd: string, relativePath: string): void {
  const hashes = loadHashes(cwd);
  const key = toPosix(relativePath);
  const { [key]: _, ...rest } = hashes;
  saveHashes(cwd, rest);
}

/**
 * Rename hash entry (used after file rename)
 */
export function renameHash(
  cwd: string,
  oldPath: string,
  newPath: string,
): void {
  const hashes = loadHashes(cwd);
  const oldKey = toPosix(oldPath);
  const newKey = toPosix(newPath);
  if (hashes[oldKey]) {
    const { [oldKey]: oldValue, ...rest } = hashes;
    rest[newKey] = oldValue;
    saveHashes(cwd, rest);
  }
}

/**
 * Check if a template file has been modified by the user
 *
 * @param cwd - Working directory
 * @param relativePath - Relative path to the file
 * @param hashes - Stored template hashes
 * @returns true if file has been modified from template, false otherwise
 */
export function isTemplateModified(
  cwd: string,
  relativePath: string,
  hashes: TemplateHashes,
): boolean {
  const fullPath = path.join(cwd, relativePath);

  // If file doesn't exist, can't be modified
  if (!fs.existsSync(fullPath)) {
    return false;
  }

  // If we don't have a stored hash, assume it's modified (conservative).
  // Lookup by POSIX key — hashes loaded via loadHashes are already
  // normalized, but the caller may have built `hashes` themselves.
  const posixKey = toPosix(relativePath);
  const storedHash = hashes[posixKey] ?? hashes[relativePath];
  if (!storedHash) {
    return true;
  }

  // Compare current content hash with stored hash
  const currentContent = fs.readFileSync(fullPath, "utf-8");
  const currentHash = computeHash(currentContent);

  return currentHash !== storedHash;
}

/**
 * Check if a file matches its original template content
 * (Useful for determining if a file can be safely auto-migrated)
 *
 * @param cwd - Working directory
 * @param relativePath - Relative path to the file
 * @param originalContent - Original template content
 * @returns true if file matches original template
 */
export function matchesOriginalTemplate(
  cwd: string,
  relativePath: string,
  originalContent: string,
): boolean {
  const fullPath = path.join(cwd, relativePath);

  if (!fs.existsSync(fullPath)) {
    return false;
  }

  const currentContent = fs.readFileSync(fullPath, "utf-8");
  return currentContent === originalContent;
}

/**
 * Get modification status for multiple files
 *
 * @param cwd - Working directory
 * @param relativePaths - Array of relative paths to check
 * @param hashes - Stored template hashes
 * @returns Map of path to modification status
 */
export function getModificationStatus(
  cwd: string,
  relativePaths: string[],
  hashes: TemplateHashes,
): Map<string, boolean> {
  const result = new Map<string, boolean>();

  for (const relativePath of relativePaths) {
    result.set(relativePath, isTemplateModified(cwd, relativePath, hashes));
  }

  return result;
}

/**
 * Patterns excluded from recorded `.trellis/` ownership.
 */
const EXCLUDE_FROM_HASH = [
  ".template-hashes.json", // Hash file itself
  ".version", // Version file
  ".gitignore", // Git ignore files
  ".developer", // Developer identity file
  "workspace/", // Workspace files (user data)
  "tasks/", // Task files (user data)
  ".current-task", // Current task marker (file, not directory)
  ".trellis/spec/", // User-customized spec files
  ".backup-", // Backup directories
];

/**
 * Check if a path should be excluded from hash tracking
 */
export function isRuntimeHashPath(relativePath: string): boolean {
  const normalizedPath = toPosix(relativePath);
  return (
    /(^|\/)(?:\.runtime|__pycache__|session-handoffs)(\/|$)/.test(
      normalizedPath,
    ) || normalizedPath.endsWith(".pyc")
  );
}

export function shouldExcludeFromHash(relativePath: string): boolean {
  const normalizedPath = toPosix(relativePath);
  if (isRuntimeHashPath(normalizedPath)) return true;
  for (const pattern of EXCLUDE_FROM_HASH) {
    if (normalizedPath.includes(pattern)) {
      return true;
    }
  }
  return false;
}

/**
 * Options accepted by {@link initializeHashes}.
 */
export interface InitializeHashesOptions {
  /**
   * POSIX-style relative paths trellis actually wrote during the init run
   * (captured via `startRecordingWrites` in `file-writer.ts`). Only these
   * paths are hashed, including `.trellis/`; other existing files are left
   * alone. An empty set records no new ownership. Supplying this set also
   * preserves historical baselines for untouched paths.
   */
  trackedPaths?: ReadonlySet<string>;
}

/**
 * Initialize template hashes after init
 *
 * The manifest comes from `trackedPaths` —
 * the set of POSIX paths that `writeFile` actually wrote during this init
 * run. Byte-identical, skipped and appended files are not new ownership.
 * Avoids the historical bug
 * where a blind directory walk of `.codex/` / `.claude/` swept up
 * user-owned runtime data (chat history, session JSONLs).
 *
 * Re-init preserves all untouched baselines. Without a recorder this entry
 * publishes no new ownership.
 *
 * @returns Number of files hashed in the final manifest.
 */
export function initializeHashes(
  cwd: string,
  options: InitializeHashesOptions = {},
): number {
  const { trackedPaths } = options;
  const hashes = loadHashes(cwd);

  // A recorder proves writes in every managed directory, not just platforms.
  if (trackedPaths) {
    for (const relativePath of trackedPaths) {
      if (
        relativePath.startsWith(".trellis/") &&
        shouldExcludeFromHash(relativePath)
      ) {
        continue;
      }
      const fullPath = path.join(cwd, ...relativePath.split("/"));
      if (!fs.lstatSync(fullPath).isFile()) {
        throw new Error(
          `Written template is not a regular file: ${relativePath}`,
        );
      }
      const content = fs.readFileSync(fullPath, "utf-8");
      hashes[toPosix(relativePath)] = computeHash(content);
    }
  }

  saveHashes(cwd, hashes);
  return Object.keys(hashes).length;
}
