import { describe, expect, test } from "bun:test";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createUserRepo } from "../../src/infrastructure/db/userRepo.ts";
import { createMessageRepo } from "../../src/infrastructure/db/messageRepo.ts";
import { respond, type RespondDeps } from "../../src/application/respond.ts";
import { createThreadQueue } from "../../src/application/threadQueue.ts";
import { createRunRegistry, type RunRegistry } from "../../src/application/runRegistry.ts";
import { createTurnRunner } from "../../src/application/turnRunner.ts";
import type { LlmPort } from "../../src/application/ports.ts";
import { createBotTurnStatus } from "../../src/infrastructure/slack/turnStatus.ts";
import { createSessionStopHandler } from "../../src/infrastructure/slack/app.ts";

const OWNER = "U0OWNER0001";
const SET_STATUS = "agents.sessions.setStatus";

type Call = { method: string; args: Record<string, unknown> };

/** A Slack client that records every call; postMessage hands out ts values in order. */
const fakeClient = () => {
  const calls: Call[] = [];
  let n = 0;
  const record = (method: string) => async (args: Record<string, unknown>) => {
    calls.push({ method, args });
    return method === "chat.postMessage" ? { ts: `900.${++n}` } : {};
  };
  const client = {
    apiCall: async (method: string, args: Record<string, unknown>) => {
      calls.push({ method, args });
      return {};
    },
    chat: { postMessage: record("chat.postMessage"), update: record("chat.update"), delete: record("chat.delete") },
  };
  return {
    client,
    calls,
    of: (method: string) => calls.filter((c) => c.method === method),
    sessionStates: () => calls.filter((c) => c.method === SET_STATUS).map((c) => c.args.status),
  };
};

const port = (client: ReturnType<typeof fakeClient>["client"], runs?: RunRegistry, streamUpdates = true) =>
  createBotTurnStatus({ client, ...(runs ? { runs } : {}), labels: () => ["Working"], streamUpdates, deleteDelayMs: 0, minIntervalMs: 0, log: () => {} });

const tick = () => new Promise((r) => setTimeout(r, 20));

