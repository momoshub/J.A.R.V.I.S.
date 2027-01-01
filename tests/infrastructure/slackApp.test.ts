import { describe, expect, test } from "bun:test";
import { styleFixer, type FixableRule, type StyleFix } from "../../src/domain/styleFix.ts";
import { TURN_CONTEXT_OPEN } from "../../src/domain/personality.ts";
import {
  createHandler,
  createKitListeners,
  mutedAway,
  createSessionStopHandler,
  idleSession,
  retireOpenKit,
  shouldHandleDm,
  slashReply,
  threadKeyOf,
  type Incoming,
  type SlackAppConfig,
  type SlackClient,
} from "../../src/infrastructure/slack/app.ts";
import type { Streamer } from "../../src/infrastructure/slack/stream.ts";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createThreadBriefRepo } from "../../src/infrastructure/db/threadBriefRepo.ts";
import { createBugReportRepo } from "../../src/infrastructure/db/bugReportRepo.ts";
import { createCoordinatorRepo } from "../../src/infrastructure/db/coordinatorRepo.ts";
import type { SlackAdminPort } from "../../src/application/slackAdmin.ts";
import type { Coordinator, OwnerMessage } from "../../src/application/coordinator.ts";
import { createThreadSessionRepo } from "../../src/infrastructure/db/threadSessionRepo.ts";
import { createUserRepo } from "../../src/infrastructure/db/userRepo.ts";
import { createMuteRepo, type MuteRepo } from "../../src/infrastructure/db/muteRepo.ts";
import { createMessageRepo } from "../../src/infrastructure/db/messageRepo.ts";
import type { LlmPort, LlmStreamEvent } from "../../src/application/ports.ts";
import type { RespondDeps } from "../../src/application/respond.ts";
import { createThreadQueue, type ThreadQueue } from "../../src/application/threadQueue.ts";
import { FOOTER_BLOCK_ID } from "../../src/domain/messageFooter.ts";
import { createRunRegistry, type RunRegistry } from "../../src/application/runRegistry.ts";
import { blockKitReply } from "../../src/domain/blockKit.ts";
import { createCommandTickets } from "../../src/application/commandTickets.ts";
import { createSelfPosts, type SelfPosts } from "../../src/application/selfPosts.ts";

const OWNER = "U0OWNER0001";

describe("threadKeyOf", () => {
  test("a top-level message is its own thread", () => {
    expect(threadKeyOf({ ts: "100.1" })).toBe("100.1");
  });
  test("a reply belongs to its parent thread, not to itself", () => {
    expect(threadKeyOf({ ts: "200.2", thread_ts: "100.1" })).toBe("100.1");
  });
});

describe("shouldHandleDm", () => {
  const base = { channel_type: "im", user: "U1", text: "hi" };
  test("accepts a plain human DM", () => {
    expect(shouldHandleDm(base)).toBe(true);
  });
  test("a forward with no typed line is still a message to answer, an empty one is not", () => {
    const fwd = { ...base, text: "", attachments: [{ is_share: true, text: "disk full on db-2" }] };
    expect(shouldHandleDm(fwd)).toBe(true);
    expect(shouldHandleDm({ ...fwd, attachments: [{ is_share: true }] })).toBe(false);
    expect(shouldHandleDm({ ...fwd, attachments: [{ text: "a plain attachment" }] })).toBe(false);
  });
  test("rejects bot echoes and subtypes (loop protection)", () => {
    expect(shouldHandleDm({ ...base, bot_id: "B1" })).toBe(false);
    expect(shouldHandleDm({ ...base, subtype: "message_changed" })).toBe(false);
  });
  test("accepts a DM from an allowlisted bot posting for a person, nobody else's", () => {
    expect(shouldHandleDm({ ...base, bot_id: "BFRIEND" }, ["BFRIEND"], "UBOT")).toBe(true);
    expect(shouldHandleDm({ ...base, bot_id: "BFRIEND" }, ["BOTHER"], "UBOT")).toBe(false);
    expect(shouldHandleDm({ ...base, bot_id: "BFRIEND", user: undefined }, ["BFRIEND"], "UBOT")).toBe(false);
    expect(shouldHandleDm({ ...base, bot_id: "BFRIEND", user: "UBOT" }, ["BFRIEND"], "UBOT")).toBe(false);
  });
  test("handles a DM that carries files (file_share is still a message)", () => {
    expect(shouldHandleDm({ ...base, subtype: "file_share" })).toBe(true);
  });
  test("a voice message (a clip with no text) is handled, a text-less image is not", () => {
    const voice = { ...base, text: "", subtype: "file_share", files: [{ subtype: "slack_audio", mimetype: "audio/mp4", url_private: "https://files.slack.com/files-pri/T1-F1/a.m4a" }] };
    expect(shouldHandleDm(voice)).toBe(true);
    expect(shouldHandleDm({ ...voice, text: undefined })).toBe(true);
    expect(shouldHandleDm({ ...voice, files: [{ mimetype: "image/png" }] })).toBe(false);
  });
  test("rejects non-DM channels and empty messages", () => {
    expect(shouldHandleDm({ ...base, channel_type: "channel" })).toBe(false);
    expect(shouldHandleDm({ ...base, text: undefined })).toBe(false);
    expect(shouldHandleDm({ ...base, user: undefined })).toBe(false);
  });
});

type Recorded = { appends: unknown[]; stops: number; stopThrows: boolean; appendThrows: boolean };

const fakeStreamer = (rec: Recorded, ts = "222.2"): Streamer => ({
  append: async (a) => {
    if (rec.appendThrows) throw new Error("append boom");
    rec.appends.push(a);
  },
  stop: async () => {
    if (rec.stopThrows) throw new Error("stop boom");
    rec.stops += 1;
  },
  ts,
});

const build = (opts: {
  llm: LlmPort;
  streamUpdates: boolean;
  rec?: Recorded;
  thinkingAfterMs?: number;
  thinkingLabels?: readonly string[];
  /** `say` throws on any post carrying blocks, as Slack does on `invalid_blocks`. */
  refuseBlocks?: boolean;
  /** `chat.update` throws on any message carrying blocks other than markdown/context, as Slack does on `invalid_blocks`. */
  refuseUpdateBlocks?: boolean;
  threadQueue?: ThreadQueue;
  /** `chat.update` fails on every call, as it does on a message Slack has closed for good. */
  updateThrows?: boolean;
  /** `agents.sessions.setStatus` fails, as it does for a session Slack no longer has. */
  statusThrows?: boolean;
  /** The run registry, wired to idle the session the way `createSlackApp` does. */
  runs?: RunRegistry;
  /** What the turn posted into its own thread itself; the handler drops a closing reply that repeats it. */
  selfPosts?: SelfPosts;
  /** Thread briefs, to see what the intake hands over for the linked-thread relay. */
  withBriefs?: boolean;
  /** Muted threads, for the mute drop. */
  mutes?: MuteRepo;
  /** Messages Slack would hand back for `conversations.replies`, by ts (what the turn posted itself). */
  stored?: Record<string, { text?: string; blocks?: Record<string, unknown>[] }>;
  /** `conversations.replies` fails, as it does on a rate limit. */
  repliesThrows?: boolean;
  /** The coordinator's `chat`, to see which messages the intake hands it. */
  coordinatorChat?: (m: OwnerMessage) => Promise<boolean>;
  /** Per-call context limit: with it a threaded turn over it carries a `contextNotice`. */
  contextWarnTokens?: number;
  /** The persona's voice rules fixed before posting (`STYLE_FIX_RULES`). */
  styleFix?: StyleFix;
  /** `RENDERER_V2`: the single renderer owns the closing and the stream lifecycle. */
  rendererV2?: boolean;
}) => {
  const db = openDatabase(":memory:");
  const users = createUserRepo(db);
  const messages = createMessageRepo(db);
  users.upsert({ slackId: OWNER, role: "owner", displayName: "Kai", addedBy: "system", createdAt: 1 });
  let t = 1;
  const deps: RespondDeps = {
    users,
    messages,
    llm: opts.llm,
    clock: () => t++,
    ownerSlackId: OWNER,
    ...(opts.contextWarnTokens ? { contextWarnTokens: opts.contextWarnTokens, threadSessions: createThreadSessionRepo(db) } : {}),
    ...(opts.withBriefs ? { briefs: createThreadBriefRepo(db) } : {}),
    ...(opts.mutes ? { mutes: opts.mutes } : {}),
    ...(opts.threadQueue ? { threadQueue: opts.threadQueue } : {}),
    ...(opts.runs ? { runs: opts.runs } : {}),
    ...(opts.coordinatorChat ? { coordinator: { chat: opts.coordinatorChat } as Coordinator } : {}),
    // a turn's run ticket is what its self-posts are keyed by
    ...(opts.selfPosts ? { commandTickets: createCommandTickets(() => t++) } : {}),
    ...(opts.styleFix ? { styleFix: opts.styleFix } : {}),
  };
  const config: SlackAppConfig = {
    botToken: "x",
    appToken: "x",
    streamUpdates: opts.streamUpdates,
    botName: "Jarvis",
    thinkingLabels: () => opts.thinkingLabels ?? ["thinking.."],
    commandPrefix: "//bot",
    slashCommand: "/bot",
    thinkingAfterMs: opts.thinkingAfterMs ?? 5,
    statusDeleteDelayMs: 5,
    statusMinIntervalMs: 5,
    ...(opts.rendererV2 ? { rendererV2: true } : {}),
  };
  const said: { text: string; reply_broadcast?: boolean }[] = [];
  /** Every post as it was sent, thread included. */
  const posts: { text: string; thread_ts?: string }[] = [];
  const updates: Record<string, unknown>[] = [];
  const deletes: string[] = [];
  /** The status message (the turn's tool steps) is a message of its own: its posts, edits and deletes are kept apart from the answer's. */
  const status = { posts: [] as Record<string, unknown>[], updates: [] as Record<string, unknown>[], deletes: [] as string[] };
  let statusPosts = 0;
  const isStatus = (ts: unknown): boolean => String(ts).startsWith("444.");
  const apiCalls: { method: string; args: Record<string, unknown> }[] = [];
  const rec = opts.rec ?? { appends: [], stops: 0, stopThrows: false, appendThrows: false };
  // The first message keeps the old fixed ts; a rollover gets its own.
  let streams = 0;
  const client: SlackClient = {
    users: { info: async () => ({ user: { profile: { display_name: "Kai" } } }) },
    chatStream: () => fakeStreamer(rec, streams++ === 0 ? "222.2" : `222.${streams + 1}`),
    apiCall: async (method, args) => {
      apiCalls.push({ method, args });
      if (opts.statusThrows) throw new Error("session_not_found");
      return {};
    },
    ...(opts.stored || opts.repliesThrows
      ? {
          conversations: {
            replies: async (a: Record<string, unknown>) => {
              if (opts.repliesThrows) throw new Error("ratelimited");
              const found = opts.stored?.[String(a.latest)];
              // like Slack: the thread's parent comes first, whatever the bounds
              return { messages: [{ ts: String(a.ts), text: "the question" }, ...(found ? [{ ts: String(a.latest), ...found }] : [])].slice(0, Number(a.limit ?? 1000)) };
            },
          },
        }
      : {}),
    chat: {
      postMessage: async (a) => {
        status.posts.push(a);
        return { ts: `444.${++statusPosts}` };
      },
      update: async (a) => {
        if (isStatus(a.ts)) {
          status.updates.push(a);
          return {};
        }
        if (opts.updateThrows) throw new Error("message_not_in_streaming_state");
        // Slack caps all markdown blocks of one message at 12,000 characters.
        const markdown = (a.blocks as { type: string; text?: string }[] | undefined)?.reduce((n, b) => n + (b.type === "markdown" ? (b.text?.length ?? 0) : 0), 0) ?? 0;
        if (markdown > 12_000) throw new Error("invalid_blocks");
        if (opts.refuseUpdateBlocks && (a.blocks as { type: string }[] | undefined)?.some((b) => b.type !== "markdown" && b.type !== "context"))
          throw new Error("invalid_blocks");
        updates.push(a);
        return {};
      },
      delete: async (a) => {
        (isStatus(a.ts) ? status.deletes : deletes).push(String(a.ts));
        return {};
      },
    },
  };
  opts.runs?.onSessionIdle((channel, threadTs) => void idleSession(client, channel, threadTs, () => {}));
  const logs: string[] = [];
  const handle = createHandler(config, { ...deps, ...(opts.selfPosts ? { selfPosts: opts.selfPosts } : {}) }, (line) => void logs.push(line));
  const msg = (text: string, threadTs = "111.1", messageTs = "111.1"): Incoming => ({
    channelId: "C1",
    userId: OWNER,
    text,
    threadTs,
    messageTs,
    client,
    say: async (m) => {
      if (opts.refuseBlocks && m.blocks?.some((b) => b.type !== "markdown" && b.type !== "context")) throw new Error("invalid_blocks");
      said.push({ text: m.text, ...(m.reply_broadcast ? { reply_broadcast: true } : {}) });
      posts.push({ text: m.text, ...(m.thread_ts ? { thread_ts: m.thread_ts } : {}) });
    },
  });
  return { handle, msg, said, posts, updates, deletes, status, apiCalls, rec, messages, logs, opened: () => streams, briefs: deps.briefs };
};

const streamingLlm = (final: string, events: LlmStreamEvent[] = []): LlmPort => ({
  complete: async () => final,
  stream: async (_p, sink) => {
    for (const e of events) sink(e);
    return final;
  },
});

/** Like `streamingLlm`, but the turn takes a moment after its events, as a real one does: a status message is posted on a timer, not on the event. */
const lingeringLlm = (final: string, events: LlmStreamEvent[] = [], lingerMs = 25): LlmPort => ({
  complete: async () => final,
  stream: async (_p, sink) => {
    for (const e of events) sink(e);
    await new Promise((r) => setTimeout(r, lingerMs));
    return final;
  },
});

/** The model reports a turn whose context is far over any limit, then answers `final`. */
const heavyLlm = (final: string, events: LlmStreamEvent[] = []): LlmPort => ({
  complete: async () => final,
  stream: async (p, sink) => {
    p.onUsage?.({ model: "m", inputTokens: 10, outputTokens: 5, cacheReadTokens: 4_000_000, cacheWriteTokens: 0, costUsd: 9, durationMs: 1, calls: 8 });
    for (const e of events) sink(e);
    return final;
  },
});

describe("the context notice of a thread that grew too long", () => {
  test("is posted as its own message after the reply", async () => {
    const r = build({ llm: heavyLlm("hello there", [{ type: "text", delta: "hello there" }]), streamUpdates: true, contextWarnTokens: 250_000 });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.said).toHaveLength(1);
    expect(String(r.said[0]?.text)).toContain("fresh thread");
  });

  test("is posted after a reply that rolled over into several messages", async () => {
    const head = "a".repeat(10_000);
    const tail = "b".repeat(3_000);
    const r = build({
      llm: heavyLlm(head + tail, [{ type: "text", delta: head }, { type: "text", delta: tail }]),
      streamUpdates: true,
      contextWarnTokens: 250_000,
    });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.said).toHaveLength(1);
    expect(String(r.said[0]?.text)).toContain("fresh thread");
  });

  test("is not posted when the reply is a NO_REPLY drop", async () => {
    const r = build({ llm: heavyLlm("NO_REPLY"), streamUpdates: false, contextWarnTokens: 250_000 });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.said).toHaveLength(0);
  });

  test("is not posted under the limit", async () => {
    const r = build({ llm: heavyLlm("hello there"), streamUpdates: false, contextWarnTokens: 900_000 });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.said.map((m) => String(m.text)).join(" ")).not.toContain("fresh thread");
  });
});

