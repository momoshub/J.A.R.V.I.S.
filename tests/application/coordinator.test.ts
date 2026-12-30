import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createCoordinator, dayThreadTs, rearmWatch, type CoordinatorDeps, type CoordinatorTurnRequest } from "../../src/application/coordinator.ts";
import type { FooterUsage } from "../../src/domain/usageFooter.ts";
import { DEFAULT_PROD_REPING_MS, HOUR_MS, DAY_MS, MINUTE_MS, MAX_UNBLOCKS_PER_DAY, type BlockerFacts, type BlockerSubject, type OwnPr } from "../../src/domain/coordinator.ts";
import { PR_CLAIM_MS } from "../../src/domain/writerClaim.ts";
import type { JobFacts } from "../../src/domain/coordinator.ts";
import { NO_STUCK_WORK } from "../../src/domain/stuckWork.ts";
import { createJourneyRepo } from "../../src/infrastructure/db/journeyRepo.ts";
import { createCoordinatorRepo } from "../../src/infrastructure/db/coordinatorRepo.ts";
import { createWriterClaimRepo } from "../../src/infrastructure/db/writerClaimRepo.ts";
import { createWatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import { migrate } from "../../src/infrastructure/db/schema.ts";
import type { Watch } from "../../src/infrastructure/db/watchRepo.ts";

const OWNER = "U0OWNER0001";
/** Deliberately not the default: what is signed and spoken comes from config, never from a constant. */
const NAME = "Aide";
/** 2026-11-27 10:00 in UTC+7. */
const NOON = Date.UTC(2026, 10, 27, 3, 0, 0);
/** 2026-11-27 23:00 in UTC+7: quiet. */
const NIGHT = Date.UTC(2026, 10, 27, 16, 0, 0);

const facts = (over: Partial<BlockerFacts> = {}): BlockerFacts => ({
  prod: false, incident: false, customerImpact: false, reversible: false, dataWrite: false,
  schemaChange: false, secretOrIam: false, beyondRole: false, ownerDecision: false, ...over,
});

const watch = (over: Partial<Watch> = {}): Watch => ({
  id: 1, channelId: "C1", threadTs: "1.1", slackUserId: OWNER, note: "n", check: "bun x/orca-worker-wait.ts 'ctx_w1'", everyMs: 30_000,
  deadlineAt: 0, nextAt: 0, state: "expired", attempts: 0, errors: 0, timeouts: 0, lastError: "", createdAt: 0, createdBy: "", writeTargets: [], parentWatchId: 0, critical: false, alert: "", successorOf: 0, replyChannel: "", replyRoot: "", replyFrom: "", replyAfter: "", ...over,
});

// A watch dep that records any write a re-arm would make. Built as a variable, so the extra members
// pass the type check: code that still called `rearm` or `add` would land here and fail by assertion.
const watchStub = (waiting: () => Watch[], lapsedSince: (since: number) => Watch[], writes: string[]) => ({
  waiting,
  lapsedSince,
  rearm: (w: Watch) => (writes.push(`rearm #${w.id}`), { id: 999 }),
  add: () => (writes.push("add"), { id: 999 }),
});

const setup = (start = NOON, over: Partial<CoordinatorDeps> = {}) => {
  const db = new Database(":memory:");
  migrate(db);
  const repo = createCoordinatorRepo(db);
  const journeys = createJourneyRepo(db);
  const clock = { t: start };
  const posts: { text: string; by?: string; usage?: FooterUsage | string }[] = [];
  const replies: { channel: string; text: string; threadTs?: string; by?: string | null; usage?: FooterUsage }[] = [];
  const updates: { channel: string; ts: string; text: string; by?: string | null; usage?: FooterUsage | string }[] = [];
  const asked: { text: string; ids: string[]; by?: string }[] = [];
  const settled: { channel: string; ts: string; text: string }[] = [];
  const turns: CoordinatorTurnRequest[] = [];
  const renewed: string[] = [];
  const stopped: string[] = [];
  // Every watch write the old code could make: the coordinator has no write dep any more, so these
  // are only here to make a re-arm that comes back show up as a recorded call, not a swallowed TypeError.
  const watchWrites: string[] = [];
  let facts: JobFacts | undefined;
  let stopResult = true;
  let tickets: { id: string; dispatchId: string; boundAt: number; expiresAt: number }[] = [];
  let waiting: Watch[] = [];
  let lapsed: Watch[] = [];
  let prs: OwnPr[] = [];
  let scan = NO_STUCK_WORK;
  let unanswered: { channelId: string; threadTs: string; lastAt: number; slackUserId: string }[] = [];
  let n = 0;
  const flags: { dmOpen: boolean; turnThrows: boolean; turnCut: boolean; usage?: FooterUsage } = { dmOpen: true, turnThrows: false, turnCut: false };
  const coordinator = createCoordinator({
    name: NAME,
    lang: "en",
    clock: () => clock.t,
    ownerSlackId: OWNER,
    repo,
    journeys,
    slack: {
      postDm: async (_u, text, by, _trigger, usage) => {
        posts.push({ text, by, usage });
        return { channel: "D1", ts: `p${++n}` };
      },
      update: async (channel, ts, text, by, usage) => void updates.push({ channel, ts, text, by, usage }),
      postDmInteractive: async (_u, text, actions, by) => {
        asked.push({ text, ids: actions.map((a) => a.actionId), by });
        return { channel: "D1", ts: `b${++n}` };
      },
      settleInteractive: async (channel, ts, text) => void settled.push({ channel, ts, text }),
      openDm: async () => (flags.dmOpen ? "D1" : undefined),
      post: async (channel, text, threadTs, by, usage) => void replies.push({ channel, text, threadTs, by, usage }),
    },
    tickets: {
      bound: () => tickets,
      renew: (id) => {
        renewed.push(id);
        return { ok: true, expiresAt: clock.t + 3 * HOUR_MS };
      },
    },
    watches: watchStub(() => waiting, () => lapsed, watchWrites),
    jobFacts: async () => facts,
    stopWorker: async (d) => (stopped.push(d), stopResult),
    scan: async () => scan,
    ownPrs: async () => ({ prs }),
    unanswered: () => unanswered,
    runTurn: async (req) => {
      turns.push(req);
      if (flags.turnThrows) throw new Error("cut for a restart");
      // An ignored or restart-cut turn resolves as nothing, like a silent one.
      return flags.turnCut ? undefined : { text: "", ran: true, ...(flags.usage ? { usage: flags.usage } : {}) };
    },
    offsetMinutes: () => 420,
    quiet: { startHour: 22, endHour: 5 },
    prefix: "//bot",
    ...over,
  });
  return {
    coordinator, repo, journeys, clock, flags, posts, replies, updates, asked, settled, turns, renewed, stopped, watchWrites,
    set: {
      facts: (f: JobFacts | undefined) => (facts = f),
      stopResult: (ok: boolean) => (stopResult = ok),
      tickets: (t: typeof tickets) => (tickets = t),
      waiting: (w: Watch[]) => (waiting = w),
      lapsed: (w: Watch[]) => (lapsed = w),
      prs: (p: OwnPr[]) => (prs = p),
      scan: (s: typeof scan) => (scan = s),
      unanswered: (u: typeof unanswered) => (unanswered = u),
    },
  };
};

const settle = () => new Promise((r) => setTimeout(r, 10));
const journey = (s: ReturnType<typeof setup>, title: string, progress: number, updatedAt: number) => {
  const j = s.journeys.add({ title, status: "doing", area: "", channelId: "C1", threadTs: "", permalink: "", prs: [], progress, now: "", next: "", createdBy: OWNER }, updatedAt);
  return j;
};

describe("the tick settles what code can, and says so in one digest message", () => {
  test("a journey sitting at 100% is closed and the digest is posted once, signed with the configured name", async () => {
    const s = setup();
    const j = journey(s, "ship it", 100, NOON - 5 * DAY_MS);
    await s.coordinator.tick();
    expect(s.journeys.get(j.id)).toMatchObject({ status: "done", progress: 100 });
    expect(s.journeys.events(j.id).some((e) => e.actor === "coordinator")).toBe(true);
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]).toMatchObject({ by: NAME });
    expect(s.posts[0]!.text).toContain(`closed journey #${j.id}`);
    expect(s.turns).toHaveLength(0);
  });

  test("a later action edits the same message instead of posting a trail", async () => {
    const s = setup();
    journey(s, "a", 100, NOON);
    await s.coordinator.tick();
    journey(s, "b", 100, NOON);
    s.clock.t += 30 * MINUTE_MS;
    await s.coordinator.tick();
    expect(s.posts).toHaveLength(1);
    expect(s.updates).toHaveLength(1);
    expect(s.updates[0]).toMatchObject({ channel: "D1", ts: "p1", by: NAME });
    expect(s.updates[0]!.text).toContain('closed journey #2 "b"');
    expect(s.updates[0]!.text).toContain('closed journey #1 "a"');
  });

  test("a tick with nothing to do posts nothing", async () => {
    const s = setup();
    await s.coordinator.tick();
    expect(s.posts).toHaveLength(0);
    expect(s.asked).toHaveLength(0);
    expect(s.turns).toHaveLength(0);
  });

  test("a worker ticket near its end is renewed while its worker is watched, and not otherwise", async () => {
    const s = setup();
    s.set.tickets([{ id: "aaaaaaaa", dispatchId: "ctx_w1", boundAt: NOON - HOUR_MS, expiresAt: NOON + 20 * MINUTE_MS }]);
    await s.coordinator.tick();
    expect(s.renewed).toEqual([]);
    s.set.waiting([watch({ state: "waiting" })]);
    await s.coordinator.tick();
    expect(s.renewed).toEqual(["aaaaaaaa"]);
    expect(s.posts[0]!.text).toContain("renewed worker ticket aaaaaaaa for ctx_w1");
  });

  test("a ticket past its 24h life goes to the turn, once", async () => {
    const s = setup();
    s.set.waiting([watch({ state: "waiting" })]);
    s.set.tickets([{ id: "bbbbbbbb", dispatchId: "ctx_w1", boundAt: NOON - 25 * HOUR_MS, expiresAt: NOON + HOUR_MS }]);
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]!.text).toContain("ticket bbbbbbbb");
    expect(s.renewed).toEqual([]);
    s.clock.t += 30 * MINUTE_MS;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(1);
  });

  test("a lapsed worker watch is never armed again, whatever the job looks like (bug #72)", async () => {
    for (const f of [undefined, {}, { prs: ["open" as const] }]) {
      const s = setup();
      s.set.facts(f);
      s.set.lapsed([watch({ id: 4 })]);
      for (let i = 0; i < 5; i++) {
        await s.coordinator.tick();
        s.clock.t += 13 * HOUR_MS;
      }
      expect(s.watchWrites).toEqual([]);
      expect(s.stopped).toEqual([]);
      expect(s.posts).toEqual([]);
    }
  });
});