describe("createBotTurnStatus", () => {
  test("a tool step posts the status message into the thread and puts the session in processing, once", async () => {
    const slack = fakeClient();
    const live = port(slack.client)({ channelId: "C1", threadTs: "100.1" })!;
    live.sink({ type: "tool", id: "t1", title: "Run: 🏃 Checking the queue", status: "in_progress" });
    await tick();
    live.sink({ type: "tool", id: "t2", title: "Tool: 📖 Reading a file", status: "in_progress" });
    await tick();
    expect(slack.of("chat.postMessage")).toHaveLength(1);
    expect(slack.of("chat.postMessage")[0]?.args).toMatchObject({ channel: "C1", thread_ts: "100.1" });
    expect(slack.sessionStates()).toEqual(["processing"]);
    await live.end({ discard: true });
  });

  test("the footer says what started the turn, from the runner's source down to the posted blocks", async () => {
    const footerOf = (args: Record<string, unknown> | undefined): unknown => (args?.blocks as { type: string; elements?: { text: string }[] }[] | undefined)?.at(-1)?.elements?.[0]?.text;
    for (const [req, line] of [
      [{ trigger: "watch" as const, worker: true }, "processing message from worker… · 1 step"],
      [{ trigger: "orca" as const }, "processing message from orca… · 1 step"],
      [{ trigger: "watch" as const }, "processing message from watch… · 1 step"],
      [{}, "processing message… · 1 step"],
    ] as const) {
      const slack = fakeClient();
      const runTurn = createTurnRunner({
        respond: async (_inbound, sink) => {
          sink?.({ type: "tool", id: "t1", title: "Run: 🏃 Checking the queue", status: "in_progress" });
          await tick();
          return { kind: "ignored" };
        },
        post: async () => {},
        clock: () => 1_000,
        loopModel: () => undefined,
        turnStatus: port(slack.client),
      });
      await runTurn({ channelId: "C1", threadTs: "100.1", slackUserId: OWNER, text: "x", unprompted: true, ...req });
      expect(footerOf(slack.of("chat.postMessage")[0]?.args)).toBe(line);
    }
  });

  test("the answer's text is never shown: no message, no stream, no processing", async () => {
    const slack = fakeClient();
    const live = port(slack.client)({ channelId: "C1", threadTs: "100.1" })!;
    live.sink({ type: "text", delta: "Here is the whole answer, which is posted at the end instead." });
    await tick();
    await live.end({ discard: false });
    expect(slack.calls).toEqual([]);
  });

  test("ending idles the session through the run registry when nothing else is live in the thread", async () => {
    const slack = fakeClient();
    const runs = createRunRegistry();
    const idled: string[] = [];
    runs.onSessionIdle((channel, thread) => idled.push(`${channel}:${thread}`));
    const live = port(slack.client, runs)({ channelId: "C1", threadTs: "100.1" })!;
    live.sink({ type: "tool", id: "t1", title: "Run: 🏃 x", status: "in_progress" });
    await tick();
    await live.end({ discard: true });
    expect(idled).toEqual(["C1:100.1"]);
    // the status message of a turn with nothing to keep is gone
    expect(slack.of("chat.delete")).toHaveLength(1);
  });

  test("ending leaves the session alone while a queued turn is still live in the thread", async () => {
    const slack = fakeClient();
    const runs = createRunRegistry();
    const idled: string[] = [];
    runs.onSessionIdle((channel, thread) => idled.push(`${channel}:${thread}`));
    const queued = runs.track({ id: "q", key: "C1:100.1", channelId: "C1", threadTs: "100.1", actor: OWNER, what: "q", messageTs: "100.2", startedAt: 1 });
    const live = port(slack.client, runs)({ channelId: "C1", threadTs: "100.1" })!;
    live.sink({ type: "tool", id: "t1", title: "Run: 🏃 x", status: "in_progress" });
    await tick();
    await live.end({ discard: false });
    expect(idled).toEqual([]);
    // the queued turn's own end idles it
    queued.done();
    expect(idled).toEqual(["C1:100.1"]);
  });

  test("without a registry the session is idled directly, and a turn that showed nothing touches nothing", async () => {
    const slack = fakeClient();
    const live = port(slack.client)({ channelId: "C1", threadTs: "100.1" })!;
    live.sink({ type: "tool", id: "t1", title: "Run: 🏃 x", status: "in_progress" });
    await tick();
    await live.end({ discard: false });
    // ending twice does nothing more
    await live.end({ discard: false });
    expect(slack.sessionStates()).toEqual(["processing", "active"]);

    const quiet = fakeClient();
    await port(quiet.client)({ channelId: "C1", threadTs: "100.1" })!.end({ discard: true });
    expect(quiet.calls).toEqual([]);
  });

  test("a blockkit fence in the answer opens nothing either", async () => {
    const slack = fakeClient();
    const live = port(slack.client)({ channelId: "C1", threadTs: "100.1" })!;
    live.sink({ type: "text", delta: 'Table:\n```blockkit\n[{"type":"markdown","text":"hi"}]\n```\n' });
    await tick();
    await live.end({ discard: false });
    expect(slack.calls).toEqual([]);
  });

  test("with live updates off, or a client that cannot post, there is no status at all (so no sink)", () => {
    expect(port(fakeClient().client, undefined, false)({ channelId: "C1", threadTs: "100.1" })).toBeUndefined();
    const noPost = { apiCall: async () => ({}), chat: { update: async () => ({}) } };
    expect(port(noPost as never)({ channelId: "C1", threadTs: "100.1" })).toBeUndefined();
  });
});

