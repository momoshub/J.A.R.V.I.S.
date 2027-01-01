/**
 * Migration v33: a name on every loop.
 *
 * `loop #3` told nobody what it was. The column defaults to `''`, so every
 * existing row survives untouched and the repo derives its name from the
 * prompt on read; nothing is rewritten here, so a rerun is a no-op.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateLoopNames = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(loops)").all().map((c) => c.name);
  if (!cols.includes("name")) db.exec("ALTER TABLE loops ADD COLUMN name TEXT NOT NULL DEFAULT ''");
};

export const migration: Migration = { version: 33, name: "loop-names", up: migrateLoopNames };
