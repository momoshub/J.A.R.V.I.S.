/**
 * Migration v58: a watch can be critical (`watch --critical`). `critical` marks one that must never stop without a
 * successor; `alert` is where the owner's single "it stopped" DM stands for that watch and the ones re-armed from it:
 * empty = none owed, `held:turn-failed` / `held:no-successor` = owed (waiting for quiet hours to end, or for the next tick), `sent` = told once; `successor_of` names the fired critical watch a critical watch was set to follow (`watch --critical --of <id>`).
 * Additive columns with defaults, so every existing row is a plain watch and a rerun is a no-op.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateWatchCritical = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(watches)").all().map((c) => c.name);
  if (!cols.includes("critical")) db.exec("ALTER TABLE watches ADD COLUMN critical INTEGER NOT NULL DEFAULT 0");
  if (!cols.includes("alert")) db.exec("ALTER TABLE watches ADD COLUMN alert TEXT NOT NULL DEFAULT ''");
  if (!cols.includes("successor_of")) db.exec("ALTER TABLE watches ADD COLUMN successor_of INTEGER NOT NULL DEFAULT 0");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 58) db.exec("PRAGMA user_version = 58;");
};

export const migration: Migration = { version: 58, name: "watch-critical", up: migrateWatchCritical };
