/**
 * Dialogue-window context extraction: resolve a session, optionally merge
 * sub-agent children, then select a token-budgeted window of turns around the
 * top hits.
 */

import {
  buildChildIndex,
  descendants,
  mergedDialogue,
  findSessionById,
  listAll,
  MemSessionNotFoundError,
  resolveFilter,
  WIDE_LIMIT,
} from "./sessions.js";
import { matchesTurn, searchTokens, type LocatedTurn } from "./search.js";
import type {
  DialogueRole,
  MemContextResult,
  MemContextTurn,
  MemWarning,
  ReadMemContextOptions,
} from "./types.js";

interface SelectedContext {
  turns: MemContextTurn[];
  totalHitTurns: number;
  budgetUsed: number;
  truncated: boolean;
}

/**
 * Pure selection: rank turns against `grep` (user-role first, then hit
 * density), take the top `nTurns`, expand each by `around` turns of context,
 * then spend the budget on hits before their neighbors. With no `grep`,
 * return the beginning of the dialogue.
 */
export function selectContextTurns(
  turns: readonly LocatedTurn[],
  grep: string | undefined,
  nTurns: number,
  around: number,
  maxChars: number,
): SelectedContext {
  let hitIndices: number[] = [];
  let totalHitTurns = 0;
  const tokens = searchTokens(grep ?? "");

  if (grep) {
    const matchCount = (text: string): number => {
      const hay = text.toLowerCase();
      let n = 0;
      for (const tok of tokens) {
        let from = 0;
        while (true) {
          const idx = hay.indexOf(tok, from);
          if (idx === -1) break;
          n++;
          from = idx + tok.length;
        }
      }
      return n;
    };
    const ranked: { idx: number; role: DialogueRole; hits: number }[] = [];
    for (let i = 0; i < turns.length; i++) {
      const turn = turns[i];
      if (!turn || !matchesTurn(turn, tokens)) continue;
      const h = matchCount(turn.text);
      if (h > 0) ranked.push({ idx: i, role: turn.role, hits: h });
    }
    totalHitTurns = ranked.length;
    ranked.sort((a, b) => {
      if (a.role !== b.role) return a.role === "user" ? -1 : 1;
      if (b.hits !== a.hits) return b.hits - a.hits;
      return a.idx - b.idx;
    });
    hitIndices = ranked.slice(0, nTurns).map((r) => r.idx);
  } else {
    for (let i = 0; i < Math.min(nTurns, turns.length); i++) hitIndices.push(i);
  }

  // Expand each hit by `around` turns on either side; dedupe via Set.
  const display = new Set(hitIndices);
  for (const idx of hitIndices) {
    const origin = turns[idx]?.origin;
    for (
      let j = Math.max(0, idx - around);
      j <= Math.min(turns.length - 1, idx + around);
      j++
    ) {
      const neighbor = turns[j]?.origin;
      if (
        origin &&
        (neighbor?.platform !== origin.platform ||
          neighbor.filePath !== origin.filePath ||
          neighbor.sessionId !== origin.sessionId)
      )
        continue;
      display.add(j);
    }
  }
  const hitSet = new Set(hitIndices);

  const out: MemContextTurn[] = [];
  let used = 0;
  let truncated = false;
  for (const i of display) {
    const t = turns[i];
    if (!t) continue;
    const remaining = maxChars - used;
    if (remaining <= 0) {
      truncated = true;
      break;
    }
    const hit = Boolean(grep && hitSet.has(i));
    let text = t.text;
    const cap = Math.min(remaining, Math.max(1, Math.floor(maxChars / 2)));
    if (text.length > cap) {
      truncated = true;
      let anchor = 0;
      let length = 0;
      if (hit) {
        const hay = text.toLowerCase();
        const words = [...new Set(tokens)];
        const positions = words.map((word) => hay.indexOf(word));
        length = Infinity;
        // Advance the earliest occurrence until no window contains every word.
        while (positions.every((pos) => pos >= 0)) {
          const first = Math.min(...positions);
          const end = Math.max(...positions.map((pos, i) => pos + words[i].length));
          if (end - first < length) {
            anchor = first;
            length = end - first;
          }
          const index = positions.indexOf(first);
          positions[index] = hay.indexOf(words[index], first + 1);
        }
        if (length > remaining) continue;
      }
      const width = Math.max(cap, length);
      const start = Math.max(
        0,
        Math.min(
          text.length - width,
          anchor - Math.floor((width - length) / 2),
        ),
      );
      text = text.slice(start, start + width);
    }
    out.push({
      idx: i,
      role: t.role,
      ...(t.kind && { kind: t.kind }),
      text,
      isHit: hit && matchesTurn({ ...t, text }, tokens),
      ...(t.origin && { origin: t.origin }),
    });
    used += text.length;
  }
  out.sort((a, b) => a.idx - b.idx);
  return { turns: out, totalHitTurns, budgetUsed: used, truncated };
}

/** Drill into a single session: top-N hit turns plus surrounding context,
 * char-budgeted. With no `grep`, returns the session opening. */
export function readMemContext(
  options: ReadMemContextOptions,
): MemContextResult {
  const f = resolveFilter(options.filter);
  const warnings: MemWarning[] = [];
  const all = listAll({ ...f, limit: WIDE_LIMIT }, warnings);
  const s = findSessionById(options.sessionId, f, warnings, all);
  if (!s) throw new MemSessionNotFoundError(options.sessionId, warnings);

  const grep = typeof options.grep === "string" ? options.grep : undefined;
  const nTurns = options.turns ?? 3;
  const around = options.around ?? 1;
  const maxChars = options.maxChars ?? 6000;

  const kids = options.includeChildren
    ? descendants(s, buildChildIndex(all, warnings).children)
    : [];
  const turns = mergedDialogue(s, kids, warnings);
  const selected = selectContextTurns(turns, grep, nTurns, around, maxChars);
  if (selected.truncated) {
    const hits = selected.turns.filter((t) => t.isHit).length;
    const shown = grep
      ? `${hits} of ${selected.totalHitTurns} matching turns shown`
      : `${selected.turns.length} turns shown`;
    warnings.push({
      code: "mem-context-truncated",
      message: `Context limited to ${maxChars} characters; ${shown}.`,
    });
  }

  return {
    session: s,
    query: grep,
    totalTurns: turns.length,
    totalHitTurns: selected.totalHitTurns,
    mergedChildren: kids.length,
    budgetUsed: selected.budgetUsed,
    maxChars,
    turns: selected.turns,
    warnings,
  };
}