describe("coordinator stop-rearm", () => {
  test("the marked dispatch is left alone: its finished job stops nothing and says nothing, another dispatch's does", async () => {
    const s = setup();
    s.set.facts({ prs: ["merged"] });
    s.set.lapsed([watch({ id: 4 })]);
    s.coordinator.stopRearm("ctx_other");
    await s.coordinator.tick();
    expect(s.stopped).toEqual(["ctx_w1"]);
    const t = setup();
    t.set.facts({ prs: ["merged"] });
    t.set.lapsed([watch({ id: 4 })]);
    t.coordinator.stopRearm("ctx_w1");
    await t.coordinator.tick();
    expect(t.stopped).toEqual([]);
    expect(t.posts).toEqual([]);
  });
});

describe("coordinator stop-rearm during the facts read", () => {
  test("a stop-rearm made while the job facts are read still leaves the worker alone", async () => {
    const holder: { stop?: () => void } = {};
    const s = setup(NOON, {
      jobFacts: async () => {
        holder.stop?.();
        return { prs: ["merged"] };
      },
    });
    holder.stop = () => s.coordinator.stopRearm("ctx_w1");
    s.set.lapsed([watch({ id: 4 })]);
    await s.coordinator.tick();
    expect(s.stopped).toEqual([]);
    expect(s.posts).toEqual([]);
  });
});

describe("a lapsed worker watch whose work is done", () => {
  test("closes nothing new, and the idle worker is stopped so its dispatch settles", async () => {
    for (const facts of [{ prs: ["merged" as const] }, { prs: ["closed" as const] }, { journeyEnded: true }, { claimReleased: true }]) {
      const s = setup();
      s.set.facts(facts);
      s.set.lapsed([watch({ id: 4 })]);
      await s.coordinator.tick();
      expect(s.stopped).toEqual(["ctx_w1"]);
      expect(s.watchWrites).toEqual([]);
      expect(s.posts[0]!.text).toContain("the watch on worker ctx_w1 (#4) ran out and is closed for good");
      expect(s.posts[0]!.text).toContain("stopped the idle worker");
      // once a day per worker: the next tick neither asks nor stops again
      s.clock.t += HOUR_MS;
      await s.coordinator.tick();
      expect(s.stopped).toEqual(["ctx_w1"]);
    }
  });
  test("says so when Orca would not stop it", async () => {
    const s = setup();
    s.set.facts({ prs: ["merged"] });
    s.set.stopResult(false);
    s.set.lapsed([watch({ id: 4 })]);
    await s.coordinator.tick();
    expect(s.posts[0]!.text).toContain("could not stop the idle worker");
  });
  test("a dead worker or one that is already watched is left to the other steps", async () => {
    const dead = setup();
    dead.set.facts({ prs: ["merged"] });
    dead.set.lapsed([watch({ id: 5 })]);
    dead.set.scan({ ...NO_STUCK_WORK, tasks: [{ taskId: "task_1", runId: "run_1", title: "x", dispatchId: "ctx_w1", why: "terminal gone" }] });
    await dead.coordinator.tick();
    expect(dead.stopped).toEqual([]);

    const watched = setup();
    watched.set.facts({ prs: ["merged"] });
    watched.set.lapsed([watch({ id: 6 })]);
    watched.set.waiting([watch({ id: 7, state: "waiting" })]);
    await watched.coordinator.tick();
    expect(watched.stopped).toEqual([]);
  });
  test("a turn that set a new watch on the worker while the facts were read leaves nothing to stop", async () => {
    let looks = 0;
    const s = setup(NOON, {
      jobFacts: async () => ({ prs: ["merged"] }),
      // empty at the first looks, a live watch on the worker once the facts are in
      watches: { waiting: () => (looks++ < 2 ? [] : [watch({ id: 9, state: "waiting" })]), lapsedSince: () => [watch({ id: 4 })] },
    });
    await s.coordinator.tick();
    expect(s.stopped).toEqual([]);
    expect(s.posts).toEqual([]);
  });
  test("unreadable facts say nothing, so nothing is stopped", async () => {
    const s = setup(NOON, {
      jobFacts: async () => { throw new Error("gh down"); },
      watches: { waiting: () => [], lapsedSince: () => [watch({ id: 4 })] },
    });
    await s.coordinator.tick();
    expect(s.stopped).toEqual([]);
  });
});

describe("the lapse path against the real repo", () => {
  test("ticking for days over expired worker watches adds no watch row", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const repo = createWatchRepo(db);
    const T0 = NOON;
    const base = { channelId: "C1", threadTs: "1.1", slackUserId: OWNER, note: "relay the PR link", check: "bun x/orca-worker-wait.ts 'ctx_w1'", everyMs: 30_000, deadlineAt: T0, createdAt: T0 };
    const a = repo.add(base, T0);
    // Another job of the same worker: the same job twice would fold into one row (bug #105).
    const b = repo.add({ ...base, note: "relay the usage" }, T0);
    repo.settle(a.id, "expired", T0);
    repo.settle(b.id, "expired", T0);
    const writes: string[] = [];
    // the real repo underneath, with a recording rearm/add on top: old code would call them and add rows
    const watches = {
      ...watchStub(() => repo.waiting(), (since) => repo.lapsedSince(since), writes),
      rearm: (w: Watch) => (writes.push(`rearm #${w.id}`), { id: repo.add({ ...base, deadlineAt: s.clock.t + HOUR_MS }, s.clock.t).id }),
    };
    const s = setup(NOON, { watches, jobFacts: async () => ({ prs: ["open"] }) });
    for (let i = 0; i < 10; i++) {
      await s.coordinator.tick();
      s.clock.t += 13 * HOUR_MS;
    }
    expect(writes).toEqual([]);
    expect(db.query("SELECT COUNT(*) AS n FROM watches").get()).toEqual({ n: 2 });
    expect(repo.waiting()).toHaveLength(0);
  });
});

