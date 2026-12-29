import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createCoordinator, MAX_WRITE_TARGET_ASKS_PER_DAY, type CoordinatorDeps, type WriteTargetInput } from "../../src/application/coordinator.ts";
import { decideCoordinatorPress } from "../../src/application/coordinatorApproval.ts";
import { createExtraWriteGrants } from "../../src/application/extraWriteGrants.ts";
import { COORDINATOR_APPROVE_ACTION, COORDINATOR_REJECT_ACTION, DAY_MS, parseBlockerArgs } from "../../src/domain/coordinator.ts";
import { EXTRA_GRANT_TTL_MS, type ChannelFacts } from "../../src/domain/extraWriteTarget.ts";
import { NO_STUCK_WORK } from "../../src/domain/stuckWork.ts";
import { createCoordinatorRepo } from "../../src/infrastructure/db/coordinatorRepo.ts";
import { createJourneyRepo } from "../../src/infrastructure/db/journeyRepo.ts";
import { migrate } from "../../src/infrastructure/db/schema.ts";

const OWNER = "U0OWNER0001";
/** 2026-11-27 10:00 in UTC+7: not quiet. */
const NOON = Date.UTC(2026, 10, 27, 3, 0, 0);
const PR = "https://github.com/acme/widget/pull/42";
const TEXT = `<@U0PAL00001> could you review ${PR}?`;
const TS = "1787122692.303399";

const CHANNELS: Record<string, ChannelFacts> = {
  C0DEV00001: { kind: "channel", name: "builds", member: true },
  C0TEAM00002: { kind: "channel", name: "team-web", member: true },
  C0TEAM00003: { kind: "channel", name: "team-api", member: true },
  G0TEAM00001: { kind: "group", name: "core", member: true },
  C0TEST00009: { kind: "channel", name: "prod-deploys", member: true },
  D0OWNER0001: { kind: "im" },
};

const setup = (over: Partial<CoordinatorDeps> = {}) => {
  const db = new Database(":memory:");
  migrate(db);
  const repo = createCoordinatorRepo(db);
  const clock = { t: NOON };
  const extraGrants = createExtraWriteGrants(() => clock.t);
  const posts: string[] = [];
  const asked: { text: string; ids: string[] }[] = [];
  let n = 0;
  const lookups: string[] = [];
  const turns: string[] = [];
  const coordinator = createCoordinator({
    name: "Aide",
    lang: "en",
    clock: () => clock.t,
    ownerSlackId: OWNER,
    repo,
    journeys: createJourneyRepo(db),
    slack: {
      postDm: async (_u, text) => (posts.push(text), { channel: "D1", ts: `p${++n}` }),
      update: async () => {},
      postDmInteractive: async (_u, text, actions) => (asked.push({ text, ids: actions.map((a) => a.actionId) }), { channel: "D1", ts: `b${++n}` }),
      settleInteractive: async () => {},
      post: async () => {},
      openDm: async () => "D1",
    },
    tickets: { bound: () => [], renew: () => ({ ok: false, error: "none" }) },
    watches: { waiting: () => [], lapsedSince: () => [] },
    scan: async () => NO_STUCK_WORK,
    ownPrs: async () => ({ prs: [] }),
    unanswered: () => [],
    runTurn: async (req) => void turns.push(req.text),
    offsetMinutes: () => 420,
    quiet: { startHour: 22, endHour: 5 },
    prefix: "//bot",
    channelFacts: async (id) => (lookups.push(id), CHANNELS[id]),
    extraGrants,
    ...over,
  });
  return { coordinator, repo, clock, extraGrants, posts, asked, lookups, turns };
};

const ask = (over: Partial<WriteTargetInput> = {}): WriteTargetInput => ({
  turnKey: "turn-1",
  grant: { watchId: 7, createdBy: OWNER, targets: [] },
  target: { channel: "C0TEAM00002" },
  purpose: "review",
  text: TEXT,
  channelId: "C0DEV00001",
  threadTs: "1.1",
  ...over,
});

const press = (s: ReturnType<typeof setup>, id: number, action: string) => {
  const b = s.repo.blocker(id);
  return decideCoordinatorPress(
    { repo: s.repo, clock: () => s.clock.t, ownerSlackId: OWNER, name: "Aide", lang: "en" },
    { slackUserId: OWNER, actionId: action, value: String(id), channel: b?.noticeChannel, messageTs: b?.noticeTs },
  );
};

