import fs from "node:fs";
import path from "node:path";

export const EVIDENCE_ROOTS = [
  ".trellis/tasks",
  ".trellis/spec",
  ".trellis/session-handoffs",
  "issues",
  "docs",
];

export interface EvidenceInventoryEntry {
  path: string;
  kind: "absent" | "directory" | "file" | "other";
  identity?: number[];
  members?: string[];
}

interface DirectoryFrame {
  path: string;
  depth: number;
  rootMarkdown?: true;
  entries?: string[];
  offset: number;
}

export interface EvidenceWalkState {
  stack: DirectoryFrame[];
  inventory: EvidenceInventoryEntry[];
  entries: number;
  bytes: number;
  issues: string[];
}

export function createEvidenceWalk(): EvidenceWalkState {
  return {
    stack: [
      { path: ".", depth: 0, rootMarkdown: true, offset: 0 },
      ...EVIDENCE_ROOTS.slice()
        .reverse()
        .map((directory) => ({
          path: directory,
          depth: 0,
          offset: 0,
        })),
    ],
    inventory: [],
    entries: 0,
    bytes: 0,
    issues: [],
  };
}

function identity(stat: fs.Stats): number[] {
  return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs];
}

export function evidenceDirectoryMembers(directory: string): string[] {
  const entries: string[] = [];
  let bytes = 0;
  const handle = fs.opendirSync(directory);
  try {
    for (let entry = handle.readSync(); entry; entry = handle.readSync()) {
      bytes += Buffer.byteLength(entry.name);
      if (entries.length === 100_000 || bytes > 8 * 1024 * 1024)
        throw new Error(
          "Single evidence directory exceeds 100000 names or 8 MiB; retain its scope",
        );
      entries.push(entry.name);
    }
  } finally {
    handle.closeSync();
  }
  return entries.sort();
}

export function isEvidenceDocument(relative: string): boolean {
  const handoff = relative.startsWith(
    `.trellis${path.sep}session-handoffs${path.sep}`,
  );
  if (handoff)
    return (
      path.basename(relative) === "session-handoff.json" ||
      /^\d{8}T\d{12}Z\.zip$/.test(path.basename(relative))
    );
  return (
    /\.(json|jsonl|md)$/.test(relative) ||
    (relative.startsWith(`.trellis${path.sep}tasks${path.sep}`) &&
      path.extname(relative) === "")
  );
}

/** A page advances an explicit stack; cumulative work never becomes a truncation. */
export function readEvidenceWalkPage(
  cwd: string,
  state: EvidenceWalkState,
): { documents: string[]; complete: boolean } {
  cwd = fs.realpathSync(cwd);
  const documents: string[] = [];
  let entries = 0;
  let bytes = 0;
  const verified = new Set<string>();
  const directories = new Map(
    state.inventory
      .filter((item) => item.kind === "directory")
      .map((item) => [item.path, item]),
  );
  while (state.stack.length && entries < 10_000 && bytes < 128 * 1024 * 1024) {
    const frame = state.stack.at(-1);
    if (!frame) break;
    const absolute = path.resolve(cwd, frame.path);
    if (!frame.entries) {
      entries++;
      state.entries++;
      let stat: fs.Stats;
      try {
        stat = fs.lstatSync(absolute);
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "ENOENT" &&
          frame.depth === 0 &&
          EVIDENCE_ROOTS.includes(frame.path)
        )
          state.inventory.push({ path: frame.path, kind: "absent" });
        else
          state.issues.push(
            `Cannot inspect evidence scope ${frame.path}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`,
          );
        state.stack.pop();
        continue;
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) {
        state.inventory.push({
          path: frame.path,
          kind: "other",
          identity: identity(stat),
        });
        state.issues.push(
          `Redirected or non-directory evidence scope: ${frame.path}`,
        );
        state.stack.pop();
        continue;
      }
      if (fs.realpathSync(absolute) !== absolute) {
        state.issues.push(`Redirected evidence ancestry: ${frame.path}`);
        state.stack.pop();
        continue;
      }
      if (frame.depth > 16) {
        state.issues.push(
          `Evidence directory depth limit exceeded: ${frame.path}`,
        );
        state.stack.pop();
        continue;
      }
      try {
        const members = evidenceDirectoryMembers(absolute);
        frame.entries = frame.rootMarkdown
          ? members.filter((name) => name.endsWith(".md"))
          : members;
        state.inventory.push({
          path: frame.path,
          kind: "directory",
          identity: frame.rootMarkdown ? [stat.dev, stat.ino] : identity(stat),
          members: frame.entries,
        });
        verified.add(frame.path);
      } catch (error) {
        state.issues.push(
          `${frame.path}: ${error instanceof Error ? error.message : String(error)}`,
        );
        state.stack.pop();
        continue;
      }
    }
    if (!verified.has(frame.path)) {
      try {
        const previous = directories.get(frame.path);
        const current = fs.lstatSync(absolute);
        if (
          !current.isDirectory() ||
          fs.realpathSync(absolute) !== absolute ||
          previous?.identity?.join(":") !==
            (frame.rootMarkdown
              ? [current.dev, current.ino]
              : identity(current)
            ).join(":") ||
          (frame.rootMarkdown &&
            frame.entries.join("\0") !==
              evidenceDirectoryMembers(absolute)
                .filter((name) => name.endsWith(".md"))
                .join("\0"))
        )
          throw new Error("original directory identity changed");
      } catch (error) {
        state.issues.push(
          `Evidence directory changed between pages: ${frame.path}: ${error instanceof Error ? error.message : String(error)}`,
        );
        state.stack.pop();
        continue;
      }
      verified.add(frame.path);
    }
    if (frame.offset === frame.entries.length) {
      state.stack.pop();
      continue;
    }
    if (entries === 10_000) break;
    const name = frame.entries[frame.offset++];
    if (name === undefined)
      throw new Error("Evidence walk lost its exact directory position");
    entries++;
    state.entries++;
    if (frame.rootMarkdown && !name.endsWith(".md")) continue;
    const relative = path.join(frame.path, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(path.join(cwd, relative));
    } catch (error) {
      state.issues.push(
        `Evidence member disappeared or became unreadable: ${relative}: ${(error as NodeJS.ErrnoException).code ?? "unknown error"}`,
      );
      continue;
    }
    if (!stat.isDirectory() || frame.rootMarkdown)
      state.inventory.push({
        path: relative,
        kind: stat.isFile() && !stat.isSymbolicLink() ? "file" : "other",
        identity: identity(stat),
      });
    if (stat.isSymbolicLink()) {
      state.issues.push(`Redirected evidence member: ${relative}`);
    } else if (stat.isDirectory() && !frame.rootMarkdown) {
      state.stack.push({ path: relative, depth: frame.depth + 1, offset: 0 });
    } else if (stat.isFile() && isEvidenceDocument(relative)) {
      documents.push(relative);
      bytes += stat.size;
      state.bytes += stat.size;
    } else if (!stat.isFile()) {
      state.issues.push(`Nonregular evidence member: ${relative}`);
    }
  }
  return { documents, complete: state.stack.length === 0 };
}
