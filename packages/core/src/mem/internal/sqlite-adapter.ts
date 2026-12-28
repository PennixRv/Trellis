/**
 * Shared SQLite adapter kit for mem readers (OpenCode, ZCode, Devin CLI).
 *
 * Schema contract, structured warnings, one-slot prepare/release, and a
 * scan visitor that never retains raw rows. Platform files own path, table
 * mapping, and dialogue cleaning — not another copy of these helpers.
 *
 * Access is always through `sqlite-readonly.ts`. No native module, WASM
 * blob, system `sqlite3`, or `better-sqlite3`.
 */

import * as fs from "node:fs";

import type { MemWarning } from "../types.js";
import {
  openSqliteReadOnly,
  SqliteParseError,
  SqliteSnapshotUnstableError,
  sqliteError,
  type SqliteReadOnly,
  type SqliteRow,
  type SqliteTableInfo,
} from "./sqlite-readonly.js";

/** Schema mismatch (missing table / column). Distinct from a truncated file. */
export class SqliteSchemaError extends SqliteParseError {
  constructor(message: string) {
    super(message);
    this.name = "SqliteSchemaError";
  }
}

export interface SqliteWarningCopy {
  unreadableCode: string;
  snapshotUnstableCode: string;
  /** Omit for ZCode: schema errors degrade to `unreadableCode`. */
  schemaUnsupportedCode?: string;
  writingMessage: (dbPath: string) => string;
  unreadableMessage: (dbPath: string, error: SqliteParseError) => string;
  unsupportedMessage?: (dbPath: string, error: SqliteParseError) => string;
}

/** Keep the diagnostic for each affected source, not just the first code. */
export function pushSqliteWarning(
  warnings: MemWarning[],
  dbPath: string,
  error: SqliteParseError,
  copy: SqliteWarningCopy,
): void {
  const code =
    error instanceof SqliteSnapshotUnstableError
      ? copy.snapshotUnstableCode
      : error instanceof SqliteSchemaError && copy.schemaUnsupportedCode
        ? copy.schemaUnsupportedCode
        : copy.unreadableCode;
  const message =
    code === copy.snapshotUnstableCode
      ? copy.writingMessage(dbPath)
      : code === copy.schemaUnsupportedCode
        ? (copy.unsupportedMessage?.(dbPath, error) ??
          copy.unreadableMessage(dbPath, error))
        : copy.unreadableMessage(dbPath, error);
  if (
    !warnings.some(
      (warning) => warning.code === code && warning.message === message,
    )
  ) {
    warnings.push({ code, message });
  }
}

export function findTable(db: SqliteReadOnly, name: string): SqliteTableInfo {
  const table = db.listTables().find((item) => item.name === name);
  if (!table) {
    throw new SqliteSchemaError(`missing table: ${name}`);
  }
  return table;
}

export function declaresColumn(table: SqliteTableInfo, name: string): boolean {
  return table.columns.includes(name);
}

export function requireColumns(
  table: SqliteTableInfo,
  names: readonly string[],
): void {
  const missing = names.filter((name) => !declaresColumn(table, name));
  if (missing.length > 0) {
    throw new SqliteSchemaError(
      `table ${table.name} is missing column(s): ${missing.join(", ")}`,
    );
  }
}

export function requireOneOfColumns(
  table: SqliteTableInfo,
  candidates: readonly string[],
): string {
  const found = candidates.find((name) => declaresColumn(table, name));
  if (!found) {
    throw new SqliteSchemaError(
      `table ${table.name} has none of the expected column(s): ${candidates.join(" / ")}`,
    );
  }
  return found;
}

/** Re-check the first returned row against the required metadata. */
export function requireRowColumns(
  rows: readonly SqliteRow[] | SqliteRow,
  tableName: string,
  names: readonly string[],
): void {
  const first = Array.isArray(rows) ? rows[0] : rows;
  if (!first) return;
  const missing = names.filter((name) => !(name in first));
  if (missing.length > 0) {
    throw new SqliteSchemaError(
      `table ${tableName} is missing column(s): ${missing.join(", ")}`,
    );
  }
}

/** Visit every row and always return false so `scanTable` retains nothing. */
export function scanAndDiscard(
  db: SqliteReadOnly,
  tableName: string,
  visit: (row: SqliteRow) => void,
): void {
  db.scanTable(tableName, (row) => {
    visit(row);
    return false;
  });
}

// One warnings array belongs to one command. File changes are diagnostic only:
// SQLite, not these observations, defines the snapshot for each transaction.
const sourceVersions = new WeakMap<MemWarning[], Map<string, string>>();

function noteSourceVersion(dbPath: string, warnings: MemWarning[]): void {
  const version = [dbPath, `${dbPath}-wal`]
    .map((file) => {
      const stat = fs.statSync(file, { bigint: true, throwIfNoEntry: false });
      return stat
        ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`
        : "absent";
    })
    .join("/");
  const seen = sourceVersions.get(warnings) ?? new Map<string, string>();
  const previous = seen.get(dbPath);
  if (previous !== undefined && previous !== version) {
    warnings.push({
      code: "sqlite-source-changed",
      message: `Database changed between reads; results may reflect different commits (${dbPath})`,
    });
  }
  seen.set(dbPath, version);
  sourceVersions.set(warnings, seen);
}

export function withSqliteDb<T>(
  dbPath: string,
  warnings: MemWarning[],
  copy: SqliteWarningCopy,
  fallback: T,
  run: (db: SqliteReadOnly) => T,
  expected = false,
): T {
  try {
    if (!expected && !fs.lstatSync(dbPath, { throwIfNoEntry: false }))
      return fallback;
    const source = fs.statSync(dbPath);
    if (!source.isFile() || source.size === 0) {
      throw new SqliteParseError(
        "database is missing, not a regular file, or empty",
      );
    }
    noteSourceVersion(dbPath, warnings);
    const db = openSqliteReadOnly(dbPath);
    try {
      return run(db);
    } finally {
      db.close();
    }
  } catch (error) {
    pushSqliteWarning(warnings, dbPath, sqliteError(error), copy);
    return fallback;
  }
}

/** One-slot search-scoped store. Extract reuses it when the path matches. */
export function createSqlitePreparedStore<T>(): {
  prepare: (dbPath: string, load: () => T) => void;
  release: () => void;
  get: (dbPath: string) => T | undefined;
} {
  let slot: { dbPath: string; store: T } | null = null;
  return {
    prepare(dbPath, load) {
      slot = { dbPath, store: load() };
    },
    release() {
      slot = null;
    },
    get(dbPath) {
      return slot?.dbPath === dbPath ? slot.store : undefined;
    },
  };
}
