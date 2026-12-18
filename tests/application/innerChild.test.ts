import { beforeEach, describe, expect, test } from "bun:test";
import type { InternalKind } from "../../src/domain/internalMessages.ts";
import { openDatabase, type DbClient } from "../../src/infrastructure/db/client.ts";
import { createSelfIssueRepo, type SelfIssueRepo } from "../../src/infrastructure/db/selfIssueRepo.ts";
import { createTurnLogRepo, type TurnLogRepo } from "../../src/infrastructure/db/turnLogRepo.ts";
import { createMessageRepo } from "../../src/infrastructure/db/messageRepo.ts";
import {
  createInnerChild,
  innerChildAutofixOn,
  steerViaRespond,
  CURSOR_MAX_AGE_MS,
  TRIAGE_EVERY_MS,
  TRIAGE_MODEL,
  type DriftDeps,
  type InnerChildDeps,
} from "../../src/application/innerChild.ts";
import { EMPTY_REPLY_FALLBACK } from "../../src/application/handleMessage.ts";
import { createDriftRepo, type DriftRepo } from "../../src/infrastructure/db/driftRepo.ts";
import { driftNudge } from "../../src/domain/voiceDrift.ts";
import { createBugReportRepo, type BugReportRepo } from "../../src/infrastructure/db/bugReportRepo.ts";
import type { LlmCompleteParams } from "../../src/application/ports.ts";

let db: DbClient;
let issues: SelfIssueRepo;
let bugReports: BugReportRepo;
let turns: TurnLogRepo;
let now: number;
let cursor: number | undefined;
let posts: { channel: string; text: string; thread?: string }[];
let fixes: { threadTs: string; text: string; slackUserId: string }[];
let triages: LlmCompleteParams[];
let triageAnswer: string;
let fixReply: () => Promise<string>;

const finding = (over: Record<string, unknown> = {}) => ({
  fingerprint: "broken-cmd",
  title: "bomb command crashes",
  severity: "bug",
  channelId: "C9",
  threadTs: "5.5",
  evidence: "TypeError",
  hint: "",
  ...over,
});

const build = (over: Partial<InnerChildDeps> = {}) =>
  createInnerChild({
    turns,
    messages: createMessageRepo(db),
    issues,
    bugReports,
    llm: {
      complete: async (p) => {
        triages.push(p);
        return triageAnswer;
      },
    },
    clock: () => now,
    channelId: "CFIX",
    ownerSlackId: "UOWNER",
    botName: () => "Bot",
    sourceDir: "/src",
    restartScript: "/src/bin/restart.sh",
    noTools: ["Bash"],
    enabled: () => true,
    autofix: () => true,
    cursor: { get: () => cursor, set: (at) => void (cursor = at) },
    post: async (channel, text, thread) => {
      posts.push({ channel, text, thread });
      return { ts: `${posts.length}.0` };
    },
    runFix: async (r) => {
      fixes.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId });
      return fixReply();
    },
    triageEveryMs: 1000,
    ...over,
  });

const file = (fingerprint: string, at: number) =>
  issues.file({ ...finding({ fingerprint }), severity: "bug" }, at);

const addTurn = (over: Partial<Parameters<TurnLogRepo["add"]>[0]> = {}) =>
  turns.add({
    runId: "r",
    channelId: "C9",
    threadTs: "5.5",
    slackUserId: "U1",
    kind: "chat",
    request: "bomb that",
    outcome: "failed",
    error: "TypeError",
    startedAt: now - 10,
    endedAt: now,
    ...over,
  });

const settle = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  db = openDatabase(":memory:");
  issues = createSelfIssueRepo(db);
  bugReports = createBugReportRepo(db);
  turns = createTurnLogRepo(db);
  now = 1_000_000;
  cursor = undefined;
  posts = [];
  fixes = [];
  triages = [];
  triageAnswer = "[]";
  fixReply = async () => "changed x\nRESULT: fixed";
});

