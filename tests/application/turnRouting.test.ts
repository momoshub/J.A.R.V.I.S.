import { describe, expect, test } from "bun:test";
import { openDatabase, type DbClient } from "../../src/infrastructure/db/client.ts";
import { createUserRepo } from "../../src/infrastructure/db/userRepo.ts";
import { createMessageRepo } from "../../src/infrastructure/db/messageRepo.ts";
import { createThreadSessionRepo } from "../../src/infrastructure/db/threadSessionRepo.ts";
import { createJourneyRepo } from "../../src/infrastructure/db/journeyRepo.ts";
import { handleMessage, type HandleMessageDeps, type InboundMessage } from "../../src/application/handleMessage.ts";
import type { LlmCompleteParams, LlmUsage } from "../../src/application/ports.ts";
import type { SlackAdminPort, SlackMessage } from "../../src/application/slackAdmin.ts";
import { RESTART_STOPPER } from "../../src/application/runRegistry.ts";
import { DEFAULT_TURN_ROUTES, parseTurnRoutes, refusedEscalationNote, type TurnRouting } from "../../src/domain/turnRouting.ts";

const OWNER = "U0OWNER0001";
const THREAD = "500.1";

const slackMsg = (ts: string, text: string, own = false): SlackMessage => ({
  ts,
  userId: own ? "UBOT" : OWNER,
  text,
  userName: "",
  replyCount: 0,
  own,
  mentionsBot: false,
});

const slack = (thread: () => SlackMessage[]): SlackAdminPort => ({
  listConversations: async () => [],
  history: async () => ({ messages: [] }),
  replies: async () => thread(),
  update: async () => {},
  remove: async () => {},
  post: async () => {},
  postDm: async () => undefined,
  postDmInteractive: async () => undefined,
  postInteractive: async () => undefined,
  postMenu: async () => undefined,
  settleInteractive: async () => {},
  addReactions: async () => 0,
  botUserId: async () => "UBOT",
  resolveNames: async () => ({}),
});

const usageOf = (ctx: number): LlmUsage => ({
  model: "m",
  inputTokens: 0,
  outputTokens: 10,
  cacheReadTokens: ctx,
  cacheWriteTokens: 0,
  costUsd: 0,
  durationMs: 1,
  calls: 1,
});

const ROUTING_ON: TurnRouting = { on: true, routes: parseTurnRoutes(DEFAULT_TURN_ROUTES), freshRecent: 2, sessionBudgetTokens: 250_000 };

/** One answer per call, in order; each call is seen with its params. `tools` makes that call report a tool step first. */
type Script = { readonly reply: string; readonly ctx?: number; readonly tools?: number; readonly silent?: boolean; readonly abort?: AbortController };

let db: DbClient;
const setup = (script: Script[], routing?: TurnRouting) => {
  db = openDatabase(":memory:");
  const calls: LlmCompleteParams[] = [];
  let t = 1000;
  let n = 0;
  const thread: SlackMessage[] = [slackMsg("500.1", "start the fix"), slackMsg("500.2", "on it", true)];
  const deps: HandleMessageDeps = {
    users: createUserRepo(db),
    messages: createMessageRepo(db),
    clock: () => t++,
    ownerSlackId: OWNER,
    contextWindow: 10,
    threadSessions: createThreadSessionRepo(db),
    journeys: createJourneyRepo(db),
    newSessionId: () => `sess-${++n}`,
    toolPolicy: () => ({ skipPermissions: true, model: "opus" }),
    slack: slack(() => thread),
    ...(routing ? { turnRouting: routing } : {}),
    llm: {
      complete: async (p) => {
        calls.push(p);
        const step = script[calls.length - 1] ?? { reply: "ok" };
        for (let i = 0; i < (step.tools ?? 0); i++) {
          p.onEvent?.({ type: "tool", id: `t${i}`, title: "Bash", status: "in_progress" });
          p.onBashCommand?.("gh pr comment 1 --body hi");
        }
        const u = usageOf(step.ctx ?? 50_000);
        if (!step.silent) p.onEvent?.({ type: "usage", usage: u });
        p.onUsage?.(u);
        step.abort?.abort(RESTART_STOPPER);
        return step.reply;
      },
    },
  };
  const say = async (text: string, extra: Partial<InboundMessage> = {}, ts = `5${String(thread.length).padStart(2, "0")}.9`) => {
    thread.push(slackMsg(ts, text));
    return handleMessage(deps, { channelId: "C1", slackUserId: OWNER, text, threadTs: THREAD, messageTs: ts, ...extra });
  };
  return { deps, calls, say, thread };
};

