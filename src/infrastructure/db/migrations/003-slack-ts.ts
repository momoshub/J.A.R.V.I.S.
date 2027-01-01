/**
 * Migration v3: remember which Slack message a stored turn came from, so the bot
 * can point at earlier messages in the conversation (reacting to them, say).
 * Rows written before this have an empty ts and are simply not addressable.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateSlackTs = (db: Database): void => {
  // Keyed off the column itself, not user_version: a fresh database already gets
  // it from CREATE TABLE, an existing one needs the ALTER.
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(messages)").all();
  if (!columns.some((c) => c.name === "slack_ts")) {
    db.exec("ALTER TABLE messages ADD COLUMN slack_ts TEXT NOT NULL DEFAULT '';");
  }
  db.exec("PRAGMA user_version = 3;");
};

export const migration: Migration = { version: 3, name: "slack-ts", up: migrateSlackTs };
