/**
 * A database's whole state as plain data, for the migration tests: every sqlite_master object (sorted by type, then
 * name), `PRAGMA user_version`, and every row of every table (sorted by its JSON text, so the order never depends on
 * the plan SQLite picked). Two databases with equal dumps hold the same schema and the same rows.
 */
import type { Database } from "bun:sqlite";

export type SchemaObject = { type: string; name: string; tbl_name: string; sql: string | null };
export type DbDump = { user_version: number; objects: SchemaObject[]; rows: Record<string, string[]> };

export const dumpDatabase = (db: Database): DbDump => {
  const objects = db
    .query<SchemaObject, []>("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY type, name")
    .all();
  const user_version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
  const rows: Record<string, string[]> = {};
  for (const { name } of objects.filter((o) => o.type === "table")) {
    rows[name] = db
      .query<Record<string, unknown>, []>(`SELECT * FROM "${name}"`)
      .all()
      .map((r) => JSON.stringify(r))
      .sort();
  }
  return { user_version, objects, rows };
};
