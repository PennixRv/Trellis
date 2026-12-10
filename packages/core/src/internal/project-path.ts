import fs from "node:fs";
import path from "node:path";

/** Resolve aliases without requiring historical project directories to exist. */
export function canonicalProjectPath(cwd: string): string {
  const absolute = path.resolve(cwd);
  try {
    return fs.realpathSync(absolute);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
    return absolute;
  }
}
