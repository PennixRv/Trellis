import fs from "node:fs";
import path from "node:path";

import { isManagedPath, isManagedRootDir } from "../configurators/index.js";

export const TRELLIS_BLOCK_START = "<!-- TRELLIS:START -->";
export const TRELLIS_BLOCK_END = "<!-- TRELLIS:END -->";

const PROTECTED_ASSET_PATH =
  /(?:^|\/)(?:tasks|spec|workspace|backlog|session-handoffs|sessions|history|logs?|cache|node_modules|worktrees?|agent-traces|\.runtime|\.git|credentials?|secrets?)(?:\/|$)|(?:^|\/)\.backup-|(?:^|\/)\.env(?:\.|$)|(?:^|\/)(?:\.developer|\.task-layout-migration\.json)$/i;

export function isProtectedAssetPath(relative: string): boolean {
  return PROTECTED_ASSET_PATH.test(relative.replace(/\\/g, "/"));
}

/** Remove empty managed parents without deleting a managed root directory. */
export function cleanupEmptyDirs(
  cwd: string,
  dirPath: string,
  onError?: (relativePath: string, error: unknown) => void,
): number {
  const dirPosix = dirPath.replace(/\\/g, "/");
  const segments = dirPosix.split("/");

  if (
    path.posix.isAbsolute(dirPosix) ||
    segments.some(
      (segment) => segment === "" || segment === "." || segment === "..",
    ) ||
    !isManagedPath(dirPosix) ||
    isManagedRootDir(dirPosix)
  ) {
    return 0;
  }

  const canonicalCwd = fs.realpathSync(cwd);
  const fullPath = path.resolve(canonicalCwd, ...segments);
  const relative = path.relative(canonicalCwd, fullPath);
  if (
    relative === "" ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return 0;
  }
  if (!fs.existsSync(fullPath)) return 0;

  try {
    const canonicalFullPath = fs.realpathSync(fullPath);
    const canonicalRelative = path.relative(canonicalCwd, canonicalFullPath);
    if (
      canonicalRelative === "" ||
      canonicalRelative === ".." ||
      canonicalRelative.startsWith(`..${path.sep}`) ||
      path.isAbsolute(canonicalRelative)
    ) {
      return 0;
    }
    if (
      !isProtectedAssetPath(dirPosix) &&
      isProtectedAssetPath(canonicalRelative)
    ) {
      throw new Error(
        `Managed directory alias enters protected data: ${dirPosix}`,
      );
    }

    const stat = fs.lstatSync(fullPath);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return 0;

    if (fs.readdirSync(fullPath).length === 0) {
      fs.rmdirSync(fullPath);
      const parent = path.posix.dirname(dirPosix);
      if (parent !== "." && parent !== dirPosix && !isManagedRootDir(parent)) {
        return 1 + cleanupEmptyDirs(cwd, parent, onError);
      }
      return 1;
    }
  } catch (error) {
    onError?.(dirPosix, error);
    // Cleanup is best-effort; permission/race failures leave the directory.
  }
  return 0;
}
