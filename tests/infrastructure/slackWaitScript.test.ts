import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";

setDefaultTimeout(30_000);

const SCRIPT = join(import.meta.dir, "..", "..", "bin", "slack-wait.sh");
const PAGE = 200;

type Msg = { user: string; ts: string; text: string; bot_id?: string; thread_ts?: string };

/** A thread of `n` messages by the bot and, from `humanFrom` on, one person: ts 1000.000001 ... */
const thread = (n: number, humanFrom: number): Msg[] =>
  Array.from({ length: n }, (_, i) => ({
    user: i + 1 >= humanFrom ? "UHUMAN0001" : "UBOT0000001",
    ts: `${1000 + i}.000001`,
    text: `message ${i + 1}`,
    thread_ts: "1000.000001",
  }));

/**
 * A stand-in for the bot's Slack proxy that behaves like conversations.replies: oldest first, `oldest`
 * exclusive, 200 per page with a cursor. No network, and it logs what was asked.
 */
const fakeProxy = (messages: Msg[]) => {
  const calls: Record<string, string>[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { method, params } = (await req.json()) as { method: string; params: Record<string, string> };
      calls.push({ method, ...params });
      if (method !== "conversations.replies") return Response.json({ ok: false, error: "unexpected" });
      // a reply's own ts is not a thread: Slack answers with just that message, naming its root
      const own = messages.find((m) => m.ts === params.ts);
      if (own?.thread_ts && own.thread_ts !== own.ts) return Response.json({ ok: true, messages: [own], has_more: false });
      if (params.limit === "1") return Response.json({ ok: true, messages: own ? [own] : [] });
      const oldest = Number(params.oldest ?? 0);
      const start = Number(params.cursor ?? 0);
      const matching = messages.filter((m) => Number(m.ts) > oldest);
      const page = matching.slice(start, start + PAGE);
      const more = start + PAGE < matching.length;
      return Response.json({
        ok: true,
        messages: page,
        has_more: more,
        ...(more ? { response_metadata: { next_cursor: String(start + PAGE) } } : {}),
      });
    },
  });
  return { server, calls, url: `http://127.0.0.1:${server.port}/api/slack` };
};

let current: ReturnType<typeof fakeProxy> | undefined;
afterEach(() => current?.server.stop(true));

const wait = async (messages: Msg[], args: string[]) => {
  current = fakeProxy(messages);
  const proc = Bun.spawn({
    cmd: ["bash", SCRIPT, ...args],
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, SLACK_BOT_TOKEN: undefined, JARVIS_SLACK_TICKET: "jvsl_test", JARVIS_SLACK_API_URL: current.url },
  });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr, calls: current.calls };
};

