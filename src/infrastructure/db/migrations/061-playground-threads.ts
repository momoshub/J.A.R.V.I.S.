/**
 * Migration v61: threads the owner marked as a playground (`playground on`).
 *
 * One row per thread, live until `expires_at` (ms). Stored so a restart does not end it; an expired row is simply never
 * returned and is pruned on the next write.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migratePlaygroundThreads = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS playground_threads (
      channel_id TEXT NOT NULL,
      thread_ts  TEXT NOT NULL,
      role       TEXT NOT NULL,
      started_by TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts)
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 61) db.exec("PRAGMA user_version = 61;");
};

export const migration: Migration = { version: 61, name: "playground-threads", up: migratePlaygroundThreads };
