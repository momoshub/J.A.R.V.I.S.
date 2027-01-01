/**
 * Migration v63: a coordinator blocker of kind `write-target` (bug #100) stores the watch that asked, the one place it asked to
 * post into and the exact text the owner's Approve posts there. Additive columns with defaults, so a rerun is a no-op.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateWriteTargetBlockers = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(coordinator_blockers)").all().map((c) => c.name);
  if (!cols.includes("watch_id")) db.exec("ALTER TABLE coordinator_blockers ADD COLUMN watch_id INTEGER NOT NULL DEFAULT 0");
  for (const col of ["target_channel", "target_thread", "post_text"]) {
    if (!cols.includes(col)) db.exec(`ALTER TABLE coordinator_blockers ADD COLUMN ${col} TEXT NOT NULL DEFAULT ''`);
  }
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 63) db.exec("PRAGMA user_version = 63;");
};

export const migration: Migration = { version: 63, name: "write-target-blockers", up: migrateWriteTargetBlockers };
