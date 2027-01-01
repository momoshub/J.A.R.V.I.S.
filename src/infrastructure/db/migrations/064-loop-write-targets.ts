/**
 * Migration v64: a script loop remembers the channels its runs may post in (bug #113). `write_targets` holds the whole channels
 * named with `--to` when the loop was created, as JSON (`domain/writeTargets.ts`); they are shown on the owner's approval DM and
 * never changed after the insert. Defaults to empty, so every existing loop keeps its read-only Slack ticket; a rerun is a no-op.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateLoopWriteTargets = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(loops)").all().map((c) => c.name);
  if (!cols.includes("write_targets")) db.exec("ALTER TABLE loops ADD COLUMN write_targets TEXT NOT NULL DEFAULT ''");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 64) db.exec("PRAGMA user_version = 64;");
};

export const migration: Migration = { version: 64, name: "loop-write-targets", up: migrateLoopWriteTargets };
