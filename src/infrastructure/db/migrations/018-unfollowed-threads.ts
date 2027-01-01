/**
 * Migration v18: threads it was told to stop following.
 *
 * A thread that starts as one person and the bot is followed by itself. Once
 * the owner turns that off, the next one-on-one line must not quietly turn it
 * back on, so the "off" is a row of its own rather than a missing follow.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateUnfollowedThreads = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS unfollowed_threads (
      channel_id TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 18) db.exec("PRAGMA user_version = 18;");
};

export const migration: Migration = { version: 18, name: "unfollowed-threads", up: migrateUnfollowedThreads };
