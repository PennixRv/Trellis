import fs from "node:fs";
import { randomUUID } from "node:crypto";
import { withLock } from "./lock.js";
import { eventsPath, lockPath } from "./paths.js";
import { validateEvent, type TeamworkEvent } from "./events.js";

// The log is authoritative. This read cache never supplies execution proof.
const retained = new Set([
  "create",
  "coordination",
  "session_bound",
  "spawned",
  "killed",
  "done",
  "error",
  "turn_started",
  "turn_finished",
  "interrupted",
]);
const maxPage = 8 * 1024 * 1024;
const readFlags =
  fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK;
const eventIndexPath = (file: string): string => `${file}.lifecycle`;
const cursorPath = (file: string): string => `${eventIndexPath(file)}.cursor`;

type Stamp = Pick<fs.Stats, "dev" | "ino" | "size" | "mtimeMs" | "ctimeMs">;
function stamp(stat: fs.Stats): Stamp {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
  };
}
function sameSource(left: Stamp, right: Stamp): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeMs === right.mtimeMs &&
    left.ctimeMs === right.ctimeMs
  );
}

interface Cursor {
  version: 2;
  source: Stamp;
  index: Stamp;
  offset: number;
  seq: number;
}
interface BackfillPage {
  complete: boolean;
  lastSeq: number;
  progressed: boolean;
}

