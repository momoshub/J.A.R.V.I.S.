import type { Database } from "bun:sqlite";

/**
 * One step of the schema (see `registry.ts`). `up` is idempotent: it runs on every boot, guards its own DDL and, from
 * v2 on, sets `PRAGMA user_version` itself. `version` is the number the step is known by (the user_version it sets,
 * or the one its doc names when it sets none) and the number its file starts with; `name` is the rest of the file name.
 */
export type Migration = {
  readonly version: number;
  readonly name: string;
  readonly up: (db: Database) => void;
};