describe("the judgment turn", () => {
  test("stale journeys go to one fresh daily session in the owner's DM, held, as the owner", async () => {
    const s = setup();
    const j = journey(s, "old thing", 30, NOON - 5 * DAY_MS);
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(1);
    const req = s.turns[0]!;
    expect(req).toMatchObject({ channelId: "D1", slackUserId: OWNER, unprompted: true, hold: true, threadTs: dayThreadTs("2026-11-27") });
    expect(req.text).toContain(`journey #${j.id}`);
    expect(req.text).toContain(`You are ${NAME}`);
    // Another day is another session.
    expect(dayThreadTs("2026-11-28")).not.toBe(dayThreadTs("2026-11-27"));
  });

  test("the same stale journey is not fed again inside a day", async () => {
    const s = setup();
    journey(s, "old thing", 30, NOON - 5 * DAY_MS);
    await s.coordinator.tick();
    await settle();
    s.clock.t += 30 * MINUTE_MS;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(1);
    s.clock.t += DAY_MS;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(2);
  });

  test("red CI, a reviewer waited on, a dead worker and an unanswered thread all reach the picture", async () => {
    const s = setup();
    s.set.prs([
      { number: 11, title: "red one", url: "https://github.com/o/r/pull/11", draft: false, ci: "red", waitingOn: [], updatedAt: NOON },
      { number: 12, title: "slow one", url: "https://github.com/o/r/pull/12", draft: false, ci: "green", waitingOn: ["sam"], updatedAt: NOON - 2 * DAY_MS },
    ]);
    s.set.scan({ ...NO_STUCK_WORK, tasks: [{ taskId: "task_9", runId: "run_9", title: "dead job", dispatchId: "ctx_d9", why: "terminal gone" }] });
    s.set.unanswered([{ channelId: "C9", threadTs: "9.9", lastAt: NOON - 5 * HOUR_MS, slackUserId: OWNER }]);
    await s.coordinator.tick();
    await settle();
    const text = s.turns[0]!.text;
    expect(text).toContain("PR #11");
    expect(text).toContain("PR #12");
    expect(text).toContain("waiting on sam");
    expect(text).toContain("task task_9 (ctx_d9)");
    expect(text).toContain("thread C9 9.9");
  });

  test("an active owner thread with no open journey and no watch reaches the picture, once a day", async () => {
    const active = [
      { channelId: "D1", threadTs: "5.5", lastAt: NOON - HOUR_MS, turns: 9 }, // untracked: the work moved here
      { channelId: "D1", threadTs: "6.6", lastAt: NOON - HOUR_MS, turns: 9 }, // an open journey is linked
      { channelId: "D1", threadTs: "7.7", lastAt: NOON - HOUR_MS, turns: 9 }, // a watch is set in it
      { channelId: "D1", threadTs: "8.8", lastAt: NOON - HOUR_MS, turns: 9 }, // already in the unanswered section
      { channelId: "D1", threadTs: "9.9", lastAt: NOON - HOUR_MS, turns: 9 }, // the coordinator's own chat
      { channelId: "D1", threadTs: "1797000000.000043", lastAt: NOON - HOUR_MS, turns: 9 }, // the tick's made-up day thread
      { channelId: "D1", threadTs: "4.4", lastAt: NOON - HOUR_MS, turns: 9 }, // its journey is done: the owner is still working there, untracked
    ];
    const asked: number[] = [];
    const s = setup(NOON, { activeThreads: (_id, _since, minTurns) => (asked.push(minTurns), active) });
    s.journeys.add({ title: "linked", status: "doing", area: "", channelId: "D1", threadTs: "6.6", permalink: "", prs: [], progress: 10, now: "", next: "", createdBy: OWNER }, NOON - HOUR_MS);
    const closed = s.journeys.add({ title: "closed", status: "done", area: "", channelId: "D1", threadTs: "4.4", permalink: "", prs: [], progress: 100, now: "", next: "", createdBy: OWNER }, NOON - HOUR_MS);
    expect(closed.status).toBe("done");
    s.set.waiting([watch({ channelId: "D1", threadTs: "7.7", state: "waiting" })]);
    s.set.unanswered([{ channelId: "D1", threadTs: "8.8", lastAt: NOON - 5 * HOUR_MS, slackUserId: OWNER }]);
    s.repo.addPost("D1", "9.9", "chat", NOON);
    await s.coordinator.tick();
    await settle();
    const text = s.turns[0]!.text;
    expect(asked).toEqual([4]);
    expect(text).toContain("no open journey and no watch");
    expect(text).toContain("thread D1 5.5: 9 turns");
    expect(text).toContain("thread D1 4.4: 9 turns");
    expect(text).not.toContain("1797000000.000043: 9 turns");
    expect(text).toContain("journey move <id> --thread");
    for (const ts of ["6.6", "7.7", "9.9"]) expect(text).not.toContain(`thread D1 ${ts}:`);
    expect(text).toContain("thread D1 8.8: the owner's last message");
    expect(text).not.toContain("thread D1 8.8: 9 turns");
    // Nudged once a day, not every tick.
    s.clock.t += 2 * HOUR_MS;
    await s.coordinator.tick();
    await settle();
    expect(s.turns.map((t) => t.text).slice(1).join("")).not.toContain("9 turns");
  });

  test("without the activeThreads dep no untracked thread is looked for", async () => {
    const s = setup();
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(0);
  });

  test("quiet hours hold the turn and the first digest post, never the work code does itself", async () => {
    const s = setup(NIGHT);
    journey(s, "stale", 30, NIGHT - 5 * DAY_MS);
    journey(s, "done", 100, NIGHT);
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(0);
    expect(s.posts).toHaveLength(0);
    expect(s.repo.lines("2026-11-27").map((l) => l.text).join("\n")).toContain("closed journey");
    // Morning (10:00 on the 28th): the night's line is posted with its own day's digest, and the stale journey goes to the turn.
    s.clock.t = Date.UTC(2026, 10, 28, 3, 0, 0);
    await s.coordinator.tick();
    await settle();
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]!.text).toContain(`*${NAME}* - housekeeping digest, 2026-11-27`);
    expect(s.posts[0]!.text).toContain("closed journey");
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]!.threadTs).toBe(dayThreadTs("2026-11-28"));
  });

  test("the day turns at 05:00, not at midnight: 02:00 still belongs to the evening before", async () => {
    const s = setup(Date.UTC(2026, 10, 27, 19, 0, 0)); // 02:00 on the 28th, quiet
    await s.coordinator.act("night line");
    expect(s.repo.lines("2026-11-27").map((l) => l.text)).toEqual(["night line"]);
    expect(s.repo.lines("2026-11-28")).toEqual([]);
  });

  test("a digest that already exists keeps being edited through quiet hours (no ping)", async () => {
    const s = setup();
    journey(s, "a", 100, NOON);
    await s.coordinator.tick();
    s.clock.t = NIGHT;
    journey(s, "b", 100, NIGHT);
    await s.coordinator.tick();
    expect(s.posts).toHaveLength(1);
    expect(s.updates).toHaveLength(1);
  });

  test("while a restart drains the tick holds", async () => {
    const s = setup(NOON, { enabled: () => false });
    journey(s, "a", 100, NOON);
    await s.coordinator.tick();
    expect(s.posts).toHaveLength(0);
  });

  test("an approved blocker is handed to the turn once", async () => {
    const s = setup();
    const b = s.repo.openBlocker({ key: "k", kind: "permission", prod: false, text: "needs the staging bucket" }, NOON);
    s.repo.decide(b.id, "approved", NOON);
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]!.text).toContain("needs the staging bucket");
    s.clock.t += 30 * MINUTE_MS;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(1);
  });
});

describe("a held or failed turn loses nothing", () => {
  test("no DM to the owner: nothing is marked as fed, the same items come back next tick", async () => {
    const s = setup();
    journey(s, "old thing", 30, NOON - 5 * DAY_MS);
    s.flags.dmOpen = false;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(0);
    expect(s.repo.lastMark("nudge", "journey:1")).toBeUndefined();
    s.flags.dmOpen = true;
    s.clock.t += 30 * MINUTE_MS;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]!.text).toContain("journey #1");
  });

  test("an approval is handed over once the turn has run; a turn that throws leaves it to be fed again", async () => {
    const s = setup();
    const b = s.repo.openBlocker({ key: "k", kind: "permission", prod: false, text: "needs the staging bucket" }, NOON);
    s.repo.decide(b.id, "approved", NOON);
    s.flags.turnThrows = true;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(1);
    expect(s.repo.approvedUnhandled().map((x) => x.id)).toEqual([b.id]);
    s.flags.turnThrows = false;
    s.clock.t += 30 * MINUTE_MS;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(2);
    expect(s.turns[1]!.text).toContain("needs the staging bucket");
    expect(s.repo.approvedUnhandled()).toEqual([]);
  });

  test("a turn that was ignored or cut for a restart (it resolves as nothing) marks nothing and hands over no approval: all of it is fed again", async () => {
    const s = setup();
    journey(s, "old thing", 30, NOON - 5 * DAY_MS);
    const b = s.repo.openBlocker({ key: "k", kind: "permission", prod: false, text: "needs the bucket" }, NOON);
    s.repo.decide(b.id, "approved", NOON);
    s.flags.turnCut = true;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(1);
    expect(s.repo.lastMark("nudge", "journey:1")).toBeUndefined();
    expect(s.repo.approvedUnhandled().map((x) => x.id)).toEqual([b.id]);
    s.flags.turnCut = false;
    s.clock.t += 30 * MINUTE_MS;
    await s.coordinator.tick();
    await settle();
    expect(s.turns).toHaveLength(2);
    expect(s.turns[1]!.text).toContain("journey #1");
    expect(s.turns[1]!.text).toContain("needs the bucket");
    expect(s.repo.approvedUnhandled()).toEqual([]);
    expect(s.repo.lastMark("nudge", "journey:1")).toBeDefined();
  });

  test("a ticket already capped at its 24h life and about to lapse is replaced (fed to the turn), not renewed every tick", async () => {
    const s = setup();
    s.set.waiting([watch({ state: "waiting" })]);
    const boundAt = NOON - 23.5 * HOUR_MS;
    s.set.tickets([{ id: "cccccccc", dispatchId: "ctx_w1", boundAt, expiresAt: boundAt + 24 * HOUR_MS }]);
    await s.coordinator.tick();
    await settle();
    expect(s.renewed).toEqual([]);
    expect(s.turns[0]!.text).toContain("ticket cccccccc");
  });
});

describe("blockers: the original rule (non-prod)", () => {
  test("raised once with Approve / Reject and never again, however often the turn asks", async () => {
    const s = setup();
    const first = await s.coordinator.blocker({ key: "needs-iam", kind: "permission", text: "needs a role the owner lacks", facts: facts() });
    expect(first).toContain("raised to the owner once");
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]).toMatchObject({ ids: ["jv:coordinator:approve", "jv:coordinator:reject"], by: NAME });
    s.clock.t += 5 * DAY_MS;
    const again = await s.coordinator.blocker({ key: "needs-iam", kind: "permission", text: "needs a role the owner lacks", facts: facts() });
    expect(again).toContain("already put to the owner");
    await s.coordinator.tick();
    expect(s.asked).toHaveLength(1);
  });

  test("in quiet hours it is held, then raised by the first tick after", async () => {
    const s = setup(NIGHT);
    const out = await s.coordinator.blocker({ key: "k", kind: "decision", text: "which one?", facts: facts() });
    expect(out).toContain("quiet hours");
    expect(s.asked).toHaveLength(0);
    await s.coordinator.tick();
    expect(s.asked).toHaveLength(0);
    s.clock.t = Date.UTC(2026, 10, 28, 3, 0, 0);
    await s.coordinator.tick();
    expect(s.asked).toHaveLength(1);
  });

  test("a decided blocker is not raised again", async () => {
    const s = setup();
    await s.coordinator.blocker({ key: "k", kind: "decision", text: "which?", facts: facts() });
    s.repo.decide(1, "rejected", NOON);
    const out = await s.coordinator.blocker({ key: "k", kind: "decision", text: "which?", facts: facts() });
    expect(out).toContain("already decided");
    expect(s.asked).toHaveLength(1);
  });

  test("a blocker with no key or sentence raises nothing", async () => {
    const s = setup();
    expect(await s.coordinator.blocker({ key: "", kind: "other", text: "x", facts: facts() })).toContain("Nothing was raised");
    expect(s.asked).toHaveLength(0);
  });
});