describe("write-target: approved by the coordinator in code", () => {
  test("allow: a review request into a public channel gets a one-use grant for that turn and a digest line", async () => {
    const s = setup();
    const answer = await s.coordinator.writeTarget(ask());
    expect(answer).toStartWith("approved by me");
    expect(s.extraGrants.peek("turn-1")).toEqual({ watchId: 7, target: { channel: "C0TEAM00002" }, text: TEXT });
    expect(s.extraGrants.peek("turn-2")).toBeUndefined();
    expect(s.asked).toHaveLength(0);
    expect(s.posts.join("\n")).toContain("watch #7's turn may post once into C0TEAM00002 (top level): a review request, approved by me");
  });

  test("the grant expires after its TTL", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask());
    s.clock.t += EXTRA_GRANT_TTL_MS;
    expect(s.extraGrants.peek("turn-1")).toBeUndefined();
  });

  test("a second ask in the same turn is refused, whatever the place", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask());
    const again = await s.coordinator.writeTarget(ask({ target: { channel: "C0TEAM00003" } }));
    expect(again).toStartWith("refused: this turn already asked");
    expect(s.extraGrants.peek("turn-1")?.target.channel).toBe("C0TEAM00002");
  });

  test("two asks in parallel in one turn: only one gets anywhere", async () => {
    const s = setup();
    const [a, b] = await Promise.all([s.coordinator.writeTarget(ask()), s.coordinator.writeTarget(ask({ target: { channel: "C0TEAM00003" } }))]);
    expect([a, b].filter((x) => x.startsWith("approved by me"))).toHaveLength(1);
    expect([a, b].filter((x) => x.startsWith("refused: this turn already asked"))).toHaveLength(1);
  });

  test("one approval per watch, ever: the same watch's next turn goes to the owner", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask());
    s.clock.t += 3 * DAY_MS;
    const next = await s.coordinator.writeTarget(ask({ turnKey: "turn-2", target: { channel: "C0TEAM00003" } }));
    expect(next).toStartWith("put to the owner");
    expect(s.extraGrants.peek("turn-2")).toBeUndefined();
    expect(s.asked[0]?.text).toContain("this watch already had its one post approved by me");
  });

  test("a re-armed watch (a new id) in the same thread gets no second approval that day, but does a day later", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask());
    const child = await s.coordinator.writeTarget(ask({ turnKey: "turn-2", grant: { watchId: 8, createdBy: OWNER, targets: [] }, target: { channel: "C0TEAM00003" } }));
    expect(child).toStartWith("put to the owner");
    s.clock.t += DAY_MS;
    const later = await s.coordinator.writeTarget(ask({ turnKey: "turn-3", grant: { watchId: 9, createdBy: OWNER, targets: [] }, target: { channel: "C0TEAM00003" } }));
    expect(later).toStartWith("approved by me");
  });

  test("a place the turn already writes to asks nothing, and gives the slot back", async () => {
    const s = setup();
    expect(await s.coordinator.writeTarget(ask({ target: { channel: "C0DEV00001", threadTs: "1.1" } }))).toContain("already writes");
    expect(await s.coordinator.writeTarget(ask({ grant: { watchId: 7, createdBy: OWNER, targets: [{ channel: "C0TEAM00002" }] } }))).toContain("already set to write there");
    expect(s.extraGrants.reserve("turn-1")).toBe(true);
  });
});

