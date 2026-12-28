/**
 * Persisted Claude Code session reader.
 *
 * Layout: `~/.claude/projects/<sanitized-cwd>/<sessionId>.jsonl`, with an
 * optional `<projectDir>/sessions-index.json` providing cwd / created / title.
 */

import * as path from "node:path";

import {
  compactionBoundaryTurn,
  stripInjectionTags,
  isBootstrapTurn,
} from "../dialogue.js";
import { inRangeOverlap, sameProject } from "../filter.js";
import {
  findInJsonl,
  isRecord,
  validContent,
  validTimestamp,
  sourceWarning,
  readJsonFile,
  readJsonl,
  readJsonlFirst,
} from "../internal/jsonl.js";
import { CLAUDE_PROJECTS, sourceEntries, sourceModified } from "../internal/paths.js";
import { parseTaskPyCommandsAll } from "../phase.js";
import { searchInDialogue } from "../search.js";
import type {
  DialogueTurn,
  MemFilter,
  MemSessionInfo,
  MemWarning,
  SearchHit,
  TaskPyEvent,
} from "../types.js";

// ---------- loose external shapes ----------

interface ClaudeBlock {
  type?: string;
  text?: string;
  name?: unknown;
  input?: unknown;
}

interface ClaudeMessage {
  role?: string;
  content?: string | ClaudeBlock[];
}

interface ClaudeEvent {
  type?: string;
  cwd?: string;
  timestamp?: string;
  message?: ClaudeMessage;
  isCompactSummary?: boolean;
}

interface ClaudeIndexEntry {
  id?: string;
  cwd?: string;
  created?: string;
  title?: string;
}

interface ClaudeIndex {
  entries?: ClaudeIndexEntry[];
}

// ---------- list ----------

function validEvent(event: ClaudeEvent): boolean {
  return (event.cwd === undefined || typeof event.cwd === "string") &&
    (event.timestamp === undefined || validTimestamp(event.timestamp)) &&
    (event.message === undefined || (isRecord(event.message) &&
      (event.message.content === undefined || validContent(event.message.content))));
}

export function claudeListSessions(f: MemFilter, warnings?: MemWarning[]): MemSessionInfo[] {
  const out: MemSessionInfo[] = [];
  // Bucket spellings are lossy and historical aliases may coexist. Only
  // session metadata can establish project membership.
  const projectDirs = sourceEntries(CLAUDE_PROJECTS, warnings, true)
    .filter(entry => entry.isDirectory())
    .map((entry) => path.join(CLAUDE_PROJECTS, entry.name));

  for (const dir of projectDirs) {
    const entries = sourceEntries(dir, warnings);

    const indexFile = path.join(dir, "sessions-index.json");
    const index = readJsonFile<ClaudeIndex>(indexFile, warnings);
    const indexById = new Map<string, ClaudeIndexEntry>();
    for (const e of Array.isArray(index?.entries) ? index.entries : []) {
      if (isRecord(e) && typeof e.id === "string" &&
          (e.cwd === undefined || typeof e.cwd === "string") &&
          (e.created === undefined || validTimestamp(e.created)) &&
          (e.title === undefined || typeof e.title === "string")) indexById.set(e.id, e);
      else sourceWarning(warnings, indexFile, "invalid session metadata");
    }

    for (const e of entries) {
      if (!e.isFile() || !e.name.endsWith(".jsonl")) continue;
      const filePath = path.join(dir, e.name);
      const id = e.name.replace(/\.jsonl$/, "");
      const idx = indexById.get(id);
      let cwd: string | undefined = idx?.cwd;
      let created: string | undefined = idx?.created;
      const title: string | undefined = idx?.title;

      if (!cwd || !created) {
        const evt = findInJsonl<ClaudeEvent>(
          filePath,
          (o) => typeof o.cwd === "string",
          100,
          warnings,
          validEvent,
        );
        cwd = cwd ?? evt?.cwd;
        created =
          created ??
          evt?.timestamp ??
          readJsonlFirst<ClaudeEvent>(filePath, warnings, validEvent)?.timestamp;
      }

      const updated = sourceModified(filePath, warnings);
      if (!updated) continue;
      // Interval overlap: cross-day sessions that started before --since but
      // were still active inside the window must survive.
      if (!inRangeOverlap(created, updated, f)) continue;
      if (!sameProject(cwd, f.cwd)) continue;

      out.push({
        platform: "claude",
        id,
        title,
        cwd,
        created,
        updated,
        filePath,
      });
    }
  }
  return out;
}

