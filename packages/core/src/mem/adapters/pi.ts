/**
 * Persisted Pi Agent session reader.
 *
 * Layout: `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<id>.jsonl`
 * for the default store, or direct `.jsonl` files under an env/settings
 * configured custom session directory. Entries form a tree via `id` / `parentId`;
 * extraction follows the whole active branch (last entry leaf).
 *
 * Compaction: Pi writes a `compaction` entry naming the first entry it kept.
 * That is Pi's context rule, not a record of what was said — every earlier
 * entry is still on the active path. Extraction keeps the full path and renders
 * the compaction entry as a boundary marker in place.
 */

import * as path from "node:path";

import {
  compactionBoundaryTurn,
  stripInjectionTags,
  isBootstrapTurn,
} from "../dialogue.js";
import { inRangeOverlap, sameProject } from "../filter.js";
import { isRecord, readJsonl, readJsonlFirst, sourceWarning, validContent, validTimestamp } from "../internal/jsonl.js";
import { piSessionRoots, sourceModified, walkDir } from "../internal/paths.js";
import { parseTaskPyCommandsAll } from "../phase.js";
import { searchInDialogue } from "../search.js";
import type {
  DialogueRole,
  DialogueTurn,
  MemFilter,
  MemSessionInfo,
  MemWarning,
  SearchHit,
  TaskPyEvent,
} from "../types.js";

// ---------- loose external shapes ----------

interface PiContentBlock {
  type?: string;
  text?: string;
  thinking?: string;
  name?: unknown;
  arguments?: unknown;
  data?: unknown;
}

interface PiMessage {
  role?: string;
  content?: string | PiContentBlock[];
  command?: unknown;
  summary?: unknown;
  fromId?: unknown;
  timestamp?: unknown;
}

interface PiEntry {
  type?: string;
  version?: number;
  id?: string;
  parentId?: string | null;
  timestamp?: string;
  cwd?: string;
  message?: PiMessage;
  summary?: string;
  firstKeptEntryId?: string;
  tokensBefore?: number;
  name?: string;
  content?: string | PiContentBlock[];
  customType?: string;
  display?: boolean;
  fromId?: string;
}

interface PiBuilt {
  turns: DialogueTurn[];
  events: TaskPyEvent[];
}

// ---------- list ----------

function validEntry(entry: PiEntry): boolean {
  if (typeof entry.type !== "string" || (entry.id !== undefined && typeof entry.id !== "string") ||
      (entry.parentId != null && typeof entry.parentId !== "string")) return false;
  if (entry.type === "session") return entry.cwd === undefined || typeof entry.cwd === "string";
  if (entry.type === "message") {
    return isRecord(entry.message) && typeof entry.message.role === "string" &&
      (entry.message.content === undefined || validContent(entry.message.content));
  }
  return entry.content === undefined || validContent(entry.content);
}

export function piListSessions(f: MemFilter, warnings?: MemWarning[]): MemSessionInfo[] {
  const out: MemSessionInfo[] = [];
  for (const filePath of candidateFiles(f, warnings)) {
    const header = readJsonlFirst<PiEntry>(filePath, warnings, validEntry);
    if (header?.type !== "session") continue;

    const id = typeof header.id === "string" ? header.id : idFromFile(filePath);
    const cwd = typeof header.cwd === "string" ? header.cwd : undefined;
    if (f.cwd && !sameProject(cwd, f.cwd)) continue;

    let title: string | undefined;
    let lastActivityMs: number | undefined;
    readJsonl<PiEntry>(filePath, (entry) => {
      if (entry.timestamp !== undefined && timestampMs(entry.timestamp) === undefined) {
        sourceWarning(warnings, filePath, "invalid entry timestamp");
      }
      if (entry.type === "session_info") {
        title =
          typeof entry.name === "string" && entry.name.trim()
            ? entry.name.trim()
            : undefined;
        return;
      }
      if (entry.type !== "message") return;
      const role = entry.message?.role;
      if (role !== "user" && role !== "assistant") return;
      const messageTime = timestampMs(entry.message?.timestamp);
      if (messageTime === undefined && entry.message?.timestamp !== undefined) {
        sourceWarning(warnings, filePath, "invalid message timestamp");
      }
      const activityMs = messageTime ?? timestampMs(entry.timestamp);
      if (activityMs !== undefined)
        lastActivityMs = Math.max(lastActivityMs ?? 0, activityMs);
    }, warnings, validEntry);

    const modified = sourceModified(filePath, warnings);
    if (!modified) continue;
    const updated = lastActivityMs !== undefined ? new Date(lastActivityMs).toISOString() : modified;
    const created = validTimestamp(header.timestamp) ? header.timestamp : undefined;
    if (!inRangeOverlap(created, updated, f)) continue;

    out.push({
      platform: "pi",
      id,
      title,
      cwd,
      created,
      updated,
      filePath,
    });
  }
  return out;
}

