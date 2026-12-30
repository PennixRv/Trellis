import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { canonicalProjectPath } from "../../../internal/project-path.js";
import {
  GLOBAL_PROJECT_KEY,
  type TeamworkSessionRef,
  type TeamworkSessionScope,
} from "./schema.js";
import { readSessionCwd } from "./session-cwd.js";

/** Top-level Trellis Teamwork directory. */
export function teamworkRoot(): string {
  const env = process.env.TRELLIS_TEAMWORK_ROOT;
  if (env && env.length > 0) return path.resolve(env);
  return path.join(os.homedir(), ".trellis", "teamwork");
}

/**
 * Derive a per-project bucket name from an absolute cwd, mirroring
 * Claude Code's `~/.claude/projects/<sanitized-cwd>/` convention.
 */
export function projectKey(cwd: string): string {
  return legacyProjectKey(canonicalProjectPath(cwd));
}

function legacyProjectKey(cwd: string): string {
  const abs = path.resolve(cwd);
  const slashes = abs.replace(/[\\/_]/g, "-");
  return slashes.replace(/[^A-Za-z0-9.-]/g, "-");
}

/**
 * Project key for the current CLI invocation. Reads
 * `TRELLIS_TEAMWORK_PROJECT` env first, then falls back to deriving from
 * `process.cwd()`.
 */
export function currentProjectKey(): string {
  const env = process.env.TRELLIS_TEAMWORK_PROJECT;
  if (env && env.length > 0) return env;
  return projectKey(process.cwd());
}

export function projectDir(project: string = currentProjectKey()): string {
  assertSafeName(project, "project bucket");
  return storagePath(path.join(teamworkRoot(), project), "directory");
}

const BUCKET_MARKER = ".bucket";

/** Characters allowed in a Teamwork Session or teammate name used as a path segment. */
const SAFE_SEGMENT_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Whether a Teamwork Session or teammate name is usable as a filesystem segment.
 * Discovery scans use this to skip directories created before name
 * validation existed (spaces, CJK, ...) — they can never be valid
 * valid Teamwork Sessions, and `assertSafeName` throwing mid-scan would kill the scan.
 */
export function isSafeName(name: string): boolean {
  return name !== "." && name !== ".." && SAFE_SEGMENT_RE.test(name);
}

/**
 * Reject names that would escape their bucket when joined into a path.
 * A Teamwork Session or teammate name becomes a filesystem segment; without this guard
 * a name like `../../x` lets `path.join` resolve outside the store and a
 * later `fs.rmSync(recursive)` deletes arbitrary directories.
 */
export function assertSafeName(name: string, kind = "Teamwork Session"): void {
  if (!isSafeName(name)) {
    throw new Error(
      `Invalid ${kind} name: ${JSON.stringify(name)}. ` +
        `Names may only contain letters, digits, '.', '_' and '-'.`,
    );
  }
}

function storagePath(
  file: string,
  kind: "file" | "directory" = "file",
): string {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (
    stat &&
    (stat.isSymbolicLink() ||
      (kind === "directory"
        ? !stat.isDirectory()
        : !stat.isFile() || stat.nlink > 1))
  )
    throw new Error(
      `Teamwork storage alias or unsupported physical object: ${file}`,
    );
  return file;
}

export function sessionDir(
  name: string,
  project: string = currentProjectKey(),
): string {
  assertSafeName(name);
  return storagePath(path.join(projectDir(project), name), "directory");
}

export function eventsPath(
  name: string,
  project: string = currentProjectKey(),
): string {
  return storagePath(path.join(sessionDir(name, project), "events.jsonl"));
}

export function seqSidecarPath(
  name: string,
  project: string = currentProjectKey(),
): string {
  return storagePath(path.join(sessionDir(name, project), ".seq"));
}

export function lockPath(
  name: string,
  project: string = currentProjectKey(),
): string {
  return storagePath(path.join(sessionDir(name, project), `${name}.lock`));
}

export function workerFile(
  name: string,
  worker: string,
  suffix: string,
  project: string = currentProjectKey(),
): string {
  assertSafeName(worker, "worker");
  assertSafeName(suffix, "worker file suffix");
  return storagePath(
    path.join(sessionDir(name, project), `${worker}.${suffix}`),
  );
}

export function workerLockPath(
  name: string,
  worker: string,
  project: string = currentProjectKey(),
): string {
  assertSafeName(worker, "worker");
  return storagePath(
    path.join(sessionDir(name, project), `${worker}.spawnlock`),
  );
}

export function ensureBucketMarker(project: string): void {
  const dir = projectDir(project);
  fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, BUCKET_MARKER);
  if (!fs.existsSync(marker)) {
    fs.writeFileSync(marker, "");
  }
}