describe("createHandler agent session status", () => {
  const idled = (calls: { method: string; args: Record<string, unknown> }[]) =>
    calls.filter((c) => c.method === "agents.sessions.setStatus");

  test("a streamed reply puts the session back to active when the turn ends", async () => {
    const { handle, msg, apiCalls } = build({
      llm: streamingLlm("hello there", [{ type: "text", delta: "hello there" }]),
      streamUpdates: true,
    });
    await handle(msg("hi", "100.5"));
    expect(idled(apiCalls)).toEqual([
      { method: "agents.sessions.setStatus", args: { channel_id: "C1", thread_ts: "100.5", status: "active" } },
    ]);
  });

  test("a failed turn that had opened a stream still goes idle", async () => {
    const { handle, msg, apiCalls } = build({
      llm: {
        complete: async () => "x",
        stream: async (_p, sink) => {
          sink({ type: "text", delta: "half" });
          throw new Error("boom");
        },
      },
      streamUpdates: true,
    });
    await handle(msg("hi", "100.6"));
    expect(idled(apiCalls)).toHaveLength(1);
  });

  test("no stream opened: no session exists, so nothing is set", async () => {
    const { handle, msg, apiCalls } = build({ llm: streamingLlm("plain"), streamUpdates: false });
    await handle(msg("hi", "100.7"));
    expect(idled(apiCalls)).toHaveLength(0);
  });

  test("A streams, B is queued and opens no stream: the session is idled when B ends, not before", async () => {
    let releaseA = () => {};
    let releaseB = () => {};
    const gateA = new Promise<void>((r) => (releaseA = r));
    const gateB = new Promise<void>((r) => (releaseB = r));
    let calls = 0;
    const llm: LlmPort = {
      complete: async () => "",
      stream: async (_p, sink) => {
        if (calls++ === 0) {
          await gateA;
          sink({ type: "text", delta: "hello there" });
          return "hello there";
        }
        await gateB; // B says nothing, so it never opens a stream
        return "";
      },
    };
    const b = build({ llm, streamUpdates: true, thinkingAfterMs: 60_000, threadQueue: createThreadQueue(), runs: createRunRegistry() });
    const first = b.handle(b.msg("one", "100.5", "100.5"));
    await new Promise((r) => setTimeout(r, 10));
    const second = b.handle(b.msg("two", "100.5", "100.6"));
    await new Promise((r) => setTimeout(r, 10));
    releaseA();
    await first;
    await new Promise((r) => setTimeout(r, 10));
    expect(b.opened()).toBe(1); // only A's stream
    expect(idled(b.apiCalls)).toHaveLength(0); // B is still queued: the button is still B's
    releaseB();
    await second;
    expect(idled(b.apiCalls)).toEqual([
      { method: "agents.sessions.setStatus", args: { channel_id: "C1", thread_ts: "100.5", status: "active" } },
    ]);
  });

  test("a setStatus failure does not fail the turn", async () => {
    const { handle, msg, said } = build({
      llm: streamingLlm("hello there", [{ type: "text", delta: "hello there" }]),
      streamUpdates: true,
      statusThrows: true,
    });
    await handle(msg("hi", "100.8"));
    expect(said).toHaveLength(0);
  });
});

