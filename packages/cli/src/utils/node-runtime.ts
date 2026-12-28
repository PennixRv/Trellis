import { isBuiltin } from "node:module";

export function requireNodeRuntime(): void {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 16) || !isBuiltin("node:sqlite")) {
    throw new Error(
      `Trellis requires Node.js >=22.16.0 with node:sqlite enabled (current: ${process.version}). ` +
        "Update Node.js and remove --no-experimental-sqlite before retrying.",
    );
  }
}
