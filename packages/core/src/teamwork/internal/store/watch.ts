import fs from "node:fs";
import { StringDecoder } from "node:string_decoder";

import type { TeamworkEvent } from "./events.js";
import { matchesEventFilter, type TeamworkEventFilter } from "./filter.js";
import { sessionDir, eventsPath } from "./paths.js";

export type WatchFilter = TeamworkEventFilter;

interface ReadProgress {
  byteOffset: number;
  lineStart: number;
  carry: string;
  decoder: StringDecoder;
  more: boolean;
}

async function readNewEvents(
  filePath: string,
  state: ReadProgress,
): Promise<TeamworkEvent[]> {
  if (!state.more && state.lineStart < state.byteOffset) {
    // Re-read an unfinished EOF line: an appender may repair it in place.
    state.byteOffset = state.lineStart;
    state.carry = "";
    state.decoder = new StringDecoder("utf8");
  }
  state.more = false;
  if (!fs.existsSync(filePath)) {
    state.byteOffset = 0;
    state.lineStart = 0;
    state.carry = "";
    state.decoder = new StringDecoder("utf8");
    return [];
  }
  const stat = await fs.promises.stat(filePath);
  if (stat.size < state.byteOffset) {
    state.byteOffset = 0;
    state.lineStart = 0;
    state.carry = "";
    state.decoder = new StringDecoder("utf8");
  }
  if (stat.size <= state.byteOffset) return [];

  const fh = await fs.promises.open(filePath, "r");
  try {
    const length = Math.min(64 * 1024, stat.size - state.byteOffset);
    const buf = Buffer.alloc(length);
    const { bytesRead } = await fh.read(buf, 0, length, state.byteOffset);
    const newline = buf.subarray(0, bytesRead).lastIndexOf(0x0a);
    if (newline >= 0) state.lineStart = state.byteOffset + newline + 1;
    state.byteOffset += bytesRead;
    state.more = bytesRead > 0 && state.byteOffset < stat.size;
    const text = state.carry + state.decoder.write(buf.subarray(0, bytesRead));
    const lines = text.split("\n");
    state.carry = lines.pop() ?? "";
    const events: TeamworkEvent[] = [];
    for (const line of lines) {
      const t = line.trim();
      if (!t) continue;
      try {
        events.push(JSON.parse(t) as TeamworkEvent);
      } catch {
        continue;
      }
    }
    if (!state.more && state.carry.trim()) {
      try {
        events.push(JSON.parse(state.carry) as TeamworkEvent);
        state.carry = "";
        state.lineStart = state.byteOffset;
      } catch {
        // Retain an incomplete EOF record until more bytes arrive.
      }
    }
    return events;
  } finally {
    await fh.close();
  }
}

export async function* watchEvents(
  sessionId: string,
  filter: WatchFilter,
  opts: {
    signal?: AbortSignal;
    fromStart?: boolean;
    sinceSeq?: number;
    project?: string;
  } = {},
): AsyncGenerator<TeamworkEvent, void, unknown> {
  const file = eventsPath(sessionId, opts.project);
  if (!fs.existsSync(sessionDir(sessionId, opts.project))) {
    await fs.promises.mkdir(sessionDir(sessionId, opts.project), {
      recursive: true,
    });
  }

  let initialOffset = 0;
  if (!opts.fromStart && opts.sinceSeq === undefined) {
    try {
      if (fs.existsSync(file)) {
        initialOffset = (await fs.promises.stat(file)).size;
      }
    } catch {
      initialOffset = 0;
    }
  }
  const state: ReadProgress = {
    byteOffset: initialOffset,
    lineStart: initialOffset,
    carry: "",
    decoder: new StringDecoder("utf8"),
    more: false,
  };
  const sinceSeq = opts.sinceSeq;

  let resolveNext: (() => void) | null = null;

  const wake = (): void => {
    if (resolveNext) {
      const r = resolveNext;
      resolveNext = null;
      r();
    }
  };

  let watcher: fs.FSWatcher | null = null;
  try {
    watcher = fs.watch(sessionDir(sessionId, opts.project), () => wake());
    watcher.on("error", () => {
      try {
        watcher?.close();
      } catch {
        // already closed
      }
      watcher = null;
      // Keep the generator alive; the 200ms poll remains the fallback.
      wake();
    });
  } catch {
    // ignore — fall back to polling
  }

  const poll = setInterval(wake, 200);

  const abortHandler = (): void => wake();
  opts.signal?.addEventListener("abort", abortHandler);

  try {
    while (true) {
      if (opts.signal?.aborted) return;

      const fresh = await readNewEvents(file, state);
      for (const ev of fresh) {
        if (sinceSeq !== undefined && ev.seq <= sinceSeq) continue;
        if (matchesEventFilter(ev, filter)) yield ev;
        if (opts.signal?.aborted) return;
      }

      if (state.more) continue;
      if (opts.signal?.aborted) return;
      await new Promise<void>((resolve) => {
        resolveNext = resolve;
      });
    }
  } finally {
    clearInterval(poll);
    try {
      watcher?.close();
    } catch {
      // already closed
    }
    opts.signal?.removeEventListener("abort", abortHandler);
  }
}