describe("slack-wait.sh on a long thread", () => {
  test("a watch anchored mid-thread fires on the next non-bot message past the 200th", async () => {
    // 300 messages; the anchor is message 250 and the only person speaks at 290
    const msgs = thread(300, 290);
    const r = await wait(msgs, ["C1", "1000.000001", "1249.000001", "UHUMAN0001"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("message 290");
  });

  test("without a from-user it fires on the first newer message of anyone", async () => {
    const r = await wait(thread(300, 290), ["C1", "1000.000001", "1249.000001"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("message 251");
  });

  test("it asks only for what is newer than the anchor, and follows the cursor", async () => {
    // 600 messages, the anchor at 10, the person speaks only at 590: needs three pages
    const r = await wait(thread(600, 590), ["C1", "1000.000001", "1009.000001", "UHUMAN0001"]);
    expect(r.code).toBe(0);
    const pages = r.calls.filter((c) => c.limit === "200");
    expect(pages.every((c) => c.oldest === "1009.000001")).toBe(true);
    expect(pages.length).toBe(3);
    expect(pages[1]?.cursor).toBe("200");
  });

  test("a watch armed on a reply's ts polls the thread that reply sits in", async () => {
    // 'message 50' is a reply, not the root: reading it directly returns only itself
    const r = await wait(thread(300, 120), ["C1", "1049.000001", "1049.000001", "UHUMAN0001"]);
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("message 120");
  });

  test("it prints the ts of the message that fired it, for the next watch to start after", async () => {
    const r = await wait(thread(300, 290), ["C1", "1000.000001", "1249.000001", "UHUMAN0001"]);
    expect(r.stdout.trim()).toBe("ts=1289.000001 message 290");
  });

  test("the bot's own post is never the answer, with or without a from-user", async () => {
    // messages 1..289 are the bot's (UBOT0000001), the person speaks at 290
    const anyone = await wait(thread(300, 290), ["C1", "1000.000001", "1249.000001", "", "UBOT0000001"]);
    expect(anyone.code).toBe(0);
    expect(anyone.stdout).toContain("message 290");
    const onlyBot = await wait(thread(300, 10_000), ["C1", "1000.000001", "1249.000001", "", "UBOT0000001"]);
    expect(onlyBot.code).toBe(1);
    expect(onlyBot.stdout).toBe("");
  });

  test("a post known only by the bot's own bot_id is not the answer; own ids may be a comma list", async () => {
    const msgs: Msg[] = [
      { user: "", bot_id: "B0OWN", ts: "1001.000001", text: "mine", thread_ts: "1000.000001" } as Msg,
      { user: "UHUMAN0001", ts: "1002.000001", text: "answer", thread_ts: "1000.000001" },
    ];
    const r = await wait(msgs, ["C1", "1000.000001", "1000.500000", "", "UBOT0000001,B0OWN"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("ts=1002.000001 answer");
  });

  test("nothing new after the anchor is exit 1", async () => {
    const r = await wait(thread(300, 10_000), ["C1", "1000.000001", "1299.000001", "UHUMAN0001"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
  });

  test("a person who never spoke after the anchor is exit 1, even with bot replies there", async () => {
    const r = await wait(thread(300, 10_000), ["C1", "1000.000001", "1249.000001", "UHUMAN0001"]);
    expect(r.code).toBe(1);
  });

  test("no answer at all from the Slack proxy is not yet (1), never a broken check", async () => {
    current = { ...fakeProxy([]) };
    current.server.stop(true);
    const proc = Bun.spawn({
      cmd: ["bash", SCRIPT, "C1", "1000.000001", "1.0"],
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, JARVIS_SLACK_TICKET: "jvsl_test", JARVIS_SLACK_API_URL: current.url },
    });
    const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(code).toBe(1);
    expect(stderr.trim()).not.toBe("");
  });

  const answering = async (error: string) => {
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        await req.json();
        return Response.json({ ok: false, error });
      },
    });
    try {
      const proc = Bun.spawn({
        cmd: ["bash", SCRIPT, "C1", "1000.000001", "1.0"],
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, JARVIS_SLACK_TICKET: "jvsl_test", JARVIS_SLACK_API_URL: `http://127.0.0.1:${server.port}/api/slack` },
      });
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      return { stderr, code };
    } finally {
      server.stop(true);
    }
  };

  test("a transient Slack error is not yet (1), on the root read and on the replies read", async () => {
    for (const error of ["ratelimited", "service_unavailable"]) {
      const root = await answering(error);
      expect(root.code).toBe(1);
      expect(root.stderr).toContain(error);
    }
    // the root read succeeds, the page read is rate limited: still not yet
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as { params: Record<string, string> };
        return body.params.limit === "1"
          ? Response.json({ ok: true, messages: [{ ts: "1000.000001" }] })
          : Response.json({ ok: false, error: "ratelimited" });
      },
    });
    try {
      const proc = Bun.spawn({
        cmd: ["bash", SCRIPT, "C1", "1000.000001", "1.0"],
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, JARVIS_SLACK_TICKET: "jvsl_test", JARVIS_SLACK_API_URL: `http://127.0.0.1:${server.port}/api/slack` },
      });
      expect(await proc.exited).toBe(1);
    } finally {
      server.stop(true);
    }
  }, 90_000);

  test("a private channel the bot was not invited to is exit 2 (not_in_channel), never not yet", async () => {
    const server = Bun.serve({
      port: 0,
      fetch: async (req) => {
        const { method } = (await req.json()) as { method: string };
        return method === "conversations.info"
          ? Response.json({ ok: true, channel: { is_private: true } })
          : Response.json({ ok: false, error: "not_in_channel" });
      },
    });
    try {
      const proc = Bun.spawn({
        cmd: ["bash", SCRIPT, "C1", "1000.000001", "1.0"],
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, JARVIS_SLACK_TICKET: "jvsl_test", JARVIS_SLACK_API_URL: `http://127.0.0.1:${server.port}/api/slack` },
      });
      const [stderr, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      expect(code).toBe(2);
      expect(stderr).toContain("Slack said: not_in_channel");
    } finally {
      server.stop(true);
    }
  }, 60_000);

  test("a permanent Slack error is exit 2 with its reason: the check is broken", async () => {
    for (const error of ["thread_not_found", "invalid_auth"]) {
      const res = await answering(error);
      expect(res.code).toBe(2);
      expect(res.stderr).toContain(error);
    }
  }, 60_000);
});
