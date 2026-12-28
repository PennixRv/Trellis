/**
 * Default home-based session roots for the persisted-session adapters.
 *
 * `HOME` is captured once at module load — consumers that need to point the
 * adapters at a fake home (tests) must mock `node:os` before importing any
 * mem module.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { MemWarning } from "../types.js";
import { readJsonFile, sourceWarning } from "./jsonl.js";

export const HOME = os.homedir();
export const CLAUDE_PROJECTS = path.join(HOME, ".claude", "projects");
export const CODEX_SESSIONS = path.join(HOME, ".codex", "sessions");
/** ZCode (Zhipu) persisted-session SQLite store. The companion `-wal` file is
 * handled by SQLite on the read-only connection. */
export const ZCODE_DB = path.join(HOME, ".zcode", "cli", "db", "db.sqlite");
/** Grok CLI session root: `<cwd url-encoded>/<session-id>/chat_history.jsonl`.
 * The sibling `session_search.sqlite` is a search index only and is not read —
 * this adapter needs no database and adds no dependency. */
export const GROK_SESSIONS = path.join(HOME, ".grok", "sessions");

/**
 * OpenCode's data root: `$XDG_DATA_HOME/opencode`, falling back to
 * `~/.local/share/opencode`.
 *
 * OpenCode applies this XDG rule on every platform — it has no Windows
 * `%LOCALAPPDATA%` or macOS `Application Support` branch — so a Windows install
 * stores its database under `%USERPROFILE%\.local\share\opencode` unless
 * `XDG_DATA_HOME` is set. Verified against the shipped 1.18 bundle:
 * `XDG_DATA_HOME || join(homedir, ".local", "share")` then `join(that,
 * "opencode")`.
 *
 * Read per call rather than at module load so a caller (or test) that sets
 * `XDG_DATA_HOME` sees its own value.
 */
export function opencodeDataDir(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  if (xdg) return path.join(xdg, "opencode");
  return path.join(HOME, ".local", "share", "opencode");
}

/**
 * Cognition Devin CLI data root (terminal agent, not Devin Desktop / Cascade
 * and not Factory Droid):
 *   - Unix: `$XDG_DATA_HOME/devin/cli`, else `~/.local/share/devin/cli`
 *   - Windows: `%APPDATA%\devin\cli` (official logs path; falls back to
 *     `~/AppData/Roaming` when `APPDATA` is unset)
 *
 * Read per call so tests (and a caller that sets `XDG_DATA_HOME` / `APPDATA`)
 * see their own value. `os.platform()` is also read per call, matching
 * `HOME` reflecting a mocked `os.homedir()`.
 */
export function devinCliDataDir(): string {
  if (os.platform() === "win32") {
    const appData = process.env.APPDATA?.trim();
    const base =
      appData && appData.length > 0
        ? appData
        : path.join(HOME, "AppData", "Roaming");
    return path.join(base, "devin", "cli");
  }
  const xdg = process.env.XDG_DATA_HOME?.trim();
  if (xdg) return path.join(xdg, "devin", "cli");
  return path.join(HOME, ".local", "share", "devin", "cli");
}

/**
 * Resolve the Devin CLI session database (`sessions.db`), or `undefined`
 * when `DEVIN_DB_PATH=:memory:` (no file to read).
 *
 *   1. `DEVIN_DB_PATH` — absolute path used as-is, `~/` expanded, relative
 *      name joined to the data dir, `:memory:` meaning there is no file.
 *   2. `<data>/sessions.db` — Cognition's default store. Missing file is a
 *      normal empty result; the adapter checks existence.
 */
export function devinCliDbPath(): string | undefined {
  const override = process.env.DEVIN_DB_PATH?.trim();
  if (override) {
    if (override === ":memory:") return undefined;
    const expanded = expandHome(override);
    return path.isAbsolute(expanded)
      ? expanded
      : path.join(devinCliDataDir(), expanded);
  }
  return path.join(devinCliDataDir(), "sessions.db");
}

/**
 * Resolve the OpenCode session database, or `undefined` when this machine has
 * none (a normal empty result, not an error).
 *
 * Mirrors OpenCode's own resolution order:
 *   1. `OPENCODE_DB` — absolute path used as-is, relative name joined to the
 *      data dir, and `:memory:` meaning there is no file to read at all.
 *   2. `<data>/opencode.db` — the release channels (`latest` / `beta` /
 *      `prod`) and anyone setting `OPENCODE_DISABLE_CHANNEL_DB`.
 *   3. `<data>/opencode-<channel>.db` — other channels write a suffixed file.
 *      The channel is baked into the user's binary and is not discoverable
 *      from here, so the most recently written one wins.
 */
export function opencodeDbPath(
  warnings: MemWarning[] = [],
): string | undefined {
  const dir = opencodeDataDir();
  const override = process.env.OPENCODE_DB?.trim();
  if (override) {
    if (override === ":memory:") return undefined;
    const expanded = expandHome(override);
    return path.isAbsolute(expanded) ? expanded : path.join(dir, expanded);
  }

  const primary = path.join(dir, "opencode.db");
  const report = (file: string, error: unknown): void => {
    warnings.push({
      code: "opencode-db-unreadable",
      message: `cannot inspect ${file}: ${String(error)}`,
    });
  };
  try {
    if (fs.lstatSync(primary, { throwIfNoEntry: false })) return primary;
  } catch (error) {
    report(primary, error);
    return undefined;
  }

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") report(dir, error);
    return undefined;
  }
  let newest: { file: string; mtimeMs: number } | undefined;
  for (const entry of entries) {
    if (!entry.isFile() || !/^opencode-.+\.db$/.test(entry.name)) continue;
    const file = path.join(dir, entry.name);
    try {
      const { mtimeMs } = fs.statSync(file);
      if (!newest || mtimeMs > newest.mtimeMs) newest = { file, mtimeMs };
    } catch (error) {
      report(file, error);
    }
  }
  return newest?.file;
}