describe("inner child", () => {
  test("the first look only sets the cursor, so history is never filed as new", async () => {
    addTurn();
    await build().tick();
    expect(cursor).toBe(now);
    expect(triages).toHaveLength(0);
  });

  test("a quiet period costs no model run", async () => {
    cursor = now - 100;
    await build().tick();
    expect(triages).toHaveLength(0);
  });

  test("a defect is announced, fixed as the owner in that thread, and reported after", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding()]);
    await build().tick();
    await settle();

    expect(triages).toHaveLength(1);
    expect(triages[0]?.policy?.disallowedTools).toEqual(["Bash"]);
    expect(posts[0]?.channel).toBe("CFIX");
    expect(posts[0]?.thread).toBeUndefined();
    expect(posts[0]?.text).toContain("bomb command crashes");
    expect(fixes).toEqual([expect.objectContaining({ threadTs: "1.0", slackUserId: "UOWNER" })]);
    expect(posts[1]?.thread).toBe("1.0");
    expect(posts[1]?.text).toContain("fixed");
    expect(issues.get(1)?.state).toBe("fixed");
  });

  test("each turn is triaged with its own reply, not a later turn's in the same thread", async () => {
    cursor = now - 1000;
    const messages = createMessageRepo(db);
    const reply = (content: string, at: number) =>
      messages.append({ channelId: "C9", slackUserId: "BOT", role: "assistant", content, threadTs: "5.5" }, at);
    addTurn({ request: "first question", outcome: "ok", error: "", startedAt: now - 900, endedAt: now - 500 });
    reply("answer to the first", now - 600);
    addTurn({ request: "second question", outcome: "ok", error: "", startedAt: now - 400, endedAt: now });
    reply("answer to the second", now - 100);
    await build({ messages }).tick();

    const sent = String(triages[0]?.messages[0]?.content);
    const first = sent.slice(sent.indexOf("first question"), sent.indexOf("second question"));
    expect(first).toContain("answer to the first");
    expect(first).not.toContain("answer to the second");
    expect(sent.slice(sent.indexOf("second question"))).toContain("answer to the second");
  });

  test("a fix run carries the self PR account split from its deps", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding()]);
    await build({ selfPrAccounts: { author: "writer", reviewer: "checker" } }).tick();
    await settle();
    expect(fixes).toHaveLength(1);
    expect(fixes[0]!.text).toContain("GitHub accounts:");
    expect(fixes[0]!.text).toContain("as `writer`");
  });

  test("the same defect is never filed twice", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding()]);
    const child = build();
    await child.tick();
    await settle();
    now += 2000;
    addTurn({ endedAt: now });
    await child.tick();
    await settle();
    expect(fixes).toHaveLength(1);
  });

  test("one fix at a time: a second finding waits for the first", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding(), finding({ fingerprint: "other" })]);
    let release: (v: string) => void = () => {};
    fixReply = () => new Promise((r) => (release = r));
    const child = build();
    await child.tick();
    expect(fixes).toHaveLength(1);
    await child.tick();
    expect(fixes).toHaveLength(1);
    release("RESULT: not fixed");
    await settle();
    expect(issues.get(1)?.state).toBe("not_fixed");
    fixReply = async () => "RESULT: fixed";
    await child.tick();
    await settle();
    expect(fixes).toHaveLength(2);
  });

  test("the daily cap holds", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding(), finding({ fingerprint: "b" })]);
    const child = build({ maxFixesPerDay: 1 });
    await child.tick();
    await settle();
    await child.tick();
    await settle();
    expect(fixes).toHaveLength(1);
    expect(issues.nextQueued()?.fingerprint).toBe("b");
  });

  test("triage files only up to the open cap and says so when it is full", async () => {
    cursor = now - 100;
    addTurn();
    const logs: string[] = [];
    const child = build({ maxOpenIssues: 2, maxFixesPerDay: 0, log: (m) => logs.push(m) });
    triageAnswer = JSON.stringify([finding(), finding({ fingerprint: "b" }), finding({ fingerprint: "c" })]);
    await child.tick();
    expect(issues.openCount()).toBe(2);
    expect(issues.get(3)).toBeUndefined();

    now += 2000;
    addTurn();
    triageAnswer = JSON.stringify([finding({ fingerprint: "d" })]);
    await child.tick();
    expect(issues.openCount()).toBe(2);
    expect(issues.get(3)).toBeUndefined();
    expect(logs.some((l) => l.includes("queue full") && l.includes("filing nothing"))).toBe(true);
  });

  // finding() sits in C9 thread 5.5
  const report = (state: "pending" | "rejected", link = "https://acme.slack.com/archives/C9/p5000005?thread_ts=5.5", issue = "bomb crashes") => {
    const r = bugReports.add({ fingerprint: `${link}|${issue}`, threadLink: link, issue, summary: "", plan: "p", reportedIn: "C9" }, now);
    if (state === "rejected") bugReports.decide(r.id, "rejected", now);
    return r;
  };

  test("a finding from a thread with a rejected bug report is not filed, others are", async () => {
    cursor = now - 100;
    addTurn();
    report("rejected");
    const logs: string[] = [];
    const child = build({ maxFixesPerDay: 0, log: (m) => logs.push(m) });
    triageAnswer = JSON.stringify([finding(), finding({ fingerprint: "other", threadTs: "9.9" })]);
    await child.tick();
    expect(issues.get(1)).toMatchObject({ fingerprint: "other" });
    expect(issues.get(2)).toBeUndefined();
    expect(logs.some((l) => l.includes("1 finding(s) skipped"))).toBe(true);
  });

  test("the triage run is shown the rejected reports as do-not-report context", async () => {
    cursor = now - 100;
    addTurn();
    report("rejected", "https://acme.slack.com/archives/C1/p1000001", "tool call dies");
    await build().tick();
    const content = triages[0]?.messages[0]?.content ?? "";
    expect(content).toContain("Rejected by the owner");
    expect(content).toContain("tool call dies");
  });

  test("a pending report does not stop filing", async () => {
    cursor = now - 100;
    addTurn();
    report("pending");
    triageAnswer = JSON.stringify([finding()]);
    await build({ maxFixesPerDay: 0 }).tick();
    expect(issues.get(1)).toMatchObject({ state: "queued" });
  });

  test("a queued issue whose thread got a rejected report is closed and never fixed", async () => {
    file("x", now);
    report("rejected");
    await build().tick();
    expect(issues.get(1)?.state).toBe("rejected");
    expect(fixes).toHaveLength(0);
    expect(issues.openCount()).toBe(0);
  });

  test("a queued issue on a thread with a pending report waits, the next one is fixed", async () => {
    file("x", now);
    issues.file({ ...finding({ fingerprint: "y", threadTs: "9.9" }), severity: "bug" }, now);
    report("pending");
    await build().tick();
    await settle();
    expect(issues.get(1)?.state).toBe("queued");
    expect(issues.get(2)?.state).toBe("fixed");
    expect(fixes).toHaveLength(1);
  });

  test("an approved report owns the fix: its thread is not filed from and a queued issue there is covered, not fixed twice", async () => {
    cursor = now - 100;
    addTurn();
    const approved = report("pending");
    bugReports.decide(approved.id, "approved", now);
    file("x", now);
    const logs: string[] = [];
    triageAnswer = JSON.stringify([finding({ fingerprint: "again" })]);
    await build({ log: (m) => logs.push(m) }).tick();
    await settle();
    expect(issues.get(1)?.state).toBe("covered");
    expect(issues.get(2)).toBeUndefined();
    expect(fixes).toHaveLength(0);
  });

  test("a pending report that is rejected later closes the held issue", async () => {
    file("x", now);
    const r = report("pending");
    const child = build();
    await child.tick();
    expect(issues.get(1)?.state).toBe("queued");
    bugReports.decide(r.id, "rejected", now);
    await child.tick();
    expect(issues.get(1)?.state).toBe("rejected");
    expect(fixes).toHaveLength(0);
  });

  test("a fix already running when the owner decides its thread is told once, not stopped", async () => {
    const child = build({ fixTimeoutMs: 10 * 60 * 1000 });
    await child.tick();
    file("x", now);
    issues.startFix(1, "CFIX", "7.0", now);
    report("rejected");
    await child.tick();
    await child.tick();
    const warnings = posts.filter((p) => p.thread === "7.0" && p.text.includes("rejected a bug report"));
    expect(warnings).toHaveLength(1);
    expect(issues.get(1)?.state).toBe("fixing");
  });

  test("an old rejected report is checked however many came after it", async () => {
    cursor = now - 100;
    addTurn();
    report("rejected");
    for (let i = 0; i < 60; i++) report("rejected", `https://acme.slack.com/archives/C8/p${1000000 + i}`, `other ${i}`);
    triageAnswer = JSON.stringify([finding()]);
    await build({ maxFixesPerDay: 0 }).tick();
    expect(issues.get(1)).toBeUndefined();
  });

  test("an issue being fixed counts as open, a finished one frees its place", async () => {
    cursor = now - 100;
    addTurn();
    file("x", now);
    issues.startFix(1, "CFIX", "7.0", now);
    file("y", now);
    expect(issues.openCount()).toBe(2);
    issues.settle(1, "fixed", now);
    expect(issues.openCount()).toBe(1);

    triageAnswer = JSON.stringify([finding({ fingerprint: "a" }), finding({ fingerprint: "b" })]);
    await build({ maxOpenIssues: 2, maxFixesPerDay: 0 }).tick();
    expect(issues.openCount()).toBe(2);
  });

  test("a queued issue past the age limit is closed as stale, kept, and frees room", async () => {
    const day = 24 * 60 * 60 * 1000;
    const logs: string[] = [];
    const child = build({ staleAfterMs: 7 * day, maxFixesPerDay: 0, log: (m) => logs.push(m) });
    // The first tick after a boot writes off any fix still marked running.
    await child.tick();
    file("old", now - 8 * day);
    file("new", now - day);
    file("busy", now);
    issues.startFix(3, "CFIX", "7.0", now);
    await child.tick();

    expect(issues.get(1)?.state).toBe("stale");
    expect(issues.get(1)?.updatedAt).toBe(now);
    expect(issues.get(2)?.state).toBe("queued");
    expect(issues.get(3)?.state).toBe("fixing");
    expect(issues.openCount()).toBe(2);
    expect(logs).toContain("closed 1 stale issue(s): #1");
    // The fingerprint stays on file, so the same defect is not refiled as new.
    expect(file("old", now)).toBeUndefined();
  });

  test("pruning when nothing is stale does nothing", async () => {
    file("a", now);
    await build({ maxFixesPerDay: 0 }).tick();
    expect(issues.get(1)?.state).toBe("queued");
    expect(issues.get(1)?.updatedAt).toBe(now);
  });

  test("its own fix threads are never triaged", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding()]);
    const child = build();
    await child.tick();
    await settle();
    triages = [];
    now += 2000;
    addTurn({ channelId: "CFIX", threadTs: "1.0", endedAt: now });
    await child.tick();
    expect(triages).toHaveLength(0);
  });

  test("a fix run that throws is settled failed and said so", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding()]);
    fixReply = async () => {
      throw new Error("boom");
    };
    await build().tick();
    await settle();
    expect(issues.get(1)?.state).toBe("failed");
    expect(posts.at(-1)?.text).toContain("boom");
  });

  test("a fix left running by a previous process is written off on boot", async () => {
    issues.file({ ...finding(), severity: "bug" }, now);
    issues.startFix(1, "CFIX", "7.0", now);
    cursor = now;
    await build().tick();
    expect(issues.get(1)?.state).toBe("failed");
    expect(posts[0]?.text).toContain("restart");
  });

  test("an unposted announcement leaves the issue queued", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding()]);
    await build({ post: async () => undefined }).tick();
    expect(fixes).toHaveLength(0);
    expect(issues.get(1)?.state).toBe("queued");
  });

  test("triage runs on the cheap model by default, and on the setting's model when set", async () => {
    cursor = now - 100;
    addTurn();
    await build().tick();
    expect(triages[0]?.policy?.model).toBe(TRIAGE_MODEL);
    expect(TRIAGE_MODEL).toBe("claude-haiku-4-5-20251001");
    let model: string | undefined = "claude-sonnet-x";
    const child = build({ model: () => model });
    now += 5000;
    addTurn();
    await child.tick();
    expect(triages[1]?.policy?.model).toBe("claude-sonnet-x");
    model = "  ";
    now += 5000;
    addTurn();
    await child.tick();
    expect(triages[2]?.policy?.model).toBe(TRIAGE_MODEL);
  });

  test("triage defaults to every 30 minutes", async () => {
    expect(TRIAGE_EVERY_MS).toBe(30 * 60 * 1000);
    const child = build({ triageEveryMs: undefined });
    now = 10_000_000;
    cursor = now - 100;
    addTurn();
    await child.tick();
    now += 29 * 60 * 1000;
    addTurn();
    await child.tick();
    expect(triages).toHaveLength(1);
    now += 2 * 60 * 1000;
    addTurn();
    await child.tick();
    expect(triages).toHaveLength(2);
  });

  test("a cursor older than 6h jumps to now instead of reading the backlog", async () => {
    cursor = now - CURSOR_MAX_AGE_MS - 1;
    addTurn({ endedAt: now - 1000, startedAt: now - 1010 });
    const logs: string[] = [];
    await build({ log: (m) => logs.push(m) }).tick();
    expect(cursor).toBe(now);
    expect(triages).toHaveLength(0);
    expect(logs.some((l) => l.includes("older than 6h"))).toBe(true);
  });

  test("a cursor just inside 6h is still read", async () => {
    cursor = now - CURSOR_MAX_AGE_MS + 1000;
    addTurn();
    await build().tick();
    expect(triages).toHaveLength(1);
  });

  test("autofix off: findings are filed queued and no fix is ever started", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding()]);
    const child = build({ autofix: () => false });
    await child.tick();
    await settle();
    expect(issues.get(1)?.state).toBe("queued");
    expect(fixes).toHaveLength(0);
    expect(posts).toHaveLength(0);
    expect(issues.queuedCount()).toBe(1);
  });

  test("autofix absent means off; turning it on starts the queued issue", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding()]);
    let on = false;
    const child = build({ autofix: () => on });
    await child.tick();
    await settle();
    expect(fixes).toHaveLength(0);
    on = true;
    await child.tick();
    await settle();
    expect(fixes).toHaveLength(1);
  });

  test("the fix daily cap defaults to 2", async () => {
    cursor = now - 100;
    addTurn();
    triageAnswer = JSON.stringify([finding(), finding({ fingerprint: "b" }), finding({ fingerprint: "c" })]);
    const child = build();
    for (let i = 0; i < 4; i++) {
      await child.tick();
      await settle();
    }
    expect(fixes).toHaveLength(2);
    expect(issues.queuedCount()).toBe(1);
  });

  test("off means off", async () => {
    cursor = now - 100;
    addTurn();
    await build({ enabled: () => false }).tick();
    expect(triages).toHaveLength(0);
  });
});

