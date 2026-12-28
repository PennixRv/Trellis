/**
 * Session orchestration: source fan-out, platform dispatch, sub-agent child
 * merging, session lookup, phase slicing, and the public `listMemSessions`,
 * `searchMemSessions`, and `extractMemDialogue` entry points.
 */

import { MEM_PLATFORMS } from "./platforms.js";
import { buildBrainstormWindows } from "./phase.js";
import {
  matchesTurn,
  relevanceScore,
  searchInDialogue,
  searchTokens,
  type LocatedTurn,
} from "./search.js";
import {
  MEM_SOURCE_KINDS,
  type DialogueTurn,
  type ExtractMemDialogueOptions,
  type ListMemSessionsOptions,
  type MemDialogueGroup,
  type MemExtractResult,
  type MemFilter,
  type MemPhase,
  type MemSearchMatch,
  type MemSearchResult,
  type MemSessionInfo,
  type MemSourceKind,
  type MemWarning,
  type SearchHit,
  type SearchMemSessionsOptions,
  type TaskPyEvent,
} from "./types.js";

/** Internal wide limit — `limit` only caps display; search recall and session
 * lookup must scan everything. */
export const WIDE_LIMIT = 1_000_000;

/** Thrown by `readMemContext` / `extractMemDialogue` when the requested
 * session id cannot be resolved. */
export class MemSessionNotFoundError extends Error {
  readonly sessionId: string;
  readonly warnings: MemWarning[];
  constructor(sessionId: string, warnings: MemWarning[] = []) {
    super(`mem session not found: ${sessionId}`);
    this.name = "MemSessionNotFoundError";
    this.sessionId = sessionId;
    this.warnings = warnings;
  }
}

/** An id or prefix must identify exactly one session within the requested scope. */
export class MemSessionAmbiguousError extends Error {
  readonly warnings: MemWarning[];
  constructor(
    id: string,
    matches: MemSessionInfo[],
    warnings: MemWarning[] = [],
  ) {
    super(
      `mem session id is ambiguous: ${id} (${matches
        .map((s) => `${s.platform}:${s.id} at ${s.filePath}`)
        .join(", ")}). Use a full id, --cwd or --platform.`,
    );
    this.name = "MemSessionAmbiguousError";
    this.warnings = warnings;
  }
}

/** Fill platform / limit defaults so internal helpers see a complete filter. */
export function resolveFilter(filter?: MemFilter): MemFilter {
  return {
    platform: filter?.platform ?? "all",
    since: filter?.since,
    until: filter?.until,
    cwd: filter?.cwd,
    limit: filter?.limit ?? 50,
  };
}

function inPlatformScope(f: MemFilter, kind: MemSourceKind): boolean {
  return f.platform === "all" || f.platform === kind;
}

/** Fan out to every in-scope platform, merge by recency, cap at `f.limit`. */
export function listAll(
  f: MemFilter,
  warnings: MemWarning[] = [],
): MemSessionInfo[] {
  const all: MemSessionInfo[] = [];
  for (const kind of MEM_SOURCE_KINDS) {
    if (!inPlatformScope(f, kind)) continue;
    all.push(...MEM_PLATFORMS[kind].list(f, warnings));
  }
  all.sort((a, b) =>
    (b.updated ?? b.created ?? "").localeCompare(a.updated ?? a.created ?? ""),
  );
  return all.slice(0, f.limit);
}

function extractDialogue(
  s: MemSessionInfo,
  warnings: MemWarning[] = [],
): DialogueTurn[] {
  return MEM_PLATFORMS[s.platform].extract(s, warnings);
}

function searchSession(
  s: MemSessionInfo,
  kw: string,
  warnings: MemWarning[] = [],
): SearchHit {
  return MEM_PLATFORMS[s.platform].search(s, kw, warnings);
}

function collectTurnsAndEvents(
  s: MemSessionInfo,
  warnings: MemWarning[] = [],
): { turns: DialogueTurn[]; events: TaskPyEvent[] } {
  return MEM_PLATFORMS[s.platform].collect(s, warnings);
}