describe("createHandler streaming truth table", () => {
  test("successful stream shows content and does NOT double-post via say", async () => {
    const { handle, msg, said, rec } = build({
      llm: streamingLlm("hello there", [{ type: "text", delta: "hello there" }]),
      streamUpdates: true,
    });
    await handle(msg("hi"));
    expect(rec.stops).toBe(1);
    expect(said).toHaveLength(0);
    expect(rec.appends.some((a) => (a as { markdown_text?: string }).markdown_text === "hello there")).toBe(true);
  });

  test("falls back to say when the stream breaks", async () => {
    const rec: Recorded = { appends: [], stops: 0, stopThrows: false, appendThrows: true };
    const { handle, msg, said } = build({
      llm: streamingLlm("full reply", [{ type: "text", delta: "full reply" }]),
      streamUpdates: true,
      rec,
    });
    await handle(msg("hi"));
    expect(said).toEqual([{ text: "full reply" }]);
  });

  test("a stream Slack already closed is rewritten into the answer, not posted again", async () => {
    // a long turn: Slack closed the stream before the end, so the stop fails
    const rec: Recorded = { appends: [], stops: 0, stopThrows: true, appendThrows: false };
    const { handle, msg, said, updates } = build({
      llm: streamingLlm("the full answer", [{ type: "text", delta: "half of it" }]),
      streamUpdates: true,
      rec,
    });
    await handle(msg("hi", "000.9"));
    expect(said).toHaveLength(0);
    expect(updates).toHaveLength(1);
    expect(updates[0]).toMatchObject({ ts: "222.2", text: "the full answer" });
  });

  test("append fails: the full reply is posted into the same thread, and the blank message is removed", async () => {
    const rec: Recorded = { appends: [], stops: 0, stopThrows: false, appendThrows: true };
    const r = build({
      llm: streamingLlm("the full answer", [{ type: "text", delta: "the full " }, { type: "text", delta: "answer" }]),
      streamUpdates: true,
      rec,
    });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.posts).toEqual([{ text: "the full answer", thread_ts: "000.9" }]);
    expect(r.deletes).toEqual(["222.2"]);
  });

  test("stop fails and Slack refuses the rewrite: the full reply is posted into the same thread", async () => {
    const rec: Recorded = { appends: [], stops: 0, stopThrows: true, appendThrows: false };
    const r = build({
      llm: streamingLlm("the full answer", [{ type: "text", delta: "half of it" }]),
      streamUpdates: true,
      rec,
      updateThrows: true,
    });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.updates).toHaveLength(0);
    expect(r.posts).toEqual([{ text: "the full answer", thread_ts: "000.9" }]);
    expect(r.deletes).toEqual(["222.2"]);
  });

  test("a rollover whose stop fails and a reply too long to rewrite: the stream messages go, the full reply is posted once", async () => {
    // only the rollover's stop fails, so nothing but the lost flag says the head may be blank
    const rec: Recorded = { appends: [], stops: 0, stopThrows: false, appendThrows: false };
    const head = "a".repeat(10_000);
    const tail = "b".repeat(3_000);
    let made = 0;
    const r = build({
      llm: streamingLlm(head + tail, [{ type: "text", delta: head }, { type: "text", delta: tail }]),
      streamUpdates: true,
      rec,
    });
    const client = r.msg("hi", "000.9").client;
    client.chatStream = () => {
      const first = made++ === 0;
      return {
        append: async () => {},
        stop: async () => {
          if (first) throw new Error("message_not_in_streaming_state");
        },
        ts: first ? "222.2" : "222.3",
      };
    };
    await r.handle({ ...r.msg("hi", "000.9"), client });
    expect(r.updates).toHaveLength(0);
    expect(r.posts).toEqual([{ text: head + tail, thread_ts: "000.9" }]);
    expect(r.deletes.sort()).toEqual(["222.2", "222.3"]);
  });

  test("a rollover whose stop fails and a reply that fits: rewritten onto the first message, rest deleted", async () => {
    const rec: Recorded = { appends: [], stops: 0, stopThrows: false, appendThrows: false };
    const head = "a".repeat(10_000);
    let made = 0;
    const r = build({
      llm: streamingLlm(`${head} done`, [{ type: "text", delta: head }, { type: "text", delta: "b".repeat(2_000) }]),
      streamUpdates: true,
      rec,
    });
    const client = r.msg("hi", "000.9").client;
    client.chatStream = () => {
      const first = made++ === 0;
      return {
        append: async () => {},
        stop: async () => {
          if (first) throw new Error("message_not_in_streaming_state");
        },
        ts: first ? "222.2" : "222.3",
      };
    };
    await r.handle({ ...r.msg("hi", "000.9"), client });
    expect(r.posts).toHaveLength(0);
    expect(r.updates.map((u) => u.ts)).toEqual(["222.2"]);
    expect(r.deletes).toEqual(["222.3"]);
  });

  test("no double post: a stream that delivered the reply is not posted again, even when the tidy-up fails", async () => {
    const r = build({
      llm: streamingLlm("hello there", [{ type: "text", delta: "hello there" }]),
      streamUpdates: true,
      updateThrows: true,
    });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.posts).toHaveLength(0);
    expect(r.rec.stops).toBe(1);
    expect(r.deletes).toHaveLength(0);
  });

  test("with the run registry, a first append that failed still puts the session back to active", async () => {
    const rec: Recorded = { appends: [], stops: 0, stopThrows: true, appendThrows: true };
    const r = build({
      llm: streamingLlm("an answer", [{ type: "text", delta: "an answer" }]),
      streamUpdates: true,
      rec,
      runs: createRunRegistry(),
    });
    await r.handle(r.msg("first", "100.5", "100.5"));
    await new Promise((res) => setTimeout(res, 0));
    const statuses = r.apiCalls.filter((c) => c.method === "agents.sessions.setStatus");
    expect(statuses).toEqual([
      { method: "agents.sessions.setStatus", args: { channel_id: "C1", thread_ts: "100.5", status: "active" } },
    ]);
    expect(r.posts.map((p) => p.text)).toEqual(["an answer"]);
  });

  test("a failed stream does not stick the thread: the session goes back to active and the next message is answered", async () => {
    const rec: Recorded = { appends: [], stops: 0, stopThrows: true, appendThrows: true };
    const r = build({
      llm: streamingLlm("an answer", [{ type: "text", delta: "an answer" }]),
      streamUpdates: true,
      rec,
      updateThrows: true,
    });
    await r.handle(r.msg("first", "100.5", "100.5"));
    await r.handle(r.msg("second", "100.5", "100.6"));
    expect(r.posts.map((p) => p.text)).toEqual(["an answer", "an answer"]);
    expect(r.posts.every((p) => p.thread_ts === "100.5")).toBe(true);
    const statuses = r.apiCalls.filter((c) => c.method === "agents.sessions.setStatus");
    expect(statuses.length).toBeGreaterThanOrEqual(2);
    expect(statuses.every((c) => c.args.status === "active")).toBe(true);
  });

  test("a closed stream that rolled over keeps the answer on its first message only", async () => {
    const rec: Recorded = { appends: [], stops: 0, stopThrows: true, appendThrows: false };
    const head = "a".repeat(10_000);
    const tail = "b".repeat(3_000);
    const r = build({
      llm: streamingLlm("the full answer", [{ type: "text", delta: head }, { type: "text", delta: tail }]),
      streamUpdates: true,
      rec,
    });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.said).toHaveLength(0);
    expect(r.updates.map((u) => u.ts)).toEqual(["222.2"]);
    expect(r.deletes).toHaveLength(1);
    expect(r.deletes).not.toContain("222.2");
  });

  test("a reply that rolled over is tidied message by message, footer on the last", async () => {
    const steps: LlmStreamEvent[] = [
      { type: "tool", id: "t1", title: "run: one", status: "complete" },
      { type: "tool", id: "t2", title: "run: two", status: "complete" },
    ];
    const head = "a".repeat(10_000);
    const tail = "b".repeat(3_000);
    const two = build({
      llm: streamingLlm(head + tail, [...steps, { type: "text", delta: head }, { type: "text", delta: tail }]),
      streamUpdates: true,
    });
    await two.handle(two.msg("hi", "000.9"));
    expect(two.said).toHaveLength(0);
    // one rewrite per message, each with only its own part: nothing posted twice
    const texts = two.updates.map((u) => String(u.text));
    expect(texts.join("")).toBe(head + tail);
    expect(two.updates).toHaveLength(2);
    // the step summary lives on the last message only
    const contexts = two.updates.map((u) => (u.blocks as { type: string }[]).some((b) => b.type === "context"));
    expect(contexts).toEqual([false, true]);
    expect(two.deletes).toHaveLength(0);
  });

  describe("the voice rules (STYLE_FIX_RULES)", () => {
    const styleFix = styleFixer({ rules: new Set<FixableRule>(["capital", "dash", "arrow"]) });

    test("a reply posted whole goes out fixed", async () => {
      const r = build({ llm: streamingLlm("The deploy is green — next → review"), streamUpdates: false, styleFix });
      await r.handle(r.msg("hi", "100.8"));
      expect(r.said.map((m) => m.text)).toEqual(["the deploy is green - next -> review"]);
    });

    test("a streamed reply is fixed in the end-of-turn rewrite, not mid-stream", async () => {
      const r = build({ llm: streamingLlm("The deploy — green", [{ type: "text", delta: "The deploy — green" }]), streamUpdates: true, styleFix });
      await r.handle(r.msg("hi", "000.9"));
      // the stream showed what was written; the rewrite that adds the footer carries the fix
      expect(JSON.stringify(r.rec.appends)).toContain("The deploy — green");
      expect(r.updates.map((u) => String(u.text))).toEqual(["the deploy - green"]);
    });

    test("a rollover part that starts mid-line is no paragraph start: a cut line keeps its capital", async () => {
      // the rollover cuts at the last space it can reach, so the second message starts in the middle of a line
      const head = `The start ${"a".repeat(9_990)}`;
      const tail = `${"a".repeat(999)} The cut ${"b".repeat(100)}\nThe end`;
      const r = build({ llm: streamingLlm(head + tail, [{ type: "text", delta: head }, { type: "text", delta: tail }]), streamUpdates: true, styleFix });
      await r.handle(r.msg("hi", "000.9"));
      const texts = r.updates.map((u) => String(u.text));
      expect(texts).toHaveLength(2);
      expect(texts[0]?.startsWith("the start ")).toBe(true);
      expect(texts[1]?.startsWith("The cut ")).toBe(true);
      expect(texts[1]?.endsWith("\nthe end")).toBe(true);
    });

    test("a code block cut by a rollover stays code in the part that holds its end", async () => {
      // the cut knows nothing of fences: the second message starts inside the block the first one opened
      const head = `The start\n\`\`\`\n${"a".repeat(9_990)}`;
      const tail = ` ${"a".repeat(999)}\nIf x → y:\n    return a — b\n\`\`\`\nThe end — ok`;
      const r = build({ llm: streamingLlm(head + tail, [{ type: "text", delta: head }, { type: "text", delta: tail }]), streamUpdates: true, styleFix });
      await r.handle(r.msg("hi", "000.9"));
      const texts = r.updates.map((u) => String(u.text));
      expect(texts).toHaveLength(2);
      expect(texts[0]?.startsWith("the start\n```\n")).toBe(true);
      expect(texts[1]).toContain("If x → y:\n    return a — b\n```\nthe end - ok");
    });

    test("no rule named: the reply goes out as written", async () => {
      const r = build({ llm: streamingLlm("The deploy — green"), streamUpdates: false, styleFix: styleFixer({ rules: new Set() }) });
      await r.handle(r.msg("hi", "100.9"));
      expect(r.said.map((m) => m.text)).toEqual(["The deploy — green"]);
    });
  });

  test("tool steps are not part of the answer's stream: no cards, one status message of their own", async () => {
    const cards = Array.from({ length: 40 }, (_, i): LlmStreamEvent => ({
      type: "tool",
      id: `t${i}`,
      title: `run: step ${i}`,
      status: "in_progress",
      details: `log at: ${"d".repeat(250)} - line 1`,
    }));
    const r = build({
      llm: lingeringLlm("done", [{ type: "text", delta: "done" }, ...cards]),
      streamUpdates: true,
    });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.said).toHaveLength(0);
    // the answer streamed alone: one message, no task_update chunk in it, no rollover
    expect(r.opened()).toBe(1);
    expect(r.rec.appends.every((a) => !("chunks" in (a as object)))).toBe(true);
    expect(r.updates.map((u) => String(u.text))).toEqual(["done"]);
    expect(r.deletes).toHaveLength(0);
    // the 40 steps are in ONE status message in the same thread, capped
    expect(r.status.posts).toHaveLength(1);
    expect(r.status.posts[0]).toMatchObject({ channel: "C1", thread_ts: "000.9" });
    const lastBlocks = JSON.stringify((r.status.updates.at(-1) ?? r.status.posts[0])?.blocks);
    expect(lastBlocks).toContain('"type":"task_card"');
    expect(lastBlocks).not.toContain('"type":"plan"');
    expect(lastBlocks).toContain(", showing ");
  });
  test("a long answer still rolls over, and the steps take no room from it", async () => {
    const head = "a".repeat(10_000);
    const tail = "b".repeat(3_000);
    const steps = Array.from({ length: 30 }, (_, i): LlmStreamEvent => ({ type: "tool", id: `t${i}`, title: `run: ${i}`, status: "complete" }));
    const r = build({
      llm: streamingLlm(head + tail, [...steps, { type: "text", delta: head }, { type: "text", delta: tail }]),
      streamUpdates: true,
    });
    await r.handle(r.msg("hi", "000.9"));
    // 13,000 characters of text: two messages, rolled over for the text alone
    expect(r.opened()).toBe(2);
    expect(r.updates.map((u) => String(u.text)).join("")).toBe(head + tail);
  });
  test("posts once when streaming is disabled", async () => {
    const { handle, msg, said, rec } = build({
      llm: streamingLlm("plain post"),
      streamUpdates: false,
    });
    await handle(msg("hi"));
    expect(said).toEqual([{ text: "plain post" }]);
    expect(rec.stops).toBe(0);
  });

  test("a thread the bot opened stays in the thread - broadcast is the owner's reaction", async () => {
    const { handle, msg, updates } = build({
      llm: streamingLlm("hello there", [{ type: "text", delta: "hello there" }]),
      streamUpdates: true,
    });
    await handle(msg("hi"));
    // the one rewrite that signs it, never a reply_broadcast
    expect(updates).toHaveLength(1);
    expect(updates[0]?.reply_broadcast).toBeUndefined();
  });

  test("a streamed reply in its own thread is signed Jarvis, with no stamp, even with nothing to collapse", async () => {
    const { handle, msg, updates } = build({
      llm: streamingLlm("hello there", [{ type: "text", delta: "hello there" }]),
      streamUpdates: true,
    });
    await handle(msg("hi", "000.9"));
    expect(updates).toHaveLength(1);
    const blocks = updates[0]?.blocks as { type: string; block_id?: string; elements?: { text?: string }[] }[];
    const footer = blocks.at(-1);
    expect(footer).toMatchObject({ type: "context", block_id: FOOTER_BLOCK_ID });
    expect(footer?.elements?.[0]?.text).toStartWith("Jarvis");
    expect(footer?.elements?.[0]?.text).not.toContain("updated");
  });

  test("a signed plain post Slack refuses still goes out, bare", async () => {
    const posts: { text: string; blocks?: unknown[] }[] = [];
    const r = build({ llm: streamingLlm("plain post"), streamUpdates: false });
    const say = async (m: { text: string; blocks?: unknown[] }) => {
      posts.push(m);
      if (m.blocks) throw new Error("invalid_blocks");
    };
    await r.handle({ ...r.msg("hi"), say });
    expect(posts.map((p) => p.blocks === undefined)).toEqual([false, true]);
    expect(posts[1]?.text).toBe("plain post");
  });

  const TABLE_REPLY = `intro\n\`\`\`blockkit\n${JSON.stringify([
    {
      type: "table",
      rows: [
        [{ type: "raw_text", text: "Name" }, { type: "raw_text", text: "Qty" }],
        [{ type: "raw_text", text: "widget" }, { type: "raw_text", text: "" }],
      ],
    },
  ])}\n\`\`\`\n`;

  test("a reply whose blocks Slack refuses is never posted as a raw blockkit fence", async () => {
    // the stream dies on its first append and the post with blocks is refused: the last fallback
    const rec: Recorded = { appends: [], stops: 0, stopThrows: false, appendThrows: true };
    const r = build({ llm: streamingLlm(TABLE_REPLY, [{ type: "text", delta: TABLE_REPLY }]), streamUpdates: true, rec, refuseBlocks: true });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.said).toHaveLength(1);
    expect(r.said[0]?.text).not.toContain("blockkit");
    expect(r.said[0]?.text).toContain("Name | Qty\nwidget | -");
  });

  test("a dead stream's rewrite that Slack refuses is retried as words, not reposted", async () => {
    const rec: Recorded = { appends: [], stops: 0, stopThrows: true, appendThrows: false };
    const r = build({ llm: streamingLlm(TABLE_REPLY, [{ type: "text", delta: "half" }]), streamUpdates: true, rec, refuseUpdateBlocks: true });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.said).toHaveLength(0);
    expect(r.updates).toHaveLength(1);
    const sent = JSON.stringify(r.updates[0]);
    expect(sent).toContain("widget | -");
    expect(sent).not.toContain("blockkit");
  });

  test("a finished stream whose tidy-up blocks Slack refuses is rewritten as words, footer kept", async () => {
    const r = build({ llm: streamingLlm(TABLE_REPLY, [{ type: "text", delta: TABLE_REPLY }]), streamUpdates: true, refuseUpdateBlocks: true });
    await r.handle(r.msg("hi", "000.9"));
    expect(r.said).toHaveLength(0);
    expect(r.updates).toHaveLength(1);
    const sent = r.updates[0] as { text: string; blocks: { type: string; block_id?: string }[] };
    expect(sent.text).toContain("widget | -");
    expect(JSON.stringify(sent)).not.toContain("blockkit");
    expect(sent.blocks.at(-1)).toMatchObject({ block_id: FOOTER_BLOCK_ID });
  });

  test("a streamed Block Kit reply already at 50 blocks still fits its footer", async () => {
    const fifty = JSON.stringify(Array.from({ length: 50 }, () => ({ type: "divider" })));
    const text = `here\n\`\`\`blockkit\n${fifty}\n\`\`\``;
    const { handle, msg, updates } = build({ llm: streamingLlm(text, [{ type: "text", delta: text }]), streamUpdates: true });
    await handle(msg("hi", "000.9"));
    const blocks = updates.at(-1)?.blocks as { block_id?: string }[];
    expect(blocks.length).toBeLessThanOrEqual(50);
    expect(blocks.at(-1)).toMatchObject({ block_id: FOOTER_BLOCK_ID });
  });

  test("a plain post is signed too", async () => {
    const posts: { text: string; blocks?: unknown[] }[] = [];
    const r = build({ llm: streamingLlm("plain post"), streamUpdates: false });
    await r.handle({ ...r.msg("hi"), say: async (m) => void posts.push(m) });
    expect(posts).toHaveLength(1);
    const blocks = posts[0]?.blocks as { type: string; block_id?: string; text?: string }[];
    expect(blocks[0]).toEqual({ type: "markdown", text: "plain post" });
    expect(blocks.at(-1)).toMatchObject({ type: "context", block_id: FOOTER_BLOCK_ID });
  });

  test("a reply inside an existing thread stays in the thread", async () => {
    const { handle, msg, updates, said } = build({
      llm: streamingLlm("hello there", [{ type: "text", delta: "hello there" }]),
      streamUpdates: true,
    });
    await handle(msg("hi", "000.9"));
    expect(updates).toHaveLength(1);
    expect(updates[0]?.reply_broadcast).toBeUndefined();
    expect(said).toHaveLength(0);
  });

  test("a spoken review runs the command only for a message that tagged the bot", async () => {
    const PR = "https://github.com/o/r/pull/1";
    let brainRan = 0;
    // the quick-review brain is told apart by its prompt: it is not the chat brain
    const llm: LlmPort = { complete: async (p) => (p.system.includes("doing a real code review") || brainRan++, "chat answer") };
    const tagged = build({ llm, streamUpdates: false });
    await tagged.handle({ ...tagged.msg(`<@UBOT> review ${PR}`), mentioned: true });
    expect(brainRan).toBe(0); // quick-review took it, not the chat brain
    // the same words with no `mentioned` flag (an untagged DM, a followed thread's reply) are chat
    const untagged = build({ llm, streamUpdates: false });
    await untagged.handle(untagged.msg(`<@UBOT> review ${PR}`));
    expect(brainRan).toBe(1);
  });

  test("following a thread streams nothing for a note about staying quiet, and posts nothing", async () => {
    const { handle, msg, said, rec } = build({
      llm: streamingLlm("(empty reply — nothing to add here)", [
        { type: "text", delta: "(empty reply — nothing to add here)" },
      ]),
      streamUpdates: true,
    });
    await handle({ ...msg("hi", "000.9"), following: true });
    expect(rec.appends).toHaveLength(0);
    expect(said).toHaveLength(0);
  });

  test("following a thread streams once the turn is plainly working", async () => {
    const { handle, msg, said, rec } = build({
      llm: streamingLlm("fixed the conflicts", [
        { type: "tool", id: "t1", title: "run: gh pr view", status: "in_progress" },
        { type: "text", delta: "fixed the conflicts" },
      ]),
      streamUpdates: true,
    });
    await handle({ ...msg("hi", "000.9"), following: true });
    expect(rec.appends.length).toBeGreaterThan(0);
    expect(said).toHaveLength(0);
  });

  test("following a thread still posts a real answer", async () => {
    const { handle, msg, said } = build({ llm: streamingLlm("the index is missing"), streamUpdates: true });
    await handle({ ...msg("hi", "000.9"), following: true });
    expect(said).toEqual([{ text: "the index is missing" }]);
  });

  test("a batch reaches the model as one input: every message, in order, with its author", async () => {
    let seen = "";
    const llm: LlmPort = {
      complete: async (p) => {
        seen = (p.messages[p.messages.length - 1]?.content ?? "").split(TURN_CONTEXT_OPEN)[0]!;
        return "on it";
      },
    };
    const { handle, msg, said } = build({ llm, streamUpdates: false });
    await handle({
      ...msg("third", "000.9"),
      following: true,
      batch: [
        { userId: OWNER, text: "first", messageTs: "1.1" },
        { userId: "U0PAL0002", text: "second", messageTs: "1.2" },
        { userId: OWNER, text: "third", messageTs: "1.3" },
      ],
    });
    expect(seen).toContain("3 messages");
    expect(seen.indexOf("Kai: first")).toBeGreaterThan(-1);
    expect(seen.indexOf("Kai: first")).toBeLessThan(seen.indexOf("second"));
    expect(seen.indexOf("second")).toBeLessThan(seen.indexOf("Kai: third"));
    expect(said).toEqual([{ text: "on it" }]);
  });

  test("a batch of one reads exactly as a lone message did", async () => {
    let seen = "";
    const llm: LlmPort = {
      complete: async (p) => {
        seen = (p.messages[p.messages.length - 1]?.content ?? "").split(TURN_CONTEXT_OPEN)[0]!;
        return "ok";
      },
    };
    const { handle, msg } = build({ llm, streamUpdates: false });
    await handle({ ...msg("only this", "000.9"), following: true, batch: [{ userId: OWNER, text: "only this", messageTs: "1.1" }] });
    expect(seen).toBe("only this");
  });

  test("a batch that mentions a PR url and the word review is not run as a review command", async () => {
    let asked = false;
    const llm: LlmPort = {
      complete: async () => {
        asked = true;
        return "no command here";
      },
    };
    const { handle, msg } = build({ llm, streamUpdates: false });
    await handle({
      ...msg("https://github.com/o/r/pull/1", "000.9"),
      following: true,
      batch: [
        { userId: OWNER, text: "can someone review this", messageTs: "1.1" },
        { userId: "U0PAL0002", text: "https://github.com/o/r/pull/1", messageTs: "1.2" },
      ],
    });
    // went to the chat brain, not to the review command
    expect(asked).toBe(true);
  });

  test("no broadcast when the reply is a plain post inside an existing thread", async () => {
    const { handle, msg, said } = build({ llm: streamingLlm("plain post"), streamUpdates: false });
    await handle(msg("hi", "000.9"));
    expect(said).toEqual([{ text: "plain post" }]);
  });

  const thinkingLine = (posts: Record<string, unknown>[]) => posts.some((p) => JSON.stringify(p.blocks).includes("thinking.."));

  const thinkingCard = (appends: unknown[]) =>
    appends.some(
      (a) => "chunks" in (a as object) && (a as { chunks: Array<{ id: string }> }).chunks[0]?.id === "__thinking__",
    );

  test("a quick answer never flashes a thinking step", async () => {
    const quick = build({
      llm: streamingLlm("ok", [{ type: "text", delta: "ok" }]),
      streamUpdates: true,
      thinkingAfterMs: 1_000, // far longer than this turn takes
    });
    await quick.handle(quick.msg("this is a fairly long message that exceeds forty chars"));
    expect(thinkingCard(quick.rec.appends)).toBe(false);
  });

  test("a slow turn shows one, however short the message was", async () => {
    const slow: LlmPort = {
      complete: async () => "ok",
      stream: async (_p, sink) => {
        await new Promise((r) => setTimeout(r, 25));
        sink({ type: "text", delta: "ok" });
        return "ok";
      },
    };
    const b = build({ llm: slow, streamUpdates: true, thinkingAfterMs: 1 });
    await b.handle(b.msg("hi"));
    // a line in the status message, not a card in the answer, and gone again with the answer
    expect(thinkingLine(b.status.posts)).toBe(true);
    expect(thinkingCard(b.rec.appends)).toBe(false);
    await new Promise((r) => setTimeout(r, 40));
    expect(b.status.deletes).toEqual(["444.1"]);
  });
  test("with several labels the thinking placeholder is still the header card alone", async () => {
    const slow: LlmPort = {
      complete: async () => "ok",
      stream: async (_p, sink) => {
        await new Promise((r) => setTimeout(r, 25));
        sink({ type: "text", delta: "ok" });
        return "ok";
      },
    };
    const b = build({ llm: slow, streamUpdates: true, thinkingAfterMs: 1, thinkingLabels: ["a", "b", "c"] });
    await b.handle(b.msg("hi"));
    const first = b.status.posts[0] as { blocks?: { type: string }[] } | undefined;
    expect(first?.blocks?.filter((x) => x.type === "task_card")).toHaveLength(1);
  });
  test("a message queued behind a running turn opens no reply until its own turn starts", async () => {
    // Opened on arrival, the queued turn's reply sat above the running turn's
    // answer, and the thread read out of order.
    let release = () => {};
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const llm: LlmPort = {
      complete: async () => "ok",
      stream: async (_p, sink) => {
        if (calls++ === 0) await gate;
        sink({ type: "text", delta: "ok" });
        return "ok";
      },
    };
    const b = build({ llm, streamUpdates: true, thinkingAfterMs: 1, threadQueue: createThreadQueue() });
    const first = b.handle(b.msg("set it up"));
    await new Promise((r) => setTimeout(r, 40));
    expect(b.status.posts).toHaveLength(1); // the first turn's thinking line
    const second = b.handle(b.msg("and a table please"));
    await new Promise((r) => setTimeout(r, 25));
    expect(b.status.posts).toHaveLength(1); // the queued one has shown nothing
    expect(b.opened()).toBe(0);
    release();
    await Promise.all([first, second]);
    expect(b.opened()).toBe(2);
  });

  test("posts an error message when respond throws", async () => {
    const boom: LlmPort = {
      complete: async () => "x",
      stream: async () => {
        throw new Error("llm down");
      },
    };
    const { handle, msg, said } = build({ llm: boom, streamUpdates: true });
    await handle(msg("hi"));
    expect(said).toHaveLength(1);
    expect(said[0]?.text).toContain("error");
  });

  const card: LlmStreamEvent = { type: "tool", id: "t1", title: "run: git status", status: "complete" };

  test("a streamed note about not replying is taken back, and nothing is posted", async () => {
    const { handle, msg, said, updates, deletes } = build({
      llm: streamingLlm("No response requested.", [card, { type: "text", delta: "No response requested." }]),
      streamUpdates: true,
    });
    await handle(msg("ok", "000.9"));
    expect(deletes).toEqual(["222.2"]);
    expect(updates).toHaveLength(0);
    expect(said).toHaveLength(0);
  });

  test("a turn that showed only steps and wrote nothing leaves no stream message at all", async () => {
    const { handle, msg, said, updates, deletes, status } = build({
      llm: lingeringLlm("", [card]),
      streamUpdates: true,
    });
    await handle(msg("ok", "000.9"));
    // the tool step has its own message, which a clean turn takes down again; no stream was opened,
    // so nothing was rewritten or deleted, and the turn's (fallback) words are one plain post
    expect(updates).toHaveLength(0);
    expect(deletes).toHaveLength(0);
    expect(said).toHaveLength(1);
    expect(said[0]?.text.trim()).not.toBe("");
    expect(status.posts).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 30));
    expect(status.deletes).toEqual(["444.1"]);
  });

  test("steps that all finish before the first edit never show a message at all", async () => {
    const { handle, msg, status } = build({ llm: streamingLlm("", [card]), streamUpdates: true });
    await handle(msg("ok", "000.9"));
    await new Promise((r) => setTimeout(r, 30));
    expect(status.posts).toHaveLength(0);
    expect(status.deletes).toHaveLength(0);
  });

  test("a turn whose reply is dropped (NO_REPLY) leaves no status message, failures included", async () => {
    const failed: LlmStreamEvent = { type: "tool", id: "t9", title: "run: gh pr view", status: "error" };
    const r = build({ llm: lingeringLlm("NO_REPLY", [card, failed]), streamUpdates: true });
    await r.handle(r.msg("ok", "000.9"));
    await new Promise((res) => setTimeout(res, 40));
    expect(r.said).toHaveLength(0);
    expect(r.status.posts).toHaveLength(1);
    expect(r.status.deletes).toEqual(["444.1"]);
    expect(r.status.updates.some((u) => JSON.stringify(u.blocks).includes("failed"))).toBe(false);
  });

  test("a turn that only runs tools puts the session in processing, and idles it at the end", async () => {
    const r = build({ llm: lingeringLlm("done", [card], 40), streamUpdates: true });
    await r.handle(r.msg("ok", "000.9"));
    const statuses = r.apiCalls.filter((c) => c.method === "agents.sessions.setStatus").map((c) => c.args.status);
    expect(statuses).toEqual(["processing", "active"]);
  });

  test("a turn with a failed step leaves its status message collapsed to the failure", async () => {
    const failed: LlmStreamEvent = { type: "tool", id: "t9", title: "run: gh pr view", status: "error" };
    const { handle, msg, status, updates } = build({
      llm: streamingLlm("done", [card, failed, { type: "text", delta: "done" }]),
      streamUpdates: true,
    });
    await handle(msg("ok", "000.9"));
    await new Promise((r) => setTimeout(r, 30));
    expect(status.deletes).toHaveLength(0);
    const last = JSON.stringify(status.updates.at(-1)?.blocks ?? status.posts.at(-1)?.blocks);
    expect(last).toContain("2 steps, 1 failed");
    expect(last).toContain("run: gh pr view");
    // the answer message carries only its footer, not the step summary
    expect(JSON.stringify(updates.at(-1)?.blocks)).not.toContain("steps");
  });
  describe("a turn that posted its answer itself", () => {
    const ANSWER =
      "The checkout latency came from the orders query: it scanned four million rows because the created_at index was dropped in the last migration. I re-added the index and p95 went from 1.8s to 120ms.";
    const REWORDED =
      "Checkout was slow because the orders query scanned four million rows, the created_at index having been dropped by the last migration. The index is back and p95 is now 120ms. I put all of it in the message I posted above.";
    const VI_POST =
      "dạ stuck thật anh :man-bowing::skin-tone-2: sub agent Fable cũ chết theo turn hôm đó, 2h21m không branch, không PR. lỗi của em: chỉ watch file kết quả, không watch con agent nên nó chết mà không ai biết\n- đã chạy lại Fable dạng process riêng, không chết theo turn nữa\n- 2 watch: một cái báo khi bài xong, một cái báo ngay nếu writer chết giữa chừng\n- lỗ này nằm ở skill blog, em đã gửi bug report #4 để anh duyệt sửa\nxong em gửi tiêu đề, PR, ảnh diagram + nút Publish/Revise vào thread này, tối đa 3 tiếng :coffee:";
    const VI_REPLY =
      "Dạ stuck thật anh :man-bowing::skin-tone-2: Sub agent Fable cũ chết theo turn hôm đó. Sau 2h21m vẫn không có branch, không có PR nào. Lỗi của em: em chỉ watch file kết quả, không watch chính con agent, nên nó chết mà không ai biết. Em cập nhật hết trong message em đã post ở thread này rồi.  - em đã chạy lại Fable thành một process riêng, lần này không chết theo turn nữa - có 2 watch: một cái báo khi bài xong, một cái báo ngay nếu writer chết giữa chừng - lỗ này nằm ở skill blog, em đã gửi bug report #4 chờ anh duyệt sửa  Bài xong em gửi vào thread này tiêu đề, link PR, ảnh diagram và nút Publish/Revise, tối đa 3 tiếng :coffee:";
    const CORRECTION = "Correction: staging is NOT green, the smoke suite failed.";
    /** The turn `turn` of the thread `000.9` posted `text` into `postedTo` (the proxy only notes the turn's own thread). */
    const selfPost = (selfPosts: SelfPosts, turn: string, text: string, postedTo = "000.9", ts = "333.3") =>
      selfPosts.record(turn, "000.9", {
        method: "chat.postMessage",
        params: { channel: "C1", thread_ts: postedTo, text },
        answer: JSON.stringify({ ok: true, ts }),
      });
    /** A model that posts `posted` into the thread through the proxy under its own turn's ticket, then streams `events` and closes with `final`. */
    const postingLlm = (
      selfPosts: SelfPosts,
      posted: string,
      final: string,
      events: LlmStreamEvent[] = [],
      postedTo = "000.9",
    ): LlmPort => ({
      complete: async (p) => {
        if (p.runTicket) selfPost(selfPosts, p.runTicket, posted, postedTo);
        return final;
      },
      stream: async (p, sink) => {
        if (p.runTicket) selfPost(selfPosts, p.runTicket, posted, postedTo);
        for (const e of events) sink(e);
        return final;
      },
    });
    const turnBuild = (selfPosts: SelfPosts, llm: LlmPort, streamUpdates = true, extra: { stored?: Record<string, { text?: string; blocks?: Record<string, unknown>[] }>; repliesThrows?: boolean } = {}) =>
      build({ llm, streamUpdates, selfPosts, ...extra });

    test("the real Vietnamese reword is dropped without ever streaming, the posted one stays, the drop is logged", async () => {
      const selfPosts = createSelfPosts();
      const r = turnBuild(selfPosts, postingLlm(selfPosts, VI_POST, VI_REPLY, [card, { type: "text", delta: VI_REPLY }]));
      await r.handle(r.msg("stuck chưa", "000.9"));
      // the turn had posted before its closing reply: no stream message was ever opened for it
      expect(r.opened()).toBe(0);
      expect(r.rec.appends).toHaveLength(0);
      expect(r.deletes).toHaveLength(0);
      expect(r.updates).toHaveLength(0);
      expect(r.said).toHaveLength(0);
      const line = r.logs.find((l) => l.startsWith("closing reply outcome=dropped-own-post"));
      expect(line).toContain("thread=000.9");
      expect(line).toContain(`length=${VI_REPLY.length}`);
    });

    test("any closing reply is dropped, a correction included", async () => {
      const selfPosts = createSelfPosts();
      const r = turnBuild(selfPosts, postingLlm(selfPosts, ANSWER, CORRECTION, [card, { type: "text", delta: CORRECTION }]));
      await r.handle(r.msg("is staging green", "000.9"));
      // the turn had posted before its closing reply: no stream message was ever opened for it
      expect(r.opened()).toBe(0);
      expect(r.rec.appends).toHaveLength(0);
      expect(r.deletes).toHaveLength(0);
      expect(r.updates).toHaveLength(0);
      expect(r.said).toHaveLength(0);
    });

    describe("the footer of a turn that posted its own answer (bug #24)", () => {
      const footerOf = (u: Record<string, unknown>) => (u.blocks as { block_id?: string; elements?: { text: string }[] }[]).filter((b) => b.block_id === "jv_footer");
      const twoPosts = (selfPosts: SelfPosts): LlmPort => ({
        complete: async () => "NO_REPLY",
        stream: async (p) => {
          if (p.runTicket) {
            selfPost(selfPosts, p.runTicket, ANSWER, "000.9", "333.1");
            selfPost(selfPosts, p.runTicket, ANSWER, "000.9", "333.3");
          }
          return "NO_REPLY";
        },
      });

      test("the last own post gets the footer, blocks kept, the closing reply stays dropped", async () => {
        const selfPosts = createSelfPosts();
        const blocks = [{ type: "section", text: { type: "mrkdwn", text: "board" } }];
        const r = turnBuild(selfPosts, twoPosts(selfPosts), true, { stored: { "333.1": { text: "first", blocks }, "333.3": { text: ANSWER, blocks } } });
        await r.handle(r.msg("is staging green", "000.9"));
        expect(r.updates).toHaveLength(1);
        const [u] = r.updates;
        expect(u?.ts).toBe("333.3");
        expect((u?.blocks as unknown[]).slice(0, 1)).toEqual(blocks);
        expect(footerOf(u as Record<string, unknown>)).toHaveLength(1);
        expect(footerOf(u as Record<string, unknown>)[0]?.elements?.[0]?.text).toContain("Jarvis");
        expect(r.said).toHaveLength(0);
        expect(r.deletes).toHaveLength(0);
      });

      test("a plain text post is rebuilt as blocks with the footer", async () => {
        const selfPosts = createSelfPosts();
        const r = turnBuild(selfPosts, postingLlm(selfPosts, ANSWER, "NO_REPLY"), true, { stored: { "333.3": { text: ANSWER } } });
        await r.handle(r.msg("is staging green", "000.9"));
        expect(r.updates).toHaveLength(1);
        expect(r.updates[0]?.text).toBe(ANSWER);
        expect(footerOf(r.updates[0] as Record<string, unknown>)).toHaveLength(1);
      });

      test("a post that already has a footer is left untouched", async () => {
        const selfPosts = createSelfPosts();
        const footed = [{ type: "markdown", text: VI_POST }, { type: "context", block_id: "jv_footer", elements: [{ type: "mrkdwn", text: "Jarvis" }] }];
        const r = turnBuild(selfPosts, postingLlm(selfPosts, VI_POST, VI_REPLY), true, { stored: { "333.3": { text: VI_POST, blocks: footed } } });
        await r.handle(r.msg("is staging green", "000.9"));
        expect(r.updates).toHaveLength(0);
      });

      test("a post already at 50 blocks keeps the cap: content is clipped for the footer", async () => {
        const selfPosts = createSelfPosts();
        const full = Array.from({ length: 50 }, (_, i) => ({ type: "section", text: { type: "mrkdwn", text: `s${i}` } }));
        const r = turnBuild(selfPosts, postingLlm(selfPosts, ANSWER, "NO_REPLY"), true, { stored: { "333.3": { text: ANSWER, blocks: full } } });
        await r.handle(r.msg("is staging green", "000.9"));
        const blocks = r.updates[0]?.blocks as { block_id?: string }[];
        expect(blocks).toHaveLength(50);
        expect(blocks.at(-1)?.block_id).toBe("jv_footer");
      });

      test("a failed read or a refused update is logged and never breaks the turn", async () => {
        const a = createSelfPosts();
        const read = turnBuild(a, postingLlm(a, ANSWER, "NO_REPLY"), true, { repliesThrows: true });
        await read.handle(read.msg("is staging green", "000.9"));
        expect(read.updates).toHaveLength(0);
        expect(read.logs.some((l) => l.includes("footer for the turn's own post failed"))).toBe(true);
        const b = createSelfPosts();
        const refused = build({ llm: postingLlm(b, ANSWER, "NO_REPLY"), streamUpdates: true, selfPosts: b, stored: { "333.3": { text: ANSWER } }, updateThrows: true });
        await refused.handle(refused.msg("is staging green", "000.9"));
        expect(refused.logs.some((l) => l.includes("footer for the turn's own post failed"))).toBe(true);
      });

      test("a quiet turn with no post of its own stays as it is", async () => {
        const selfPosts = createSelfPosts();
        const r = turnBuild(selfPosts, { complete: async () => "NO_REPLY", stream: async () => "NO_REPLY" }, true, { stored: { "333.3": { text: ANSWER } } });
        await r.handle(r.msg("hello", "000.9"));
        expect(r.updates).toHaveLength(0);
        expect(r.said).toHaveLength(0);
      });
    });

    test("narration streamed before the post stays shown until the end, then goes; the closing reply after the post never streams", async () => {
      const selfPosts = createSelfPosts();
      const llm: LlmPort = {
        complete: async () => REWORDED,
        stream: async (p, sink) => {
          sink({ type: "text", delta: "Looking into the orders query.\n\n" });
          if (p.runTicket) selfPost(selfPosts, p.runTicket, ANSWER);
          sink({ type: "text", delta: REWORDED });
          return REWORDED;
        },
      };
      const r = turnBuild(selfPosts, llm);
      await r.handle(r.msg("why is checkout slow", "000.9"));
      // only the narration was ever written; the reworded answer was held back
      expect(r.opened()).toBe(1);
      expect(JSON.stringify(r.rec.appends)).toContain("Looking into");
      expect(JSON.stringify(r.rec.appends)).not.toContain("scanned four million");
      expect(r.deletes).toContain("222.2");
      expect(r.updates).toHaveLength(0);
      expect(r.said).toHaveLength(0);
    });

    test("an own post of any kind drops the closing reply: a short progress line, several of them, a post grown to answer size, a post with blocks", async () => {
      const PROGRESS = "đang đối chiếu root cause, tìm xem query tile nằm ở đâu";
      const progressPosts = createSelfPosts();
      const p = turnBuild(progressPosts, postingLlm(progressPosts, PROGRESS, ANSWER, [card, { type: "text", delta: ANSWER }]));
      await p.handle(p.msg("why is checkout slow", "000.9"));
      // the turn had posted before its closing reply: no stream message was ever opened for it, nothing is sent
      expect(p.opened()).toBe(0);
      expect(p.said).toHaveLength(0);
      expect(p.deletes).toHaveLength(0);
      expect(p.logs.some((l) => l.includes("outcome=dropped-own-post"))).toBe(true);
      // the reply never replaces the turn's own post
      expect(JSON.stringify(p.updates)).not.toContain("orders query");

      const manyPosts = createSelfPosts();
      const manyLlm: LlmPort = {
        complete: async () => ANSWER,
        stream: async (p2, sink) => {
          if (p2.runTicket) {
            selfPost(manyPosts, p2.runTicket, "đang đọc log", "000.9", "333.3");
            selfPost(manyPosts, p2.runTicket, "đang đối chiếu root cause", "000.9", "333.4");
          }
          sink({ type: "text", delta: ANSWER });
          return ANSWER;
        },
      };
      const m = turnBuild(manyPosts, manyLlm);
      await m.handle(m.msg("why is checkout slow", "000.9"));
      expect(m.said).toHaveLength(0);
      expect(m.opened()).toBe(0);
      expect(m.logs.filter((l) => l.startsWith("closing reply outcome="))).toEqual([expect.stringContaining("own_posts=2")]);

      const grownPosts = createSelfPosts();
      const grown: LlmPort = {
        complete: async () => ANSWER,
        stream: async (p3, sink) => {
          if (p3.runTicket) {
            selfPost(grownPosts, p3.runTicket, "đang đối chiếu root cause", "000.9", "333.3");
            grownPosts.record(p3.runTicket, "000.9", { method: "chat.update", params: { channel: "C1", ts: "333.3", text: ANSWER }, answer: JSON.stringify({ ok: true, ts: "333.3" }) });
          }
          sink({ type: "text", delta: ANSWER });
          return ANSWER;
        },
      };
      const g = turnBuild(grownPosts, grown);
      await g.handle(g.msg("why is checkout slow", "000.9"));
      expect(g.said).toHaveLength(0);
      expect(g.logs.some((l) => l.includes("outcome=dropped-own-post"))).toBe(true);

      const richPosts = createSelfPosts();
      const rich: LlmPort = {
        complete: async () => ANSWER,
        stream: async (p4, sink) => {
          if (p4.runTicket)
            richPosts.record(p4.runTicket, "000.9", {
              method: "chat.postMessage",
              params: { channel: "C1", thread_ts: "000.9", text: "đang chạy", blocks: JSON.stringify([{ type: "divider" }]) },
              answer: JSON.stringify({ ok: true, ts: "333.3" }),
            });
          sink({ type: "text", delta: ANSWER });
          return ANSWER;
        },
      };
      const r = turnBuild(richPosts, rich);
      await r.handle(r.msg("why is checkout slow", "000.9"));
      expect(r.said).toHaveLength(0);
    });

    test("a closing reply that carries the old KEEP_REPLY line is dropped after a post and is plain text without one", async () => {
      const selfPosts = createSelfPosts();
      const closing = `${CORRECTION}\nKEEP_REPLY`;
      const r = turnBuild(selfPosts, postingLlm(selfPosts, "Staging is green.", closing, [card, { type: "text", delta: closing }]), false);
      await r.handle(r.msg("is staging green", "000.9"));
      expect(r.said).toHaveLength(0);
      expect(JSON.stringify(r.updates)).not.toContain("NOT green");
      const noPost = build({ llm: streamingLlm(closing, [{ type: "text", delta: closing }]), streamUpdates: true });
      await noPost.handle(noPost.msg("is staging green", "000.9"));
      expect(JSON.stringify(noPost.updates)).toContain("KEEP_REPLY");
    });

    describe("one closing-reply log line per turn", () => {
      const lines = (logs: readonly string[]) => logs.filter((l) => l.startsWith("closing reply outcome="));

      test("a turn that posted nothing: posted, with channel, thread, no own posts and the reply length", async () => {
        const r = build({ llm: streamingLlm(CORRECTION, [{ type: "text", delta: CORRECTION }]), streamUpdates: true });
        await r.handle(r.msg("is staging green", "000.9"));
        expect(lines(r.logs)).toHaveLength(1);
        expect(lines(r.logs)[0]).toContain("outcome=posted");
        expect(lines(r.logs)[0]).toContain("thread=000.9");
        expect(lines(r.logs)[0]).toContain("own_posts=0");
        expect(lines(r.logs)[0]).toContain(`reply_length=${CORRECTION.length}`);
      });

      test("a quiet answer, with or without an own post, is logged as dropped-no-reply or dropped-silence-note", async () => {
        const plain = build({ llm: streamingLlm("NO_REPLY", []), streamUpdates: true });
        await plain.handle(plain.msg("hello", "000.9"));
        expect(lines(plain.logs)).toHaveLength(1);
        expect(lines(plain.logs)[0]).toMatch(/outcome=dropped-(no-reply|silence-note)/);
        const selfPosts = createSelfPosts();
        const posted = turnBuild(selfPosts, postingLlm(selfPosts, ANSWER, "NO_REPLY"), true, { stored: { "333.3": { text: ANSWER } } });
        await posted.handle(posted.msg("is staging green", "000.9"));
        expect(lines(posted.logs)).toHaveLength(1);
        expect(lines(posted.logs)[0]).toContain("outcome=dropped-silence-note");
        expect(lines(posted.logs)[0]).toContain("own_posts=1");
      });

      test("a closing reply after an own post, even a silent-looking one, is one dropped-own-post line", async () => {
        const selfPosts = createSelfPosts();
        const r = turnBuild(selfPosts, postingLlm(selfPosts, ANSWER, REWORDED), false);
        await r.handle(r.msg("why is checkout slow", "000.9"));
        expect(lines(r.logs)).toHaveLength(1);
        expect(lines(r.logs)[0]).toContain("outcome=dropped-own-post");
        expect(lines(r.logs)[0]).toContain(`reply_length=${REWORDED.length}`);
      });
    });

    test("without streaming, a closing reply after a self-post is not posted either", async () => {
      const selfPosts = createSelfPosts();
      const r = turnBuild(selfPosts, postingLlm(selfPosts, ANSWER, REWORDED), false);
      await r.handle(r.msg("why is checkout slow", "000.9"));
      expect(r.said).toHaveLength(0);
      expect(r.deletes).toHaveLength(0);
    });

    test("the turn's record is gone once it is over", async () => {
      const selfPosts = createSelfPosts();
      let ticket: string | undefined;
      const llm: LlmPort = {
        complete: async () => REWORDED,
        stream: async (p, sink) => {
          ticket = p.runTicket;
          if (ticket) selfPost(selfPosts, ticket, ANSWER);
          sink({ type: "text", delta: REWORDED });
          return REWORDED;
        },
      };
      const r = turnBuild(selfPosts, llm);
      await r.handle(r.msg("why is checkout slow", "000.9"));
      expect(ticket).toBeDefined();
      expect(selfPosts.posts(ticket as string)).toEqual([]);
    });

    test("a post recorded before the turn started (another turn's, same thread) never silences its reply", async () => {
      const selfPosts = createSelfPosts();
      // a watch hand-back / tell / command posted this earlier, under a ticket of its own
      selfPost(selfPosts, "some-other-turn-ticket", ANSWER);
      const r = turnBuild(selfPosts, streamingLlm(REWORDED, [card, { type: "text", delta: REWORDED }]));
      await r.handle(r.msg("status?", "000.9"));
      expect(r.deletes).toHaveLength(0);
      expect(r.updates).toHaveLength(1);
      expect(String(r.updates[0]?.text)).toContain("orders query");
    });

    test("a self-post in another thread silences nothing", async () => {
      const selfPosts = createSelfPosts();
      const r = turnBuild(selfPosts, postingLlm(selfPosts, ANSWER, REWORDED, [card, { type: "text", delta: REWORDED }], "555.5"));
      await r.handle(r.msg("why is checkout slow", "000.9"));
      expect(r.deletes).toHaveLength(0);
      expect(r.updates).toHaveLength(1);
      expect(String(r.updates[0]?.text)).toContain("orders query");
    });

    test("a top-level self-post silences nothing", async () => {
      const selfPosts = createSelfPosts();
      const r = turnBuild(selfPosts, postingLlm(selfPosts, ANSWER, REWORDED, [card, { type: "text", delta: REWORDED }], "none"));
      await r.handle(r.msg("why is checkout slow", "000.9"));
      expect(r.deletes).toHaveLength(0);
      expect(r.updates).toHaveLength(1);
    });

    test("a turn that posted nothing replies as always", async () => {
      const r = turnBuild(createSelfPosts(), streamingLlm(REWORDED), false);
      await r.handle(r.msg("why is checkout slow", "000.9"));
      expect(r.said).toHaveLength(1);
    });

    test("NO_REPLY after a self-post leaves nothing and never streams, logged as a silence note", async () => {
      const selfPosts = createSelfPosts();
      const r = turnBuild(selfPosts, postingLlm(selfPosts, ANSWER, "NO_REPLY", [card, { type: "text", delta: "Posting the answer now." }, { type: "text", delta: "NO_REPLY" }]));
      await r.handle(r.msg("why is checkout slow", "000.9"));
      // the turn had posted before its closing reply: no stream message was ever opened for it
      expect(r.opened()).toBe(0);
      expect(r.rec.appends).toHaveLength(0);
      expect(r.deletes).toHaveLength(0);
      expect(r.updates).toHaveLength(0);
      expect(r.said).toHaveLength(0);
      expect(r.logs.filter((l) => l.startsWith("closing reply outcome="))).toEqual([expect.stringContaining("outcome=dropped-silence-note")]);
    });
  });

  test("a normal turn that ends with NO_REPLY after narration leaves nothing, with no self-post at all", async () => {
    const r = build({
      llm: streamingLlm("NO_REPLY", [card, { type: "text", delta: "Looking at it." }]),
      streamUpdates: true,
    });
    await r.handle(r.msg("ok thanks", "000.9"));
    expect(r.deletes).toEqual(["222.2"]);
    expect(r.updates).toHaveLength(0);
    expect(r.said).toHaveLength(0);
  });

  test("a normal turn that ends with NO_REPLY and never streamed posts nothing", async () => {
    const r = build({ llm: streamingLlm("NO_REPLY"), streamUpdates: false });
    await r.handle(r.msg("ok thanks", "000.9"));
    expect(r.said).toHaveLength(0);
  });

  test("a following turn that only looked around and stayed quiet leaves nothing", async () => {
    const { handle, msg, said, updates, deletes } = build({
      llm: streamingLlm("nothing to add", [card, { type: "text", delta: "nothing to add" }]),
      streamUpdates: true,
    });
    await handle({ ...msg("hi", "000.9"), following: true });
    expect(deletes).toEqual(["222.2"]);
    expect(updates).toHaveLength(0);
    expect(said).toHaveLength(0);
  });

  test("an answer that never streamed as text is posted whole, next to the steps' own message", async () => {
    const big = (id: string): LlmStreamEvent => ({ ...card, id, title: `run: ${id}`, status: "in_progress", details: `log at: ${"d".repeat(250)} - line 1` });
    const cards = Array.from({ length: 40 }, (_, i) => big(`t${i}`));
    const r = build({ llm: lingeringLlm("the answer", cards), streamUpdates: true });
    await r.handle(r.msg("hi", "000.9"));
    // no stream was ever opened for the answer, so it is a plain post
    expect(r.opened()).toBe(0);
    expect(r.updates).toHaveLength(0);
    expect(r.said.map((m) => m.text)).toEqual(["the answer"]);
    expect(r.status.posts).toHaveLength(1);
  });
  test("a turn that fails after showing steps ends its status message and says so", async () => {
    const failing: LlmPort = {
      complete: async () => "x",
      stream: async (_p, sink) => {
        sink(card);
        await new Promise((r) => setTimeout(r, 25));
        throw new Error("llm down");
      },
    };
    const { handle, msg, said, status } = build({ llm: failing, streamUpdates: true });
    await handle(msg("hi", "000.9"));
    await new Promise((r) => setTimeout(r, 30));
    expect(said[0]?.text).toContain("error");
    expect(status.deletes).toEqual(["444.1"]);
  });});