function candidateFiles(f: MemFilter, warnings?: MemWarning[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];

  const pushJsonlFiles = (root: string): void => {
    for (const file of walkDir(root, warnings)) {
      if (!file.endsWith(".jsonl")) continue;
      const normalized = path.resolve(file);
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      out.push(file);
    }
  };

  for (const root of piSessionRoots(f.cwd, warnings)) {
    pushJsonlFiles(root);
  }
  return out;
}

function idFromFile(filePath: string): string {
  const base = path.basename(filePath, ".jsonl");
  const underscore = base.indexOf("_");
  return underscore === -1 ? base : base.slice(underscore + 1);
}

function timestampMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && Math.abs(value) <= 8.64e15) return value;
  if (typeof value !== "string") return undefined;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? undefined : ms;
}

// ---------- extract/search/phase ----------

export function piExtractDialogue(s: MemSessionInfo, warnings?: MemWarning[]): DialogueTurn[] {
  return buildPiTurnsAndEvents(s, warnings).turns;
}

export function piSearch(s: MemSessionInfo, kw: string, warnings?: MemWarning[]): SearchHit {
  return searchInDialogue(piExtractDialogue(s, warnings), kw);
}

export function collectPiTurnsAndEvents(s: MemSessionInfo, warnings?: MemWarning[]): PiBuilt {
  return buildPiTurnsAndEvents(s, warnings);
}

function buildPiTurnsAndEvents(s: MemSessionInfo, warnings?: MemWarning[]): PiBuilt {
  const activePath = piActivePath(s.filePath, warnings);
  const turns: DialogueTurn[] = [];
  const events: TaskPyEvent[] = [];

  for (const entry of activePath) {
    collectTaskEvents(entry, turns.length, events);
    const turn = turnFromEntry(entry);
    if (turn) turns.push(turn);
  }

  return { turns, events };
}

/** Walk parent links back from the last entry — the branch the session ended
 * on, in chronological order. No compaction truncation: a `compaction` entry is
 * Pi's context rule, and the entries it excluded are still on this path. */
function piActivePath(filePath: string, warnings?: MemWarning[]): PiEntry[] {
  const entries: PiEntry[] = [];
  readJsonl<PiEntry>(filePath, (entry) => {
    if (entry.type === "session") return;
    if (typeof entry.id !== "string") return;
    entries.push(entry);
  }, warnings, validEntry);
  if (entries.length === 0) return [];

  const byId = new Map<string, PiEntry>();
  for (const entry of entries) {
    if (typeof entry.id === "string") {
      if (byId.has(entry.id)) {
        sourceWarning(warnings, filePath, "duplicate Pi entry id");
        return [];
      }
      byId.set(entry.id, entry);
    }
  }

  const leaf = entries[entries.length - 1];
  if (!leaf) return [];
  const activePath: PiEntry[] = [];
  let current: PiEntry | undefined = leaf;
  const seen = new Set<string>();
  while (current) {
    if (typeof current.id !== "string" || seen.has(current.id)) {
      sourceWarning(warnings, filePath, "cyclic Pi parent chain");
      return [];
    }
    seen.add(current.id);
    activePath.push(current);
    if (typeof current.parentId === "string" && !byId.has(current.parentId)) {
      sourceWarning(warnings, filePath, "missing Pi parent");
    }
    current =
      typeof current.parentId === "string"
        ? byId.get(current.parentId)
        : undefined;
  }
  return activePath.reverse();
}