describe("inner child: voice drift", () => {
  let events: DriftRepo;
  let steers: { channelId: string; threadTs: string; slackUserId: string; text: string }[];
  let steerReply: () => Promise<{ text: string; ts?: string }>;
  let activity: { event: string; data: Record<string, unknown> }[];
  let slackThread: { ts: string; own: boolean; text: string }[];

  beforeEach(() => {
    events = createDriftRepo(db);
    steers = [];
    steerReply = async () => ({ text: "the date was wrong, it is tuesday", ts: "9.9" });
    activity = [];
    slackThread = [];
  });

  const drift = (over: Partial<DriftDeps> = {}): DriftDeps => ({
    events,
    logChannel: () => "CLOG",
    replies: async () => slackThread,
    steer: async (r) => {
      steers.push(r);
      return steerReply();
    },
    activity: (event, data) => void activity.push({ event, data }),
    ...over,
  });

  /** A finished chat turn in C9/5.5 whose stored reply is `content`. */
  const drifted = (content: string, over: Partial<Parameters<TurnLogRepo["add"]>[0]> = {}) => {
    const channelId = over.channelId ?? "C9";
    const threadTs = over.threadTs ?? "5.5";
    const endedAt = over.endedAt ?? now;
    createMessageRepo(db).append(
      { channelId, slackUserId: "BOT", role: "assistant", content, threadTs },
      endedAt - 1,
    );
    addTurn({ outcome: "ok", error: "", request: "when is the release", startedAt: endedAt - 10, endedAt, ...over });
  };

  test("a capital start is steered in its thread as that person, logged, never posted there", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    slackThread = [{ ts: `${(now - 5) / 1000}`, own: true, text: "The release is on monday" }];
    await build({ drift: drift() }).tick();
    await settle();

    expect(steers).toHaveLength(1);
    expect(steers[0]).toMatchObject({ channelId: "C9", threadTs: "5.5", slackUserId: "U1" });
    expect(steers[0]?.text).toContain('"The release is on monday"');
    // Nothing the inner child posted went to the drifted thread.
    expect(posts.every((p) => p.channel === "CLOG")).toBe(true);
    expect(posts[0]?.text).toContain("drift #1");
    expect(posts[0]?.text).toContain(steers[0]?.text ?? "missing");
    expect(posts[0]?.text).toContain(`p${String((now - 5) / 1000).replace(".", "")}`);
    // The follow-up lands in the log message's thread with a link to the correction.
    expect(posts[1]?.thread).toBe(posts[0] ? "1.0" : "");
    expect(posts[1]?.text).toContain("correction");
    expect(posts[1]?.text).toContain("p99");

    const row = events.get(1);
    expect(row).toMatchObject({
      channelId: "C9",
      threadTs: "5.5",
      rules: "capital",
      excerpt: "The release is on monday",
      logChannel: "CLOG",
      logTs: "1.0",
      outcome: "corrected",
      followUpText: "the date was wrong, it is tuesday",
      followUpTs: "9.9",
    });
    expect(row?.nudge).toBe(steers[0]?.text ?? "");
    expect(activity.map((a) => a.event)).toEqual(["inner_child_drift", "inner_child_drift_followup"]);
  });

  test("drift is never filed as a self-fix issue", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    await build({ drift: drift() }).tick();
    await settle();
    expect(issues.nextQueued()).toBeUndefined();
    expect(fixes).toHaveLength(0);
  });

  test("a clean reply is not steered", async () => {
    cursor = now - 100;
    drifted("the release is on monday");
    await build({ drift: drift() }).tick();
    await settle();
    expect(steers).toHaveLength(0);
    expect(events.steering()).toHaveLength(0);
  });

  test("a silence answer is logged as no change, an empty one as no reply", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    steerReply = async () => ({ text: "nothing to add" });
    await build({ drift: drift() }).tick();
    await settle();
    expect(events.get(1)?.outcome).toBe("no_change");
    expect(posts.at(-1)?.text).toContain("no change needed");

    now += 2000;
    drifted("Another one", { threadTs: "6.6" });
    steerReply = async () => ({ text: "" });
    const child = build({ drift: drift() });
    await child.tick();
    await settle();
    expect(events.get(2)?.outcome).toBe("no_reply");
  });

  test("a steer that throws is settled failed and said so in the log thread", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    steerReply = async () => {
      throw new Error("boom");
    };
    await build({ drift: drift() }).tick();
    await settle();
    expect(events.get(1)?.outcome).toBe("failed");
    expect(posts.at(-1)?.text).toContain("boom");
  });

  test("the same drifted reply is nudged once, even if it is seen again", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    slackThread = [{ ts: `${(now - 5) / 1000}`, own: true, text: "The release is on monday" }];
    await build({ drift: drift() }).tick();
    await settle();
    // Read again (a cursor reset): same channel + reply ts, so no second nudge.
    cursor = now - 100;
    await build({ drift: drift() }).tick();
    await settle();
    expect(steers).toHaveLength(1);
  });

  test("one nudge per thread per batch, for its newest drifted reply", async () => {
    cursor = now - 1000;
    drifted("The old one", { startedAt: now - 900, endedAt: now - 800 });
    drifted("The new one");
    await build({ drift: drift() }).tick();
    await settle();
    expect(steers).toHaveLength(1);
    expect(steers[0]?.text).toContain("The new one");
  });

  test("a thread with a nudge still open is not nudged again", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    steerReply = () => new Promise(() => {});
    const child = build({ drift: drift() });
    await child.tick();
    now += 2000;
    drifted("Another slip");
    await child.tick();
    expect(steers).toHaveLength(1);
  });

  test("the daily cap holds", async () => {
    cursor = now - 100;
    drifted("One", { threadTs: "1.1" });
    drifted("Two", { threadTs: "2.2" });
    drifted("Three", { threadTs: "3.3" });
    await build({ drift: drift({ maxPerDay: 2 }) }).tick();
    await settle();
    expect(steers).toHaveLength(2);
  });

  test("a triage starts at most 2 nudges, the rest wait unsteered", async () => {
    cursor = now - 100;
    drifted("One", { threadTs: "1.1" });
    drifted("Two", { threadTs: "2.2" });
    drifted("Three", { threadTs: "3.3" });
    drifted("Four", { threadTs: "4.4" });
    const logs: string[] = [];
    await build({ drift: drift(), log: (m) => logs.push(m) }).tick();
    await settle();
    expect(steers).toHaveLength(2);
    expect(logs.some((l) => l.includes("2 nudges this run"))).toBe(true);
  });

  test("the nudge daily cap defaults to 4", async () => {
    cursor = now - 100;
    for (let n = 1; n <= 3; n++) {
      drifted(`Batch one ${n}`, { threadTs: `${n}.1` });
    }
    const child = build({ drift: drift() });
    await child.tick();
    await settle();
    now += 2000;
    for (let n = 4; n <= 6; n++) {
      drifted(`Batch two ${n}`, { threadTs: `${n}.1`, endedAt: now, startedAt: now - 10 });
    }
    await child.tick();
    await settle();
    now += 2000;
    drifted("Batch three", { threadTs: "9.1", endedAt: now, startedAt: now - 10 });
    await child.tick();
    await settle();
    expect(steers).toHaveLength(4);
  });

  test("never steers itself: its own channel, the log channel, its fix threads, or a nudge's reply", async () => {
    cursor = now - 100;
    drifted("Own channel", { channelId: "CFIX", threadTs: "1.0" });
    drifted("Log channel", { channelId: "CLOG", threadTs: "2.0" });
    issues.file({ ...finding({ fingerprint: "f" }), severity: "bug" }, now);
    issues.startFix(1, "CX", "3.0", now);
    drifted("Fix thread", { channelId: "CX", threadTs: "3.0" });
    drifted("Still Capital after the nudge", { request: driftNudge([{ rule: "capital", excerpt: "x" }]) });
    await build({ drift: drift() }).tick();
    await settle();
    expect(steers).toHaveLength(0);
  });

  test("failed turns and non-chat turns are not judged for drift", async () => {
    cursor = now - 100;
    drifted("The error", { outcome: "failed", threadTs: "1.1" });
    drifted("The workflow step", { kind: "workflow", threadTs: "2.2" });
    await build({ drift: drift() }).tick();
    await settle();
    expect(steers).toHaveLength(0);
  });

  test("a language mismatch from the triage is steered, other turns' numbers are checked", async () => {
    cursor = now - 100;
    drifted("the release is on monday");
    triageAnswer = JSON.stringify([
      { drift: "language", turn: 1, excerpt: "the release" },
      { drift: "language", turn: 7, excerpt: "no such turn" },
    ]);
    await build({ drift: drift() }).tick();
    await settle();
    expect(steers).toHaveLength(1);
    expect(steers[0]?.text).toContain("different language");
    expect(events.get(1)?.rules).toBe("language");
    expect(String(triages[0]?.system)).toContain('"drift":"language"');
  });

  test("the cheap checks still steer when the triage model fails", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    const child = build({
      drift: drift(),
      llm: {
        complete: async () => {
          throw new Error("model down");
        },
      },
    });
    await child.tick();
    await settle();
    expect(steers).toHaveLength(1);
  });

  test("no log channel means no drift steering", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    await build({ drift: drift({ logChannel: () => "" }) }).tick();
    await settle();
    expect(steers).toHaveLength(0);
    expect(events.steering()).toHaveLength(0);
  });

  test("a log message that does not post means no nudge", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    await build({ drift: drift(), post: async () => undefined }).tick();
    await settle();
    expect(steers).toHaveLength(0);
    expect(events.get(1)?.outcome).toBe("failed");
  });

  test("the off switch covers drift too", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    await build({ drift: drift(), enabled: () => false }).tick();
    expect(steers).toHaveLength(0);
  });

  test("a nudge left open by a previous process is closed on boot, in its log thread", async () => {
    const e = events.record(
      { channelId: "C9", threadTs: "5.5", replyKey: "C9:m1", replyTs: "", rules: "capital", excerpt: "X", nudge: "n" },
      now,
    );
    events.setLog(e?.id ?? 0, "CLOG", "4.0");
    cursor = now;
    await build({ drift: drift() }).tick();
    expect(events.get(1)?.outcome).toBe("no_reply");
    expect(posts[0]).toMatchObject({ channel: "CLOG", thread: "4.0" });
    expect(posts[0]?.text).toContain("no reply");
  });

  test("a turn that answers after it was written off says nothing more", async () => {
    cursor = now - 100;
    drifted("The release is on monday");
    let release: (v: { text: string; ts?: string }) => void = () => {};
    steerReply = () => new Promise((r) => (release = r));
    const child = build({ drift: drift() });
    await child.tick();
    now += 3 * 60 * 60 * 1000;
    await child.tick();
    expect(events.get(1)?.outcome).toBe("no_reply");
    const before = posts.length;
    release({ text: "late correction", ts: "8.8" });
    await settle();
    expect(events.get(1)?.outcome).toBe("no_reply");
    expect(posts).toHaveLength(before);
  });
});

