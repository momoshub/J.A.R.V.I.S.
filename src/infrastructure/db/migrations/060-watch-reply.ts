/**
 * Migration v60: a reply watch is findable by the thread it waits on, so the Slack event can fire it at once.
 *
 * `reply_channel` + `reply_root` name the thread (root ts), `reply_from` the person or bot it waits for (empty: anyone) and
 * `reply_after` the ts a message must exceed (set when armed; after a fire, the ts of the message that fired it, which the next
 * watch on that thread starts from). Additive columns with defaults, so every existing row is a watch with no thread (polled only).
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateWatchReply = (db: Database): void => {
  const cols = db.query<{ name: string }, []>("PRAGMA table_info(watches)").all().map((c) => c.name);
  for (const c of ["reply_channel", "reply_root", "reply_from", "reply_after"]) {
    if (!cols.includes(c)) db.exec(`ALTER TABLE watches ADD COLUMN ${c} TEXT NOT NULL DEFAULT ''`);
  }
  db.exec("CREATE INDEX IF NOT EXISTS idx_watches_reply ON watches (reply_channel, reply_root, state);");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 60) db.exec("PRAGMA user_version = 60;");
};

export const migration: Migration = { version: 60, name: "watch-reply", up: migrateWatchReply };