describe("Block Kit the brain built", () => {
  const rig = (views: Record<string, Record<string, unknown>> = {}, refuse?: string) => {
    const turns: Incoming[] = [];
    const opened: { how: string; args: Record<string, unknown> }[] = [];
    const posted: Record<string, unknown>[] = [];
    const acks: number[] = [];
    const call = (how: string) => async (args: Record<string, unknown>) => {
      if (refuse) throw Object.assign(new Error("boom"), { data: { error: refuse, response_metadata: { messages: ["[ERROR] bad block"] } } });
      opened.push({ how, args });
      return {};
    };
    const client = {
      chat: { postMessage: async (a: Record<string, unknown>) => void posted.push(a) },
      views: { open: call("open"), push: call("push") },
    };
    const { onKitAction, onKitView } = createKitListeners(
      { get: (id) => views[id] },
      async (m) => void turns.push(m),
      () => {},
    );
    const ack = async () => void acks.push(1);
    return { onKitAction, onKitView, turns, opened, posted, acks, client, ack };
  };

  test("a press on a message is acked and becomes a turn in that thread, from whoever pressed", async () => {
    const r = rig();
    await r.onKitAction({
      ack: r.ack,
      client: r.client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", thread_ts: "100.1" } },
      action: { action_id: "jv:approve", type: "button", value: "refund-42" },
    });
    expect(r.acks).toHaveLength(1);
    const [turn] = r.turns;
    expect(turn).toMatchObject({ channelId: "C1", threadTs: "100.1", userId: "U2" });
    expect(turn?.text).toContain("`jv:approve`");
    expect(turn?.text).toContain("`refund-42`");
    // never the pressed message's own ts, or the turn reads that message instead
    expect(turn?.messageTs).not.toBe("200.2");
    await turn?.say({ text: "done" });
    expect(r.posted).toEqual([{ channel: "C1", text: "done" }]);
  });

  test("a cloudwatch Confirm / Cancel press is acked but never becomes a turn for the model", async () => {
    const r = rig();
    for (const id of ["jv:cloudwatch:confirm", "jv:cloudwatch:cancel"]) {
      await r.onKitAction({
        ack: r.ack,
        client: r.client,
        body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", thread_ts: "100.1" } },
        action: { action_id: id, type: "button", value: "7" },
      });
    }
    expect(r.acks).toHaveLength(2);
    expect(r.turns).toEqual([]);
    expect(r.opened).toEqual([]);
  });

  const choice = [
    { type: "section", text: { type: "mrkdwn", text: "Which?" } },
    { type: "actions", elements: [{ type: "button", action_id: "jv:a", text: { type: "plain_text", text: "Option A" }, value: "a" }] },
  ];

  test("a pressed button locks its message before the turn, naming the choice", async () => {
    const r = rig();
    const updates: Record<string, unknown>[] = [];
    const order: string[] = [];
    const client = { ...r.client, chat: { ...r.client.chat, update: async (a: Record<string, unknown>) => void (updates.push(a), order.push("update")) } };
    const { onKitAction } = createKitListeners(undefined, async () => void order.push("turn"), () => {});
    await onKitAction({
      ack: r.ack,
      client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", thread_ts: "100.1", text: "Which?", blocks: choice } },
      action: { action_id: "jv:a", type: "button", value: "a", text: { text: "Option A" } },
    });
    expect(order).toEqual(["update", "turn"]);
    expect(updates[0]).toMatchObject({ channel: "C1", ts: "200.2", text: "Which?" });
    const blocks = updates[0]?.blocks as { type: string; elements?: { text?: string }[] }[];
    // the settled note; the edit adds no footer and no "updated" stamp to a message the model posted itself
    expect(blocks.map((b) => b.type)).toEqual(["section", "actions", "context"]);
    expect(JSON.stringify(blocks[1])).toContain("jv:settled:a");
    expect(blocks[2]?.elements?.[0]?.text).toContain("<@U2> chose *Option A*");
    expect(JSON.stringify(blocks)).not.toContain(FOOTER_BLOCK_ID);
    expect(JSON.stringify(blocks)).not.toContain("updated");
  });

  const team = [
    { type: "section", block_id: "heavy", text: { type: "mrkdwn", text: "Pick" }, accessory: { type: "checkboxes", action_id: "jv:team", options: [] } },
    { type: "actions", elements: [{ type: "button", action_id: "jv:deploy", text: { type: "plain_text", text: "Deploy" }, value: "go" }] },
  ];

  test("a checkbox tick next to a button is acked and stays silent", async () => {
    const r = rig();
    await r.onKitAction({
      ack: r.ack,
      client: r.client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", thread_ts: "100.1", blocks: team } },
      action: { action_id: "jv:team", type: "checkboxes", block_id: "heavy", selected_options: [{ value: "ironman" }] },
    });
    expect(r.acks).toHaveLength(1);
    expect(r.turns).toHaveLength(0);
  });

  test("the button's turn carries every pick on the message", async () => {
    const r = rig();
    await r.onKitAction({
      ack: r.ack,
      client: { ...r.client, chat: { ...r.client.chat, update: async () => ({}) } },
      body: {
        user: { id: "U2" },
        channel: { id: "C1" },
        message: { ts: "200.2", thread_ts: "100.1", blocks: team },
        state: { values: { heavy: { "jv:team": { type: "checkboxes", selected_options: [{ value: "ironman" }, { value: "thor" }] } } } },
      },
      action: { action_id: "jv:deploy", type: "button", value: "go" },
    });
    expect(r.turns[0]?.text).toContain("`heavy.jv:team`: ironman, thor");
  });

  test("a checkbox with no button on its message is still its own turn", async () => {
    const r = rig();
    await r.onKitAction({
      ack: r.ack,
      client: r.client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", thread_ts: "100.1", blocks: [team[0]!] } },
      action: { action_id: "jv:team", type: "checkboxes", selected_options: [{ value: "ironman" }] },
    });
    expect(r.turns).toHaveLength(1);
  });

  test("a press on a settled button is acked and does nothing", async () => {
    const r = rig();
    await r.onKitAction({
      ack: r.ack,
      client: r.client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", blocks: choice } },
      action: { action_id: "jv:settled:a", type: "button", value: "a" },
    });
    expect(r.acks).toHaveLength(1);
    expect(r.turns).toHaveLength(0);
  });

  test("unticking a settled checkbox puts the message back as it was settled", async () => {
    const r = rig();
    const updates: Record<string, unknown>[] = [];
    const client = { ...r.client, chat: { ...r.client.chat, update: async (a: Record<string, unknown>) => void updates.push(a) } };
    const boxes = { type: "checkboxes", action_id: "jv:settled:team", options: [], initial_options: [] };
    const settled = [{ type: "actions", block_id: "team", elements: [boxes] }];
    await r.onKitAction({
      ack: r.ack,
      client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", text: "Team", blocks: settled } },
      action: { action_id: "jv:settled:team", type: "checkboxes", selected_options: [] },
    });
    // a new block id each time, or Slack keeps the box as the person left it
    expect(updates).toEqual([
      {
        channel: "C1",
        ts: "200.2",
        text: "Team",
        blocks: [{ type: "actions", block_id: "team~", elements: [boxes] }],
      },
    ]);
    expect(r.turns).toHaveLength(0);

    await r.onKitAction({
      ack: r.ack,
      client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", blocks: choice } },
      action: { action_id: "jv:settled:a", type: "button", value: "a" },
    });
    expect(updates).toHaveLength(1);
  });

  const vote = [
    { type: "section", text: { type: "mrkdwn", text: "Quiz" } },
    { type: "actions", block_id: "q1", elements: [
      { type: "button", action_id: "jv:a", text: { type: "plain_text", text: "A" }, value: "a" },
      { type: "button", action_id: "jv:b", text: { type: "plain_text", text: "B" }, value: "b" },
    ] },
    { type: "actions", block_id: "go", elements: [{ type: "button", action_id: "jv:submit", text: { type: "plain_text", text: "Submit" } }] },
  ];

  // U9 opened the thread, U3 asked for the quiz, U1 chatted after it went up.
  const thread = [
    { ts: "100.1", user: "U9", text: "hey" },
    { ts: "200.0", user: "U3", text: "quiz us" },
    { ts: "300.0", user: "UBOT", bot_id: "B1", text: "Quiz" },
    { ts: "310.0", user: "U1", text: "hmm" },
  ];

  test("a vote counts every pick on the message, even at once, and only submit makes a turn", async () => {
    const r = rig();
    const updates: Record<string, unknown>[] = [];
    const client = { ...r.client, conversations: { replies: async () => ({ messages: thread }) },
      chat: { ...r.client.chat, update: async (a: Record<string, unknown>) => {
      await new Promise((ok) => setTimeout(ok, 5));
      updates.push(a);
    } } };
    const press = (user: string, id: string, label: string, blockId: string) =>
      r.onKitAction({
        ack: r.ack,
        client,
        body: { user: { id: user }, channel: { id: "C1" }, message: { ts: "300.0", thread_ts: "100.1", text: "Quiz", blocks: vote } },
        action: { action_id: id, type: "button", block_id: blockId, text: { text: label } },
      });
    await Promise.all([press("U1", "jv:a", "A", "q1"), press("U2", "jv:b", "B", "q1")]);
    expect(r.turns).toHaveLength(0);
    expect(JSON.stringify(updates.at(-1)?.blocks)).toContain("<@U1> *A*   |   <@U2> *B*");
    await press("U3", "jv:submit", "Submit", "go");
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0]?.text).toContain("pressed submit");
    expect(r.turns[0]?.text).toContain("<@U1> A, <@U2> B");
    expect(JSON.stringify(updates.at(-1)?.blocks)).toContain("<@U3> submitted");
  });

  test("only the thread owner or the person asked may submit a vote, others are told privately", async () => {
    const r = rig();
    const updates: Record<string, unknown>[] = [];
    const whispers: Record<string, unknown>[] = [];
    const client = { ...r.client, conversations: { replies: async () => ({ messages: thread }) },
      chat: { ...r.client.chat, update: async (a: Record<string, unknown>) => void updates.push(a),
        postEphemeral: async (a: Record<string, unknown>) => void whispers.push(a) } };
    const submit = (user: string) =>
      r.onKitAction({
        ack: r.ack,
        client,
        body: { user: { id: user }, channel: { id: "C1" }, message: { ts: "300.0", thread_ts: "100.1", text: "Quiz", blocks: vote } },
        action: { action_id: "jv:submit", type: "button", block_id: "go", text: { text: "Submit" } },
      });
    await submit("U1");
    expect(r.turns).toHaveLength(0);
    expect(updates).toHaveLength(0);
    expect(whispers[0]).toMatchObject({ channel: "C1", user: "U1", thread_ts: "100.1" });
    expect(whispers[0]?.text).toContain("only <@U9> or <@U3> can submit");
    await submit("U9");
    expect(r.turns).toHaveLength(1);
  });

  test("a vote stays open when the submit check cannot read the thread", async () => {
    const r = rig();
    const whispers: Record<string, unknown>[] = [];
    const client = { ...r.client, conversations: { replies: async () => { throw new Error("ratelimited"); } },
      chat: { ...r.client.chat, update: async () => undefined, postEphemeral: async (a: Record<string, unknown>) => void whispers.push(a) } };
    await r.onKitAction({
      ack: r.ack,
      client,
      body: { user: { id: "U9" }, channel: { id: "C1" }, message: { ts: "300.0", thread_ts: "100.1", text: "Quiz", blocks: vote } },
      action: { action_id: "jv:submit", type: "button", block_id: "go", text: { text: "Submit" } },
    });
    expect(r.turns).toHaveLength(0);
    expect(whispers[0]?.text).toContain("could not check");
  });

  test("a typed reply leaves an open vote alone", async () => {
    const updates: unknown[] = [];
    const client = {
      conversations: { replies: async () => ({ messages: [{ ts: "150.0", user: "UBOT", text: "Quiz", blocks: vote }] }) },
      chat: { update: async (a: unknown) => void updates.push(a) },
    };
    expect(await retireOpenKit(client, "UBOT", { channel: "C1", ts: "200.0", thread_ts: "100.1", user: "U1" }, () => {})).toBe(0);
    expect(updates).toHaveLength(0);
  });

  test("a checkbox press leaves the message live and waits for its button", async () => {
    const updates: unknown[] = [];
    const r = rig();
    const client = { ...r.client, chat: { ...r.client.chat, update: async (a: unknown) => void updates.push(a) } };
    await r.onKitAction({
      ack: r.ack,
      client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", blocks: choice } },
      action: { action_id: "jv:a", type: "checkboxes", selected_options: [{ value: "a" }] },
    });
    expect(updates).toHaveLength(0);
    expect(r.turns).toHaveLength(0);
  });

  test("a failed lock still hands the press to the thread", async () => {
    const r = rig();
    const client = { ...r.client, chat: { ...r.client.chat, update: async () => { throw new Error("cant_update_message"); } } };
    await r.onKitAction({
      ack: r.ack,
      client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2", blocks: choice } },
      action: { action_id: "jv:a", type: "button", value: "a" },
    });
    expect(r.turns).toHaveLength(1);
  });

  test("a typed reply retires our open questions earlier in the thread, nothing else", async () => {
    const updates: Record<string, unknown>[] = [];
    const client = {
      conversations: {
        replies: async () => ({
          messages: [
            { ts: "100.1", user: "U1", text: "hi" },
            { ts: "150.0", user: "UBOT", text: "Which?", blocks: choice },
            { ts: "160.0", user: "UBOT", text: "plain" },
            { ts: "170.0", user: "UOTHER", text: "theirs", blocks: choice },
            { ts: "300.0", user: "UBOT", text: "later", blocks: choice },
          ],
        }),
      },
      chat: { update: async (a: Record<string, unknown>) => void updates.push(a) },
    };
    const n = await retireOpenKit(client, "UBOT", { channel: "D1", ts: "200.0", thread_ts: "100.1", user: "U1" }, () => {});
    expect(n).toBe(1);
    expect(updates[0]).toMatchObject({ channel: "D1", ts: "150.0", text: "Which?" });
    expect(JSON.stringify(updates[0]?.blocks)).toContain("<@U1> answered in the thread");
  });

  test("a top-level message or an unknown bot id looks nothing up", async () => {
    let calls = 0;
    const client = { conversations: { replies: async () => (calls++, { messages: [] }) }, chat: { update: async () => {} } };
    expect(await retireOpenKit(client, "UBOT", { channel: "D1", ts: "1.0", user: "U1" }, () => {})).toBe(0);
    expect(await retireOpenKit(client, undefined, { channel: "D1", ts: "2.0", thread_ts: "1.0", user: "U1" }, () => {})).toBe(0);
    expect(calls).toBe(0);
  });

  test("a top-level message is its own thread", async () => {
    const r = rig();
    await r.onKitAction({
      ack: r.ack,
      client: r.client,
      body: { user: { id: "U2" }, channel: { id: "C1" }, message: { ts: "200.2" } },
      action: { action_id: "jv:pick", type: "static_select", selected_option: { value: "p1" } },
    });
    expect(r.turns[0]?.threadTs).toBe("200.2");
    expect(r.turns[0]?.text).toContain("`p1`");
  });

  test("a modal button opens the stored view, routed home, without a turn", async () => {
    const r = rig({ abc: { title: { type: "plain_text", text: "Ticket" }, blocks: [] } });
    await r.onKitAction({
      ack: r.ack,
      client: r.client,
      body: { user: { id: "U2" }, trigger_id: "T1", channel: { id: "C1" }, message: { ts: "200.2", thread_ts: "100.1" } },
      action: { action_id: "jv:modal:abc", type: "button" },
    });
    expect(r.turns).toHaveLength(0);
    expect(r.opened).toHaveLength(1);
    const { how, args } = r.opened[0]!;
    expect(how).toBe("open");
    const view = args.view as Record<string, unknown>;
    expect(args.trigger_id).toBe("T1");
    expect(view.callback_id).toBe("jv:view:abc");
    expect(String(view.private_metadata)).toContain("100.1");
  });

  test("a modal button inside a modal stacks the next one", async () => {
    const r = rig({ abc: { title: { type: "plain_text", text: "Step 2" }, blocks: [] } });
    await r.onKitAction({
      ack: r.ack,
      client: r.client,
      body: { user: { id: "U2" }, trigger_id: "T1", view: { private_metadata: '{"c":"C1","t":"100.1"}' } },
      action: { action_id: "jv:modal:abc", type: "button" },
    });
    expect(r.opened[0]?.how).toBe("push");
  });

  test("a modal Slack refuses comes back to the thread with Slack's reason", async () => {
    const r = rig({ abc: { title: { type: "plain_text", text: "T" }, blocks: [] } }, "invalid_arguments");
    await r.onKitAction({
      ack: r.ack,
      client: r.client,
      body: { user: { id: "U2" }, trigger_id: "T1", channel: { id: "C1" }, message: { ts: "200.2" } },
      action: { action_id: "jv:modal:abc", type: "button" },
    });
    expect(r.turns[0]?.text).toContain("invalid_arguments");
    expect(r.turns[0]?.text).toContain("bad block");
  });

  test("a modal that was never stored says so rather than doing nothing", async () => {
    const r = rig();
    await r.onKitAction({
      ack: r.ack,
      client: r.client,
      body: { user: { id: "U2" }, trigger_id: "T1", channel: { id: "C1" }, message: { ts: "200.2" } },
      action: { action_id: "jv:modal:gone", type: "button" },
    });
    expect(r.turns[0]?.text).toContain("not stored");
  });

  test("a submission becomes a turn in the thread it came from, listing the fields", async () => {
    const r = rig();
    await r.onKitView({
      ack: r.ack,
      client: r.client,
      body: { type: "view_submission", user: { id: "U2" } },
      view: {
        callback_id: "jv:view:abc",
        title: { text: "Ticket app" },
        private_metadata: '{"c":"C1","t":"100.1","m":"t-9"}',
        state: { values: { title: { input: { type: "plain_text_input", value: "login broken" } } } },
      },
    });
    expect(r.acks).toHaveLength(1);
    expect(r.turns[0]).toMatchObject({ channelId: "C1", threadTs: "100.1", userId: "U2" });
    expect(r.turns[0]?.text).toContain("- `title.input`: login broken");
    expect(r.turns[0]?.text).toContain("`t-9`");
  });

  test("a close is reported, and a view with no thread is acked and dropped", async () => {
    const r = rig();
    await r.onKitView({
      ack: r.ack,
      client: r.client,
      body: { type: "view_closed", user: { id: "U2" } },
      view: { callback_id: "jv:view:abc", private_metadata: '{"c":"C1","t":"100.1"}' },
    });
    await r.onKitView({
      ack: r.ack,
      client: r.client,
      body: { type: "view_submission", user: { id: "U2" } },
      view: { callback_id: "jv:x" },
    });
    expect(r.acks).toHaveLength(2);
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0]?.text).toContain("closed the modal");
  });
});

