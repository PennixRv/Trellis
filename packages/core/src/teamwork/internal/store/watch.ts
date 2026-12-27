import fs from "node:fs";

import {
  readLastSeq,
  readTeamworkEvents,
  type TeamworkEvent,
} from "./events.js";
import { matchesEventFilter, type TeamworkEventFilter } from "./filter.js";
import { withLock } from "./lock.js";
import { lockPath, sessionDir } from "./paths.js";

export type WatchFilter = TeamworkEventFilter;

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
  if (!fs.existsSync(sessionDir(sessionId, opts.project))) {
    await fs.promises.mkdir(sessionDir(sessionId, opts.project), {
      recursive: true,
    });
  }

  let cursor =
    opts.sinceSeq ??
    (opts.fromStart
      ? 0
      : await withLock(lockPath(sessionId, opts.project), () =>
          readLastSeq(sessionId, opts.project),
        ));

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

      const fresh = await withLock(lockPath(sessionId, opts.project), () =>
        readTeamworkEvents(sessionId, opts.project, {
          afterSeq: cursor,
          limit: Number.MAX_SAFE_INTEGER,
        }),
      );
      for (const ev of fresh) {
        cursor = ev.seq;
        if (matchesEventFilter(ev, filter)) yield ev;
        if (opts.signal?.aborted) return;
      }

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