describe("a bot-started turn, end to end (respond, the run registry, stop)", () => {
  /** A turn that runs one tool step, then sits on it until its signal fires - the CLI's kill on abort. */
  const setup = () => {
    const slack = fakeClient();
    const runs = createRunRegistry();
    runs.onSessionIdle((channel, thread) => void slack.client.apiCall(SET_STATUS, { channel_id: channel, thread_ts: thread, status: "active" }));
    let started = false;
    // The real adapter's two contracts: `stream` hands back what it has when the run is killed (a fragment), `complete`
    // throws. A bot-started turn must go through `complete` and only watch its events, or a stop posts the fragment.
    const killedBy = (signal: AbortSignal | undefined) =>
      new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve()));
    const llm: LlmPort = {
      complete: async (p) => {
        started = true;
        p.onEvent?.({ type: "tool", id: "t1", title: "Run: 🏃 Watching the deploy", status: "in_progress" });
        p.onEvent?.({ type: "text", delta: "Half an answer" });
        await killedBy(p.signal);
        throw new Error("claude CLI exited with code 143: no output");
      },
      stream: async (p, sink) => {
        started = true;
        sink({ type: "tool", id: "t1", title: "Run: 🏃 Watching the deploy", status: "in_progress" });
        sink({ type: "text", delta: "Half an answer" });
        await killedBy(p.signal);
        sink({ type: "aborted", reason: "it exited with code 143" });
        return "Half an answer";
      },
    };
    const db = openDatabase(":memory:");
    let t = 1;
    const deps: RespondDeps = {
      users: createUserRepo(db),
      messages: createMessageRepo(db),
      llm,
      clock: () => t++,
      ownerSlackId: OWNER,
      contextWindow: 10,
      threadQueue: createThreadQueue(),
      runs,
    };
    const posted: string[] = [];
    const runTurn = createTurnRunner({
      respond: (inbound, sink) => respond(deps, inbound, sink),
      post: async (_c, text) => void posted.push(text),
      clock: () => 5_000,
      loopModel: () => undefined,
      turnStatus: port(slack.client, runs),
    });
    const turn = runTurn({ channelId: "C1", threadTs: "100.1", slackUserId: OWNER, text: "the deploy finished, check it", unprompted: true, trigger: "watch" });
    return { slack, runs, deps, turn, posted, started: () => started };
  };

  test("it shows its status, the stop command kills it, and the session goes back to idle", async () => {
    const s = setup();
    await tick();
    expect(s.started()).toBe(true);
    expect(s.slack.of("chat.postMessage")).toHaveLength(1);
    expect(s.slack.sessionStates()).toEqual(["processing"]);
    expect(s.runs.current("C1:100.1")?.actor).toBe(OWNER);

    // `stop` typed in the thread: commands are not queued, so it reaches the running turn
    const out = await respond(s.deps, { channelId: "C1", slackUserId: OWNER, text: "!stop", threadTs: "100.1", messageTs: "100.9" });
    expect(out.kind === "reply" ? out.text : "").toContain("stopped");
    await s.turn;
    expect(s.posted).toEqual([]);
    expect(s.runs.inThread("C1:100.1")).toEqual([]);
    // the stopped turn's steps go with it, and the session is idle again
    expect(s.slack.of("chat.delete")).toHaveLength(1);
    expect(s.slack.sessionStates()).toEqual(["processing", "active"]);
  });

  test("Slack's stop button kills it too", async () => {
    const s = setup();
    await tick();
    const press = createSessionStopHandler(
      {
        runs: s.runs,
        users: { get: () => undefined } as never,
        ownerSlackId: OWNER,
        stopLogChannel: () => "",
      },
      () => {},
    );
    await press({ event: { channel: "C1", thread_ts: "100.1", user: OWNER, streaming_message_ts: [] }, client: s.slack.client });
    await s.turn;
    expect(s.posted).toEqual([]);
    expect(s.runs.inThread("C1:100.1")).toEqual([]);
    expect(s.slack.of("chat.delete")).toHaveLength(1);
    // processing from the status message; the press idles it, and so does the turn's own end
    expect(s.slack.sessionStates()[0]).toBe("processing");
    expect(s.slack.sessionStates().at(-1)).toBe("active");
  });
});