// ---------- extract ----------

/** Pull the text out of a Claude message body, whichever shape it takes. */
function claudeText(content: string | ClaudeBlock[] | undefined): string {
  if (typeof content === "string") return stripInjectionTags(content);
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      const cleaned = stripInjectionTags(block.text);
      if (cleaned) parts.push(cleaned);
    }
  }
  return parts.join("\n\n");
}

export function claudeExtractDialogue(s: MemSessionInfo, warnings?: MemWarning[]): DialogueTurn[] {
  return collectClaudeTurnsAndEvents(s, warnings).turns;
}

export function claudeSearch(s: MemSessionInfo, kw: string, warnings?: MemWarning[]): SearchHit {
  return searchInDialogue(claudeExtractDialogue(s, warnings), kw);
}

/**
 * Single-pass scan of a Claude JSONL file that produces both the cleaned
 * dialogue turns (semantically identical to {@link claudeExtractDialogue}) and
 * the list of `task.py create|start` Bash tool_use events with their
 * `turnIndex`. Compaction keeps both `turns` and `events` — the turns those
 * indices point at are still in the pool.
 */
export function collectClaudeTurnsAndEvents(s: MemSessionInfo, warnings?: MemWarning[]): {
  turns: DialogueTurn[];
  events: TaskPyEvent[];
} {
  const turns: DialogueTurn[] = [];
  const events: TaskPyEvent[] = [];

  readJsonl<ClaudeEvent>(s.filePath, (obj) => {
    const t = obj.type;
    const msg = obj.message;
    if (!msg) return;
    const content = msg.content;

    if (t === "user" && obj.isCompactSummary === true) {
      turns.push(
        compactionBoundaryTurn(
          "context compacted here; the turns above are the conversation Claude summarized",
          claudeText(content),
        ),
      );
      return;
    }

    if (t === "user" && msg.role === "user") {
      if (typeof content === "string") {
        const text = stripInjectionTags(content);
        if (text && !isBootstrapTurn(text, content.length)) {
          turns.push({ role: "user", text });
        }
      }
      return;
    }

    if (
      t === "assistant" &&
      msg.role === "assistant" &&
      Array.isArray(content)
    ) {
      const parts: string[] = [];
      for (const block of content) {
        if (block.type === "text" && typeof block.text === "string") {
          const cleaned = stripInjectionTags(block.text);
          if (cleaned) parts.push(cleaned);
        } else if (block.type === "tool_use") {
          if (block.name !== "Bash") continue;
          const inp = block.input;
          if (!inp || typeof inp !== "object") continue;
          const command = (inp as { command?: unknown }).command;
          if (typeof command !== "string") continue;
          const parsedAll = parseTaskPyCommandsAll(command);
          for (const parsed of parsedAll) {
            const ev: TaskPyEvent = {
              action: parsed.action,
              timestamp: obj.timestamp ?? "",
              turnIndex: turns.length,
              ...(parsed.action === "create"
                ? { slug: parsed.slug }
                : { taskDir: parsed.taskDir }),
            };
            events.push(ev);
          }
        }
      }
      if (parts.length)
        turns.push({ role: "assistant", text: parts.join("\n\n") });
    }
  }, warnings, validEvent);

  return { turns, events };
}