describe("blockers: the prod rule", () => {
  test("a prod blocker is raised at once, quiet hours or not", async () => {
    const s = setup(NIGHT);
    const out = await s.coordinator.blocker({ key: "pg-full", kind: "prod-write", text: "disk is filling, needs a data purge", facts: facts({ prod: true, incident: true, dataWrite: true, reversible: true }) });
    expect(out).toContain("asked again until they act");
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]!.text).toContain("prod blocker");
  });

  test("an undecided prod blocker is asked again every re-ask span, each time a fresh message, the old one settled", async () => {
    const s = setup();
    await s.coordinator.blocker({ key: "pg-full", kind: "prod-write", text: "purge needed", facts: facts({ prod: true, dataWrite: true }) });
    s.clock.t += 10 * MINUTE_MS;
    await s.coordinator.tick();
    expect(s.asked).toHaveLength(1);
    s.clock.t += DEFAULT_PROD_REPING_MS;
    await s.coordinator.tick();
    expect(s.asked).toHaveLength(2);
    expect(s.asked[1]!.text).toContain("asked 2 times");
    expect(s.settled).toHaveLength(1);
    expect(s.settled[0]!.text).toContain("asked again below");
    // Through the night too.
    s.clock.t = NIGHT;
    await s.coordinator.tick();
    expect(s.asked).toHaveLength(3);
  });

  test("the turn calling again while it is not due is told to leave it", async () => {
    const s = setup();
    const f = facts({ prod: true, dataWrite: true });
    await s.coordinator.blocker({ key: "k", kind: "prod-write", text: "x", facts: f });
    const again = await s.coordinator.blocker({ key: "k", kind: "prod-write", text: "x", facts: f });
    expect(again).toContain("asked again on its own");
    expect(s.asked).toHaveLength(1);
  });

  test("once the owner decides, the re-asking stops", async () => {
    const s = setup();
    await s.coordinator.blocker({ key: "k", kind: "prod-write", text: "x", facts: facts({ prod: true, dataWrite: true }) });
    s.repo.decide(1, "approved", NOON);
    s.clock.t += 2 * DEFAULT_PROD_REPING_MS;
    await s.coordinator.tick();
    await settle();
    expect(s.asked).toHaveLength(1);
  });

  test("prod, urgent and low-risk: told to self-fix, nothing raised; fixed reports it in the digest and one direct DM line", async () => {
    const s = setup(NIGHT);
    const out = await s.coordinator.blocker({ key: "cache-bust", kind: "prod-write", text: "stale cache serving wrong menu", facts: facts({ prod: true, customerImpact: true, reversible: true }) });
    expect(out).toContain("self-fix");
    expect(out).toContain("coordinator fixed cache-bust");
    expect(s.asked).toHaveLength(0);
    expect(s.repo.blockerByKey("cache-bust")).toBeUndefined();

    expect(await s.coordinator.fixed("cache-bust", "flushed the menu cache, reversible")).toBe(true);
    expect(s.repo.lines("2026-11-27").map((l) => l.text).join("\n")).toContain("prod fix by me");
    // The direct line goes out at night: a prod item was touched.
    const dm = s.posts.find((p) => p.text.includes("fixed a prod item myself"));
    expect(dm).toBeDefined();
    expect(dm).toMatchObject({ by: NAME });
    expect(dm!.text).toContain("flushed the menu cache");
  });

  test("SELF_FIX=off: the same urgent low-risk prod blocker is put to the owner, no self-fix grant, and a non-prod approval is untouched", async () => {
    const s = setup(NIGHT, { selfFix: false });
    const out = await s.coordinator.blocker({ key: "cache-bust", kind: "prod-write", text: "stale cache serving wrong menu", facts: facts({ prod: true, customerImpact: true, reversible: true }) });
    expect(out).not.toContain("self-fix");
    expect(s.repo.blockerByKey("cache-bust")?.prod).toBe(true);
    expect(await s.coordinator.fixed("cache-bust", "flushed the menu cache")).toBe(false);
    const small = await s.coordinator.blocker({ key: "tidy", kind: "other", text: "rename a log line", facts: facts({ reversible: true }) });
    expect(small).toContain("approved by me");
  });

  test("fixed is refused without a self-fix the rules granted for that key, and after the grant runs out", async () => {
    const s = setup();
    expect(await s.coordinator.fixed("never-asked", "did a thing")).toBe(false);
    expect(s.posts).toHaveLength(0);
    await s.coordinator.blocker({ key: "cache-bust", kind: "prod-write", text: "stale", facts: facts({ prod: true, customerImpact: true, reversible: true }) });
    expect(await s.coordinator.fixed("other-key", "x")).toBe(false);
    s.clock.t += 7 * HOUR_MS;
    expect(await s.coordinator.fixed("cache-bust", "late")).toBe(false);
    expect(s.posts).toHaveLength(0);
  });

  test("a self-fix closes an earlier prod ask for the same key: the old message is settled and the owner is not asked all night", async () => {
    const s = setup();
    await s.coordinator.blocker({ key: "menu-cache", kind: "prod-write", text: "cache serves a stale menu", facts: facts({ prod: true, reversible: true }) });
    expect(s.asked).toHaveLength(1);
    // Later it turns urgent: low-risk and urgent, so the coordinator fixes it itself.
    const out = await s.coordinator.blocker({ key: "menu-cache", kind: "prod-write", text: "cache serves a stale menu", facts: facts({ prod: true, reversible: true, customerImpact: true }) });
    expect(out).toContain("self-fix");
    expect(s.repo.blockerByKey("menu-cache")?.state).toBe("fixed");
    expect(s.settled.map((x) => x.text).join("\n")).toContain("now fixed by me");
    expect(await s.coordinator.fixed("menu-cache", "flushed the cache")).toBe(true);
    s.clock.t = NIGHT;
    await s.coordinator.tick();
    expect(s.asked).toHaveLength(1);
    expect(s.repo.pending()).toEqual([]);
  });

  test("the same key arising again after a self-fix is a new blocker", async () => {
    const s = setup();
    const risky = facts({ prod: true, incident: true, reversible: true });
    await s.coordinator.blocker({ key: "k", kind: "prod-write", text: "first time", facts: risky });
    await s.coordinator.fixed("k", "done");
    const second = await s.coordinator.blocker({ key: "k", kind: "prod-write", text: "second time", facts: { ...risky, dataWrite: true } });
    expect(second).toContain("raised to the owner");
    expect(s.asked).toHaveLength(1);
    expect(s.repo.blockerByKey("k")).toMatchObject({ state: "pending", text: "second time" });
  });

  test("a key raised first as non-prod and then as prod is asked under the prod rule: marked prod, asked again", async () => {
    const s = setup();
    await s.coordinator.blocker({ key: "deploy-x", kind: "decision", text: "ship it?", facts: facts() });
    s.clock.t += 10 * MINUTE_MS;
    const out = await s.coordinator.blocker({ key: "deploy-x", kind: "prod-write", text: "ship it?", facts: facts({ prod: true, dataWrite: true }) });
    expect(out).toContain("raised to the owner");
    expect(s.repo.blockerByKey("deploy-x")?.prod).toBe(true);
    expect(s.asked[1]!.text).toContain("prod blocker");
    s.clock.t += DEFAULT_PROD_REPING_MS;
    await s.coordinator.tick();
    expect(s.asked).toHaveLength(3);
  });

  test("urgent but with a data write, or low-risk but not urgent, is never self-fixed", async () => {
    const s = setup();
    const risky = await s.coordinator.blocker({ key: "a", kind: "prod-write", text: "x", facts: facts({ prod: true, incident: true, reversible: true, dataWrite: true }) });
    const calm = await s.coordinator.blocker({ key: "b", kind: "prod-write", text: "y", facts: facts({ prod: true, reversible: true }) });
    expect(risky).not.toContain("self-fix");
    expect(calm).not.toContain("self-fix");
    expect(s.asked).toHaveLength(2);
  });
});

describe("act", () => {
  test("a line lands in the digest as plain text", async () => {
    const s = setup();
    await s.coordinator.act("chased <@U123> on *PR #9*");
    expect(s.posts[0]!.text).toContain("chased U123 on PR #9");
    expect(s.posts[0]!.text).not.toContain("<@");
  });
});

