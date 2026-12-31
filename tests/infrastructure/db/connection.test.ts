import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite, SQLITE_BUSY_TIMEOUT_MS, SQLITE_JOURNAL_SIZE_LIMIT } from "../../../src/infrastructure/db/connection.ts";
import { openDatabase } from "../../../src/infrastructure/db/client.ts";
import { openInbox } from "../../../src/infrastructure/inbox/inboxRepo.ts";

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "sqlite-conn-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const pragma = <T>(db: Database, name: string): T => Object.values(db.query(`PRAGMA ${name}`).get() as object)[0] as T;

describe("openSqlite", () => {
  test("a writable open sets the busy timeout, WAL and the WAL size limit", () => {
    const db = openSqlite(join(tmp(), "a.db"));
    expect(pragma<number>(db, "busy_timeout")).toBe(SQLITE_BUSY_TIMEOUT_MS);
    expect(pragma<string>(db, "journal_mode")).toBe("wal");
    expect(pragma<number>(db, "journal_size_limit")).toBe(SQLITE_JOURNAL_SIZE_LIMIT);
    db.close();
  });

  test("auto_vacuum is set before WAL, so a new file really is incremental", () => {
    const db = openSqlite(join(tmp(), "b.db"), { autoVacuum: "incremental" });
    db.run("CREATE TABLE t (x)");
    expect(pragma<number>(db, "auto_vacuum")).toBe(2);
    db.close();
  });

  test("a read-only open sets the busy timeout and never changes the journal", () => {
    const path = join(tmp(), "c.db");
    const w = new Database(path, { create: true });
    w.run("CREATE TABLE t (x)");
    w.close();
    const db = openSqlite(path, { readonly: true });
    expect(pragma<number>(db, "busy_timeout")).toBe(SQLITE_BUSY_TIMEOUT_MS);
    expect(pragma<string>(db, "journal_mode")).toBe("delete");
    db.close();
    expect(existsSync(`${path}-wal`)).toBe(false);
  });

  test("journal: false opens writable for a look without switching the file to WAL", () => {
    const path = join(tmp(), "d.db");
    const w = new Database(path, { create: true });
    w.run("CREATE TABLE t (x)");
    w.close();
    const db = openSqlite(path, { create: false, journal: false });
    expect(pragma<number>(db, "busy_timeout")).toBe(SQLITE_BUSY_TIMEOUT_MS);
    expect(pragma<string>(db, "journal_mode")).toBe("delete");
    db.close();
    expect(() => openSqlite(join(tmp(), "missing.db"), { create: false, journal: false })).toThrow();
  });

  test("the main database and the inbox both open through it", () => {
    const dir = tmp();
    const main = openDatabase(join(dir, "bot.db"));
    expect(pragma<number>(main, "busy_timeout")).toBe(SQLITE_BUSY_TIMEOUT_MS);
    expect(pragma<string>(main, "journal_mode")).toBe("wal");
    main.close();
    const inboxPath = join(dir, "inbox.db");
    openInbox(inboxPath).close();
    const look = new Database(inboxPath, { readonly: true });
    expect(pragma<number>(look, "auto_vacuum")).toBe(2);
    expect(pragma<string>(look, "journal_mode")).toBe("wal");
    look.close();
  });
});
