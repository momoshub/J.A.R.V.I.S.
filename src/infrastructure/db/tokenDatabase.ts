/**
 * The sealed-secrets database (`data/tokens.db`): the shared 2FA seeds of the `2fa`
 * command, under their own key.
 *
 * Its own file, not the main database: that one carries the allowlist and the
 * bot's identity and gets edited by hand, and credentials have no business
 * sharing a table space with it.
 *
 * Encryption lives in `secretBox.ts`, shared with the other secrets in this
 * file - see there for what the envelope is and what it does not protect.
 */
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { loadOrCreateKey } from "./secretBox.ts";

// Re-exported so the composition root keeps opening the database and its key
// through one import, as it always has.
export { loadOrCreateKey };

/** Open (or create) the token database. `:memory:` for tests. */
export const openTokenDatabase = (path: string): Database => {
  if (path !== ":memory:") {
    mkdirSync(dirname(path), { recursive: true });
  }
  const db = new Database(path, { create: true });
  // Per-user Claude Code tokens are no longer kept: a review runs on the bot's own login. An
  // older database still holds their sealed values and the "already asked" marks, so both go.
  db.run("DROP TABLE IF EXISTS claude_tokens");
  db.run("DROP TABLE IF EXISTS token_asks");
  // Shared TOTP seeds, keyed by the label they are asked for by. Sealed under the key, 0600.
  db.run(`CREATE TABLE IF NOT EXISTS totp_secrets (
    label      TEXT PRIMARY KEY,
    sealed     TEXT NOT NULL,
    account    TEXT,
    added_by   TEXT NOT NULL,
    updated_at INTEGER NOT NULL
  )`);
  if (path !== ":memory:") chmodSync(path, 0o600);
  return db;
};

/** Whether any credential is sealed in the database: the guard against a fresh key. */
export const tokenDatabaseHasRows = (db: Database): boolean =>
  (db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM totp_secrets").get()?.n ?? 0) > 0;
