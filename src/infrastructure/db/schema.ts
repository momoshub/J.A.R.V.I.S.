/**
 * Database schema and migration.
 *
 * Every step lives in its own file under `migrations/`, listed in order in `migrations/registry.ts` (how to add one is
 * written there). Each step is idempotent, so `migrate` is safe to run on every boot: on a current database it is a
 * no-op, and `PRAGMA user_version` records the last step.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migrations/migration.ts";
import { MIGRATIONS } from "./migrations/registry.ts";

/** The two connection PRAGMAs, then the given steps in order. A plain loop: each step owns its own transaction, if any. */
export const migrateWith = (db: Database, steps: readonly Migration[]): void => {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const step of steps) step.up(db);
};

export const migrate = (db: Database): void => migrateWith(db, MIGRATIONS);
