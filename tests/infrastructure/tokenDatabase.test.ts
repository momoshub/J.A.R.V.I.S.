import { describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadOrCreateKey, openTokenDatabase, tokenDatabaseHasRows } from "../../src/infrastructure/db/tokenDatabase.ts";

const tables = (db: Database): string[] =>
  db.query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => r.name);

describe("the token database", () => {
  test("holds the 2FA seeds and nothing per-user", () => {
    const db = openTokenDatabase(":memory:");
    expect(tables(db)).toEqual(["totp_secrets"]);
  });

  test("guards the key only while a 2FA seed is sealed in it", () => {
    const db = openTokenDatabase(":memory:");
    expect(tokenDatabaseHasRows(db)).toBe(false);
    db.run("INSERT INTO totp_secrets (label, sealed, added_by, updated_at) VALUES ('x', 's', 'U1', 1)");
    expect(tokenDatabaseHasRows(db)).toBe(true);
  });

  test("an older database loses its per-user Claude tokens and ask marks, and keeps its 2FA seeds", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-token-"));
    const path = join(dir, "tokens.db");
    const old = new Database(path, { create: true });
    old.run("CREATE TABLE claude_tokens (slack_id TEXT PRIMARY KEY, sealed TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    old.run("CREATE TABLE token_asks (slack_id TEXT PRIMARY KEY, asked_at INTEGER NOT NULL)");
    old.run("CREATE TABLE totp_secrets (label TEXT PRIMARY KEY, sealed TEXT NOT NULL, account TEXT, added_by TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    old.run("INSERT INTO claude_tokens VALUES ('U1', 'sealed', 1)");
    old.run("INSERT INTO token_asks VALUES ('U1', 1)");
    old.run("INSERT INTO totp_secrets VALUES ('x', 's', NULL, 'U1', 1)");
    old.close();
    const db = openTokenDatabase(path);
    expect(tables(db)).toEqual(["totp_secrets"]);
    expect(tokenDatabaseHasRows(db)).toBe(true);
  });

  test("the key file is created 0600 and reused on the next boot", () => {
    const dir = mkdtempSync(join(tmpdir(), "jarvis-token-"));
    const path = join(dir, "tokens.key");
    const first = loadOrCreateKey(path);
    expect(first).toHaveLength(32);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(loadOrCreateKey(path).toString("base64")).toBe(first.toString("base64"));
    // and it is the key itself on disk, not anything derived at read time
    expect(readFileSync(path, "utf8").trim()).toBe(first.toString("base64"));
  });
});