export function listProjects(opts: { strict?: boolean } = {}): string[] {
  const root = teamworkRoot();
  if (opts.strict) {
    try {
      fs.statSync(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  } else if (!fs.existsSync(root)) return [];
  const out: string[] = [];
  for (const entry of fs.readdirSync(root)) {
    const dir = path.join(root, entry);
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
    } catch (error) {
      if (opts.strict) throw error;
      continue;
    }
    let marker = false;
    if (opts.strict) {
      try {
        fs.statSync(path.join(dir, BUCKET_MARKER));
        marker = true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
    if (
      (opts.strict ? marker : fs.existsSync(path.join(dir, BUCKET_MARKER))) ||
      entry === GLOBAL_PROJECT_KEY
    ) {
      out.push(entry);
    }
  }
  return out;
}

/**
 * List Teamwork Session names inside a project bucket — subdirectories that
 * contain an `events.jsonl` file. Used by the cross-session watcher for
 * dynamic Teamwork Session discovery.
 */
export function listSessionIdsInProject(project: string): string[] {
  const dir = projectDir(project);
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  for (const entry of entries) {
    // Pre-validation legacy dirs (spaces, CJK, ...) can never be valid
    // valid Teamwork Sessions; returning them would make the watcher's sessionDir/
    // eventsPath calls throw and kill cross-session discovery.
    if (!isSafeName(entry)) continue;
    const teamworkEvents = path.join(dir, entry, "events.jsonl");
    if (fs.existsSync(teamworkEvents)) out.push(entry);
  }
  return out;
}

/** Include historical alias buckets when listing the current physical owner. */
export function currentProjectBuckets(): string[] {
  const current = currentProjectKey();
  if (process.env.TRELLIS_TEAMWORK_PROJECT) return [current];
  const cwd = process.cwd();
  return [
    ...new Set([current, legacyProjectKey(cwd), ...listProjects()]),
  ].filter((project) => {
    if (project === current) return true;
    if (project === GLOBAL_PROJECT_KEY) return false;
    return listSessionIdsInProject(project).some((name) =>
      isTeamworkSessionInProject(name, project, cwd),
    );
  });
}

/** Bucket spelling alone cannot establish ownership of an individual session. */
export function isTeamworkSessionInProject(
  name: string,
  project: string,
  cwd: string,
): boolean {
  const file = eventsPath(name, project);
  if (!fs.existsSync(file)) return false;
  const createdCwd = readSessionCwd(file);
  return createdCwd === undefined
    ? project === projectKey(cwd) || project === legacyProjectKey(cwd)
    : canonicalProjectPath(createdCwd) === canonicalProjectPath(cwd);
}

export interface ResolveTeamworkSessionOptions {
  scope?: TeamworkSessionScope;
  cwd?: string;
}

function projectMatches(
  name: string,
  cwd: string | undefined,
  current: string,
): { all: string[]; owned: string[] } {
  const projects = new Set([
    current,
    legacyProjectKey(cwd ?? process.cwd()),
    ...listProjects(),
  ]);
  const all = [...projects].filter(
    (project) =>
      project !== GLOBAL_PROJECT_KEY &&
      fs.existsSync(eventsPath(name, project)),
  );
  const pinned = !cwd && !!process.env.TRELLIS_TEAMWORK_PROJECT;
  const owned = all.filter((project) =>
    pinned
      ? project === current
      : isTeamworkSessionInProject(name, project, cwd ?? process.cwd()),
  );
  if (owned.length > 1) {
    throw new Error(
      `Teamwork Session '${name}' exists in multiple project buckets for this cwd: ${owned.join(", ")}. Select an explicit projectKey.`,
    );
  }
  return { all, owned };
}

export function resolveTeamworkSessionProjectForCreate(
  name: string,
  opts: ResolveTeamworkSessionOptions = {},
): TeamworkSessionRef {
  const scope = opts.scope ?? "project";
  let project =
    scope === "global"
      ? GLOBAL_PROJECT_KEY
      : opts.cwd
        ? projectKey(opts.cwd)
        : currentProjectKey();
  if (scope === "project") {
    project = projectMatches(name, opts.cwd, project).owned[0] ?? project;
  }
  return {
    name,
    scope,
    project,
    dir: sessionDir(name, project),
  };
}

export function resolveExistingTeamworkSession(
  name: string,
  opts: ResolveTeamworkSessionOptions = {},
): TeamworkSessionRef {
  const scope = opts.scope ?? (opts.cwd ? "project" : undefined);
  const current =
    scope === "global"
      ? GLOBAL_PROJECT_KEY
      : opts.cwd
        ? projectKey(opts.cwd)
        : currentProjectKey();
  const matches =
    scope === "global"
      ? { all: [], owned: [] }
      : projectMatches(name, opts.cwd, current);
  const globalExists =
    scope !== "project" && fs.existsSync(eventsPath(name, GLOBAL_PROJECT_KEY));

  if (!scope && globalExists && matches.all.length > 0) {
    throw new Error(
      `Teamwork Session '${name}' exists in global and project scopes. Use --scope global or --scope project.`,
    );
  }

  if (globalExists) {
    return {
      name,
      scope: "global",
      project: GLOBAL_PROJECT_KEY,
      dir: sessionDir(name, GLOBAL_PROJECT_KEY),
    };
  }

  const project =
    matches.owned[0] ??
    (!scope && matches.all.length === 1 ? matches.all[0] : undefined);
  if (project !== undefined) {
    return {
      name,
      scope: "project",
      project,
      dir: sessionDir(name, project),
    };
  }

  if (!scope && matches.all.length > 1) {
    throw new Error(
      `Teamwork Session '${name}' exists in multiple project buckets: ${matches.all.join(", ")}. Run from the owning project cwd or use --scope.`,
    );
  }

  throw new Error(
    `Teamwork Session '${name}' not found in ${scope ?? "current"} scope (${current})`,
  );
}

export function selectExistingTeamworkSessionProject(name: string): string {
  return resolveExistingTeamworkSession(name).project;
}