describe("a Block Kit reply that carries its own words", () => {
  const reply = blockKitReply("*cpu* fine", [{ type: "header", text: { type: "plain_text", text: "ok" } }]);

  test("posts the blocks with the words as text, and refused, posts the words - never the JSON", async () => {
    const ok = build({ llm: streamingLlm(reply), streamUpdates: false });
    await ok.handle(ok.msg("hi"));
    expect(ok.said.map((m) => m.text)).toEqual(["*cpu* fine"]);

    const refused = build({ llm: streamingLlm(reply), streamUpdates: false, refuseBlocks: true });
    await refused.handle(refused.msg("hi"));
    expect(refused.said.map((m) => m.text)).toEqual(["*cpu* fine"]);
  });

  test("a slash command answers with the blocks and the words, not the fence", () => {
    const out = slashReply(reply);
    expect(out.text).toBe("*cpu* fine");
    expect(out.blocks?.[0]?.type).toBe("header");
    expect(JSON.stringify(out)).not.toContain("blockkit");
    expect(slashReply("plain words")).toEqual({ response_type: "ephemeral", text: "plain words" });
  });
});

describe("agent_session_stopped press", () => {
  // U9 presses; U1 owns every tracked run. U9 is a plain pal unless a test says otherwise.
  const press = { channel: "C1", thread_ts: "100.5", user: "U9", streaming_message_ts: [] as string[] };
  const person = (slackId: string, role: "pal" | "admin") => ({ slackId, role, displayName: "", addedBy: "x", createdAt: 0 });
  const setup = (opts: { roles?: Record<string, "pal" | "admin">; withEphemeral?: boolean } = {}) => {
    const runs = createRunRegistry();
    const calls: { method: string; args: Record<string, unknown> }[] = [];
    const ephemeral: Record<string, unknown>[] = [];
    const posted: string[] = [];
    const roles = { U1: "pal", U9: "pal", ...opts.roles } as Record<string, "pal" | "admin">;
    const client = {
      apiCall: async (method: string, args: Record<string, unknown>) => {
        calls.push({ method, args });
        return {};
      },
      ...(opts.withEphemeral === false ? {} : { chat: { postMessage: async () => ({}), postEphemeral: async (a: Record<string, unknown>) => void ephemeral.push(a) } }),
    };
    const handle = createSessionStopHandler(
      {
        runs,
        users: { get: (id: string) => (roles[id] ? person(id, roles[id]!) : undefined) } as never,
        ownerSlackId: "UOWNER",
        stopLogChannel: () => "CLOG",
        slack: { post: async (_c: string, text: string) => void posted.push(text) } as never,
      },
      () => {},
    );
    const idles = () => calls.filter((c) => c.method === "agents.sessions.setStatus");
    const stopStreams = () => calls.filter((c) => c.method === "chat.stopStream");
    const track = (id: string, messageTs: string, state: "running" | "queued") => {
      const t = runs.track({ id, key: "C1:100.5", channelId: "C1", threadTs: "100.5", actor: "U1", what: id, messageTs, startedAt: 1 });
      if (state === "running") t.running();
      return t;
    };
    return { runs, handle, client, idles, stopStreams, ephemeral, posted, track };
  };

  test("nothing running: the session is idled", async () => {
    const { handle, client, idles } = setup();
    await handle({ event: press, client });
    expect(idles()).toEqual([
      { method: "agents.sessions.setStatus", args: { channel_id: "C1", thread_ts: "100.5", status: "active" } },
    ]);
  });

  test("it stopped the only run: the session is idled", async () => {
    const { runs, handle, client, idles, track } = setup();
    track("a", "100.5", "running");
    await handle({ event: { ...press, user: "U1" }, client });
    expect(runs.byId("a")?.state).toBe("stopping"); // still registered until its turn unwinds
    expect(idles()).toHaveLength(1);
  });

  test("it stopped one run while another is queued: the session is not idled", async () => {
    const { runs, handle, client, idles, track } = setup();
    track("a", "100.5", "running");
    track("b", "100.6", "queued");
    await handle({ event: { ...press, user: "U1" }, client });
    expect(runs.byId("a")?.state).toBe("stopping");
    expect(idles()).toHaveLength(0);
  });

  test("the queued run idles it when it ends", async () => {
    const { runs, handle, client, idles, track } = setup();
    runs.onSessionIdle((channel, threadTs) => void idleSession(client, channel, threadTs, () => {}));
    const a = track("a", "100.5", "running");
    const bRun = track("b", "100.6", "queued");
    runs.streamOpened("C1", "100.5", "200.2");
    await handle({ event: { ...press, user: "U1" }, client });
    a.done(); // the stopped turn unwinds first
    expect(idles()).toHaveLength(0);
    bRun.done();
    expect(idles()).toHaveLength(1);
  });

  test("the turn's own actor presses: it is stopped, its streams are closed, the session idles, the log line names it", async () => {
    const { runs, handle, client, idles, stopStreams, ephemeral, posted, track } = setup();
    track("a", "100.5", "running");
    runs.streamOpened("C1", "100.5", "200.2");
    await handle({ event: { ...press, user: "U1", streaming_message_ts: ["200.2"] }, client });
    expect(runs.byId("a")?.state).toBe("stopping");
    expect(stopStreams()).toHaveLength(1);
    expect(idles()).toHaveLength(1);
    expect(ephemeral).toHaveLength(0);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("stopped *a*");
  });

  test("an admin presses someone else's turn: it is stopped", async () => {
    const { runs, handle, client, idles, track } = setup({ roles: { U9: "admin" } });
    track("a", "100.5", "running");
    await handle({ event: press, client });
    expect(runs.byId("a")?.state).toBe("stopping");
    expect(idles()).toHaveLength(1);
  });

  test("the owner presses someone else's turn: it is stopped, with no row of their own", async () => {
    const { runs, handle, client, track } = setup();
    track("a", "100.5", "running");
    await handle({ event: { ...press, user: "UOWNER" }, client });
    expect(runs.byId("a")?.state).toBe("stopping");
  });

  test("someone else presses: the run keeps going, no stream is closed, the session is not idled, they are told privately, the log channel hears of it", async () => {
    const { runs, handle, client, idles, stopStreams, ephemeral, posted, track } = setup();
    track("a", "100.5", "running");
    runs.streamOpened("C1", "100.5", "200.2");
    await handle({ event: { ...press, streaming_message_ts: ["200.2"] }, client });
    expect(runs.byId("a")?.state).toBe("running");
    expect(runs.current("C1:100.5")?.id).toBe("a");
    expect(stopStreams()).toHaveLength(0);
    expect(idles()).toHaveLength(0);
    expect(ephemeral).toEqual([
      { channel: "C1", user: "U9", thread_ts: "100.5", text: "I ignored that stop: it is <@U1>'s turn, and only they or an admin can stop it." },
    ]);
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain("ignored");
    expect(posted[0]).toContain("<@U9>");
    expect(posted[0]).toContain("<@U1>");
  });

  test("someone not on the access list presses: ignored like any other non-actor", async () => {
    const { runs, handle, client, idles, track } = setup();
    track("a", "100.5", "running");
    await handle({ event: { ...press, user: "USTRANGER" }, client });
    expect(runs.byId("a")?.state).toBe("running");
    expect(idles()).toHaveLength(0);
  });

  test("a client that cannot post ephemerally: the press is still ignored, log only", async () => {
    const { runs, handle, client, idles, track } = setup({ withEphemeral: false });
    track("a", "100.5", "running");
    await handle({ event: press, client });
    expect(runs.byId("a")?.state).toBe("running");
    expect(idles()).toHaveLength(0);
  });

  test("nothing running and a stranger presses: streams are closed and the session idles, so it never sticks in processing", async () => {
    const { handle, client, idles, stopStreams, ephemeral, posted } = setup();
    await handle({ event: { ...press, streaming_message_ts: ["200.2"] }, client });
    expect(stopStreams()).toHaveLength(1);
    expect(idles()).toHaveLength(1);
    expect(ephemeral).toHaveLength(0);
    expect(posted).toHaveLength(0);
  });
});