function expandHome(p: string): string {
  if (p === "~") return HOME;
  if (p.startsWith(`~${path.sep}`)) return path.join(HOME, p.slice(2));
  if (p.startsWith("~/")) return path.join(HOME, p.slice(2));
  return p;
}

export const PI_AGENT_DIR = expandHome(
  process.env.PI_CODING_AGENT_DIR ?? path.join(HOME, ".pi", "agent"),
);
export const PI_SESSIONS = expandHome(
  process.env.PI_CODING_AGENT_SESSION_DIR ??
    path.join(PI_AGENT_DIR, "sessions"),
);

function readPiSettingsSessionDir(settingsFile: string, warnings?: MemWarning[]): string | undefined {
  const sessionDir = readJsonFile<{ sessionDir?: unknown }>(settingsFile, warnings)?.sessionDir;
  if (sessionDir === undefined) return undefined;
  if (typeof sessionDir !== "string" || !sessionDir.trim()) {
    sourceWarning(warnings, settingsFile, "invalid sessionDir");
    return undefined;
  }
  const expanded = expandHome(sessionDir);
  return path.isAbsolute(expanded)
    ? expanded
    : path.resolve(path.dirname(settingsFile), expanded);
}

/** Claude sanitizes a cwd into its on-disk project dir name by replacing
 * every path separator (`/` and Windows `\`), drive colon (`:`), `_`, and `.`
 * with `-`. Confirmed empirically against `~/.claude/projects/`:
 * `/Users/x/.codex/...` → `-Users-x--codex-...`, `snap_note` → `snap-note`. */
export function claudeProjectDirFromCwd(cwd: string): string {
  return path.join(CLAUDE_PROJECTS, cwd.replace(/[/\\:_.]/g, "-"));
}

/** Grok names each project dir with the URL-encoded absolute cwd, e.g.
 * `/Users/x/proj` → `%2FUsers%2Fx%2Fproj`. */
export function grokProjectDirFromCwd(cwd: string): string {
  return path.join(GROK_SESSIONS, encodeURIComponent(path.resolve(cwd)));
}

/** Inverse of {@link grokProjectDirFromCwd}. Returns `undefined` when the name
 * is not valid percent-encoding rather than throwing on a stray `%`. */
export function grokCwdFromProjectDir(dirName: string): string | undefined {
  try {
    return decodeURIComponent(dirName);
  } catch {
    return undefined;
  }
}

/** Pi encodes a cwd as `--<resolved-cwd-with-separators-as-dashes>--`. */
export function piProjectDirFromCwd(cwd: string): string {
  const resolvedCwd = path.resolve(cwd);
  const safePath = `--${resolvedCwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`;
  return path.join(path.join(PI_AGENT_DIR, "sessions"), safePath);
}

/** Discover Pi session roots visible from the current process and project. */
export function piSessionRoots(cwd?: string, warnings?: MemWarning[]): string[] {
  const roots = [path.join(PI_AGENT_DIR, "sessions"), PI_SESSIONS];
  const globalSettingsDir = readPiSettingsSessionDir(
    path.join(PI_AGENT_DIR, "settings.json"),
    warnings,
  );
  if (globalSettingsDir) roots.push(globalSettingsDir);
  if (cwd) {
    const projectSettingsDir = readPiSettingsSessionDir(
      path.join(path.resolve(cwd), ".pi", "settings.json"),
      warnings,
    );
    if (projectSettingsDir) roots.push(projectSettingsDir);
  }

  const seen = new Set<string>();
  const out: string[] = [];
  for (const root of roots) {
    const normalized = path.resolve(root);
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(root);
  }
  return out;
}

export function sourceEntries(dir: string, warnings?: MemWarning[], optional = false): fs.Dirent[] {
  try {
    return fs.readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (!optional || (error as NodeJS.ErrnoException).code !== "ENOENT") sourceWarning(warnings, dir, error);
    return [];
  }
}

export function sourceModified(file: string, warnings?: MemWarning[]): string | undefined {
  try {
    return fs.statSync(file).mtime.toISOString();
  } catch (error) {
    sourceWarning(warnings, file, error);
    return undefined;
  }
}

/** Missing optional roots are normal; a failed scan of a discovered directory is not. */
export function* walkDir(root: string, warnings?: MemWarning[]): Generator<string> {
  const stack: string[] = [root];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === undefined) break;
    for (const e of sourceEntries(cur, warnings, cur === root)) {
      const p = path.join(cur, e.name);
      if (e.isDirectory()) stack.push(p);
      else if (e.isFile()) yield p;
      else if (e.isSymbolicLink() && e.name.endsWith(".jsonl")) sourceWarning(warnings, p, "unverified symlink");
    }
  }
}
