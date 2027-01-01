/**
 * Migration v66: the durable job engine (issue #261, step 1).
 *
 * `jobs` is one row per thing the bot is waiting on through the engine; step 1 has one kind, `worker` (a `watch worker` row it
 * adopted, `watch_id`). `step` is where it stands: waiting for an event, backing off after errors, owed a turn, or done.
 * `payload` is JSON the row cannot hold (the chain of dispatches a hand-on was followed through). `job_events` is every event
 * seen, deduped by `event_key` (`INSERT OR IGNORE`): a re-poll that sees the same finish records nothing new. `applied_at` is
 * NULL until its handler ran. Additive: no existing table changes, and with `JOB_ENGINE=off` nothing reads or writes these.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateJobs = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS jobs (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      kind        TEXT    NOT NULL,
      watch_id    INTEGER NOT NULL UNIQUE,
      subject     TEXT    NOT NULL DEFAULT '',
      step        TEXT    NOT NULL DEFAULT 'wait-for-event' CHECK (step IN ('wait-for-event', 'timer', 'run-turn', 'done')),
      payload     TEXT    NOT NULL DEFAULT '{}',
      next_at     INTEGER NOT NULL DEFAULT 0,
      errors      INTEGER NOT NULL DEFAULT 0,
      last_error  TEXT    NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      updated_at  INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_jobs_step_next ON jobs(step, next_at);
    CREATE TABLE IF NOT EXISTS job_events (
      id          INTEGER PRIMARY KEY AUTOINCREMENT,
      job_id      INTEGER NOT NULL,
      event_key   TEXT    NOT NULL UNIQUE,
      kind        TEXT    NOT NULL,
      body        TEXT    NOT NULL DEFAULT '',
      seen_check  TEXT    NOT NULL DEFAULT '',
      created_at  INTEGER NOT NULL,
      applied_at  INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_job_events_pending ON job_events(job_id, applied_at);
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? { user_version: 0 };
  if (user_version < 66) db.exec("PRAGMA user_version = 66;");
};

export const migration: Migration = { version: 66, name: "jobs", up: migrateJobs };