function turnFromEntry(entry: PiEntry): DialogueTurn | null {
  if (entry.type === "compaction") {
    return compactionBoundary(entry.summary);
  }
  if (entry.type === "branch_summary") {
    return syntheticTurn("[branch summary]", entry.summary);
  }
  if (entry.type === "custom_message") {
    return buildTurn("user", entry.content);
  }
  if (entry.type !== "message") return null;

  const msg = entry.message;
  if (!msg) return null;
  switch (msg.role) {
    case "user":
      return buildTurn("user", msg.content);
    case "assistant":
      return buildTurn("assistant", msg.content);
    case "custom":
      return buildTurn("user", msg.content);
    case "branchSummary":
      return syntheticTurn("[branch summary]", msg.summary);
    case "compactionSummary":
      return compactionBoundary(msg.summary);
    default:
      return null;
  }
}

function compactionBoundary(raw: unknown): DialogueTurn {
  const summary = typeof raw === "string" ? stripInjectionTags(raw) : "";
  return compactionBoundaryTurn(
    "context compacted here; the turns above stayed on the active branch",
    summary,
  );
}

function syntheticTurn(prefix: string, raw: unknown): DialogueTurn | null {
  if (typeof raw !== "string") return null;
  const text = stripInjectionTags(raw);
  if (!text) return null;
  return { role: "user", text: `${prefix}\n${text}` };
}

function buildTurn(
  role: DialogueRole,
  content: string | PiContentBlock[] | undefined,
): DialogueTurn | null {
  const parts: string[] = [];
  let totalRaw = 0;

  if (typeof content === "string") {
    totalRaw = content.length;
    const cleaned = stripInjectionTags(content);
    if (cleaned) parts.push(cleaned);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (block.type !== "text" || typeof block.text !== "string") continue;
      totalRaw += block.text.length;
      const cleaned = stripInjectionTags(block.text);
      if (cleaned) parts.push(cleaned);
    }
  }

  if (parts.length === 0) return null;
  const merged = parts.join("\n\n");
  if (isBootstrapTurn(merged, totalRaw)) return null;
  return { role, text: merged };
}

function collectTaskEvents(
  entry: PiEntry,
  turnIndex: number,
  events: TaskPyEvent[],
): void {
  if (entry.type !== "message") return;
  const msg = entry.message;
  if (!msg) return;

  if (msg.role === "bashExecution" && typeof msg.command === "string") {
    pushTaskEvents(msg.command, entry.timestamp, turnIndex, events);
    return;
  }

  if (msg.role !== "assistant" || !Array.isArray(msg.content)) return;
  for (const block of msg.content) {
    if (block.type !== "toolCall") continue;
    if (typeof block.name !== "string") continue;
    const toolName = block.name.toLowerCase();
    if (toolName !== "bash" && toolName !== "shell") continue;
    const args = block.arguments;
    if (!args || typeof args !== "object" || Array.isArray(args)) continue;
    const command = (args as { command?: unknown }).command;
    if (typeof command !== "string") continue;
    pushTaskEvents(command, entry.timestamp, turnIndex, events);
  }
}

function pushTaskEvents(
  command: string,
  timestamp: string | undefined,
  turnIndex: number,
  events: TaskPyEvent[],
): void {
  const parsedAll = parseTaskPyCommandsAll(command);
  for (const parsed of parsedAll) {
    const ev: TaskPyEvent = {
      action: parsed.action,
      timestamp: timestamp ?? "",
      turnIndex,
      ...(parsed.action === "create"
        ? { slug: parsed.slug }
        : { taskDir: parsed.taskDir }),
    };
    events.push(ev);
  }
}
