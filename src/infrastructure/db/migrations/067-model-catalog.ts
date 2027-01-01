/**
 * Migration v67: the model catalog (`application/modelCatalog.ts`).
 *
 * `model_catalog` is one row per model family: the id its alias means now, the one before it (what a refused run falls back
 * to and `model rollback` returns to) and `blocked`, the version a rollback refused: nothing up to it is adopted again.
 * `model_prices` is the last list price read for an id, USD per million tokens. `model_catalog_state` is one row: when a
 * refresh last ran and worked, why it did not, and the CLI version whose own aliases were last asked for.
 */
import type { Database } from "bun:sqlite";
import type { Migration } from "./migration.ts";

const migrateModelCatalog = (db: Database): void => {
  db.exec(`
    CREATE TABLE IF NOT EXISTS model_catalog (
      family       TEXT    PRIMARY KEY,
      model_id     TEXT    NOT NULL,
      previous_id  TEXT    NOT NULL DEFAULT '',
      blocked      TEXT    NOT NULL DEFAULT '',
      adopted_at   INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_prices (
      model_id     TEXT    PRIMARY KEY,
      input        REAL    NOT NULL,
      output       REAL    NOT NULL,
      cache_read   REAL    NOT NULL,
      fast         REAL,
      seen_at      INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS model_catalog_state (
      id           INTEGER PRIMARY KEY CHECK (id = 1),
      tried_at     INTEGER NOT NULL DEFAULT 0,
      ok_at        INTEGER NOT NULL DEFAULT 0,
      last_error   TEXT    NOT NULL DEFAULT '',
      cli_version  TEXT    NOT NULL DEFAULT ''
    );
  `);
  const { user_version } = db.query<{ user_version: number }, []>("PRAGMA user_version").get() ?? { user_version: 0 };
  if (user_version < 67) db.exec("PRAGMA user_version = 67;");
};

export const migration: Migration = { version: 67, name: "model-catalog", up: migrateModelCatalog };