describe("rearmWatch: a lapsed worker watch armed again, the grant bounded by the whole chain", () => {
  const mk = () => {
    const db = new Database(":memory:");
    migrate(db);
    const w = createWatchRepo(db);
    const base = { channelId: "C1", threadTs: "1.1", slackUserId: OWNER, note: "n", check: "bun x/orca-worker-wait.ts 'ctx_w1'", everyMs: 30_000, deadlineAt: 1 };
    return { w, base };
  };
  const T0 = 1_000_000_000_000;
  const grant = { createdBy: OWNER, writeTargets: [{ channel: "C0TEAM00001" }] };

  test("a plain watch is armed again plain", () => {
    const { w, base } = mk();
    const old = w.add({ ...base, createdAt: T0 }, T0);
    const id = rearmWatch(w, old, T0 + 5 * DAY_MS);
    expect(w.get(id)).toMatchObject({ createdBy: "", writeTargets: [], parentWatchId: 0, state: "waiting" });
    expect(w.get(id)!.deadlineAt).toBe(T0 + 5 * DAY_MS + 12 * HOUR_MS);
  });

  test("a grant is carried inside the chain, with the lapsed watch as parent", () => {
    const { w, base } = mk();
    const old = w.add({ ...base, createdAt: T0, ...grant }, T0);
    // Lapsed, as every watch handed to a re-arm is: one still waiting would take the re-arm in (bug #105).
    w.settle(old.id, "expired", T0 + DAY_MS);
    const id = rearmWatch(w, old, T0 + DAY_MS);
    expect(w.get(id)).toMatchObject({ createdBy: OWNER, parentWatchId: old.id });
    expect(w.get(id)!.writeTargets).toEqual([{ channel: "C0TEAM00001" }]);
  });

  test("the 30 days are counted from the FIRST watch of the chain: re-arming again and again does not renew the grant", () => {
    const { w, base } = mk();
    const root = w.add({ ...base, createdAt: T0, ...grant }, T0);
    let cur = root;
    let now = T0;
    let carried = 0;
    // Re-arm every 10 days: the third re-arm sits past the root's 30 days.
    for (let i = 0; i < 4; i++) {
      now += 10 * DAY_MS;
      w.settle(cur.id, "expired", now);
      const id = rearmWatch(w, cur, now);
      cur = w.get(id)!;
      if (cur.createdBy) carried++;
    }
    expect(carried).toBe(2);
    expect(cur).toMatchObject({ createdBy: "", writeTargets: [], parentWatchId: 0 });
    // The last grant-carrying watch ended no later than the root's 30 days.
    const chain = [root.id + 1, root.id + 2].map((id) => w.get(id)!);
    for (const c of chain) expect(c.deadlineAt).toBeLessThanOrEqual(T0 + 30 * DAY_MS);
  });

  test("a parent that already has the most grant-holding children waiting arms the new one plain", () => {
    const { w, base } = mk();
    const old = w.add({ ...base, createdAt: T0, ...grant }, T0);
    // Five different jobs: copies of one job would fold into one child (bug #105).
    for (let i = 0; i < 5; i++) w.add({ ...base, note: `job ${i}`, createdAt: T0, ...grant, parentWatchId: old.id }, T0);
    w.settle(old.id, "expired", T0 + HOUR_MS);
    const id = rearmWatch(w, old, T0 + HOUR_MS);
    expect(w.get(id)).toMatchObject({ createdBy: "", writeTargets: [] });
  });
});

describe("a person other than the owner is stuck", () => {
  const PAL = "U0PAL000001";
  const subject = (n = 1): BlockerSubject => ({
    forUser: PAL,
    channelId: "C0TEST00001",
    threadTs: `1795000000.00000${n}`,
    permalink: `https://team.slack.com/archives/C0TEST00001/p179500000000000${n}`,
    plan: "open the PR for them",
  });
  const unblock = (s: ReturnType<typeof setup>, key: string, text: string, sub = subject()) =>
    s.coordinator.blocker({ key, kind: "unblock", text, facts: facts({ ownerDecision: true }), subject: sub });

  test("it is put to the owner as 'unblock them', with Approve / Reject, once, and the session is told to say so", async () => {
    const s = setup();
    const out = await unblock(s, "u1", "needs the staging grant");
    expect(out).toContain("raised to the owner");
    expect(out).toContain("owner was asked");
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]!.text).toContain(`<@${PAL}> is stuck: needs the staging grant. Plan: open the PR for them.`);
    expect(s.asked[0]!.text).toContain("Approve = unblock them, I continue in their thread; Reject = I tell them no");
    expect(s.asked[0]!.ids).toEqual(["jv:coordinator:approve", "jv:coordinator:reject"]);
    expect(s.asked[0]!.by).toBe(NAME);
    expect(s.repo.blockerByKey("u1")).toMatchObject({ kind: "unblock", forUser: PAL, channelId: "C0TEST00001" });
  });

  test("the same ask again is not put twice, and the session is still told the owner was asked", async () => {
    const s = setup();
    await unblock(s, "u1", "needs the staging grant");
    const again = await unblock(s, "u1", "needs the staging grant");
    expect(again).toContain("not asked twice");
    expect(again).toContain("owner was asked");
    expect(s.asked).toHaveLength(1);
  });

  test("quiet hours hold it; the tick after them puts it, once", async () => {
    const s = setup(NIGHT);
    const out = await unblock(s, "u1", "needs the staging grant");
    expect(out).toContain("quiet hours");
    expect(s.asked).toHaveLength(0);
    s.clock.t = NIGHT + 8 * HOUR_MS;
    await s.coordinator.tick();
    await s.coordinator.tick();
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]!.text).toContain(`<@${PAL}> is stuck`);
  });

  test("a rejected ask is not asked again; the session is told the owner said no", async () => {
    const s = setup();
    await unblock(s, "u1", "needs the staging grant");
    s.repo.decide(s.repo.blockerByKey("u1")!.id, "rejected", s.clock.t);
    const out = await unblock(s, "u1", "needs the staging grant");
    expect(out).toContain("rejected");
    expect(out).toContain("said no");
    expect(s.asked).toHaveLength(1);
  });

  test("the same ask made at once by several calls puts ONE message to the owner", async () => {
    const s = setup();
    const outs = await Promise.all([1, 2, 3, 4, 5].map(() => unblock(s, "u-race", "needs the staging grant")));
    expect(s.asked).toHaveLength(1);
    expect(s.repo.blockerByKey("u-race")?.raisedCount).toBe(1);
    expect(outs.filter((o) => o.startsWith("raised to the owner"))).toHaveLength(1);
    for (const o of outs) expect(o).toMatch(/owner was asked|raised to the owner/);
  });

  test("a plain blocker asked at once is raised once too, and other keys do not wait for it", async () => {
    const s = setup();
    await Promise.all([
      ...[1, 2, 3].map(() => s.coordinator.blocker({ key: "k-race", kind: "other", text: "needs a call", facts: facts({ ownerDecision: true }) })),
      unblock(s, "u-other", "needs another grant"),
    ]);
    expect(s.asked.filter((a) => a.text.includes("needs a call"))).toHaveLength(1);
    expect(s.asked.filter((a) => a.text.includes("needs another grant"))).toHaveLength(1);
  });

  test("the coordinator never approves an unblock itself, however low-risk the facts look", async () => {
    const s = setup();
    const out = await s.coordinator.blocker({
      key: "u-low",
      kind: "other",
      text: "needs a go-ahead",
      facts: facts({ reversible: true }),
      subject: subject(),
    });
    expect(out).not.toContain("approved by me");
    expect(out).toContain("raised to the owner");
    expect(s.asked).toHaveLength(1);
    expect(s.repo.blockerByKey("u-low")).toMatchObject({ kind: "unblock", state: "pending" });
  });

  test("an approved unblock is never handed to the coordinator's turn as 'go ahead as the owner'", async () => {
    const s = setup();
    await unblock(s, "u1", "needs the staging grant");
    const b = s.repo.blockerByKey("u1")!;
    s.repo.decide(b.id, "approved", s.clock.t);
    await s.coordinator.tick();
    await settle();
    expect(s.turns.join(" ")).not.toContain("blocker #");
  });

  test("an owner's own approved blocker still is", async () => {
    const s = setup();
    await s.coordinator.blocker({ key: "own", kind: "decision", text: "which one?", facts: facts() });
    s.repo.decide(s.repo.blockerByKey("own")!.id, "approved", s.clock.t);
    await s.coordinator.tick();
    await settle();
    expect(s.turns[0]!.text).toContain("go ahead as them");
  });

  test("only so many unblock asks reach the owner in a day; a repeat of one already asked is not an extra", async () => {
    const s = setup();
    for (let i = 0; i < MAX_UNBLOCKS_PER_DAY; i++) await unblock(s, `u${i}`, `need ${i}`, subject(i % 9 + 1));
    expect(s.asked).toHaveLength(MAX_UNBLOCKS_PER_DAY);
    expect(await unblock(s, "extra", "one more")).toContain("most times in a day");
    expect(s.asked).toHaveLength(MAX_UNBLOCKS_PER_DAY);
    expect(s.repo.blockerByKey("extra")).toBeUndefined();
    expect(await unblock(s, "u0", "need 0", subject(1))).toContain("not asked twice");
  });

  test("a stale journey another person asked for is marked as theirs in the picture; the owner's own is not", async () => {
    const s = setup();
    const link = "https://team.slack.com/archives/C0TEST00001/p1795000000000001";
    const theirs = s.journeys.add({ title: "their build", status: "planned", area: "", channelId: "C0TEST00001", threadTs: "1795000000.000001", permalink: link, prs: [], progress: 0, now: "", next: "", createdBy: PAL }, NOON - 5 * DAY_MS);
    const mine = journey(s, "my build", 30, NOON - 5 * DAY_MS);
    await s.coordinator.tick();
    await settle();
    const text = s.turns[0]!.text;
    const lineOf = (id: number) => text.split("\n").find((l) => l.startsWith(`- journey #${id}:`)) ?? "";
    expect(lineOf(theirs.id)).toContain("NOT the owner's own");
    expect(lineOf(theirs.id)).toContain(`--for ${PAL} --thread ${link}`);
    expect(lineOf(mine.id)).not.toContain("NOT the owner's own");
  });

  test("with no tick scheduled, quiet hours do not hold an unblock: nothing would raise it later", async () => {
    const s = setup(NIGHT, { scheduled: false });
    expect(await unblock(s, "u1", "needs the staging grant")).toContain("owner was asked");
    expect(s.asked).toHaveLength(1);
  });

  test("when the owner cannot be reached the session is not told they were asked", async () => {
    const s = setup(NOON, { slack: { postDm: async () => undefined, update: async () => {}, postDmInteractive: async () => undefined, settleInteractive: async () => {} } as never });
    const out = await unblock(s, "u1", "needs the staging grant");
    expect(out).toContain("could not be reached");
    expect(out).not.toContain("raised to the owner");
    const off = setup(NOON, { scheduled: false, slack: { postDm: async () => undefined, update: async () => {}, postDmInteractive: async () => undefined, settleInteractive: async () => {} } as never });
    expect(await unblock(off, "u1", "needs the staging grant")).toContain("ask the owner directly");
  });
});