const handBack = { trigger: "watch" as const, unprompted: true, keepSession: true };

describe("turn routing off (the default)", () => {
  test("a hand-back resumes the thread's session on the role's model, and its usage says so", async () => {
    const { deps, calls, say } = setup([{ reply: "started" }, { reply: "merged" }]);
    await say("fix it");
    await say("[watch] PR merged", handBack);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.session).toEqual({ id: "sess-1", resume: true, name: `jarvis-C1-${THREAD}` });
    expect(calls[1]?.policy?.model).toBe("opus");
    expect(calls[0]?.bill).toMatchObject({ turnKind: "person", contextMode: "cold" });
    expect(calls[1]?.bill).toMatchObject({ turnKind: "watch", contextMode: "resume" });
    expect(deps.threadSessions?.find("C1", THREAD, "full")?.ctxTokens).toBe(50_000);
  });

  test("a session past any budget is never rotated", async () => {
    const { calls, say } = setup([{ reply: "a", ctx: 900_000 }, { reply: "b" }]);
    await say("fix it");
    await say("and now?");
    expect(calls[1]?.session).toMatchObject({ id: "sess-1", resume: true });
  });
});

describe("turn routing on", () => {
  test("a watch hand-back runs fresh: small window, routed model, unnamed throwaway session, thread session untouched", async () => {
    const { deps, calls, say } = setup([{ reply: "started" }, { reply: "PR merged, all green." }], ROUTING_ON);
    deps.journeys?.add({ title: "Fix the bug", status: "doing", area: "", channelId: "C1", threadTs: THREAD, permalink: "", prs: [], progress: 0, now: "PR open", next: "merge", createdBy: OWNER }, 1);
    await say("fix it");
    const before = deps.threadSessions?.find("C1", THREAD, "full");
    const res = await say("[watch] PR merged", handBack);
    expect(res).toMatchObject({ kind: "reply", text: "PR merged, all green." });
    const fresh = calls[1]!;
    expect(fresh.session).toEqual({ id: "sess-2", resume: false });
    expect(fresh.policy?.model).toBe("sonnet");
    expect(fresh.bill).toMatchObject({ turnKind: "watch", contextMode: "fresh" });
    const last = fresh.messages[fresh.messages.length - 1]!.content;
    expect(last).toContain("[small context]");
    expect(last).toContain("Fix the bug");
    expect(fresh.messages.length).toBeLessThanOrEqual(2);
    // the thread's own session is as it was, except for the carry its next run is handed (the hand-back is not in Slack)
    const { carry, ...after } = deps.threadSessions?.find("C1", THREAD, "full") ?? {};
    expect(after).toEqual(before ?? {});
    expect(carry).toContain("[watch] PR merged");
  });

  test("ESCALATE before any tool call re-runs the turn on the full session and the turn's own model, and is recorded", async () => {
    const { deps, calls, say } = setup([{ reply: "started" }, { reply: "ESCALATE: need the plan from earlier" }, { reply: "Merged; next is the deploy." }], ROUTING_ON);
    await say("fix it");
    const res = await say("[watch] PR merged", handBack);
    expect(calls).toHaveLength(3);
    expect(calls[2]?.session).toEqual({ id: "sess-1", resume: true, name: `jarvis-C1-${THREAD}` });
    expect(calls[2]?.policy?.model).toBe("opus");
    expect(calls[2]?.bill).toMatchObject({ turnKind: "watch", contextMode: "resume", escalated: true });
    expect(res).toMatchObject({ kind: "reply", text: "Merged; next is the deploy." });
    // the ESCALATE line never reaches the thread's memory
    const stored = deps.messages.recentForThread("C1", THREAD, 20).map((m) => m.content);
    expect(stored.some((c) => c.includes("ESCALATE"))).toBe(false);
  });

  test("ESCALATE after a tool call is not re-run: the run already acted", async () => {
    const { deps, calls, say } = setup([{ reply: "started" }, { reply: "ESCALATE: confused", tools: 1 }], ROUTING_ON);
    await say("fix it");
    const res = await say("[watch] PR merged", handBack);
    expect(calls).toHaveLength(2);
    expect(res).toMatchObject({ kind: "reply", text: refusedEscalationNote("confused") });
    const stored = deps.messages.recentForThread("C1", THREAD, 20).map((m) => m.content);
    expect(stored.some((c) => c.startsWith("ESCALATE"))).toBe(false);
  });

  test("ESCALATE from a run nobody saw end is not re-run either", async () => {
    const { calls, say } = setup([{ reply: "started" }, { reply: "ESCALATE", silent: true }], ROUTING_ON);
    await say("fix it");
    await say("[watch] PR merged", handBack);
    expect(calls).toHaveLength(2);
  });

  test("the background-cut hand-back is routed by its explicit kind", async () => {
    const { calls, say } = setup([{ reply: "started" }, { reply: "rerunning the build" }], ROUTING_ON);
    await say("fix it");
    await say("background task died", { unprompted: true, keepSession: true, turnKind: "background" });
    expect(calls[1]?.bill).toMatchObject({ turnKind: "background", contextMode: "fresh" });
  });

  test("the coordinator chat and a bug-report approval (unprompted, no trigger) are a person's turns, never routed", async () => {
    const { calls, say } = setup([{ reply: "started" }, { reply: "approved" }], ROUTING_ON);
    await say("fix it");
    await say("approved by the coordinator", { unprompted: true });
    expect(calls[1]?.session).toEqual({ id: "sess-1", resume: true, name: `jarvis-C1-${THREAD}` });
    expect(calls[1]?.policy?.model).toBe("opus");
    expect(calls[1]?.bill).toMatchObject({ turnKind: "person", contextMode: "resume" });
  });

  test("a session past the budget is rotated at the next turn's start, on the same thread row", async () => {
    const { deps, calls, say } = setup([{ reply: "a", ctx: 300_000 }, { reply: "b", ctx: 40_000 }, { reply: "c" }], ROUTING_ON);
    await say("fix it");
    expect(deps.threadSessions?.find("C1", THREAD, "full")?.ctxTokens).toBe(300_000);
    await say("and now?");
    expect(calls[1]?.session).toEqual({ id: "sess-2", resume: false, name: `jarvis-C1-${THREAD}` });
    expect(calls[1]?.bill).toMatchObject({ turnKind: "person", contextMode: "rotated" });
    expect(calls[1]?.messages[calls[1].messages.length - 1]?.content).toContain("[new session]");
    expect(deps.threadSessions?.find("C1", THREAD, "full")).toMatchObject({ sessionId: "sess-2", ctxTokens: 40_000 });
    await say("and then?");
    expect(calls[2]?.session).toMatchObject({ id: "sess-2", resume: true });
  });

  test("a rotated turn cut by a restart is resumed by the next one, not rotated again", async () => {
    const cut = new AbortController();
    const { deps, calls, say, thread } = setup([{ reply: "a", ctx: 300_000 }, { reply: "half", abort: cut }, { reply: "done" }], ROUTING_ON);
    await say("fix it");
    thread.push(slackMsg("501.1", "and now?"));
    const inbound = { channelId: "C1", slackUserId: OWNER, text: "and now?", threadTs: THREAD, messageTs: "501.1" };
    expect(await handleMessage(deps, inbound, undefined, cut.signal)).toEqual({ kind: "ignored", cut: true });
    // bound before the run, with its size reset
    expect(deps.threadSessions?.find("C1", THREAD, "full")?.sessionId).toBe("sess-2");
    expect(deps.threadSessions?.find("C1", THREAD, "full")?.ctxTokens).toBeUndefined();
    await handleMessage(deps, inbound);
    expect(calls[2]?.session).toEqual({ id: "sess-2", resume: true, name: `jarvis-C1-${THREAD}` });
  });

  test("a kind routed to resume keeps the session and only changes the model", async () => {
    const routing = { ...ROUTING_ON, routes: parseTurnRoutes("orca=sonnet:resume") };
    const { calls, say } = setup([{ reply: "started" }, { reply: "answered" }], routing);
    await say("fix it");
    await say("[orca] worker asks", { trigger: "orca", unprompted: true, keepSession: true });
    expect(calls[1]?.session).toMatchObject({ id: "sess-1", resume: true });
    expect(calls[1]?.policy?.model).toBe("sonnet");
    expect(calls[1]?.bill).toMatchObject({ turnKind: "orca", contextMode: "resume" });
  });

  // A bot-started turn's text is never posted to Slack: production hands it in with a synthetic ts the thread does not hold.
  const syntheticHandBack = (deps: HandleMessageDeps, text: string) =>
    handleMessage(deps, { channelId: "C1", slackUserId: OWNER, text, threadTs: THREAD, messageTs: "9999999999.000001", ...handBack });
  const lastContent = (p: LlmCompleteParams | undefined): string => p?.messages[p.messages.length - 1]?.content ?? "";

  test("the hand-back a fresh turn handled reaches the thread session's next resume, once", async () => {
    const { deps, calls, say, thread } = setup([{ reply: "started" }, { reply: "Relayed: merged." }, { reply: "deploying" }, { reply: "ok" }], ROUTING_ON);
    await say("fix it");
    await syntheticHandBack(deps, "WORKER REPORT: merged. Deploy with flag --batch 500");
    thread.push(slackMsg("503.1", "Relayed: merged.", true));
    await say("go on");
    expect(calls[2]?.session).toMatchObject({ id: "sess-1", resume: true });
    expect(lastContent(calls[2])).toContain("[missed by this session]");
    expect(lastContent(calls[2])).toContain("WORKER REPORT: merged. Deploy with flag --batch 500");
    expect(lastContent(calls[2])).toContain("Answered in the thread: Relayed: merged.");
    // handed once: touch clears it
    expect(deps.threadSessions?.find("C1", THREAD, "full")?.carry).toBeUndefined();
    await say("and then?");
    expect(lastContent(calls[3])).not.toContain("WORKER REPORT");
  });

  test("a refused escalation then \"go on\": the resumed session is handed the hand-back it never saw", async () => {
    const { deps, calls, say, thread } = setup([{ reply: "started" }, { reply: "ESCALATE: need the dry-run flags", tools: 1 }, { reply: "running it" }], ROUTING_ON);
    await say("fix it");
    const res = await syntheticHandBack(deps, "WORKER REPORT: run the real migration with your dry-run flags");
    expect(res).toMatchObject({ kind: "reply", text: refusedEscalationNote("need the dry-run flags") });
    thread.push(slackMsg("503.1", refusedEscalationNote("need the dry-run flags"), true));
    await say("go on");
    expect(calls).toHaveLength(3);
    expect(calls[2]?.session).toMatchObject({ id: "sess-1", resume: true });
    expect(lastContent(calls[2])).toContain("WORKER REPORT: run the real migration with your dry-run flags");
  });

  test("hand-backs pile up in the carry until a run on the session takes them, and a later fresh turn sees the earlier ones", async () => {
    const { deps, calls, say } = setup([{ reply: "started" }, { reply: "first relayed" }, { reply: "second relayed" }, { reply: "ok" }], ROUTING_ON);
    await say("fix it");
    await syntheticHandBack(deps, "REPORT ONE");
    await syntheticHandBack(deps, "REPORT TWO");
    expect(lastContent(calls[2])).toContain("REPORT ONE");
    const carry = deps.threadSessions?.find("C1", THREAD, "full")?.carry ?? "";
    expect(carry.indexOf("REPORT ONE")).toBeLessThan(carry.indexOf("REPORT TWO"));
    await say("status?");
    expect(lastContent(calls[3])).toContain("REPORT ONE");
    expect(lastContent(calls[3])).toContain("REPORT TWO");
  });

  test("a rotated session is handed the carry too", async () => {
    const { deps, calls, say } = setup([{ reply: "a", ctx: 300_000 }, { reply: "relayed" }, { reply: "b" }], ROUTING_ON);
    await say("fix it");
    await syntheticHandBack(deps, "REPORT ONE");
    await say("and now?");
    expect(calls[2]?.session).toMatchObject({ resume: false, name: `jarvis-C1-${THREAD}` });
    expect(lastContent(calls[2])).toContain("[new session]");
    expect(lastContent(calls[2])).toContain("REPORT ONE");
  });
});
