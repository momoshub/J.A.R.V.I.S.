import { OFFLINE_PRICES } from "../../src/domain/workerUsage.ts";
import { beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { migrate } from "../../src/infrastructure/db/schema.ts";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createWatchRepo, type Watch, type WatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import { createMuteRepo } from "../../src/infrastructure/db/muteRepo.ts";
import { createWatcher, type CheckResult } from "../../src/application/watcher.ts";
import { createReplyWatchEvent } from "../../src/application/replyWatch.ts";
import { rearmWatch } from "../../src/application/coordinator.ts";
import { REPLY_EVERY_MS, parseWatchArgs, withAfterTs } from "../../src/domain/watch.ts";

const BOT = "UBOT0000001";
const CHANNEL = "C1";
const ROOT = "1000.000001";

let watches: WatchRepo;
let mutes: ReturnType<typeof createMuteRepo>;
let now: number;
let turns: string[];
let pollResult: CheckResult;

const CHECK = `/x/slack-wait.sh '${CHANNEL}' '${ROOT}' '1000.500000' '' '${BOT}'`;

const arm = (over: Partial<Parameters<WatchRepo["add"]>[0]> = {}): Watch =>
  watches.add(
    {
      channelId: CHANNEL,
      threadTs: "9.9",
      slackUserId: "U7",
      note: "use what they say",
      check: CHECK,
      everyMs: REPLY_EVERY_MS,
      deadlineAt: now + 100 * REPLY_EVERY_MS,
      createdAt: now,
      replyChannel: CHANNEL,
      replyRoot: ROOT,
      replyFrom: "",
      replyAfter: "1000.500000",
      ...over,
    },
    now,
  );

const setup = () => {
  const watcher = createWatcher({
    prices: () => OFFLINE_PRICES,
    watches,
    clock: () => now,
    check: async () => pollResult,
    runTurn: async (r) => void turns.push(r.text),
  });
  const event = createReplyWatchEvent({ watches, fire: watcher.fireNow, botUserId: async () => BOT });
  return { watcher, event };
};

const reply = (over: Record<string, string> = {}) => ({ channel: CHANNEL, thread_ts: ROOT, ts: "1001.000001", user: "UHUMAN0001", text: "go ahead", ...over });

beforeEach(() => {
  const db = openDatabase(":memory:");
  watches = createWatchRepo(db);
  mutes = createMuteRepo(db);
  now = 2_000_000;
  turns = [];
  pollResult = { code: 1, output: "" };
});

describe("a reply in the thread fires the watch at once", () => {
  test("a person's reply hands the thread a turn, naming what was said", async () => {
    const { event } = setup();
    const w = arm();
    expect(await event(reply())).toBe(1);
    expect(watches.get(w.id)?.state).toBe("fired");
    expect(turns).toHaveLength(1);
    expect(turns[0]).toContain("go ahead");
    expect(turns[0]).toContain("ts=1001.000001");
  });

  test("the bot's own post in the thread is not the answer", async () => {
    const { event } = setup();
    const w = arm();
    expect(await event(reply({ user: BOT, text: "still waiting on you" }))).toBe(0);
    expect(watches.get(w.id)?.state).toBe("waiting");
    expect(turns).toEqual([]);
  });

  test("a post that carries only the bot's own bot_id (no user) is not the answer either", async () => {
    const { watcher } = setup();
    const event = createReplyWatchEvent({ watches, fire: watcher.fireNow, botUserId: async () => BOT, botId: async () => "B0OWN" });
    const w = arm();
    expect(await event({ channel: CHANNEL, thread_ts: ROOT, ts: "1001.000001", bot_id: "B0OWN", subtype: "bot_message", text: "still waiting" })).toBe(0);
    expect(watches.get(w.id)?.state).toBe("waiting");
    // another app's post still counts
    expect(await event({ channel: CHANNEL, thread_ts: ROOT, ts: "1002.000001", bot_id: "B0OTHER", subtype: "bot_message", text: "build done" })).toBe(1);
  });

  test("with the bot's id unknown the event stays out of it: the poll will fire it", async () => {
    const { watcher } = setup();
    const event = createReplyWatchEvent({ watches, fire: watcher.fireNow, botUserId: async () => undefined });
    const w = arm();
    expect(await event(reply())).toBe(0);
    expect(watches.get(w.id)?.state).toBe("waiting");
  });

  test("the root post, an edit, an older message and another thread do not count", async () => {
    const { event } = setup();
    const w = arm();
    expect(await event(reply({ ts: ROOT }))).toBe(0);
    expect(await event(reply({ subtype: "message_changed" }))).toBe(0);
    expect(await event(reply({ ts: "1000.400000" }))).toBe(0);
    expect(await event(reply({ thread_ts: "5.5" }))).toBe(0);
    expect(await event({ channel: CHANNEL, ts: "1002.000001", user: "UHUMAN0001" })).toBe(0);
    expect(await event(reply({ channel: "C2" }))).toBe(0);
    expect(watches.get(w.id)?.state).toBe("waiting");
  });

  test("a watch that named somebody waits for them, a person or a bot", async () => {
    const { event } = setup();
    const w = arm({ replyFrom: "UASKED00001" });
    expect(await event(reply())).toBe(0);
    expect(watches.get(w.id)?.state).toBe("waiting");
    expect(await event(reply({ user: "UASKED00001", ts: "1002.000001" }))).toBe(1);
    const b = arm({ replyFrom: "B0BUILD" });
    expect(await event(reply({ user: "UAPP", bot_id: "B0BUILD", ts: "1003.000001" }))).toBe(1);
    expect(watches.get(b.id)?.state).toBe("fired");
  });

  test("a muted thread still fires its watch", async () => {
    const { event } = setup();
    mutes.mute(CHANNEL, ROOT, "UOWNER", 1);
    const w = arm();
    expect(await event(reply())).toBe(1);
    expect(watches.get(w.id)?.state).toBe("fired");
    // and it is the first thing the message handler does, before the mute drop returns
    const app = readFileSync(join(import.meta.dir, "..", "..", "src", "infrastructure", "slack", "app.ts"), "utf8");
    const handler = app.slice(app.indexOf("app.message(async"));
    expect(handler.indexOf("deps.onMessage")).toBeGreaterThan(-1);
    expect(handler.indexOf("deps.onMessage")).toBeLessThan(handler.indexOf("mutedAway("));
  });
});

describe("the event and the poll are one fire", () => {
  test("the event first: the poll that saw the same reply starts nothing", async () => {
    const { event, watcher } = setup();
    const w = arm({ everyMs: 15_000 });
    pollResult = { code: 0, output: "ts=1001.000001 go ahead" };
    // the poll started its check before the event landed, and answers after it
    const due = (async () => {
      now += 15_000;
      await watcher.tick();
    })();
    // whichever of the two sees the reply first wins; the other starts nothing
    expect(await event(reply())).toBeLessThanOrEqual(1);
    await due;
    expect(watches.get(w.id)?.state).toBe("fired");
    expect(turns).toHaveLength(1);
  });

  test("the poll first: the event for the same reply starts nothing", async () => {
    const { event, watcher } = setup();
    const w = arm({ everyMs: 15_000 });
    pollResult = { code: 0, output: "ts=1001.000001 go ahead" };
    now += 15_000;
    await watcher.tick();
    expect(await event(reply())).toBe(0);
    expect(turns).toHaveLength(1);
    expect(watches.get(w.id)?.replyAfter).toBe("1001.000001");
  });

  test("claim is won once", () => {
    const w = arm();
    expect(watches.claim(w.id, now, "1001.000001")).toBe(true);
    expect(watches.claim(w.id, now, "1002.000001")).toBe(false);
    expect(watches.get(w.id)?.replyAfter).toBe("1001.000001");
  });

  test("a watch cancelled before the event is not fired by it", async () => {
    const { event } = setup();
    const w = arm();
    watches.cancel(w.id, now);
    expect(await event(reply())).toBe(0);
    expect(turns).toEqual([]);
  });
});

describe("the next watch starts after the message that fired the last", () => {
  test("the fired row keeps the ts of the message that fired it, and the hand-back names it for `--after`", async () => {
    const { event } = setup();
    const w = arm();
    await event(reply({ ts: "1001.250000" }));
    expect(watches.get(w.id)?.replyAfter).toBe("1001.250000");
    expect(turns[0]).toContain("--after 1001.250000");
  });

  test("a watch armed again by the coordinator carries it into the row and the poll's check", async () => {
    const { event } = setup();
    const fired = arm();
    await event(reply({ ts: "1001.250000" }));
    const id = rearmWatch(watches, watches.get(fired.id)!, now);
    const again = watches.get(id)!;
    expect(again.replyAfter).toBe("1001.250000");
    expect(again.replyRoot).toBe(ROOT);
    expect(again.check).toBe(`/x/slack-wait.sh '${CHANNEL}' '${ROOT}' '1001.250000' '' '${BOT}'`);
    // so the message that fired the last one cannot fire this one, but the one after it can
    expect(await createReplyWatchEvent({ watches, fire: setup().watcher.fireNow, botUserId: async () => BOT })(reply({ ts: "1001.250000" }))).toBe(0);
  });
});

describe("the helpers", () => {
  test("withAfterTs swaps only the third argument", () => {
    expect(withAfterTs(CHECK, "1005.5")).toBe(`/x/slack-wait.sh '${CHANNEL}' '${ROOT}' '1005.5' '' '${BOT}'`);
    expect(withAfterTs("gh pr view 'x'", "1005.5")).toBe("gh pr view 'x'");
    expect(withAfterTs(CHECK, "not a ts")).toBe(CHECK);
  });

  test("--after is a ts, only for a reply watch, and nothing is guessed without it", () => {
    const a = parseWatchArgs("reply https://x.slack.com/archives/C1/p1 --after 1793701000.000500 use what they say");
    expect(a.ok && a.after).toBe("1793701000.000500");
    expect(parseWatchArgs("reply https://x.slack.com/archives/C1/p1 --after soon do it").ok).toBe(false);
    const b = parseWatchArgs("reply https://x.slack.com/archives/C1/p1 use what they say");
    expect(b.ok && b.after).toBeUndefined();
  });

  test("migration v60 adds the thread columns to a watches table that already has rows", () => {
    const old = new Database(":memory:");
    migrate(old);
    // back to v59: no thread columns, no index, one waiting watch already stored
    old.exec("DROP INDEX idx_watches_reply");
    for (const c of ["reply_channel", "reply_root", "reply_from", "reply_after"]) old.exec(`ALTER TABLE watches DROP COLUMN ${c}`);
    old.exec("PRAGMA user_version = 59");
    old.exec("INSERT INTO watches (channel_id, thread_ts, slack_user_id, note, check_cmd, every_ms, deadline_at, next_at, state, attempts, errors, last_error, created_at, updated_at) VALUES ('C1','1.1','U1','n','c',1,1,1,'waiting',0,0,'',1,1)");
    migrate(old);
    const row = old.query<{ reply_channel: string; reply_after: string }, []>("SELECT * FROM watches").get();
    expect([row?.reply_channel, row?.reply_after]).toEqual(["", ""]);
    expect(old.query("PRAGMA index_list(watches)").all().map((i) => (i as { name: string }).name)).toContain("idx_watches_reply");
    migrate(old);
  });

  test("a reply watch polls only as a fallback, every five minutes unless told", () => {
    const a = parseWatchArgs("reply https://x.slack.com/archives/C1/p1 use what they say");
    expect(a.ok && a.everyMs).toBe(REPLY_EVERY_MS);
    const b = parseWatchArgs("reply https://x.slack.com/archives/C1/p1 --every 30s use what they say");
    expect(b.ok && b.everyMs).toBe(30_000);
  });
});
