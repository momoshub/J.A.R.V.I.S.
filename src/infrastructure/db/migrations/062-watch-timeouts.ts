/**
 * Migration v62: `watches.timeouts` counts the consecutive check TIMEOUTS of a critical watch (bug #70). A timeout of a
 * critical watch does not feed `errors` (the give-up streak), so the host stalling cannot kill it; this is its own streak,
 * reset by any answer. Additive column with a default, so a rerun is a no-op.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateWatchTimeouts = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(watches)").all().map((c) => c.name);
  if (!cols.includes("timeouts")) db.exec("ALTER TABLE watches ADD COLUMN timeouts INTEGER NOT NULL DEFAULT 0");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 62) db.exec("PRAGMA user_version = 62;");
};

export const migration: Migration = { version: 62, name: "watch-timeouts", up: migrateWatchTimeouts };