describe("bug report press listener", () => {
  const NOTICE = { channel: "D0OWNER", ts: "300.3" };
  const rig = () => {
    const turns: Incoming[] = [];
    const ephemeral: Record<string, unknown>[] = [];
    const settled: string[] = [];
    const bugDb = openDatabase(":memory:");
    const bugReports = createBugReportRepo(bugDb);
    const b = bugReports.add({ fingerprint: "f", threadLink: "https://acme.slack.com/archives/C1/p1", issue: "posted twice", summary: "", plan: "dedupe", reportedIn: "C1" }, 1);
    bugReports.setNotice(b.id, NOTICE.channel, NOTICE.ts);
    const slack = { settleInteractive: async (_c: string, _t: string, text: string) => void settled.push(text) } as unknown as SlackAdminPort;
    const listeners = createKitListeners(undefined, async (m) => void turns.push(m), () => {}, undefined, { bugReports, slack, clock: () => 5, ownerSlackId: OWNER });
    const client = { chat: { postMessage: async () => ({}), postEphemeral: async (a: Record<string, unknown>) => void ephemeral.push(a) } };
    const press = (over: { user?: string; channel?: string; ts?: string; actionId?: string } = {}) =>
      listeners.onBugReportPress({
        ack: async () => {},
        client,
        body: { user: { id: over.user ?? OWNER }, channel: { id: over.channel ?? NOTICE.channel }, message: { ts: over.ts ?? NOTICE.ts } },
        action: { action_id: over.actionId ?? "jv:bug-report:approve", type: "button", value: String(b.id) },
      });
    return { press, turns, ephemeral, settled, bugReports, id: b.id, listeners, client };
  };

  test("the owner's approve press settles the notice and starts the fix turn in its thread, as the owner", async () => {
    const r = rig();
    await r.press();
    expect(r.bugReports.get(r.id)?.state).toBe("approved");
    expect(r.settled).toHaveLength(1);
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0]).toMatchObject({ channelId: NOTICE.channel, threadTs: NOTICE.ts, userId: OWNER });
    expect(r.turns[0]?.text).toContain("approved by the owner");
    expect(r.turns[0]?.text).toContain("dedupe");
  });

  test("the owner's reject press settles the notice and starts no turn", async () => {
    const r = rig();
    await r.press({ actionId: "jv:bug-report:reject" });
    expect(r.bugReports.get(r.id)?.state).toBe("rejected");
    expect(r.settled).toHaveLength(1);
    expect(r.turns).toHaveLength(0);
  });

  test("a non-owner press, a wrong channel, a wrong ts and an already decided one each change nothing and start no turn", async () => {
    const r = rig();
    await r.press({ user: "U0OTHER" });
    await r.press({ channel: "C1" });
    await r.press({ ts: "999.9" });
    expect(r.bugReports.get(r.id)?.state).toBe("pending");
    expect(r.ephemeral).toHaveLength(3);
    expect(r.settled).toHaveLength(0);
    expect(r.turns).toHaveLength(0);
    await r.press();
    expect(r.turns).toHaveLength(1);
    await r.press();
    await r.press({ actionId: "jv:bug-report:reject" });
    expect(r.bugReports.get(r.id)?.state).toBe("approved");
    expect(r.turns).toHaveLength(1);
    expect(r.ephemeral).toHaveLength(5);
  });

  test("the generic kit listener never turns a bug report press into a model turn", async () => {
    const r = rig();
    await r.listeners.onKitAction({
      ack: async () => {},
      client: r.client,
      body: { user: { id: OWNER }, channel: { id: NOTICE.channel }, message: { ts: NOTICE.ts } },
      action: { action_id: "jv:bug-report:approve", type: "button", value: String(r.id) },
    });
    expect(r.turns).toHaveLength(0);
    expect(r.bugReports.get(r.id)?.state).toBe("pending");
  });
});