describe("blockers: a low-risk non-prod one is approved by the coordinator, not put to the owner", () => {
  test("approved on the spot, handled, one digest line, nothing asked, and the next tick does not hand it over", async () => {
    const s = setup();
    const out = await s.coordinator.blocker({ key: "retry-lint", kind: "other", text: "retry the failed lint step", facts: facts({ reversible: true }) });
    expect(out).toContain("approved by me");
    expect(s.asked).toHaveLength(0);
    expect(s.repo.blockerByKey("retry-lint")).toMatchObject({ state: "approved" });
    expect(s.repo.approvedUnhandled()).toHaveLength(0);
    expect(s.posts[0]!.text).toContain("approved by me (non-prod, low-risk");
    await s.coordinator.tick();
    expect(s.turns).toHaveLength(0);
  });

  test("the same wall asked again is decided, not approved twice", async () => {
    const s = setup();
    await s.coordinator.blocker({ key: "retry-lint", kind: "other", text: "retry the failed lint step", facts: facts({ reversible: true }) });
    const again = await s.coordinator.blocker({ key: "retry-lint", kind: "other", text: "retry the failed lint step", facts: facts({ reversible: true }) });
    expect(again).toContain("owner already decided");
  });

  test("anything not provably low-risk still goes to the owner's buttons", async () => {
    const s = setup();
    await s.coordinator.blocker({ key: "a", kind: "other", text: "retry the failed lint step", facts: facts() });
    await s.coordinator.blocker({ key: "b", kind: "other", text: "rotate the token", facts: facts({ reversible: true }) });
    await s.coordinator.blocker({ key: "c", kind: "decision", text: "pick a vendor", facts: facts({ reversible: true }) });
    expect(s.asked).toHaveLength(3);
  });
});

describe("writer claims on the tick", () => {
  const withClaims = (ended?: (ids: readonly string[]) => Promise<ReadonlySet<string>>) => {
    const db = new Database(":memory:");
    migrate(db);
    const claims = createWriterClaimRepo(db);
    const s = setup(NOON, {
      claims: { live: claims.live, release: (id, why) => claims.release(id, why, NOON), ...(ended ? { ended } : {}) },
    });
    return { s, claims };
  };
  const take = (claims: ReturnType<typeof createWriterClaimRepo>, key: string, dispatch: string, at = NOON - HOUR_MS) => {
    const c = claims.add({ key, channelId: "C1", threadTs: "1.1", actor: OWNER, createdAt: at }, at);
    if (dispatch) claims.bind(c.id, dispatch);
    return c;
  };

  test("a claim whose worker is dead is released by the tick and reported in the digest", async () => {
    const { s, claims } = withClaims();
    take(claims, "bug:23", "ctx_dead");
    take(claims, "bug:24", "ctx_alive");
    s.set.scan({ tasks: [{ taskId: "t1", dispatchId: "ctx_dead", title: "fix", why: "worker gone" }], prs: [] } as never);
    await s.coordinator.tick();
    expect(claims.live().map((c) => c.key)).toEqual(["bug:24"]);
    expect(s.posts[0]!.text).toContain("released the claim on bug:23: its worker ctx_dead is gone");
  });

  test("a claim past its 24h bound with a live worker is released as a clock running out, not as a finished job", async () => {
    const { s, claims } = withClaims(async () => new Set());
    take(claims, "bug:40", "ctx_slow", NOON - 25 * HOUR_MS);
    await s.coordinator.tick();
    expect(claims.live()).toEqual([]);
    expect(claims.ofDispatch("ctx_slow")[0]).toMatchObject({ released: true, releasedWhy: "its 24h bound ran out" });
  });

  test("a claim whose dispatch Orca says completed is released, and only the ids still unknown are asked, once", async () => {
    const asked: (readonly string[])[] = [];
    const { s, claims } = withClaims(async (ids) => {
      asked.push(ids);
      return new Set(ids.filter((d) => d === "ctx_done"));
    });
    take(claims, "bug:29", "ctx_done");
    take(claims, "bug:30", "ctx_running");
    take(claims, "bug:31", "ctx_dead");
    take(claims, "bug:32", "", NOON - 60_000);
    s.set.scan({ tasks: [{ taskId: "t1", dispatchId: "ctx_dead", title: "fix", why: "worker gone" }], prs: [] } as never);
    await s.coordinator.tick();
    expect(claims.live().map((c) => c.key)).toEqual(["bug:30", "bug:32"]);
    expect(asked).toEqual([["ctx_done", "ctx_running"]]);
    expect(s.posts[0]!.text).toContain("released the claim on bug:29: its worker ctx_done is gone");
  });

  test("a worker Orca says exited loses its claims and its lapsed watch is left to the other steps, in the same tick", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const claims = createWriterClaimRepo(db);
    const s = setup(NOON, {
      claims: { live: claims.live, release: (id, why) => claims.release(id, why, NOON), ended: async (ids) => new Set(ids.filter((d) => d === "ctx_w1")) },
      watches: { waiting: () => [], lapsedSince: () => [watch({ id: 4 })] },
      // the released claim would read as a finished job, and stop the (already exited) worker
      jobFacts: async () => ({ claimReleased: true }),
    });
    take(claims, "bug:73", "ctx_w1");
    await s.coordinator.tick();
    expect(claims.live()).toEqual([]);
    expect(claims.ofDispatch("ctx_w1")[0]).toMatchObject({ released: true, releasedWhy: "its worker is gone" });
    expect(s.stopped).toEqual([]);
    expect(s.posts.map((p) => p.text).join("\n")).not.toContain("closed for good");
  });

  test("Orca unreachable (the check throws) releases nothing and the tick goes on", async () => {
    const { s, claims } = withClaims(async () => {
      throw new Error("orca down");
    });
    take(claims, "bug:33", "ctx_a");
    take(claims, "bug:34", "", NOON - HOUR_MS);
    await s.coordinator.tick();
    expect(claims.live().map((c) => c.key)).toEqual(["bug:33"]);
  });

  test("a claim never bound to a writer is released once it is old enough", async () => {
    const { s, claims } = withClaims();
    take(claims, "bug:25", "", NOON - HOUR_MS);
    take(claims, "bug:26", "", NOON - 60_000);
    await s.coordinator.tick();
    expect(claims.live().map((c) => c.key)).toEqual(["bug:26"]);
    expect(s.posts[0]!.text).toContain("no writer was ever started for it");
  });

  test("a ticket fix's claim bound to its PR survives the sweeps while the PR is young, and goes at the PR bound", async () => {
    const { s, claims } = withClaims();
    // older than the pending window and than any worker's ticket: neither sweep may take it
    take(claims, "branch:ticket-fix/C1-1.1", "pr:https://github.com/acme/api/pull/9", NOON - PR_CLAIM_MS + MINUTE_MS);
    await s.coordinator.tick();
    expect(claims.live().map((c) => c.key)).toEqual(["branch:ticket-fix/C1-1.1"]);
    s.clock.t += 2 * MINUTE_MS;
    await s.coordinator.tick();
    expect(claims.live()).toHaveLength(0);
    expect(s.posts[0]!.text + (s.updates.at(-1)?.text ?? "")).toContain("https://github.com/acme/api/pull/9");
  });

  test("two writers on one key are reported, once a day, and neither is released", async () => {
    const { s, claims } = withClaims();
    take(claims, "bug:27", "ctx_a");
    take(claims, "bug:27", "ctx_b");
    await s.coordinator.tick();
    expect(s.posts[0]!.text).toContain("two writers on bug:27");
    expect(claims.live()).toHaveLength(2);
    s.clock.t += 30 * MINUTE_MS;
    await s.coordinator.tick();
    const digest = s.updates.at(-1)?.text ?? s.posts[0]!.text;
    expect(digest.split("two writers on bug:27")).toHaveLength(2);
  });

  test("status lists the live claims", async () => {
    const { s, claims } = withClaims();
    take(claims, "bug:28", "ctx_a");
    expect(s.coordinator.status()).toContain("bug:28 (worker ctx_a");
  });
});

