/**
 * Migration v34: briefs between threads.
 *
 * A brief is a note one thread's session writes for another's (see
 * `domain/threadBrief.ts`). Read state is per access tier (`thread_brief_reads`):
 * a thread has one CLI session per tier, and a session only knows a brief once a
 * turn on THAT session carried it, so a read by one tier must not hide it from
 * another. `thread_brief_links` records which threads have written to each
 * other, so the receiver can answer an opaque reference without ever being
 * handed the source's channel or timestamp, and `thread_brief_secret` is the one
 * random key those references are an HMAC under.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateThreadBriefs = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS thread_briefs (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      from_channel TEXT NOT NULL,
      from_thread  TEXT NOT NULL,
      to_channel   TEXT NOT NULL,
      to_thread    TEXT NOT NULL,
      author       TEXT NOT NULL DEFAULT '',
      text         TEXT NOT NULL,
      created_at   INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_thread_briefs_to ON thread_briefs (to_channel, to_thread, id);
    CREATE TABLE IF NOT EXISTS thread_brief_reads (
      brief_id INTEGER NOT NULL,
      tier     TEXT NOT NULL,
      read_at  INTEGER NOT NULL,
      PRIMARY KEY (brief_id, tier)
    );
    CREATE TABLE IF NOT EXISTS thread_brief_secret (
      id     INTEGER PRIMARY KEY CHECK (id = 1),
      secret TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS thread_brief_links (
      channel_id   TEXT NOT NULL,
      thread_ts    TEXT NOT NULL,
      peer_channel TEXT NOT NULL,
      peer_thread  TEXT NOT NULL,
      ref          TEXT NOT NULL,
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (channel_id, thread_ts, peer_channel, peer_thread)
    );
    CREATE INDEX IF NOT EXISTS idx_thread_brief_links_ref ON thread_brief_links (channel_id, thread_ts, ref);
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 34) db.exec("PRAGMA user_version = 34;");
};

export const migration: Migration = { version: 34, name: "thread-briefs", up: migrateThreadBriefs };