describe("coordinator blocker press listener", () => {
  const NOTICE = { channel: "D0OWNER", ts: "400.4" };
  const rig = () => {
    const turns: Incoming[] = [];
    const ephemeral: Record<string, unknown>[] = [];
    const settled: string[] = [];
    let approvedHook = 0;
    const repo = createCoordinatorRepo(openDatabase(":memory:"));
    const b = repo.openBlocker({ key: "k", kind: "permission", prod: false, text: "needs a grant" }, 1);
    repo.setNotice(b.id, NOTICE.channel, NOTICE.ts);
    const slack = { settleInteractive: async (_c: string, _t: string, text: string) => void settled.push(text) } as unknown as SlackAdminPort;
    const listeners = createKitListeners(undefined, async (m) => void turns.push(m), () => {}, undefined, undefined, undefined, [], {
      repo,
      slack,
      clock: () => 5,
      ownerSlackId: OWNER,
      name: "Aide",
      lang: "en",
      onApproved: () => void approvedHook++,
    });
    const client = { chat: { postMessage: async () => ({}), postEphemeral: async (a: Record<string, unknown>) => void ephemeral.push(a) } };
    const press = (over: { user?: string; channel?: string; ts?: string; actionId?: string } = {}) =>
      listeners.onCoordinatorPress({
        ack: async () => {},
        client,
        body: { user: { id: over.user ?? OWNER }, channel: { id: over.channel ?? NOTICE.channel }, message: { ts: over.ts ?? NOTICE.ts } },
        action: { action_id: over.actionId ?? "jv:coordinator:approve", type: "button", value: String(b.id) },
      });
    return { press, turns, ephemeral, settled, repo, id: b.id, listeners, client, hook: () => approvedHook };
  };

  test("the owner's approve press is decided in code: stored, settled, the tick told, no model turn", async () => {
    const r = rig();
    await r.press();
    expect(r.repo.blocker(r.id)?.state).toBe("approved");
    expect(r.settled).toHaveLength(1);
    expect(r.settled[0]).toContain("Approved by");
    expect(r.hook()).toBe(1);
    expect(r.turns).toHaveLength(0);
  });

  test("reject settles and starts nothing; a non-owner, a wrong message and a second press change nothing", async () => {
    const r = rig();
    await r.press({ user: "U0OTHER" });
    await r.press({ ts: "999.9" });
    expect(r.repo.blocker(r.id)?.state).toBe("pending");
    expect(r.ephemeral).toHaveLength(2);
    await r.press({ actionId: "jv:coordinator:reject" });
    expect(r.repo.blocker(r.id)?.state).toBe("rejected");
    await r.press();
    expect(r.repo.blocker(r.id)?.state).toBe("rejected");
    expect(r.hook()).toBe(0);
    expect(r.turns).toHaveLength(0);
  });

  test("a press on a blocker message posted before the rename is still decided in code", async () => {
    const r = rig();
    await r.press({ actionId: "jv:jueki:approve" });
    expect(r.repo.blocker(r.id)?.state).toBe("approved");
    expect(r.hook()).toBe(1);
    expect(r.turns).toHaveLength(0);
  });

  test("a blocker about another person: approve starts a turn in THEIR thread, reject posts one line there and nowhere else", async () => {
    const r = rig();
    const posts: Record<string, unknown>[] = [];
    const client = { chat: { postMessage: async (a: Record<string, unknown>) => void posts.push(a), postEphemeral: async () => ({}) } };
    const subject = { forUser: "U0PAL000001", channelId: "C0TEST00001", threadTs: "1795000000.123456", permalink: "https://team.slack.com/archives/C0TEST00001/p1795000000123456", plan: "open the PR" };
    const open = (key: string, ts: string) => {
      const b = r.repo.openBlocker({ key, kind: "unblock", prod: false, text: "needs access", subject }, 1);
      r.repo.setNotice(b.id, NOTICE.channel, ts);
      return b.id;
    };
    const press = (id: number, ts: string, actionId: string) =>
      r.listeners.onCoordinatorPress({
        ack: async () => {},
        client,
        body: { user: { id: OWNER }, channel: { id: NOTICE.channel }, message: { ts } },
        action: { action_id: actionId, type: "button", value: String(id) },
      });
    await press(open("u-approve", "501.5"), "501.5", "jv:coordinator:approve");
    expect(r.turns).toHaveLength(1);
    expect(r.turns[0]).toMatchObject({ channelId: "C0TEST00001", threadTs: "1795000000.123456", userId: OWNER });
    expect(r.turns[0]!.text).toContain("approved by the owner");
    expect(r.turns[0]!.text).toContain("<@U0PAL000001>");
    // A text the bot built from a non-owner's words: no owner bit.
    expect((r.turns[0] as { composed?: boolean }).composed).toBe(true);
    expect(posts).toHaveLength(0);
    expect(r.hook()).toBe(0);
    await press(open("u-reject", "502.5"), "502.5", "jv:coordinator:reject");
    expect(r.turns).toHaveLength(1);
    expect(posts).toHaveLength(1);
    expect(posts[0]).toMatchObject({ channel: "C0TEST00001", thread_ts: "1795000000.123456" });
    expect(String(posts[0]!.text)).toContain("said no");
  });

  test("COORDINATOR=off (no approval deps): a press is answered privately that the coordinator is off, nothing is decided or run", async () => {
    const turns: Incoming[] = [];
    const ephemeral: Record<string, unknown>[] = [];
    const listeners = createKitListeners(undefined, async (m) => void turns.push(m), () => {});
    const client = { chat: { postMessage: async () => ({}), postEphemeral: async (a: Record<string, unknown>) => void ephemeral.push(a) } };
    await listeners.onCoordinatorPress({
      ack: async () => {},
      client,
      body: { user: { id: OWNER }, channel: { id: NOTICE.channel }, message: { ts: NOTICE.ts } },
      action: { action_id: "jv:coordinator:approve", type: "button", value: "1" },
    });
    expect(ephemeral).toHaveLength(1);
    expect(String(ephemeral[0]!.text)).toContain("COORDINATOR=off");
    expect(turns).toHaveLength(0);
  });

  test("the generic kit listener never turns a legacy-id press into a model turn either", async () => {
    const r = rig();
    await r.listeners.onKitAction({
      ack: async () => {},
      client: r.client,
      body: { user: { id: OWNER }, channel: { id: NOTICE.channel }, message: { ts: NOTICE.ts } },
      action: { action_id: "jv:jueki:approve", type: "button", value: String(r.id) },
    });
    expect(r.turns).toHaveLength(0);
    expect(r.repo.blocker(r.id)?.state).toBe("pending");
  });

  test("the generic kit listener never turns a coordinator press into a model turn", async () => {
    const r = rig();
    await r.listeners.onKitAction({
      ack: async () => {},
      client: r.client,
      body: { user: { id: OWNER }, channel: { id: NOTICE.channel }, message: { ts: NOTICE.ts } },
      action: { action_id: "jv:coordinator:approve", type: "button", value: String(r.id) },
    });
    expect(r.turns).toHaveLength(0);
    expect(r.repo.blocker(r.id)?.state).toBe("pending");
  });
});

describe("createHandler marks what people typed, for the linked-thread relay", () => {
  test("a message in a thread another thread wrote into reaches that thread as a relay brief; a batch relays item by item", async () => {
    const { handle, msg, briefs } = build({ llm: { complete: async () => "ok" }, streamUpdates: false, withBriefs: true });
    const here = { channelId: "C1", threadTs: "111.1" };
    const there = { channelId: "D0DM000001", threadTs: "1.1" };
    briefs!.noteWrite(there, here, 1, 1000);
    // a turn the bot builds from a button press or a reaction is not typed, so it is not relayed
    await handle(msg("Button pressed: approve", "111.1", "111.9"));
    await handle({ ...msg("is it deployed?", "111.1", "111.2"), typed: true });
    await handle({
      ...msg("joined", "111.1", "111.4"),
      typed: true,
      following: true,
      batch: [
        { userId: OWNER, text: "one", messageTs: "111.3" },
        { userId: OWNER, text: "two", messageTs: "111.4" },
      ],
    });
    const quotes = briefs!.recent(there.channelId, there.threadTs, 10).map((b) => b.text.match(/Quote: "(.*)"/)?.[1]);
    expect(quotes).toEqual(["is it deployed?", "one", "two"]);
  });
});

describe("createHandler runs a turn once more when NO_REPLY left an owed answer (bug #92)", () => {
  const ASK = "can you check whether staging is green?";
  const ANSWER = "Staging is green.";
  /** A model whose n-th call streams `scripts[n]` (its text, then returned as the reply); calls past the script repeat the last one. */
  const scripted = (scripts: string[], prompts: string[] = []): LlmPort => {
    let n = 0;
    const next = (): string => scripts[Math.min(n++, scripts.length - 1)] ?? "";
    return {
      complete: async (p) => {
        prompts.push(p.messages.at(-1)?.content ?? "");
        return next();
      },
      stream: async (p, sink) => {
        prompts.push(p.messages.at(-1)?.content ?? "");
        const text = next();
        sink({ type: "text", delta: text });
        return text;
      },
    };
  };
  const typed = <T extends Incoming>(m: T): T => ({ ...m, typed: true });
  const allText = (r: { updates: Record<string, unknown>[]; said: { text: string }[]; rec: Recorded }) =>
    JSON.stringify([r.updates, r.said, r.rec.appends.filter((a) => (a as { markdown_text?: string }).markdown_text !== undefined).slice(1)]);

  test("a typed, non-followed ask that ended in NO_REPLY is run again, the answer replaces it and the sentinel never reaches the thread", async () => {
    const prompts: string[] = [];
    const r = build({ llm: scripted(["Looking now.\nNO_REPLY", ANSWER], prompts), streamUpdates: true });
    await r.handle(typed(r.msg(ASK, "000.9")));
    expect(r.opened()).toBe(2);
    // turn 1's stream is taken back before the retry, turn 2 streams on a fresh one
    expect(r.deletes).toContain("222.2");
    const appended = r.rec.appends.map((a) => (a as { markdown_text?: string }).markdown_text ?? "");
    expect(appended).toEqual(["Looking now.\nNO_REPLY", ANSWER]);
    // the closing code sees turn 2 only: its message carries the answer, nothing of turn 1
    const finalUpdate = r.updates.at(-1) as { ts: string; text: string };
    expect(finalUpdate.ts).toBe("222.3");
    expect(finalUpdate.text).toContain(ANSWER);
    expect(JSON.stringify(r.updates)).not.toContain("NO_REPLY");
    expect(r.said).toHaveLength(0);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("[internal]");
    const line = r.logs.find((l) => l.startsWith("closing reply outcome="));
    expect(line).toContain("outcome=posted");
    expect(line).toContain(`reply_length=${ANSWER.length}`);
    expect(line).toContain("retried=1");
    expect(r.logs.some((l) => l.startsWith("owed answer lost"))).toBe(true);
  });

  test("a retry that is silent again is dropped: no third call, nothing left in the thread", async () => {
    const prompts: string[] = [];
    const r = build({ llm: scripted(["NO_REPLY"], prompts), streamUpdates: true });
    await r.handle(typed(r.msg(ASK, "000.9")));
    expect(prompts).toHaveLength(2);
    expect(r.said).toHaveLength(0);
    expect(r.updates).toHaveLength(0);
    // both streams' messages are gone
    expect(r.deletes).toEqual(expect.arrayContaining(["222.2", "222.3"]));
    const line = r.logs.find((l) => l.startsWith("closing reply outcome="));
    expect(line).toMatch(/outcome=dropped-(no-reply|silence-note)/);
    expect(line).toContain("retried=1");
  });

  test("a retry works without streaming too: the answer is posted and the sentinel is not", async () => {
    const prompts: string[] = [];
    const r = build({ llm: scripted(["NO_REPLY", ANSWER], prompts), streamUpdates: false });
    await r.handle(typed(r.msg(ASK, "000.9")));
    expect(prompts).toHaveLength(2);
    expect(r.said.map((m) => m.text).join("\n")).toContain(ANSWER);
    expect(allText(r)).not.toContain("NO_REPLY");
  });

  test("a followed thread is never run again", async () => {
    const prompts: string[] = [];
    const r = build({ llm: scripted(["NO_REPLY", ANSWER], prompts), streamUpdates: true });
    await r.handle({ ...typed(r.msg(ASK, "000.9")), following: true });
    expect(prompts).toHaveLength(1);
    expect(r.said).toHaveLength(0);
    expect(r.logs.some((l) => l.startsWith("owed answer lost"))).toBe(false);
    expect(r.logs.find((l) => l.startsWith("closing reply outcome="))).not.toContain("retried");
  });

  test("a turn that is not typed (a button, a reaction) is never run again", async () => {
    const prompts: string[] = [];
    const r = build({ llm: scripted(["NO_REPLY", ANSWER], prompts), streamUpdates: true });
    await r.handle(r.msg(ASK, "000.9"));
    expect(prompts).toHaveLength(1);
    expect(r.said).toHaveLength(0);
  });

  test("a message that asks for nothing is not run again", async () => {
    const prompts: string[] = [];
    const r = build({ llm: scripted(["NO_REPLY", ANSWER], prompts), streamUpdates: true });
    await r.handle(typed(r.msg("thanks!", "000.9")));
    expect(prompts).toHaveLength(1);
  });

  test("a turn that posted its own answer is never run again", async () => {
    const prompts: string[] = [];
    const selfPosts = createSelfPosts();
    const llm: LlmPort = {
      complete: async () => "NO_REPLY",
      stream: async (p, sink) => {
        prompts.push(p.messages.at(-1)?.content ?? "");
        if (p.runTicket)
          selfPosts.record(p.runTicket, "000.9", {
            method: "chat.postMessage",
            params: { channel: "C1", thread_ts: "000.9", text: ANSWER },
            answer: JSON.stringify({ ok: true, ts: "333.3" }),
          });
        sink({ type: "text", delta: "NO_REPLY" });
        return "NO_REPLY";
      },
    };
    const r = build({ llm, streamUpdates: true, selfPosts, stored: { "333.3": { text: ANSWER } } });
    await r.handle(typed(r.msg(ASK, "000.9")));
    expect(prompts).toHaveLength(1);
  });
});