/** Parent IDs are local to a platform and store. Only verified edges absorb children. */
export function buildChildIndex(
  sessions: readonly MemSessionInfo[],
  warnings: MemWarning[],
): {
  parents: Map<MemSessionInfo, MemSessionInfo>;
  children: Map<MemSessionInfo, MemSessionInfo[]>;
} {
  const byId = new Map<string, MemSessionInfo | null>();
  const key = (s: MemSessionInfo, id: string): string =>
    JSON.stringify([s.platform, s.filePath, id]);
  for (const s of sessions) {
    const id = key(s, s.id);
    byId.set(id, byId.has(id) ? null : s);
  }
  const parents = new Map<MemSessionInfo, MemSessionInfo>();
  for (const s of sessions) {
    if (!s.parent_id) continue;
    const parent = byId.get(key(s, s.parent_id));
    if (parent === null || byId.get(key(s, s.id)) === null) {
      warnings.push({
        code: "mem-parent-ambiguous",
        message: `Ambiguous parent link for ${s.id} (${s.filePath})`,
      });
    } else if (parent) parents.set(s, parent);
  }
  const checked = new Set<MemSessionInfo>();
  for (const s of parents.keys()) {
    const chain = new Set<MemSessionInfo>();
    let cursor: MemSessionInfo | undefined = s;
    while (cursor && !checked.has(cursor)) {
      if (chain.has(cursor)) {
        warnings.push({
          code: "mem-parent-cycle",
          message: `Cyclic parent link at ${cursor.id} (${cursor.filePath})`,
        });
        let member = cursor;
        do {
          const next = parents.get(member);
          parents.delete(member);
          if (!next) break;
          member = next;
        } while (member !== cursor);
        break;
      }
      chain.add(cursor);
      cursor = parents.get(cursor);
    }
    for (const member of chain) checked.add(member);
  }
  const children = new Map<MemSessionInfo, MemSessionInfo[]>();
  for (const [child, parent] of parents) {
    const list = children.get(parent) ?? [];
    list.push(child);
    children.set(parent, list);
  }
  return { parents, children };
}

export function descendants(
  s: MemSessionInfo,
  children: Map<MemSessionInfo, MemSessionInfo[]>,
): MemSessionInfo[] {
  const stack = [...(children.get(s) ?? [])];
  const result: MemSessionInfo[] = [];
  while (stack.length) {
    const child = stack.pop();
    if (!child) break;
    result.push(child);
    for (const next of children.get(child) ?? []) stack.push(next);
  }
  return result;
}

export function mergedDialogue(
  s: MemSessionInfo,
  children: MemSessionInfo[],
  warnings: MemWarning[],
): LocatedTurn[] {
  if (!children.length) return extractDialogue(s, warnings);
  return [s, ...children].flatMap((session) =>
    extractDialogue(session, warnings).map((turn, idx) => ({
      ...turn,
      origin: {
        platform: session.platform,
        sessionId: session.id,
        filePath: session.filePath,
        idx,
      },
    })),
  );
}

/** Resolve an exact id or unique prefix without broadening the caller's scope. */
export function findSessionById(
  id: string,
  f: MemFilter,
  warnings: MemWarning[] = [],
  all = listAll({ ...f, limit: WIDE_LIMIT }, warnings),
): MemSessionInfo | undefined {
  const exact = all.filter((s) => s.id === id);
  const matches =
    exact.length > 0 ? exact : all.filter((s) => s.id.startsWith(id));
  if (matches.length > 1)
    throw new MemSessionAmbiguousError(id, matches, warnings);
  return matches[0];
}

interface PhaseSlice {
  groups: MemDialogueGroup[];
  windows: MemExtractResult["windows"];
  totalTurns: number;
  warnings: MemWarning[];
}

/** Slice cleaned dialogue by phase. Platforms with `phaseSupported: false`
 * (OpenCode) degrade to "all turns + warning". */
function sliceMemPhase(
  s: MemSessionInfo,
  phase: MemPhase,
  warnings: MemWarning[] = [],
): PhaseSlice {
  const platform = MEM_PLATFORMS[s.platform];
  if (phase === "all" || !platform.phaseSupported) {
    if (phase !== "all" && !platform.phaseSupported) {
      warnings.push({
        code: `${s.platform}-phase-unsupported`,
        message:
          `--phase ${phase} on platform=${s.platform} is not yet supported; ` +
          `returning full dialogue.`,
      });
    }
    const turns = extractDialogue(s, warnings);
    return {
      groups: [{ label: null, turns }],
      windows: [],
      totalTurns: turns.length,
      warnings,
    };
  }

  const { turns, events } = collectTurnsAndEvents(s, warnings);
  const windows = buildBrainstormWindows(events, turns.length);

  if (phase === "brainstorm") {
    if (windows.length === 0) {
      warnings.push({
        code: "no-brainstorm-boundary",
        message: `no task.py create/start boundary found in session — returning full dialogue.`,
      });
      return {
        groups: [{ label: null, turns }],
        windows: [],
        totalTurns: turns.length,
        warnings,
      };
    }
    const groups = windows.map((w) => ({
      label: w.label,
      turns: turns.slice(w.startTurn, w.endTurn),
    }));
    return { groups, windows, totalTurns: turns.length, warnings };
  }

  // phase === "implement": all turns NOT inside any brainstorm window.
  if (windows.length === 0) {
    warnings.push({
      code: "no-brainstorm-boundary",
      message: `no task.py create/start boundary found in session — implement phase is empty.`,
    });
    return {
      groups: [{ label: null, turns: [] }],
      windows: [],
      totalTurns: turns.length,
      warnings,
    };
  }
  const covered = new Set<number>();
  for (const w of windows) {
    for (let i = w.startTurn; i < w.endTurn; i++) covered.add(i);
  }
  const implementTurns: DialogueTurn[] = [];
  for (let i = 0; i < turns.length; i++) {
    if (!covered.has(i)) {
      const t = turns[i];
      if (t) implementTurns.push(t);
    }
  }
  return {
    groups: [{ label: null, turns: implementTurns }],
    windows,
    totalTurns: turns.length,
    warnings,
  };
}

