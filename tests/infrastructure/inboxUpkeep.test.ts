/**
 * Inbox contention and upkeep (#259), on temp files only.
 *
 * The `poll failed: database is locked` lines came from `claim` running as a
 * deferred transaction: it read, the gateway wrote, and the upgrade to a write
 * was refused at once - the busy timeout never applies to that upgrade.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEP_FINISHED_MS } from "../../src/domain/inbox.ts";
import { openInbox, type InboxRepo } from "../../src/infrastructure/inbox/inboxRepo.ts";
import { createInboxReceiver, type EventProcessor } from "../../src/infrastructure/slack/inboxReceiver.ts";

const T0 = 1_800_000_000_000;
const HOUR = 60 * 60_000;
const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "inbox-upkeep-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

let seq = 0;
const add = (inbox: InboxRepo, at: number, size = 10): number => {
  seq += 1;
  const id = inbox.enqueue(
    { envelopeId: `env-${seq}`, type: "events_api", body: { type: "event_callback", event_id: `Ev${seq}`, pad: "x".repeat(size) } },
    at,
  );
  if (id === undefined) throw new Error("duplicate");
  return id;
};
const stateOf = (path: string, id: number): string | undefined => {
  const db = new Database(path, { readonly: true });
  try {
    return (db.query(`SELECT state FROM inbox WHERE id = ?`).get(id) as { state: string } | null)?.state;
  } finally {
    db.close();
  }
};
const pragma = (path: string, name: string): number => {
  const db = new Database(path, { readonly: true });
  try {
    return Object.values(db.query(`PRAGMA ${name}`).get() as object)[0] as number;
  } finally {
    db.close();
  }
};

describe("claim under contention", () => {
  test("claim holds the write lock from before its read: a writer inside it is refused, claim still returns its rows", () => {
    const path = join(tmp(), "inbox.db");
    const inbox = openInbox(path);
    add(inbox, T0);
    add(inbox, T0);
    // The gateway's connection, with no busy wait so a held lock shows at once.
    const gateway = new Database(path);
    gateway.run("PRAGMA busy_timeout = 0");
    let gatewayWrite: unknown = "not tried";
    const rows = inbox.claim(10, T0, () => {
      if (gatewayWrite === "not tried") {
        try {
          gateway.run(`UPDATE gateway_state SET pid = 1`);
          gatewayWrite = "ok";
        } catch (e) {
          gatewayWrite = e;
        }
      }
      return true;
    });
    // Deferred (the bug): the gateway's write goes through after claim's read,
    // and claim's own UPDATE then throws `database is locked`.
    expect(rows).toHaveLength(2);
    expect(String(gatewayWrite)).toContain("locked");
    gateway.close();
    inbox.close();
  });

  test("a claim that meets another process holding the write lock waits for it instead of throwing", async () => {
    const path = join(tmp(), "inbox.db");
    const inbox = openInbox(path);
    add(inbox, T0);
    const child = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { Database } = require("bun:sqlite");
         const db = new Database(process.argv[1]);
         db.run("PRAGMA busy_timeout = 5000");
         db.run("BEGIN IMMEDIATE");
         db.run("INSERT INTO inbox (dedupe_key, type, body, received_at) VALUES ('child', 'events_api', '{}', ${T0})");
         console.log("locked");
         setTimeout(() => { db.run("COMMIT"); db.close(); }, 400);`,
        path,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    const reader = child.stdout.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toContain("locked");
    const started = Date.now();
    const rows = inbox.claim(10, T0 + 1);
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(200);
    // It waited for the commit, so it also sees the row the other process wrote.
    expect(rows).toHaveLength(2);
    expect(await child.exited).toBe(0);
    inbox.close();
  });

  test("an idle poll takes no lock: claim with nothing pending works while another connection writes", () => {
    const path = join(tmp(), "inbox.db");
    const inbox = openInbox(path);
    const other = new Database(path);
    other.run("BEGIN IMMEDIATE");
    other.run("INSERT INTO gateway_state (id, state, since, beat_at, pid) VALUES (1, 'connected', 0, 0, 1)");
    const started = Date.now();
    expect(inbox.claim(10, T0)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(1000);
    other.run("COMMIT");
    other.close();
    inbox.close();
  });
});

describe("retention", () => {
  test("maintain deletes only finished rows past the keep time; pending and running rows stay however old", () => {
    const path = join(tmp(), "inbox.db");
    const keep = 48 * HOUR;
    const inbox = openInbox(path, { keepFinishedMs: keep });
    const now = T0 + 30 * 24 * HOUR;
    const oldPending = add(inbox, T0);
    const oldRunning = add(inbox, T0);
    const oldDone = add(inbox, T0);
    const oldFailed = add(inbox, T0);
    const oldDropped = add(inbox, T0);
    const recentDone = add(inbox, T0);
    const atCutoff = add(inbox, T0);
    const doneNoFinish = add(inbox, T0);
    // Claim the running one alone, then settle the rest.
    const claimed = inbox.claim(1, T0, (r) => r.id === oldRunning);
    expect(claimed.map((r) => r.id)).toEqual([oldRunning]);
    inbox.finish(oldDone, T0);
    inbox.fail(oldFailed, "boom", T0);
    inbox.finish(recentDone, now - HOUR);
    inbox.finish(atCutoff, now - keep);
    const raw = new Database(path);
    raw.run(`UPDATE inbox SET state = 'dropped', finished_at = ? WHERE id = ?`, [T0, oldDropped]);
    raw.run(`UPDATE inbox SET state = 'done', finished_at = NULL WHERE id = ?`, [doneNoFinish]);
    raw.close();

    const m = inbox.maintain(now);
    expect(m.pruned).toBe(3);
    expect(stateOf(path, oldPending)).toBe("pending");
    expect(stateOf(path, oldRunning)).toBe("running");
    expect(stateOf(path, oldDone)).toBeUndefined();
    expect(stateOf(path, oldFailed)).toBeUndefined();
    expect(stateOf(path, oldDropped)).toBeUndefined();
    expect(stateOf(path, recentDone)).toBe("done");
    // The cutoff is strict, and a row with no finish time is never aged out.
    expect(stateOf(path, atCutoff)).toBe("done");
    expect(stateOf(path, doneNoFinish)).toBe("done");
    inbox.close();
  });

  test("the default keep time is two days", () => {
    expect(KEEP_FINISHED_MS).toBe(48 * HOUR);
    const inbox = openInbox(join(tmp(), "inbox.db"));
    const id = add(inbox, T0);
    inbox.claim(1, T0);
    inbox.finish(id, T0);
    expect(inbox.maintain(T0 + 47 * HOUR).pruned).toBe(0);
    expect(inbox.maintain(T0 + 49 * HOUR).pruned).toBe(1);
    inbox.close();
  });
});

describe("bounded vacuum", () => {
  const fill = (inbox: InboxRepo, n: number): void => {
    for (let i = 0; i < n; i += 1) {
      const id = add(inbox, T0, 4000);
      inbox.claim(1, T0);
      inbox.finish(id, T0);
    }
  };

  test("an incremental file hands back at most vacuumPages per pass", () => {
    const path = join(tmp(), "inbox.db");
    const inbox = openInbox(path, { keepFinishedMs: HOUR, vacuumPages: 50 });
    fill(inbox, 400);
    const first = inbox.maintain(T0 + 2 * HOUR);
    expect(first.pruned).toBe(400);
    expect(first.convert).toBe("not-needed");
    expect(first.freedPages).toBe(50);
    const second = inbox.maintain(T0 + 3 * HOUR);
    expect(second.freedPages).toBe(50);
    expect(pragma(path, "freelist_count")).toBeGreaterThan(0);
    inbox.close();
  });

  test("an old non-incremental file is converted once, and only while its live data is under the bound", () => {
    const path = join(tmp(), "inbox.db");
    // A file made before incremental auto-vacuum: a table exists before openInbox.
    const legacy = new Database(path, { create: true });
    legacy.run("CREATE TABLE legacy (x)");
    legacy.close();

    const big = openInbox(path, { keepFinishedMs: HOUR, vacuumConvertMaxBytes: 0 });
    fill(big, 200);
    const deferred = big.maintain(T0 + 2 * HOUR);
    expect(deferred.convert).toBe("deferred");
    expect(pragma(path, "auto_vacuum")).toBe(0);
    big.close();

    const inbox = openInbox(path, { keepFinishedMs: HOUR });
    const done = inbox.maintain(T0 + 2 * HOUR);
    expect(done.convert).toBe("done");
    expect(done.freedPages).toBeGreaterThan(0);
    expect(pragma(path, "auto_vacuum")).toBe(2);
    expect(pragma(path, "freelist_count")).toBe(0);
    expect(inbox.maintain(T0 + 3 * HOUR).convert).toBe("not-needed");
    inbox.close();
  });
});

describe("the receiver runs the upkeep", () => {
  test("on its first poll and then once per maintainEveryMs", () => {
    const inbox = openInbox(":memory:", { keepFinishedMs: HOUR });
    const id = add(inbox, T0);
    inbox.claim(1, T0);
    inbox.finish(id, T0);
    let clock = T0 + 2 * HOUR;
    const lines: string[] = [];
    const receiver = createInboxReceiver({ inbox, now: () => clock, log: (l) => lines.push(l), maintainEveryMs: 10 * 60_000 });
    const app: EventProcessor = { processEvent: async () => undefined };
    receiver.init(app);
    receiver.tickNow();
    expect(lines.some((l) => l.startsWith("upkeep: pruned 1 finished row(s)"))).toBe(true);
    const id2 = add(inbox, T0);
    receiver.tickNow();
    inbox.finish(id2, T0);
    clock += 5 * 60_000;
    receiver.tickNow();
    expect(lines.filter((l) => l.startsWith("upkeep:"))).toHaveLength(1);
    clock += 6 * 60_000;
    receiver.tickNow();
    expect(lines.filter((l) => l.startsWith("upkeep:"))).toHaveLength(2);
    inbox.close();
  });
});