const usage = (over: Partial<FooterUsage> = {}): FooterUsage => ({
  model: "claude-sonnet-5-5", inputTokens: 1000, outputTokens: 500, cacheReadTokens: 10_000, cacheWriteTokens: 500, costUsd: 0.25, durationMs: 62_000, ...over,
});

const oneThread = (s: ReturnType<typeof setup>, id: string, at: number) =>
  s.set.unanswered([{ channelId: id, threadTs: "1.1", lastAt: at - 5 * HOUR_MS, slackUserId: OWNER }]);

describe("the digest's usage footer and language", () => {
  test("a tick that really ran puts its usage line and the day's total under the digest, Vietnamese by default", async () => {
    const s = setup(NOON, { lang: undefined });
    s.flags.usage = usage();
    oneThread(s, "C1", NOON);
    journey(s, "ship it", 100, NOON - 5 * DAY_MS);
    await s.coordinator.tick();
    await settle();
    const edit = s.updates.at(-1) ?? s.posts.at(-1)!;
    expect(edit.text).toContain(`*${NAME}* - bản tin dọn dẹp`);
    expect(edit.text).toContain("đã đóng journey");
    expect(edit.usage).toBe("claude-sonnet-5-5 · in 1k · out 500 · cache r 10k w 500 · $0.25 · 1m 2s · hôm nay 1 lượt · $0.25 · 12k token");
    expect(s.turns[0]!.text).toContain("in Vietnamese");
  });

  test("the day's total adds up across ticks and is kept in the repo (so it survives a restart)", async () => {
    const s = setup();
    s.flags.usage = usage();
    oneThread(s, "C1", NOON);
    journey(s, "ship it", 100, NOON - 5 * DAY_MS);
    await s.coordinator.tick();
    await settle();
    s.clock.t += 2 * HOUR_MS;
    s.flags.usage = usage({ costUsd: 0.5, model: "claude-opus-5-5" });
    oneThread(s, "C2", s.clock.t);
    await s.coordinator.tick();
    await settle();
    expect(s.repo.usage("2026-11-27")).toMatchObject({ ticks: 2, costUsd: 0.75, tokens: 24_000, last: { model: "claude-opus-5-5" } });
    expect(String(s.updates.at(-1)!.usage)).toContain("claude-opus-5-5");
    expect(String(s.updates.at(-1)!.usage)).toContain("today 2 ticks · $0.75 · 24k tokens");
  });

  test("a tick that did not run, or ran without reporting usage, adds nothing", async () => {
    const s = setup();
    s.flags.turnCut = true;
    s.flags.usage = usage();
    oneThread(s, "C1", NOON);
    journey(s, "ship it", 100, NOON - 5 * DAY_MS);
    await s.coordinator.tick();
    await settle();
    expect(s.repo.usage("2026-11-27")).toBeUndefined();
    expect(s.posts[0]!.usage).toBeUndefined();
    s.flags.turnCut = false;
    s.flags.usage = undefined;
    s.clock.t += HOUR_MS;
    oneThread(s, "C2", s.clock.t);
    await s.coordinator.tick();
    await settle();
    expect(s.repo.usage("2026-11-27")).toBeUndefined();
  });

  test("a blocker is asked in Vietnamese with Vietnamese buttons, and in English when configured", async () => {
    const vi = setup(NOON, { lang: undefined });
    await vi.coordinator.blocker({ key: "k", kind: "decision", text: "chọn cái nào?", facts: facts() });
    expect(vi.asked[0]!.text).toContain("vướng việc #");
    expect(vi.asked[0]!.text).toContain("Duyệt = ");
    const en = setup();
    await en.coordinator.blocker({ key: "k", kind: "decision", text: "which one?", facts: facts() });
    expect(en.asked[0]!.text).toContain("blocker #");
  });
});


