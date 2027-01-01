/**
 * Migration v59: the audit row of every role-stamped verdict.
 *
 * A role ticket (reviewer, verifier) comments through the bot, which appends a hidden marker to the body and writes
 * one row here for the comment GitHub gave back. The merge gate counts a stamped verdict only when its marker matches the row of
 * that comment id (`domain/verdictStamp.ts`), so a marker typed by a writer finds no row.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateVerdictStamps = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS verdict_stamps (
      repo        TEXT NOT NULL,
      comment_id  INTEGER NOT NULL,
      pr_number   INTEGER NOT NULL,
      ticket_id   TEXT NOT NULL,
      role        TEXT NOT NULL,
      dispatch_id TEXT NOT NULL,
      sha         TEXT NOT NULL,
      kind        TEXT NOT NULL,
      created_at  INTEGER NOT NULL,
      body_hash   TEXT NOT NULL,
      PRIMARY KEY (repo, comment_id)
    );
    CREATE INDEX IF NOT EXISTS idx_verdict_stamps_pr ON verdict_stamps (repo, pr_number);
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 59) db.exec("PRAGMA user_version = 59;");
};

export const migration: Migration = { version: 59, name: "verdict-stamps", up: migrateVerdictStamps };
