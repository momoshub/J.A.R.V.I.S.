/**
 * Migration v4: remember which thread a turn belongs to.
 *
 * Memory used to be keyed by channel alone, so every thread in a channel (and
 * every separate DM exchange, since the bot always replies in a thread) shared
 * one window and bled into the others. Rows written before this have an empty
 * thread and simply fall out of scope.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateThreadTs = (db: Database): void => {
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(messages)").all();
  if (!columns.some((c) => c.name === "thread_ts")) {
    db.exec("ALTER TABLE messages ADD COLUMN thread_ts TEXT NOT NULL DEFAULT '';");
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_messages_thread_time
      ON messages (channel_id, thread_ts, id);
  `);
  db.exec("PRAGMA user_version = 4;");
};

export const migration: Migration = { version: 4, name: "thread-ts", up: migrateThreadTs };
