import type { DatabaseSync } from "node:sqlite";

export type SqliteRow = Record<string, unknown>;
export interface SqliteTableInfo {
  name: string;
  columns: string[];
  order: string[];
}

export interface SqliteReadOnly {
  readonly dbPath: string;
  listTables(): SqliteTableInfo[];
  scanTable(
    tableName: string,
    predicate?: (row: SqliteRow) => boolean,
  ): SqliteRow[];
  close(): void;
}

export class SqliteParseError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "SqliteParseError";
  }
}

export class SqliteSnapshotUnstableError extends SqliteParseError {}

export function sqliteError(error: unknown): SqliteParseError {
  if (error instanceof SqliteParseError) return error;
  const message = error instanceof Error ? error.message : String(error);
  const code = (error as { errcode?: number } | null)?.errcode;
  // Extended SQLite codes retain the primary result in the low byte.
  if (code !== undefined && [5, 6].includes(code & 0xff)) {
    return new SqliteSnapshotUnstableError(message, error);
  }
  return new SqliteParseError(message, error);
}

function quote(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

function tableInfo(
  db: DatabaseSync,
  name: string,
  withoutRowid: boolean,
): SqliteTableInfo {
  const fields = db.prepare(
    "SELECT name, pk FROM pragma_table_xinfo(?, 'main') ORDER BY cid",
  );
  const columns: string[] = [];
  const primary: string[] = [];
  for (const { name: field, pk } of fields.iterate(name)) {
    if (typeof field !== "string" || typeof pk !== "number") {
      throw new SqliteParseError(`invalid column metadata: ${name}`);
    }
    columns.push(field);
    if (pk > 0) primary[pk - 1] = field;
  }
  const rowid = ["rowid", "_rowid_", "oid"].find(
    (alias) => !columns.some((column) => column.toLowerCase() === alias),
  );
  const order = !withoutRowid && rowid ? [rowid] : primary;
  if (!order.length)
    throw new SqliteParseError(`no stable scan order: ${name}`);
  return { name, columns, order };
}

/** One connection and one read transaction for schema and all related tables. */
export function openSqliteReadOnly(dbPath: string): SqliteReadOnly {
  let db: DatabaseSync;
  try {
    const sqlite = process.getBuiltinModule("node:sqlite");
    db = new sqlite.DatabaseSync(dbPath, {
      readOnly: true,
      allowExtension: false,
    });
  } catch (error) {
    throw sqliteError(error);
  }
  const close = (): void => {
    try {
      if (db.isTransaction) db.exec("ROLLBACK");
    } finally {
      db.close();
    }
  };
  const tables = new Map<string, boolean>();
  try {
    db.exec("PRAGMA trusted_schema=OFF; BEGIN");
    for (const { name, wr } of db
      .prepare(
        "SELECT name, wr FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT GLOB 'sqlite_*'",
      )
      .iterate()) {
      if (typeof name === "string") tables.set(name, wr === 1);
    }
  } catch (error) {
    close();
    throw sqliteError(error);
  }
  return {
    dbPath,
    close,
    listTables() {
      return Array.from(tables, ([name, wr]) => tableInfo(db, name, wr));
    },
    scanTable(tableName, predicate) {
      const wr = tables.get(tableName);
      if (wr === undefined) return [];
      const rows: SqliteRow[] = [];
      try {
        const table = tableInfo(db, tableName, wr);
        const statement = db.prepare(
          `SELECT * FROM main.${quote(table.name)} ORDER BY ${table.order.map(quote).join(", ")}`,
        );
        statement.setReadBigInts(true);
        for (const row of statement.iterate()) {
          for (const [key, value] of Object.entries(row)) {
            if (typeof value !== "bigint") continue;
            const number = Number(value);
            if (!Number.isSafeInteger(number)) {
              throw new SqliteParseError(
                `unsafe integer in ${tableName}.${key}`,
              );
            }
            row[key] = number;
          }
          if (!predicate || predicate(row)) rows.push(row);
        }
        return rows;
      } catch (error) {
        throw sqliteError(error);
      }
    },
  };
}