function writeSnapshot(file: string, content: string): void {
  const temporary = `${file}.${randomUUID()}.tmp`;
  fs.writeFileSync(temporary, content, { flag: "wx", mode: 0o600 });
  try {
    fs.renameSync(temporary, file);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}

function readRange(fd: number, size: number, at: number): Buffer {
  const bytes = Buffer.alloc(size);
  for (let offset = 0; offset < size; ) {
    const read = fs.readSync(fd, bytes, offset, size - offset, at + offset);
    if (!read) throw new Error("Incomplete Teamwork lifecycle read");
    offset += read;
  }
  return bytes;
}

function readFileBounded(file: string, cap: number, expected?: Stamp): Buffer {
  const fd = fs.openSync(file, readFlags);
  try {
    const info = fs.fstatSync(fd);
    if (
      !info.isFile() ||
      info.size > cap ||
      (expected && !sameSource(info, expected))
    )
      throw new Error("Unverified Teamwork lifecycle cache");
    const bytes = readRange(fd, info.size, 0);
    if (!sameSource(info, fs.fstatSync(fd)))
      throw new Error("Teamwork lifecycle cache changed");
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

function readCursor(file: string, source: Stamp): Cursor | undefined {
  try {
    const cursor = JSON.parse(
      readFileBounded(cursorPath(file), 4096).toString(),
    ) as Cursor;
    const index = fs.lstatSync(eventIndexPath(file));
    if (
      cursor.version === 2 &&
      sameSource(cursor.source, source) &&
      Number.isSafeInteger(cursor.offset) &&
      cursor.offset >= 0 &&
      cursor.offset <= source.size &&
      Number.isSafeInteger(cursor.seq) &&
      cursor.seq >= 0 &&
      index.isFile() &&
      sameSource(index, cursor.index)
    )
      return cursor;
  } catch {
    // Missing, damaged or stale projections are not evidence of inactivity.
  }
  return undefined;
}

function scanPage(
  fd: number,
  size: number,
  offset: number,
  seq: number,
  budget: number,
): { records: TeamworkEvent[]; offset: number; seq: number; bytes: number } {
  const content = readRange(
    fd,
    Math.min(size - offset, budget, maxPage),
    offset,
  );
  const records: TeamworkEvent[] = [];
  let start = 0;
  for (
    let end = content.indexOf(10);
    end >= 0;
    end = content.indexOf(10, start)
  ) {
    try {
      const event: unknown = JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(content.subarray(start, end)),
      );
      validateEvent(event);
      if (event.seq !== seq + 1) break;
      seq = event.seq;
      if (retained.has(event.kind)) records.push(event);
    } catch {
      break;
    }
    start = end + 1;
  }
  return { records, offset: offset + start, seq, bytes: content.length };
}

export function readTeamworkLifecycle(
  file: string,
  fd: number,
  source: fs.Stats,
  budget: number,
): {
  events: TeamworkEvent[];
  revision: number;
  complete: boolean;
  bytes: number;
} {
  const cursor = readCursor(file, source);
  const cached = cursor
    ? readFileBounded(eventIndexPath(file), budget, cursor.index)
    : Buffer.alloc(0);
  const records = cached.length
    ? cached
        .toString("utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as TeamworkEvent)
    : [];
  const page = scanPage(
    fd,
    source.size,
    cursor?.offset ?? 0,
    cursor?.seq ?? 0,
    budget - cached.length,
  );
  if (!sameSource(source, fs.lstatSync(file)))
    throw new Error("Teamwork lifecycle source changed during observation");
  return {
    events: records.concat(page.records),
    revision: page.seq,
    complete: page.offset === source.size,
    bytes: cached.length + page.bytes,
  };
}

/** Called only under the canonical session write lock. Rebuilds at most one page. */
export function recordTeamworkLifecycle(
  file: string,
  prior: fs.Stats | undefined,
): BackfillPage {
  const current = fs.openSync(file, readFlags);
  try {
    const source = fs.fstatSync(current);
    if (!source.isFile())
      throw new Error("Unverified Teamwork lifecycle source");
    const cursor = prior && readCursor(file, prior);
    const page = scanPage(
      current,
      source.size,
      cursor?.offset ?? 0,
      cursor?.seq ?? 0,
      maxPage,
    );
    const indexPath = eventIndexPath(file);
    const bytes = page.records
      .map((event) => `${JSON.stringify(event)}\n`)
      .join("");
    if (cursor) {
      if (bytes) {
        const index = fs.openSync(
          indexPath,
          fs.constants.O_APPEND |
            fs.constants.O_WRONLY |
            fs.constants.O_NOFOLLOW |
            fs.constants.O_NONBLOCK,
        );
        try {
          if (!sameSource(cursor.index, fs.fstatSync(index)))
            throw new Error("Teamwork lifecycle changed during rebuild");
          fs.writeFileSync(index, bytes);
        } finally {
          fs.closeSync(index);
        }
      }
    } else {
      writeSnapshot(indexPath, bytes);
    }
    const next: Cursor = {
      version: 2,
      source: stamp(source),
      index: stamp(fs.lstatSync(indexPath)),
      offset: page.offset,
      seq: page.seq,
    };
    writeSnapshot(cursorPath(file), JSON.stringify(next));
    return {
      complete: page.offset === source.size,
      lastSeq: page.seq,
      progressed: page.offset > (cursor?.offset ?? 0),
    };
  } finally {
    fs.closeSync(current);
  }
}

/** Backfill a single existing session, without changing the event log. */
export async function rebuildTeamworkLifecycle(
  name: string,
  project: string,
  owner: string,
): Promise<BackfillPage> {
  const file = eventsPath(name, project);
  return withLock(lockPath(name, project), async () => {
    const fd = fs.openSync(file, readFlags);
    try {
      const source = fs.fstatSync(fd);
      if (!source.isFile()) throw new Error("Unverified Teamwork session log");
      const head = readRange(fd, Math.min(64 * 1024, source.size), 0);
      const end = head.indexOf(10);
      if (end < 0) throw new Error("Missing Teamwork create record");
      const first = JSON.parse(
        head.subarray(0, end).toString(),
      ) as TeamworkEvent;
      if (
        first.kind !== "create" ||
        first.seq !== 1 ||
        first.ownerSessionId !== owner
      )
        throw new Error("Teamwork lifecycle owner does not match the session");
      return recordTeamworkLifecycle(file, source);
    } finally {
      fs.closeSync(fd);
    }
  });
}
