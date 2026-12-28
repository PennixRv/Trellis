import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  findTable,
  requireColumns,
  withSqliteDb,
} from "../../src/mem/internal/sqlite-adapter.js";
import {
  openSqliteReadOnly,
  SqliteParseError,
} from "../../src/mem/internal/sqlite-readonly.js";
import type { MemWarning } from "../../src/mem/types.js";

describe("read-only SQLite transactions", () => {
  let dir: string;
  let path: string;
  let writer: DatabaseSync;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trellis-mem-sqlite-"));
    path = join(dir, "sessions.db");
    writer = new DatabaseSync(path);
    writer.exec(
      "CREATE TABLE session(id TEXT PRIMARY KEY, title TEXT, n INTEGER)",
    );
  });
  afterEach(() => {
    if (writer.isOpen) writer.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("reads the schema and both tables from the same committed WAL snapshot", () => {
    writer.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE part(id INTEGER PRIMARY KEY, value TEXT);
      INSERT INTO session VALUES ('first','committed',1);
      INSERT INTO part(value) VALUES ('original');
      BEGIN; INSERT INTO session VALUES ('later','pending',2);`);
    const reader = openSqliteReadOnly(path);
    try {
      expect(reader.scanTable("session")).toEqual([
        { id: "first", title: "committed", n: 1 },
      ]);
      writer.exec("UPDATE part SET value='new'; COMMIT");
      expect(reader.scanTable("part")).toEqual([{ id: 1, value: "original" }]);
      expect(reader.scanTable("session")).toHaveLength(1);
    } finally {
      reader.close();
    }
    const next = openSqliteReadOnly(path);
    try {
      expect(next.scanTable("session")).toHaveLength(2);
      expect(next.scanTable("part")[0]?.value).toBe("new");
    } finally {
      next.close();
    }
  });

  it("uses real column metadata and quotes identifiers and bound values", () => {
    writer.exec(`CREATE TABLE "odd""name" ("id" INTEGER, -- fake, ghost TEXT
      "value" TEXT, PRIMARY KEY(id)) WITHOUT ROWID;
      INSERT INTO "odd""name" VALUES (2, 'b'), (1, 'a');`);
    const reader = openSqliteReadOnly(path);
    try {
      const table = findTable(reader, 'odd"name');
      requireColumns(table, ["id", "value"]);
      expect(() => requireColumns(table, ["ghost"])).toThrow(/missing column/);
      expect(reader.scanTable(table.name)).toEqual([
        { id: 1, value: "a" },
        { id: 2, value: "b" },
      ]);
      expect(reader.scanTable("session")).toEqual([]);
      expect(reader.scanTable("missing")).toEqual([]);
      expect(reader.scanTable("session; DROP TABLE session")).toEqual([]);
    } finally {
      reader.close();
    }
  });

  it("visits a large table in rowid order without retaining rejected rows", () => {
    writer.exec(`WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i<20000)
      INSERT INTO session SELECT printf('%d', i), '中文', i FROM seq;
      CREATE INDEX by_number ON session(n DESC);`);
    const reader = openSqliteReadOnly(path);
    try {
      let count = 0;
      const retained = reader.scanTable("session", (row) => {
        if (row.n !== ++count) throw new Error("incorrect scan order");
        return count === 20000;
      });
      expect(count).toBe(20000);
      expect(retained).toEqual([{ id: "20000", title: "中文", n: 20000 }]);
    } finally {
      reader.close();
    }
  });

  it("normalizes safe integers and refuses unsafe values without rounding", () => {
    writer.exec(
      "INSERT INTO session VALUES ('a',NULL,9007199254740991), ('b',NULL,9007199254740992)",
    );
    const reader = openSqliteReadOnly(path);
    try {
      const seen: unknown[] = [];
      expect(() =>
        reader.scanTable("session", (row) => {
          seen.push(row.n);
          return false;
        }),
      ).toThrow(/session\.n/);
      expect(seen).toEqual([Number.MAX_SAFE_INTEGER]);
    } finally {
      reader.close();
    }
  });

  it("distinguishes absent, locked, corrupt and callback failures, releasing the transaction", () => {
    const warnings: MemWarning[] = [];
    const copy = {
      unreadableCode: "unreadable",
      snapshotUnstableCode: "locked",
      writingMessage: (file: string) => file,
      unreadableMessage: (file: string, error: SqliteParseError) =>
        `${file}: ${error.message}`,
    };
    const read = (file: string) =>
      withSqliteDb(file, warnings, copy, false, () => {
        throw new Error("callback failure");
      });
    expect(read(join(dir, "absent"))).toBe(false);
    expect(warnings).toEqual([]);
    expect(read(path)).toBe(false);
    expect(warnings[0]?.message).toContain("callback failure");
    writer.exec("BEGIN EXCLUSIVE");
    expect(read(path)).toBe(false);
    writer.exec("ROLLBACK");
    const other = join(dir, "bad");
    writeFileSync(other, "not a database");
    expect(read(other)).toBe(false);
    expect(warnings.map((w) => w.code)).toEqual([
      "unreadable",
      "locked",
      "unreadable",
    ]);
    expect(warnings.at(-1)?.message).toContain(other);
  });

  it("warns when a WAL commit separates two reads of the same command", () => {
    writer.exec(
      "PRAGMA journal_mode=WAL; INSERT INTO session VALUES ('first',NULL,1)",
    );
    const warnings: MemWarning[] = [];
    const read = () =>
      withSqliteDb(
        path,
        warnings,
        {
          unreadableCode: "unreadable",
          snapshotUnstableCode: "locked",
          writingMessage: (file) => file,
          unreadableMessage: (file) => file,
        },
        [],
        (db) => db.scanTable("session"),
      );
    expect(read()).toHaveLength(1);
    writer.exec("INSERT INTO session VALUES ('second',NULL,2)");
    expect(read()).toHaveLength(2);
    expect(warnings).toEqual([
      { code: "sqlite-source-changed", message: expect.stringContaining(path) },
    ]);
  });

  it("reports damaged pages and truncated overflow data without modifying a source", () => {
    writer.exec("INSERT INTO session VALUES ('a', hex(zeroblob(64000)), 1)");
    writer.close();
    const bytes = readFileSync(path);
    truncateSync(path, bytes.length - 4096);
    const before = readFileSync(path);
    expect(() => {
      const reader = openSqliteReadOnly(path);
      try {
        reader.scanTable("session");
      } finally {
        reader.close();
      }
    }).toThrow(SqliteParseError);
    expect(readFileSync(path)).toEqual(before);
  });
});
