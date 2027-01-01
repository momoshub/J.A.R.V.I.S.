/**
 * Migration v65: turn routing by kind (issue #260). `thread_sessions.ctx_tokens` is the per-call context of the last turn
 * run on the session, so one past the size budget is rotated at the next turn's start; a claim resets it. Each `llm_usage`
 * row says what kind of turn it was (`person`, `watch`, ...), how its context was built (`resume`, `cold`, `fresh`,
 * `rotated`), its per-call context tokens and whether it was a fresh turn's escalation to the full session. Additive
 * columns with defaults (old rows read as unknown), so a rerun is a no-op. `thread_sessions.carry`: what fresh turns were
 * handed and answered outside the thread's session, handed to its next run and cleared by `touch`.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateTurnRouting = (db: Database): void => {
  const sessionCols = db.query<{ name: string }, []>("PRAGMA table_info(thread_sessions)").all().map((c) => c.name);
  if (!sessionCols.includes("ctx_tokens")) db.exec("ALTER TABLE thread_sessions ADD COLUMN ctx_tokens INTEGER");
  if (!sessionCols.includes("carry")) db.exec("ALTER TABLE thread_sessions ADD COLUMN carry TEXT");
  const usageCols = db.query<{ name: string }, []>("PRAGMA table_info(llm_usage)").all().map((c) => c.name);
  if (!usageCols.includes("turn_kind")) db.exec("ALTER TABLE llm_usage ADD COLUMN turn_kind TEXT NOT NULL DEFAULT ''");
  if (!usageCols.includes("context_mode")) db.exec("ALTER TABLE llm_usage ADD COLUMN context_mode TEXT NOT NULL DEFAULT ''");
  if (!usageCols.includes("context_tokens")) db.exec("ALTER TABLE llm_usage ADD COLUMN context_tokens INTEGER NOT NULL DEFAULT 0");
  if (!usageCols.includes("escalated")) db.exec("ALTER TABLE llm_usage ADD COLUMN escalated INTEGER NOT NULL DEFAULT 0");
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? {
    user_version: 0,
  };
  if (user_version < 65) db.exec("PRAGMA user_version = 65;");
};

export const migration: Migration = { version: 65, name: "turn-routing", up: migrateTurnRouting };