describe("the owner talks to the coordinator", () => {
  const OTHER = "U0OTHER0002";
  /** A message the owner typed in their DM, in the thread of `threadTs` (its own ts when top-level). */
  const says = (text: string, threadTs: string, over: Partial<{ channelId: string; userId: string; messageTs: string }> = {}) => ({
    channelId: "D1",
    userId: OWNER,
    threadTs,
    messageTs: over.messageTs ?? threadTs,
    text,
    ...over,
  });
  /** The digest posted (ts p1), then a blocker asked (ts b2). */
  const withPosts = async () => {
    const s = setup();
    await s.coordinator.act("closed something");
    await s.coordinator.blocker({ key: "k1", kind: "decision", text: "which one?", facts: facts() });
    return s;
  };

  test("a reply under the digest goes to the coordinator's own day session, as the owner, unprompted, with no owner bit", async () => {
    const s = await withPosts();
    expect(await s.coordinator.chat(says("what are you tracking?", "p1", { messageTs: "9.9" }))).toBe(true);
    expect(s.turns).toHaveLength(1);
    const t = s.turns[0]!;
    // the same session the tick's turn uses: the made-up thread of the day, not the thread the owner wrote in
    expect(t).toMatchObject({ channelId: "D1", threadTs: dayThreadTs("2026-11-27"), slackUserId: OWNER, unprompted: true, hold: true, reportRan: true, loop: false });
    expect(t.threadTs).not.toBe("p1");
    // never the owner bit: that is `typedByActor`, which `unprompted` turns never are
    expect(t.unprompted).toBe(true);
    expect(t.text).toContain("what are you tracking?");
    expect(t.text).toContain(`You are ${NAME}`);
    expect(t.text).toContain("your digest");
  });

  test("the answer is posted in the thread the owner wrote in, signed with the configured name, with the turn's usage", async () => {
    const usage: FooterUsage = { model: "m", inputTokens: 1, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 0.01, durationMs: 5 };
    const s2 = setup(NOON, {
      runTurn: async () => ({ text: "tracking 2 journeys", ran: true, usage }),
    });
    await s2.coordinator.act("x");
    await s2.coordinator.chat(says("status?", "p1", { messageTs: "9.9" }));
    expect(s2.replies).toEqual([{ channel: "D1", text: "tracking 2 journeys", threadTs: "p1", by: NAME, usage }]);
  });

  test("a reply under a blocker goes to the coordinator, and so does one under its earlier notice after a re-ask", async () => {
    const s = await withPosts();
    const first = s.asked.length; // one notice, ts b2
    expect(first).toBe(1);
    expect(await s.coordinator.chat(says("drop it", "b2", { messageTs: "9.1" }))).toBe(true);
    // asked again: a new notice replaces the stored one, the old ts must still reach the coordinator
    s.clock.t += DEFAULT_PROD_REPING_MS + 1;
    s.repo.openBlocker({ key: "k1", kind: "decision", prod: true, text: "which one?" }, s.clock.t);
    await s.coordinator.tick();
    expect(s.asked.length).toBe(2);
    expect(await s.coordinator.chat(says("still there?", "b2", { messageTs: "9.2" }))).toBe(true);
    expect(s.turns.length).toBeGreaterThanOrEqual(2);
    expect(s.turns.at(-1)!.text).toContain("a blocker you raised");
  });

  test("a reply under the self-fix note goes to the coordinator", async () => {
    const s = setup();
    await s.coordinator.blocker({ key: "p", kind: "prod-write", text: "prod down", facts: facts({ prod: true, incident: true, reversible: true }) });
    expect(await s.coordinator.fixed("p", "rolled back")).toBe(true);
    const ts = `p${s.posts.length}`; // the direct DM line
    expect(s.repo.postKind("D1", ts)).toBe("fixed");
    expect(await s.coordinator.chat(says("thanks", ts, { messageTs: "9.1" }))).toBe(true);
  });

  test("a reply under any other message is the normal bot's: no turn, nothing posted", async () => {
    const s = await withPosts();
    expect(await s.coordinator.chat(says("hi", "123.456", { messageTs: "9.9" }))).toBe(false);
    // the same ts in another channel is not the coordinator's either
    expect(await s.coordinator.chat(says("hi", "p1", { channelId: "C9", messageTs: "9.9" }))).toBe(false);
    expect(s.turns).toHaveLength(0);
    expect(s.replies).toHaveLength(0);
  });

  test("anyone but the owner in a coordinator thread gets the normal bot", async () => {
    const s = await withPosts();
    expect(await s.coordinator.chat(says("close journey 3", "p1", { userId: OTHER, messageTs: "9.9" }))).toBe(false);
    expect(await s.coordinator.chat(says("Aide, close journey 3", "9.9", { userId: OTHER }))).toBe(false);
    expect(s.turns).toHaveLength(0);
  });

  test("a top-level message that opens with the name is the coordinator's; the name elsewhere, or inside another word, is not", async () => {
    const s = await withPosts();
    expect(await s.coordinator.chat(says("aide ơi, tình hình sao rồi?", "8.1"))).toBe(true);
    expect(await s.coordinator.chat(says("AIDE: what is blocked?", "8.2"))).toBe(true);
    expect(s.turns).toHaveLength(2);
    expect(s.turns[0]!.text).toContain("addressing you by name");
    expect(s.turns[0]!.threadTs).toBe(dayThreadTs("2026-11-27"));
    expect(await s.coordinator.chat(says("Aidean, hello", "8.3"))).toBe(false);
    expect(await s.coordinator.chat(says("ask Aide about it", "8.4"))).toBe(false);
    // a name-opening message in a normal thread (a reply, not top-level) is not it either
    expect(await s.coordinator.chat(says("Aide, hello", "100.1", { messageTs: "100.2" }))).toBe(false);
    // and not in a channel that is not the owner's DM
    expect(await s.coordinator.chat(says("Aide, hello", "8.6", { channelId: "C9" }))).toBe(false);
    expect(s.turns).toHaveLength(2);
  });

  test("a leading tag of the bot before the name, a bare name, and a bare name behind the tag all open a thread with the coordinator", async () => {
    const turns: { text: string }[] = [];
    const s = setup(NOON, { botUserId: async () => "U0BOT000001", runTurn: async (req) => (turns.push(req), { text: "here", ran: true }) });
    expect(await s.coordinator.chat(says("<@U0BOT000001> Aide, any thread dead?", "8.1"))).toBe(true);
    expect(turns.at(-1)!.text).toContain("addressing you by name");
    expect(await s.coordinator.chat(says("<@U0BOT000001>, Aide ơi", "8.2"))).toBe(true);
    expect(await s.coordinator.chat(says("Aide", "8.3"))).toBe(true);
    expect(turns.at(-1)!.text).toContain("calling you by name and nothing else");
    expect(turns.at(-1)!.text).not.toContain("The owner wrote:");
    expect(await s.coordinator.chat(says("<@U0BOT000001> Aide", "8.4"))).toBe(true);
    expect(turns).toHaveLength(4);
    expect(s.replies.map((r) => r.threadTs)).toEqual(["8.1", "8.2", "8.3", "8.4"]);
    // the replies in such a thread stay with the coordinator
    for (const ts of ["8.1", "8.3"]) expect(await s.coordinator.chat(says("and?", ts, { messageTs: `${ts}1` }))).toBe(true);
  });

  test("another person's tag in front, the name in a sentence, or a longer word is not routed, even with the bot id known", async () => {
    const s = setup(NOON, { botUserId: async () => "U0BOT000001" });
    expect(await s.coordinator.chat(says("<@U0OTHER0002> Aide, hello", "8.1"))).toBe(false);
    expect(await s.coordinator.chat(says("<@U0BOT000001> ask Aide about it", "8.2"))).toBe(false);
    expect(await s.coordinator.chat(says("<@U0BOT000001> Aidean, hello", "8.3"))).toBe(false);
    expect(await s.coordinator.chat(says("<@U0BOT000001> Aide", "8.4", { channelId: "C9" }))).toBe(false);
    expect(await s.coordinator.chat(says("<@U0BOT000001> Aide", "8.5", { userId: OTHER }))).toBe(false);
    expect(s.turns).toHaveLength(0);
  });

  test("without the bot id known the tag is not skipped, and a failing lookup does not break the plain name route", async () => {
    const s = setup(NOON, { botUserId: async () => { throw new Error("slack down"); } });
    expect(await s.coordinator.chat(says("<@U0BOT000001> Aide, hi", "8.1"))).toBe(false);
    expect(await s.coordinator.chat(says("Aide, hi", "8.2"))).toBe(true);
  });

  test("the answer to a name-opened message goes in its thread, and the thread stays the coordinator's", async () => {
    const s = setup(NOON, { runTurn: async () => ({ text: "on it", ran: true }) });
    await s.coordinator.chat(says("Aide, close journey 3", "8.1"));
    expect(s.replies).toEqual([{ channel: "D1", text: "on it", threadTs: "8.1", by: NAME, usage: undefined }]);
    expect(await s.coordinator.chat(says("and journey 4", "8.1", { messageTs: "8.2" }))).toBe(true);
  });

  test("quiet hours do not hold an owner-prompted message: they are awake if they are writing", async () => {
    const s = setup(NIGHT, { runTurn: async () => ({ text: "here", ran: true }) });
    await s.coordinator.act("late line"); // held: nothing posted at night, so seed a post by hand
    s.repo.addPost("D1", "p1", "digest", NIGHT);
    expect(await s.coordinator.chat(says("you up?", "p1", { messageTs: "9.9" }))).toBe(true);
    expect(s.replies.map((r) => r.text)).toEqual(["here"]);
  });

  test("a silent turn posts nothing; an ignored or cut turn, and a failed one, say so in the owner's language, signed", async () => {
    const s = await withPosts();
    expect(await s.coordinator.chat(says("ok", "p1", { messageTs: "9.1" }))).toBe(true); // stub answers NO_REPLY
    expect(s.replies).toHaveLength(0);
    s.flags.turnCut = true;
    expect(await s.coordinator.chat(says("ok", "p1", { messageTs: "9.2" }))).toBe(true);
    s.flags.turnCut = false;
    s.flags.turnThrows = true;
    expect(await s.coordinator.chat(says("ok", "p1", { messageTs: "9.3" }))).toBe(true);
    expect(s.replies).toHaveLength(2);
    for (const r of s.replies) {
      expect(r).toMatchObject({ threadTs: "p1", by: NAME });
      expect(r.text).toContain(NAME);
    }
  });

  test("an answer that happens to say there was no reply is posted, only real silence is not", async () => {
    const s = setup(NOON, { runTurn: async () => ({ text: "PR 140 has no reply from the reviewer yet", ran: true }) });
    s.repo.addPost("D1", "p1", "digest", NOON);
    await s.coordinator.chat(says("what about 140?", "p1", { messageTs: "9.1" }));
    expect(s.replies.map((r) => r.text)).toEqual(["PR 140 has no reply from the reviewer yet"]);
  });

  test("a restart cut: the turn carries the inbox row and nothing is posted, the row is answered again after the restart", async () => {
    const seen: unknown[] = [];
    const cut = setup(NOON, {
      runTurn: async (req) => {
        seen.push(req);
        return { text: "", ran: false, cut: true };
      },
    });
    cut.repo.addPost("D1", "p1", "digest", NOON);
    expect(await cut.coordinator.chat({ ...says("hi", "p1", { messageTs: "9.1" }), inboxRowId: 41 })).toBe(true);
    expect(seen).toMatchObject([{ inboxRowId: 41, hold: true, reportRan: true }]);
    expect(cut.replies).toHaveLength(0);
    // A row-less message never sets one.
    await cut.coordinator.chat(says("hi", "p1", { messageTs: "9.2" }));
    expect(seen[1]).not.toHaveProperty("inboxRowId");
  });

  test("the chat turn is not the tick's: it does not mark the tick as running", async () => {
    const s = await withPosts();
    await s.coordinator.chat(says("hi", "p1", { messageTs: "9.1" }));
    expect(s.coordinator.status()).toContain("a turn is not running");
  });

  test("the digest message, a blocker and a re-ask are all recorded as posts by code", async () => {
    const s = await withPosts();
    expect(s.repo.postKind("D1", "p1")).toBe("digest");
    expect(s.repo.postKind("D1", "b2")).toBe("blocker");
    expect(s.repo.postKind("D1", "zzz")).toBeUndefined();
  });
});

describe("dayHome: the real thread for a watch set in the made-up day thread (bug #105)", () => {
  const DAY = "2026-11-27";

  test("the day's digest is the home when it exists, and nothing is posted", async () => {
    const s = setup();
    s.repo.setDigest(DAY, "D1", "d9");
    expect(await s.coordinator.dayHome("D1", dayThreadTs(DAY))).toBe("d9");
    expect(s.posts).toHaveLength(0);
  });

  test("no digest yet, even at night: one empty digest is posted now and becomes the day's digest", async () => {
    const s = setup(NIGHT);
    const home = await s.coordinator.dayHome("D1", dayThreadTs(DAY));
    expect(home).toBe("p1");
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]).toMatchObject({ by: NAME });
    expect(s.repo.digest(DAY)).toEqual({ channel: "D1", ts: "p1" });
    expect(s.repo.postKind("D1", "p1")).toBe("digest");
  });

  test("watches asking at once share one post", async () => {
    const s = setup();
    const homes = await Promise.all([1, 2, 3].map(() => s.coordinator.dayHome("D1", dayThreadTs(DAY))));
    expect(homes).toEqual(["p1", "p1", "p1"]);
    expect(s.posts).toHaveLength(1);
  });

  test("the day's later digest lines edit the anchor instead of posting a second message", async () => {
    const s = setup();
    await s.coordinator.dayHome("D1", dayThreadTs(DAY));
    journey(s, "a", 100, NOON);
    await s.coordinator.tick();
    expect(s.posts).toHaveLength(1);
    expect(s.updates[0]).toMatchObject({ channel: "D1", ts: "p1" });
  });

  test("a post that throws at once leaves no stuck anchor: the next ask posts", async () => {
    let calls = 0;
    const s = setup(NOON, {
      slack: {
        // Not async: the first call throws before any await, the way a broken adapter would.
        postDm: (_u: string, _text: string) => {
          if (calls++ === 0) throw new Error("slack down");
          return Promise.resolve({ channel: "D1", ts: "p9" });
        },
        update: async () => {},
        postDmInteractive: async () => ({ channel: "D1", ts: "b1" }),
        settleInteractive: async () => {},
        openDm: async () => "D1",
        post: async () => {},
      },
    });
    expect(await s.coordinator.dayHome("D1", dayThreadTs(DAY))).toBeUndefined();
    expect(await s.coordinator.dayHome("D1", dayThreadTs(DAY))).toBe("p9");
  });

  test("a real thread, or a channel that is not the owner's DM, has no day home", async () => {
    const s = setup();
    expect(await s.coordinator.dayHome("D1", "1797601019.000200")).toBeUndefined();
    expect(await s.coordinator.dayHome("C1", dayThreadTs(DAY))).toBeUndefined();
    expect(s.posts).toHaveLength(0);
  });
});