describe("write-target: put to the owner", () => {
  test("private channel -> owner: a write-target blocker with the exact text and both buttons, nothing granted", async () => {
    const s = setup();
    const answer = await s.coordinator.writeTarget(ask({ target: { channel: "G0TEAM00001", threadTs: TS } }));
    expect(answer).toStartWith("put to the owner");
    expect(answer).toContain("Do not post it yourself");
    expect(s.extraGrants.peek("turn-1")).toBeUndefined();
    expect(s.asked).toHaveLength(1);
    expect(s.asked[0]?.ids).toEqual([COORDINATOR_APPROVE_ACTION, COORDINATOR_REJECT_ACTION]);
    expect(s.asked[0]?.text).toContain("the target is private or a DM");
    expect(s.asked[0]?.text).toContain(`> ${TEXT}`);
    const b = s.repo.pending()[0];
    expect(b).toMatchObject({ kind: "write-target", prod: false, watchId: 7, targetChannel: "G0TEAM00001", targetThread: TS, postText: TEXT, channelId: "C0DEV00001", threadTs: "1.1" });
  });

  test("prod -> owner, stored non-prod so it is asked once, not again and again", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask({ target: { channel: "C0TEST00009" } }));
    expect(s.asked[0]?.text).toContain("prod, alert, security or announcement");
    expect(s.repo.pending()[0]?.prod).toBe(false);
    expect(await s.coordinator.writeTarget(ask({ turnKey: "turn-2", target: { channel: "C0TEST00009" } }))).toStartWith("held: the owner was already asked");
    expect(s.asked).toHaveLength(1);
  });

  test("a watch running in a DM goes to the owner, so nothing read there flows out unasked", async () => {
    const s = setup();
    expect(await s.coordinator.writeTarget(ask({ channelId: "D0OWNER0001" }))).toStartWith("put to the owner");
  });

  test("without the grant store or channel facts nothing is approved in code", async () => {
    expect(await setup({ extraGrants: undefined }).coordinator.writeTarget(ask())).toStartWith("put to the owner");
    expect(await setup({ channelFacts: undefined }).coordinator.writeTarget(ask())).toStartWith("put to the owner");
  });

  test("a daily cap keeps a looping watch from flooding the owner", async () => {
    const s = setup();
    for (let i = 0; i < MAX_WRITE_TARGET_ASKS_PER_DAY; i++) {
      await s.coordinator.writeTarget(ask({ turnKey: `t${i}`, grant: { watchId: 100 + i, createdBy: OWNER, targets: [] }, target: { channel: "G0TEAM00001" } }));
    }
    expect(await s.coordinator.writeTarget(ask({ turnKey: "over", grant: { watchId: 999, createdBy: OWNER, targets: [] }, target: { channel: "G0TEAM00001" } }))).toStartWith("refused: the owner has been asked");
  });

  test("Approve posts exactly the stored text into the stored place, once, and tells the watch's thread", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask({ target: { channel: "G0TEAM00001", threadTs: TS } }));
    const id = s.repo.pending()[0]?.id ?? 0;
    const out = await press(s, id, COORDINATOR_APPROVE_ACTION);
    expect(out).toEqual({
      kind: "approved",
      id,
      writeTarget: {
        post: { target: { channel: "G0TEAM00001", threadTs: TS }, text: TEXT },
        notice: { channelId: "C0DEV00001", threadTs: "1.1", text: `The owner approved it: posted the message into thread \`${TS}\` in <#G0TEAM00001> (blocker #${id}).` },
      },
    });
    // Handled at the press: no tick hands it to a turn, and a second press changes nothing.
    expect(s.repo.approvedUnhandled()).toHaveLength(0);
    expect((await press(s, id, COORDINATOR_APPROVE_ACTION)).kind).toBe("decided");
  });

  test("an approved write-target row is never handed to the tick's turn, even before the press marked it handled", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask({ target: { channel: "G0TEAM00001" } }));
    const id = s.repo.pending()[0]?.id ?? 0;
    // The window between the decision and the press's own handling (or a restart in it): approved, not yet handled.
    s.repo.decide(id, "approved", s.clock.t);
    expect(s.repo.approvedUnhandled().map((b) => b.id)).toEqual([id]);
    // A pending owner thread makes sure the tick does start a turn, so the check below is not vacuous.
    s.repo.openBlocker({ key: "other-wall", kind: "other", prod: false, text: "something else" }, s.clock.t);
    s.repo.decide(s.repo.blockerByKey("other-wall")?.id ?? 0, "approved", s.clock.t);
    await s.coordinator.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(s.turns).toHaveLength(1);
    expect(s.turns[0]).toContain("something else");
    expect(s.turns[0]).not.toContain(`blocker #${id} `);
  });

  test("the press marks the row handled in the same step as the decision", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask({ target: { channel: "G0TEAM00001" } }));
    const id = s.repo.pending()[0]?.id ?? 0;
    const b = s.repo.blocker(id);
    let handledWhenSettling: number | undefined;
    await decideCoordinatorPress(
      {
        repo: s.repo,
        clock: () => s.clock.t,
        ownerSlackId: OWNER,
        name: "Aide",
        lang: "en",
        slack: { settleInteractive: async () => void (handledWhenSettling = s.repo.blocker(id)?.handledAt) },
      },
      { slackUserId: OWNER, actionId: COORDINATOR_APPROVE_ACTION, value: String(id), channel: b?.noticeChannel, messageTs: b?.noticeTs },
    );
    expect(handledWhenSettling).toBeGreaterThan(0);
  });

  test("Reject posts nothing there and tells the watch's thread no", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask({ target: { channel: "G0TEAM00001" } }));
    const id = s.repo.pending()[0]?.id ?? 0;
    const out = await press(s, id, COORDINATOR_REJECT_ACTION);
    expect(out.kind === "rejected" && out.writeTarget?.post).toBeUndefined();
    expect(out.kind === "rejected" && out.writeTarget?.notice.text).toContain("The owner said no");
  });

  test("an Approve more than a day later posts nothing", async () => {
    const s = setup();
    await s.coordinator.writeTarget(ask({ target: { channel: "G0TEAM00001" } }));
    const id = s.repo.pending()[0]?.id ?? 0;
    s.clock.t += DAY_MS + 1;
    const out = await press(s, id, COORDINATOR_APPROVE_ACTION);
    expect(out.kind === "approved" && out.writeTarget?.post).toBeUndefined();
    expect(out.kind === "approved" && out.writeTarget?.notice.text).toContain("nothing was posted");
  });

  test("a turn cannot open a write-target row through `coordinator blocker`", () => {
    expect(parseBlockerArgs(["k", "--kind", "write-target", "post it"]).ok).toBe(false);
  });
});

describe("migration v63", () => {
  test("adds the write-target columns and is safe to run again", () => {
    const db = new Database(":memory:");
    migrate(db);
    migrate(db);
    const cols = db.query<{ name: string }, []>("PRAGMA table_info(coordinator_blockers)").all().map((c) => c.name);
    expect(cols).toEqual(expect.arrayContaining(["watch_id", "target_channel", "target_thread", "post_text"]));
    expect(db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBeGreaterThanOrEqual(63);
  });
});
