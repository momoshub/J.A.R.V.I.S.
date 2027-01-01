/**
 * Migration v49: threads the bot was told to stay out of.
 *
 * One row per muted thread, added and removed deliberately (`mute`, `mute
 * off`), no expiry. It lives apart from `followed_threads`: a mute suppresses
 * a follow without deleting it, so lifting the mute brings the follow back.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateMutedThreads = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS muted_threads (
      channel_id TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      muted_by   TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 49) db.exec("PRAGMA user_version = 49;");
};

export const migration: Migration = { version: 49, name: "muted-threads", up: migrateMutedThreads };