describe("steerViaRespond", () => {
  const req = { channelId: "C9", threadTs: "5.5", slackUserId: "U1", text: "inner child drift check: x" };
  const make = (result: { kind: string; text?: string; trigger?: InternalKind }, over: { allowed?: boolean } = {}) => {
    const runs: unknown[] = [];
    const posted: { channel: string; text: string; thread: string; trigger?: InternalKind }[] = [];
    const steer = steerViaRespond({
      run: async (r) => {
        runs.push(r);
        return result;
      },
      post: async (channel, text, thread, trigger) => {
        posted.push({ channel, text, thread, ...(trigger ? { trigger } : {}) });
        return { ts: "7.7" };
      },
      allowed: () => over.allowed ?? true,
    });
    return { steer, runs, posted };
  };

  test("a real answer is posted in the thread and its ts returned", async () => {
    const { steer, posted } = make({ kind: "reply", text: "the date was wrong" });
    expect(await steer(req)).toEqual({ text: "the date was wrong", ts: "7.7" });
    expect(posted).toEqual([{ channel: "C9", text: "the date was wrong", thread: "5.5" }]);
  });

  test("the trigger the turn reported goes on to the post, so the nudge reply is footed `triggered by nudge`", async () => {
    const { steer, posted } = make({ kind: "reply", text: "the date was wrong", trigger: "nudge" });
    await steer(req);
    expect(posted).toEqual([{ channel: "C9", text: "the date was wrong", thread: "5.5", trigger: "nudge" }]);
  });

  test("the empty-reply placeholder and a silence note post nothing and read as no change", async () => {
    for (const text of [EMPTY_REPLY_FALLBACK, "nothing to add"]) {
      const { steer, posted } = make({ kind: "reply", text });
      expect(await steer(req)).toEqual({ text: "nothing to add" });
      expect(posted).toHaveLength(0);
    }
  });

  test("a refusal or an ignored turn posts nothing", async () => {
    for (const r of [{ kind: "denied", text: "you need access" }, { kind: "ignored" }]) {
      const { steer, posted } = make(r);
      expect(await steer(req)).toEqual({ text: "" });
      expect(posted).toHaveLength(0);
    }
  });

  test("a person no longer allowed is not run at all", async () => {
    for (const over of [{ allowed: false }]) {
      const { steer, runs, posted } = make({ kind: "reply", text: "x" }, over);
      expect(await steer(req)).toEqual({ text: "" });
      expect(runs).toHaveLength(0);
      expect(posted).toHaveLength(0);
    }
  });
});

describe("innerChildAutofixOn", () => {
  test("on only when the setting is on and SELF_FIX is not off", () => {
    expect(innerChildAutofixOn(true, " On ")).toBe(true);
    expect(innerChildAutofixOn(true, "off")).toBe(false);
    expect(innerChildAutofixOn(true, undefined)).toBe(false);
    expect(innerChildAutofixOn(false, "on")).toBe(false);
  });
});