describe("a muted thread", () => {
  const llm = (calls: unknown[]): LlmPort => ({
    complete: async (p) => {
      calls.push(p);
      return "an answer";
    },
  });
  const muted = () => {
    const mutes = createMuteRepo(openDatabase(":memory:"));
    mutes.mute("C1", "111.1", OWNER, 1);
    return mutes;
  };

  test("answers nobody: a tag, a followed reply and a batch start no turn and post nothing", async () => {
    const calls: unknown[] = [];
    const { handle, msg, said, posts, apiCalls, opened, logs } = build({ llm: llm(calls), streamUpdates: true, mutes: muted() });
    await handle({ ...msg("hello there", "111.1", "111.2"), mentioned: true, typed: true });
    await handle({ ...msg("what do you think?", "111.1", "111.3"), following: true, typed: true });
    await handle({
      ...msg("two", "111.1", "111.5"),
      following: true,
      typed: true,
      batch: [
        { userId: OWNER, text: "one", messageTs: "111.4" },
        { userId: OWNER, text: "two", messageTs: "111.5" },
      ],
    });
    expect(calls).toEqual([]);
    expect(said).toEqual([]);
    expect(posts).toEqual([]);
    expect(apiCalls).toEqual([]);
    expect(opened()).toBe(0);
    expect(logs.filter((l) => l.startsWith("mute drop"))).toHaveLength(3);
  });

  test("another thread in the same channel is answered as usual", async () => {
    const calls: unknown[] = [];
    const { handle, msg, said } = build({ llm: llm(calls), streamUpdates: false, mutes: muted() });
    await handle(msg("hello there", "222.1", "222.2"));
    expect(calls).toHaveLength(1);
    expect(said).toEqual([{ text: "an answer" }]);
  });

  test("a command still runs, so `mute off` works from inside, and then it answers again", async () => {
    const calls: unknown[] = [];
    const mutes = muted();
    const { handle, msg, said } = build({ llm: llm(calls), streamUpdates: false, mutes });
    await handle(msg("//bot mute off", "111.1", "111.2"));
    expect(said.map((x) => x.text).join("\n")).toContain("unmuted");
    expect(mutes.isMuted("C1", "111.1")).toBe(false);
    expect(calls).toEqual([]);
    await handle(msg("hello again", "111.1", "111.3"));
    expect(calls).toHaveLength(1);
  });

  test("mutedAway: only a muted thread's non-command text, any prefix form", () => {
    const mutes = muted();
    expect(mutedAway(mutes, "//bot", "C1", "111.1", "hi <@UBOT>")).toBe(true);
    expect(mutedAway(mutes, "//bot", "C1", "111.1", "//bot status")).toBe(false);
    expect(mutedAway(mutes, "//bot", "C1", "111.1", "<@UBOT> //bot mute off")).toBe(false);
    expect(mutedAway(mutes, "//bot", "C1", "111.1", "!status")).toBe(false);
    // not a real command: the legacy `!` is wide, and an unknown one would get a "do not recognise" reply
    expect(mutedAway(mutes, "//bot", "C1", "111.1", "!!! prod is down")).toBe(true);
    expect(mutedAway(mutes, "//bot", "C1", "111.1", "//bot hey what do you think")).toBe(true);
    expect(mutedAway(mutes, "//bot", "C1", "999.9", "hi")).toBe(false);
    expect(mutedAway(mutes, "//bot", "C2", "111.1", "hi")).toBe(false);
    expect(mutedAway(undefined, "//bot", "C1", "111.1", "hi")).toBe(false);
  });
});


describe("createHandler: the owner talking to the coordinator", () => {
  const llmCalls = () => {
    let n = 0;
    const llm: LlmPort = { complete: async () => (n++, "normal reply") };
    return { llm, calls: () => n };
  };
  const typed = (m: Incoming, over: Partial<Incoming> = {}): Incoming => ({ ...m, typed: true, ...over });

  test("a typed message the coordinator takes never reaches a normal turn, and says what it was handed", async () => {
    const seen: OwnerMessage[] = [];
    const { llm, calls } = llmCalls();
    const { handle, msg, logs } = build({ llm, streamUpdates: false, coordinatorChat: async (m) => (seen.push(m), true) });
    await handle(typed(msg("what are you tracking?", "100.1", "100.9")));
    expect(seen).toEqual([{ channelId: "C1", userId: OWNER, threadTs: "100.1", messageTs: "100.9", text: "what are you tracking?" }]);
    expect(calls()).toBe(0);
    expect(logs.some((l) => l.startsWith("coordinator chat"))).toBe(true);
  });

  test("a message that came in on the gateway inbox hands its row over, so a restart can cut the turn and run it again", async () => {
    const seen: OwnerMessage[] = [];
    const { llm } = llmCalls();
    const { handle, msg } = build({ llm, streamUpdates: false, coordinatorChat: async (m) => (seen.push(m), true) });
    await handle(typed(msg("what are you tracking?", "100.1", "100.9"), { inbox: { rowId: 55, attempt: 2 } }));
    expect(seen[0]?.inboxRowId).toBe(55);
  });

  test("a message the coordinator does not take is the normal bot's", async () => {
    const { llm, calls } = llmCalls();
    const { handle, msg, said } = build({ llm, streamUpdates: false, coordinatorChat: async () => false });
    await handle(typed(msg("hello")));
    expect(calls()).toBe(1);
    expect(said.map((s) => s.text)).toEqual(["normal reply"]);
  });

  test("what a person did not type (a button, a replay), a followed thread, a bot's message and a command line never reach it", async () => {
    const seen: OwnerMessage[] = [];
    const { llm } = llmCalls();
    const { handle, msg } = build({ llm, streamUpdates: false, coordinatorChat: async (m) => (seen.push(m), true) });
    await handle(msg("not typed by anyone"));
    await handle(typed(msg("following"), { following: true }));
    await handle(typed(msg("via a bot"), { viaBot: true }));
    await handle(typed(msg("//bot status")));
    expect(seen).toEqual([]);
  });

  test("a coordinator that throws leaves the message to the normal bot", async () => {
    const { llm, calls } = llmCalls();
    const { handle, msg, logs } = build({
      llm,
      streamUpdates: false,
      coordinatorChat: async () => {
        throw new Error("db locked");
      },
    });
    await handle(typed(msg("hello")));
    expect(calls()).toBe(1);
    expect(logs.some((l) => l.includes("coordinator chat failed") && l.includes("db locked"))).toBe(true);
  });
});

describe("RENDERER_V2: the single renderer owns the closing", () => {
  const slackError = (code: string) => new Error(`An API error occurred: ${code}`);
  type Sent = { text: string; blocks?: { type: string; text?: string; block_id?: string }[] };
  const markdownOf = (m: Sent): number => (m.blocks ?? []).reduce((n, b) => n + (b.type === "markdown" ? (b.text?.length ?? 0) : 0), 0);
  const footersIn = (ms: readonly Sent[]): number => ms.filter((m) => (m.blocks ?? []).some((b) => b.block_id === FOOTER_BLOCK_ID)).length;
  /** A long reply in paragraphs, as a model writes one. */
  const long = (chars: number): string => `${"word ".repeat(39)}end.\n\n`.repeat(Math.ceil(chars / 200)).slice(0, chars);

  /** Streamers with their own ts (500.N); `fail` answers the error an append should throw. */
  const messages = (fail: (message: number, text: string) => Error | undefined) => {
    let made = 0;
    const stops: string[] = [];
    const make = (): Streamer => {
      made += 1;
      const message = made;
      const ts = `500.${message}`;
      return {
        ts,
        append: async (a) => {
          const e = fail(message, (a as { markdown_text?: string }).markdown_text ?? "");
          if (e) throw e;
        },
        stop: async () => void stops.push(ts),
      };
    };
    return { make, stops, made: () => made };
  };

  /** Run a turn with its own `say` (to see blocks) and, optionally, its own streamers. */
  const turn = async (r: ReturnType<typeof build>, make?: () => Streamer) => {
    const sent: (Sent & { thread_ts?: string })[] = [];
    const base = r.msg("hi", "000.9");
    const client = base.client;
    if (make) client.chatStream = make;
    await r.handle({ ...base, client, say: async (m) => void sent.push(m as Sent & { thread_ts?: string }) });
    return sent;
  };

  test("a reply past Slack's limit that never streamed is split: every post under the cap, in the thread, the footer once", async () => {
    const r = build({ llm: streamingLlm(long(25_000)), streamUpdates: false, rendererV2: true });
    const sent = await turn(r);
    expect(sent.length).toBeGreaterThanOrEqual(3);
    for (const m of sent) {
      expect(markdownOf(m)).toBeLessThanOrEqual(12_000);
      expect(m.thread_ts).toBe("000.9");
    }
    expect(footersIn(sent)).toBe(1);
    expect(r.logs.some((l) => l.includes("msg_too_long") || l.includes("failed"))).toBe(false);
  });

  test("a long final reply over a one-message stream: the message is edited with the head, the rest posted, no msg_too_long", async () => {
    const text = long(20_000);
    const r = build({ llm: streamingLlm(text, [{ type: "text", delta: "Working on it.\n" }]), streamUpdates: true, rendererV2: true });
    const sent = await turn(r);
    expect(r.updates.map((u) => u.ts)).toEqual(["222.2"]);
    expect(markdownOf(r.updates[0] as Sent)).toBeLessThanOrEqual(12_000);
    expect(sent.length).toBeGreaterThanOrEqual(1);
    expect(footersIn([...(r.updates as Sent[]), ...sent])).toBe(1);
    expect(r.logs.some((l) => l.includes("collapse failed"))).toBe(false);
  });

  test("a rollover whose stop failed and a reply too long for one message: rewritten onto the first, the rest posted", async () => {
    const head = "a".repeat(10_000);
    const tail = "b".repeat(3_000);
    let made = 0;
    const r = build({ llm: streamingLlm(head + tail, [{ type: "text", delta: head }, { type: "text", delta: tail }]), streamUpdates: true, rendererV2: true });
    const sent = await turn(r, () => {
      const first = made++ === 0;
      return {
        append: async () => {},
        stop: async () => {
          if (first) throw slackError("message_not_in_streaming_state");
        },
        ts: first ? "222.2" : "222.3",
      };
    });
    expect(r.updates.map((u) => u.ts)).toEqual(["222.2"]);
    expect(r.deletes).toEqual(["222.3"]);
    expect([r.updates[0]?.text, ...sent.map((m) => m.text)].join("")).toBe(head + tail);
  });

  test("Slack closes the stream mid-turn: the reply carries on in a fresh message, nothing is lost or posted twice", async () => {
    const f = messages((m, t) => (m === 1 && t.includes("Second") ? slackError("message_not_in_streaming_state") : undefined));
    const lines = "First line.\nSecond line.\nThird line.\n";
    const r = build({
      llm: streamingLlm(lines, [{ type: "text", delta: "First line.\n" }, { type: "text", delta: "Second line.\n" }, { type: "text", delta: "Third line.\n" }]),
      streamUpdates: true,
      runs: createRunRegistry(),
      rendererV2: true,
    });
    const sent = await turn(r, f.make);
    expect(f.made()).toBe(2);
    expect(sent).toEqual([]);
    // the closed message is never stopped
    expect(f.stops).toEqual(["500.2"]);
    const shown = r.updates.map((u) => String(u.text)).join("");
    expect(shown).toBe(lines);
  });

  test("a stop press closes the stream the same way: no fresh message is opened", async () => {
    const runs = createRunRegistry();
    const f = messages((m, t) => (m === 1 && t.includes("Second") ? slackError("message_not_in_streaming_state") : undefined));
    const llm: LlmPort = {
      complete: async () => "x",
      stream: async (_p, sink) => {
        sink({ type: "text", delta: "First line.\n" });
        await new Promise((res) => setTimeout(res, 5));
        runs.stopThread("C1:000.9", OWNER);
        sink({ type: "text", delta: "Second line.\n" });
        await new Promise((res) => setTimeout(res, 5));
        return "First line.\nSecond line.\n";
      },
    };
    const r = build({ llm, streamUpdates: true, runs, rendererV2: true });
    await turn(r, f.make);
    expect(f.made()).toBe(1);
    expect(f.stops).toEqual([]);
  });

  test("the stream message was deleted mid-turn: the reply is posted, and the gone message is never touched again", async () => {
    const f = messages((m, t) => (m === 1 && t.includes("Second") ? slackError("message_not_found") : undefined));
    const r = build({
      llm: streamingLlm("First line.\nSecond line.\n", [{ type: "text", delta: "First line.\n" }, { type: "text", delta: "Second line.\n" }]),
      streamUpdates: true,
      runs: createRunRegistry(),
      rendererV2: true,
    });
    const sent = await turn(r, f.make);
    expect(sent.map((m) => m.text)).toEqual(["First line.\nSecond line."]);
    expect(r.updates).toEqual([]);
    expect(r.deletes).toEqual([]);
    expect(f.stops).toEqual([]);
  });

  test("NO_REPLY posts nothing", async () => {
    const r = build({ llm: streamingLlm("NO_REPLY"), streamUpdates: false, rendererV2: true });
    expect(await turn(r)).toEqual([]);
    expect(r.logs.some((l) => l.includes("dropped-silence-note"))).toBe(true);
  });

  test("a Block Kit fence that parses posts as blocks; one Slack refuses still gets its words out", async () => {
    const reply = `Status:\n\`\`\`blockkit\n${JSON.stringify([{ type: "section", text: { type: "mrkdwn", text: "Deploy is green" } }])}\n\`\`\`\n`;
    const ok = build({ llm: streamingLlm(reply), streamUpdates: false, rendererV2: true });
    const sentOk = await turn(ok);
    expect(sentOk).toHaveLength(1);
    expect(sentOk[0]?.blocks?.some((b) => b.type === "section")).toBe(true);
    const tries: Sent[] = [];
    const refused = build({ llm: streamingLlm(reply), streamUpdates: false, rendererV2: true });
    await refused.handle({
      ...refused.msg("hi", "000.9"),
      say: async (m) => {
        tries.push(m as Sent);
        if ((m.blocks ?? []).some((b) => b.type === "section" && !(b as { block_id?: string }).block_id)) throw slackError("invalid_blocks");
      },
    });
    expect(tries.length).toBeGreaterThan(1);
    expect(JSON.stringify(tries.at(-1))).toContain("Deploy is green");
    expect(JSON.stringify(tries)).not.toContain("```blockkit");
  });

  test("a plain post Slack refuses falls back until the words go out bare", async () => {
    const tries: Sent[] = [];
    const r = build({ llm: streamingLlm("plain post"), streamUpdates: false, rendererV2: true });
    await r.handle({
      ...r.msg("hi"),
      say: async (m) => {
        tries.push(m as Sent);
        if (m.blocks) throw slackError("invalid_blocks");
      },
    });
    expect(tries.at(-1)).toEqual({ text: "plain post", thread_ts: "111.1" } as Sent);
  });

  test("the footer goes on exactly one message of a streamed reply", async () => {
    const r = build({ llm: streamingLlm("hello there", [{ type: "text", delta: "hello there" }]), streamUpdates: true, rendererV2: true });
    const sent = await turn(r);
    expect(footersIn([...(r.updates as Sent[]), ...sent])).toBe(1);
  });
});

describe("RENDERER_V2: deltas after a broken stream open no message (review round 1)", () => {
  const slackError = (code: string) => new Error(`An API error occurred: ${code}`);
  /** Like the SDK's ChatStreamer: no ts until the first append lands; `stop()` on an unflushed one opens a message. */
  const sdk = (fail: (message: number, text: string) => Error | undefined) => {
    let made = 0;
    let openedByStop = 0;
    const make = (): Streamer => {
      made += 1;
      const message = made;
      let ts: string | undefined;
      return {
        get ts() {
          return ts;
        },
        append: async (a) => {
          const e = fail(message, (a as { markdown_text?: string }).markdown_text ?? "");
          if (e) throw e;
          ts = `700.${message}`;
        },
        stop: async () => {
          if (!ts) {
            openedByStop += 1;
            ts = `700.${message}`;
          }
        },
      } as Streamer;
    };
    return { make, made: () => made, openedByStop: () => openedByStop };
  };
  const tick = () => new Promise((res) => setTimeout(res, 3));

  test("a stop press, with the model still streaming after it: one message, none opened by a stop", async () => {
    const runs = createRunRegistry();
    const f = sdk((m, t) => (m === 1 && t.includes("Second") ? slackError("message_not_in_streaming_state") : undefined));
    const llm: LlmPort = {
      complete: async () => "x",
      stream: async (_p, sink) => {
        sink({ type: "text", delta: "First line.\n" });
        await tick();
        runs.stopThread("C1:000.9", OWNER);
        for (const delta of ["Second line.\n", "Third line.\n", "Fourth line.\n"]) {
          sink({ type: "text", delta });
          await tick();
        }
        return "First line.\nSecond line.\nThird line.\nFourth line.\n";
      },
    };
    const r = build({ llm, streamUpdates: true, runs, rendererV2: true });
    const client = r.msg("hi", "000.9").client;
    client.chatStream = f.make;
    await r.handle({ ...r.msg("hi", "000.9"), client, say: async () => {} });
    expect(f.made()).toBe(1);
    expect(f.openedByStop()).toBe(0);
  });

  test("a message deleted mid-turn, with more text after it: the reply is posted, no message opened by a stop", async () => {
    const f = sdk((m, t) => (m === 1 && t.includes("Second") ? slackError("message_not_found") : undefined));
    const text = "First line.\nSecond line.\nThird line.\nFourth line.";
    const llm: LlmPort = {
      complete: async () => text,
      stream: async (_p, sink) => {
        for (const delta of ["First line.\n", "Second line.\n", "Third line.\n", "Fourth line."]) {
          sink({ type: "text", delta });
          await tick();
        }
        return text;
      },
    };
    const r = build({ llm, streamUpdates: true, runs: createRunRegistry(), rendererV2: true });
    const client = r.msg("hi", "000.9").client;
    client.chatStream = f.make;
    const sent: string[] = [];
    await r.handle({ ...r.msg("hi", "000.9"), client, say: async (m) => void sent.push(m.text) });
    expect(f.made()).toBe(1);
    expect(f.openedByStop()).toBe(0);
    expect(sent).toEqual([text]);
    expect(r.deletes).toEqual([]);
    expect(r.updates).toEqual([]);
  });
});