// ---------- public API ----------

/** List session metadata across every mem platform, sorted by recency and
 * capped at the filter's `limit` (default 50). */
export function listMemSessions(
  options?: ListMemSessionsOptions,
): MemSessionInfo[] {
  const warnings: MemWarning[] = [];
  const sessions = listAll(resolveFilter(options?.filter), warnings);
  for (const warning of warnings) options?.onWarning?.(warning);
  return sessions;
}

/** Multi-token AND grep over cleaned dialogue across all matching sessions,
 * ranked by weighted-density relevance. `matches` is capped at the filter's
 * `limit`; `totalMatches` is the full match count. */
export function searchMemSessions(
  options: SearchMemSessionsOptions,
): MemSearchResult {
  const f = resolveFilter(options.filter);
  const kw = options.keyword;
  const includeChildren = options.includeChildren === true;
  const warnings: MemWarning[] = [];

  const candidates = listAll({ ...f, limit: WIDE_LIMIT }, warnings);
  const links = includeChildren
    ? buildChildIndex(candidates, warnings)
    : undefined;

  const matches: MemSearchMatch[] = [];
  const prepared = new Map<MemSourceKind, string>();
  const releases = new Set<() => void>();
  try {
    for (const s of candidates) {
      if (links?.parents.has(s)) continue;
      const platform = MEM_PLATFORMS[s.platform];
      if (
        platform.prepare &&
        platform.release &&
        prepared.get(s.platform) !== s.filePath
      ) {
        releases.add(platform.release);
        platform.prepare(s.filePath, warnings);
        prepared.set(s.platform, s.filePath);
      }
      const kids = links ? descendants(s, links.children) : [];
      const hit = kids.length
        ? searchInDialogue(mergedDialogue(s, kids, warnings), kw)
        : searchSession(s, kw, warnings);
      if (hit.count === 0) continue;
      matches.push({
        session: s,
        hit,
        score: relevanceScore(hit),
        descendantsMerged: kids.length,
      });
    }
  } finally {
    for (const release of releases) release();
  }
  matches.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (b.hit.count !== a.hit.count) return b.hit.count - a.hit.count;
    return (b.session.updated ?? b.session.created ?? "").localeCompare(
      a.session.updated ?? a.session.created ?? "",
    );
  });

  return {
    matches: matches.slice(0, f.limit),
    totalMatches: matches.length,
    warnings,
  };
}

/** Dump cleaned dialogue for one session, optionally sliced by brainstorm
 * phase and filtered by a multi-token AND `grep`. */
export function extractMemDialogue(
  options: ExtractMemDialogueOptions,
): MemExtractResult {
  const f = resolveFilter(options.filter);
  const phase: MemPhase = options.phase ?? "all";
  const warnings: MemWarning[] = [];
  const s = findSessionById(options.sessionId, f, warnings);
  if (!s) throw new MemSessionNotFoundError(options.sessionId, warnings);

  const slice = sliceMemPhase(s, phase, warnings);
  const tokens = searchTokens(options.grep ?? "");
  const filterTurns = (turns: DialogueTurn[]): DialogueTurn[] =>
    tokens.length ? turns.filter((t) => matchesTurn(t, tokens)) : turns;

  const groups = slice.groups.map((g) => ({
    label: g.label,
    turns: filterTurns(g.turns),
  }));
  const flat = groups.flatMap((g) => g.turns);

  return {
    session: s,
    phase,
    windows: slice.windows,
    totalTurns: slice.totalTurns,
    groups,
    turns: flat,
    warnings: slice.warnings,
  };
}
