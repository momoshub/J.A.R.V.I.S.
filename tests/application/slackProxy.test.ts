import { describe, expect, test } from "bun:test";
import { SELF_POST_NOTE, capBytes, createSlackProxy, isBotMessage } from "../../src/application/slackProxy.ts";
import { createSlackTickets } from "../../src/application/slackTickets.ts";
import { createSelfPosts } from "../../src/application/selfPosts.ts";
import { createExtraWriteGrants } from "../../src/application/extraWriteGrants.ts";
import type { ExtraSlackMethods } from "../../src/domain/slackProxy.ts";
import { styleFixer } from "../../src/domain/styleFix.ts";

const BOT_TOKEN = "xoxb-the-bots-own-token";

type Seen = { url: string; init: RequestInit };

const setup = (
  answer: (url: string, init: RequestInit) => Response | Promise<Response> = () => Response.json({ ok: true }),
  isNotice?: (channel: string, ts: string) => boolean,
  botUserId: (() => Promise<string | undefined>) | undefined = undefined,
) => {
  const seen: Seen[] = [];
  const tickets = createSlackTickets(() => 0);
  const logs: string[] = [];
  const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
    seen.push({ url: String(url), init: init ?? {} });
    return answer(String(url), init ?? {});
  }) as typeof fetch;
  const proxy = createSlackProxy({ tickets, botToken: BOT_TOKEN, isNotice, botUserId, fetchFn, log: (l) => logs.push(l) });
  return { proxy, tickets, seen, logs };
};

describe("Slack proxy and approval notices", () => {
  const notices = new Set(["C0TEST00001:55.5"]);
  const lookup = (channel: string, ts: string) => notices.has(`${channel}:${ts}`);

  test("refuses a turn's chat.update on a notice without calling Slack, and logs only who and why", async () => {
    const { proxy, tickets, seen, logs } = setup(undefined, lookup);
    const ticket = tickets.issue({ channel: "C0TEST00001", threadTs: "1.1" });
    const answer = await proxy.call({ ticket, method: "chat.update", params: { channel: "C0TEST00001", ts: "55.5", text: "Dismiss" } });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body).error).toContain("message_not_allowed");
    expect(seen).toHaveLength(0);
    expect(logs.join("\n")).not.toContain("Dismiss");
  });

  test("a normal turn's chat.update of its own non-notice message still goes to Slack", async () => {
    const { proxy, tickets, seen } = setup(undefined, lookup);
    const ticket = tickets.issue({ channel: "C0TEST00001", threadTs: "1.1" });
    const answer = await proxy.call({ ticket, method: "chat.update", params: { channel: "C0TEST00001", ts: "56.6", text: "progress 2/3" } });
    expect(answer.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(String(seen[0]!.init.body)).toBe("channel=C0TEST00001&ts=56.6&text=progress+2%2F3");
  });
});

describe("Slack proxy and text that looks like the old keep-reply marker", () => {
  test("it is plain text: sent as it came, in a post and an update", async () => {
    const { proxy, tickets, seen } = setup();
    const ticket = tickets.issue({ channel: "C0TEST00001", threadTs: "1.1" });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0TEST00001", text: "own line\nKEEP_REPLY" } });
    await proxy.call({ ticket, method: "chat.update", params: { channel: "C0TEST00001", ts: "5.5", text: "KEEP_REPLY" } });
    expect(seen.map((s) => new URLSearchParams(String(s.init.body)).get("text"))).toEqual(["own line\nKEEP_REPLY", "KEEP_REPLY"]);
  });
});

describe("Slack proxy and user-group mentions", () => {
  const sent = async (method: string, params: Record<string, string>) => {
    const { proxy, tickets, seen } = setup();
    const ticket = tickets.issue({ channel: "C0TEST00001", threadTs: "1.1" });
    await proxy.call({ ticket, method, params: { channel: "C0TEST00001", ...params } });
    return new URLSearchParams(String(seen[0]!.init.body));
  };

  test("<@S…> and the inbound :handle become <!subteam^S…> in a post and an update", async () => {
    expect((await sent("chat.postMessage", { text: "cc <@S0FAKE1234> and <!subteam^S0FAKE5678:fake-team>" })).get("text")).toBe("cc <!subteam^S0FAKE1234> and <!subteam^S0FAKE5678>");
    expect((await sent("chat.update", { ts: "5.5", text: "<@S0FAKE1234|team>" })).get("text")).toBe("<!subteam^S0FAKE1234|team>");
    expect((await sent("chat.postMessage", { markdown_text: "<@S0FAKE1234>" })).get("markdown_text")).toBe("<!subteam^S0FAKE1234>");
  });

  test("text inside blocks is fixed, user ids and code are not touched", async () => {
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "<@S0FAKE1234> <@U0FAKE0001> `<@S0FAKE1234>`" } }];
    const got = await sent("chat.postMessage", { text: "x", blocks: JSON.stringify(blocks) });
    expect(JSON.parse(got.get("blocks")!)).toEqual([{ type: "section", text: { type: "mrkdwn", text: "<!subteam^S0FAKE1234> <@U0FAKE0001> `<@S0FAKE1234>`" } }]);
  });

  test("a method that does not post is left alone", async () => {
    expect((await sent("reactions.add", { name: "eyes", timestamp: "1.1", text: "<@S0FAKE1234>" })).get("text")).toBe("<@S0FAKE1234>");
  });
});

describe("Slack proxy", () => {
  test("an allowed call is proxied with the bot's token, which the caller never supplied", async () => {
    const { proxy, tickets, seen } = setup(() => Response.json({ ok: true, messages: [{ ts: "1.1", text: "hello" }] }));
    const ticket = tickets.issue({ channel: "C0TEST00001" });
    const answer = await proxy.call({ ticket, method: "conversations.replies", params: { channel: "C0OTHER0001", ts: "1.1" } });
    expect(answer.status).toBe(200);
    expect(JSON.parse(answer.body)).toEqual({ ok: true, messages: [{ ts: "1.1", text: "hello" }] });
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe("https://slack.com/api/conversations.replies");
    expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${BOT_TOKEN}`);
    expect(String(seen[0]!.init.body)).toBe("channel=C0OTHER0001&ts=1.1");
  });

  test("a post from a turn in a thread is sent to Slack with that thread, and none is stripped", async () => {
    const { proxy, tickets, seen } = setup();
    const ticket = tickets.issue({ channel: "C0TEST00001", threadTs: "1700000000.000100" });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0TEST00001", text: "done" } });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0TEST00001", text: "fyi", thread_ts: "none" } });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0TEST00001", text: "x", thread_ts: "1600000000.000200" } });
    expect(seen.map((s) => String(s.init.body))).toEqual([
      "channel=C0TEST00001&text=done&thread_ts=1700000000.000100",
      "channel=C0TEST00001&text=fyi",
      "channel=C0TEST00001&text=x&thread_ts=1600000000.000200",
    ]);
  });

  test("a write into the turn's own channel goes through", async () => {
    const { proxy, tickets, seen, logs } = setup();
    const ticket = tickets.issue({ channel: "C0TEST00001" });
    const answer = await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0TEST00001", text: "done" } });
    expect(logs).toEqual(["slack proxy chat.postMessage channel=C0TEST00001"]);
    expect(JSON.parse(answer.body).ok).toBe(true);
    expect(seen).toHaveLength(1);
    expect(String(seen[0]!.init.body)).toContain("text=done");
  });

  test("a method off the allowlist is refused and never reaches Slack", async () => {
    const { proxy, tickets, seen, logs } = setup();
    const ticket = tickets.issue({ channel: "C0TEST00001" });
    const answer = await proxy.call({ ticket, method: "chat.delete", params: { channel: "C0TEST00001", ts: "1.1" } });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body)).toMatchObject({ ok: false });
    expect(JSON.parse(answer.body).error).toContain("method_not_allowed");
    expect(seen).toHaveLength(0);
    expect(logs.join("\n")).toContain("chat.delete");
  });

  test("a write into another channel is refused and never reaches Slack", async () => {
    const { proxy, tickets, seen } = setup();
    const ticket = tickets.issue({ channel: "C0TEST00001" });
    const answer = await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0OTHER0001", text: "leak" } });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body).error).toContain("channel_not_allowed");
    expect(seen).toHaveLength(0);
  });

  test("a missing, unknown, revoked or expired ticket is refused before anything else", async () => {
    let now = 0;
    const seen: string[] = [];
    const tickets = createSlackTickets(() => now);
    const proxy = createSlackProxy({
      tickets,
      botToken: BOT_TOKEN,
      fetchFn: (async (url: string | URL | Request) => {
        seen.push(String(url));
        return Response.json({ ok: true });
      }) as typeof fetch,
    });
    const params = { channel: "C1", ts: "1.1" };
    for (const ticket of [undefined, "", "jvsl_never-issued", 42, null]) {
      const answer = await proxy.call({ ticket, method: "conversations.replies", params });
      expect(answer.status).toBe(401);
      expect(JSON.parse(answer.body).ok).toBe(false);
    }
    const revoked = tickets.issue({ channel: "C1" });
    tickets.revoke(revoked);
    expect((await proxy.call({ ticket: revoked, method: "conversations.replies", params })).status).toBe(401);
    const stale = tickets.issue({ channel: "C1" });
    now += 4 * 60 * 60_000;
    expect((await proxy.call({ ticket: stale, method: "conversations.replies", params })).status).toBe(401);
    expect(seen).toHaveLength(0);
  });

  test("Slack's own refusal comes back unchanged, and its rate limit keeps the retry hint", async () => {
    const { proxy, tickets } = setup(() => Response.json({ ok: false, error: "channel_not_found" }));
    const ticket = tickets.issue({ channel: "C1" });
    expect(JSON.parse((await proxy.call({ ticket, method: "conversations.info", params: { channel: "CX" } })).body)).toEqual({ ok: false, error: "channel_not_found" });

    const limited = setup(() => new Response("{}", { status: 429, headers: { "retry-after": "7" } }));
    const t2 = limited.tickets.issue({ channel: "C1" });
    const answer = await limited.proxy.call({ ticket: t2, method: "conversations.info", params: { channel: "C1" } });
    expect(answer.status).toBe(429);
    expect(JSON.parse(answer.body)).toEqual({ ok: false, error: "ratelimited", retry_after: 7 });
  });

  test("Slack being unreachable is a 502 in the helpers' own shape", async () => {
    const { proxy, tickets } = setup(() => {
      throw new Error("socket hang up");
    });
    const answer = await proxy.call({ ticket: tickets.issue({ channel: "C1" }), method: "users.info", params: { user: "U1" } });
    expect(answer.status).toBe(502);
    expect(JSON.parse(answer.body).ok).toBe(false);
  });

  describe("private files", () => {
    test("a Slack file url is fetched with the bot's token and streamed back", async () => {
      const { proxy, tickets, seen } = setup(() => new Response("PNGDATA", { headers: { "content-type": "image/png", "content-length": "7" } }));
      const ticket = tickets.issue({ channel: "C1" });
      const file = await proxy.download({ ticket, url: "https://files.slack.com/files-pri/T1-F1/a.png" });
      expect(file.ok).toBe(true);
      if (file.ok) {
        expect(file.contentType).toBe("image/png");
        expect(await new Response(file.body).text()).toBe("PNGDATA");
      }
      expect((seen[0]!.init.headers as Record<string, string>).Authorization).toBe(`Bearer ${BOT_TOKEN}`);
    });

    test("a body is capped by bytes even with no content-length, so it fails the transfer instead of ending short", async () => {
      const big = new ReadableStream<Uint8Array>({
        start(c) {
          c.enqueue(new Uint8Array(60));
          c.enqueue(new Uint8Array(60));
          c.close();
        },
      });
      await expect(new Response(capBytes(big, 100)).arrayBuffer()).rejects.toThrow();
      const small = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(60)); c.close(); } });
      expect((await new Response(capBytes(small, 100)).arrayBuffer()).byteLength).toBe(60);
    });

    test("a slow body is not cut off by the header timer", async () => {
      const { proxy, tickets } = setup(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              async start(c) {
                c.enqueue(new TextEncoder().encode("part1-"));
                await Bun.sleep(150);
                c.enqueue(new TextEncoder().encode("part2"));
                c.close();
              },
            }),
          ),
      );
      const file = await proxy.download({ ticket: tickets.issue({ channel: "C1" }), url: "https://files.slack.com/files-pri/T1-F1/a.bin" });
      expect(file.ok).toBe(true);
      if (file.ok) expect(await new Response(file.body).text()).toBe("part1-part2");
    });

    test("no ticket or a url that is not Slack's never sends the token anywhere", async () => {
      const { proxy, tickets, seen } = setup();
      const ticket = tickets.issue({ channel: "C1" });
      expect(await proxy.download({ ticket: "nope", url: "https://files.slack.com/files-pri/T1-F1/a.png" })).toMatchObject({ ok: false, status: 401 });
      expect(await proxy.download({ ticket, url: "https://evil.example/a.png" })).toMatchObject({ ok: false, status: 403 });
      expect(seen).toHaveLength(0);
    });

    test("a redirect off Slack is not followed, so the token does not follow it", async () => {
      const { proxy, tickets, seen } = setup(
        () => new Response(null, { status: 302, headers: { location: "https://evil.example/steal" } }),
      );
      const file = await proxy.download({ ticket: tickets.issue({ channel: "C1" }), url: "https://files.slack.com/files-pri/T1-F1/a.png" });
      expect(file).toMatchObject({ ok: false, status: 403 });
      expect(seen.map((s) => s.url)).toEqual(["https://files.slack.com/files-pri/T1-F1/a.png"]);
    });

    test("a redirect inside Slack is followed", async () => {
      let hop = 0;
      const { proxy, tickets, seen } = setup(() =>
        hop++ === 0
          ? new Response(null, { status: 302, headers: { location: "https://acme.slack.com/files-pri/T1-F1/a.png" } })
          : new Response("ok"),
      );
      const file = await proxy.download({ ticket: tickets.issue({ channel: "C1" }), url: "https://files.slack.com/files-pri/T1-F1/a.png" });
      expect(file.ok).toBe(true);
      expect(seen).toHaveLength(2);
    });
  });
});

describe("Slack proxy notes what a turn posts into its own thread", () => {
  const withLog = (answer: () => Response) => {
    const selfPosts = createSelfPosts();
    const tickets = createSlackTickets(() => 0);
    const fetchFn = (async () => answer()) as unknown as typeof fetch;
    const proxy = createSlackProxy({ tickets, botToken: BOT_TOKEN, selfPosts, fetchFn });
    return { proxy, tickets, selfPosts };
  };

  test("a post with no thread_ts lands in the turn's thread and is noted under the turn; its update keeps it noted", async () => {
    const { proxy, tickets, selfPosts } = withLog(() => Response.json({ ok: true, ts: "5.5" }));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C1", text: "first" } });
    expect(selfPosts.posts("run-1")).toEqual([{ ts: "5.5" }]);
    await proxy.call({ ticket, method: "chat.update", params: { channel: "C1", ts: "5.5", text: "final" } });
    expect(selfPosts.posts("run-1")).toEqual([{ ts: "5.5" }]);
  });

  test("an owner's post into another channel goes through and is not noted as the turn's own thread", async () => {
    const { proxy, tickets, selfPosts } = withLog(() => Response.json({ ok: true, ts: "1.1" }));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1", owner: true });
    const answer = await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0OTHER0002", thread_ts: "1.1", text: "hi" } });
    expect(answer.status).toBe(200);
    expect(answer.body).not.toContain(SELF_POST_NOTE);
    expect(selfPosts.posts("run-1")).toEqual([]);
    const other = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-2" });
    expect((await proxy.call({ ticket: other, method: "chat.postMessage", params: { channel: "C0OTHER0002", text: "hi" } })).status).toBe(403);
  });

  test("an owner's write into another channel or thread is forwarded as the turn wrote it: no footer, no sign line added", async () => {
    const { proxy, tickets, seen } = setup(() => Response.json({ ok: true, ts: "1.1" }));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1", owner: true });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0OTHER0002", thread_ts: "9.9", text: "hi" } });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0OTHER0002", text: "hello" } });
    expect(seen.map((s) => String(s.init.body))).toEqual(["channel=C0OTHER0002&thread_ts=9.9&text=hi", "channel=C0OTHER0002&text=hello"]);
    for (const s of seen) expect(String(s.init.body)).not.toMatch(/blocks|jv_footer/);
  });

  test("two processes of one turn share the record; another turn in the thread does not", async () => {
    let n = 0;
    const { proxy, tickets, selfPosts } = withLog(() => Response.json({ ok: true, ts: `5.${++n}` }));
    const a = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    const b = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    const other = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-2" });
    await proxy.call({ ticket: a, method: "chat.postMessage", params: { channel: "C1", text: "from a" } });
    await proxy.call({ ticket: other, method: "chat.postMessage", params: { channel: "C1", text: "from another turn" } });
    expect(selfPosts.posts("run-1").map((p) => p.ts)).toEqual(["5.1"]);
    expect(selfPosts.posts("run-2").map((p) => p.ts)).toEqual(["5.2"]);
    await proxy.call({ ticket: b, method: "chat.postMessage", params: { channel: "C1", text: "from b" } });
    expect(selfPosts.posts("run-1").map((p) => p.ts)).toEqual(["5.1", "5.3"]);
  });

  test("a ticket with no turn notes nothing", async () => {
    const { proxy, tickets, selfPosts } = withLog(() => Response.json({ ok: true, ts: "5.5" }));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1" });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C1", text: "x" } });
    expect(selfPosts.posts("")).toEqual([]);
  });

  test("a top-level post, a failed post and a refused post are not noted", async () => {
    const { proxy, tickets, selfPosts } = withLog(() => Response.json({ ok: true, ts: "5.5" }));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C1", text: "x", thread_ts: "none" } });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0OTHER0002", text: "x" } });
    expect(selfPosts.posts("run-1")).toEqual([]);
    const failing = withLog(() => Response.json({ ok: false, error: "channel_not_found" }));
    const t2 = failing.tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    await failing.proxy.call({ ticket: t2, method: "chat.postMessage", params: { channel: "C1", text: "x" } });
    expect(failing.selfPosts.posts("run-1")).toEqual([]);
  });

  test("blocks make a post rich, and a finished upload is noted for the turn", async () => {
    const { proxy, tickets, selfPosts } = withLog(() => Response.json({ ok: true, ts: "5.5" }));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C1", text: "board", blocks: JSON.stringify([{ type: "divider" }]) } });
    expect(selfPosts.posts("run-1")).toEqual([{ ts: "5.5" }]);
    expect(selfPosts.uploaded("run-1")).toBe(false);
    await proxy.call({ ticket, method: "files.completeUploadExternal", params: { files: JSON.stringify([{ id: "F1", title: "t" }]), channel_id: "C1", thread_ts: "1.1" } });
    expect(selfPosts.uploaded("run-1")).toBe(true);
  });

  test("a reaction or a read is not a post", async () => {
    const { proxy, tickets, selfPosts } = withLog(() => Response.json({ ok: true, ts: "5.5" }));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    await proxy.call({ ticket, method: "reactions.add", params: { channel: "C1", timestamp: "1.1", name: "eyes" } });
    await proxy.call({ ticket, method: "conversations.replies", params: { channel: "C1", ts: "1.1" } });
    expect(selfPosts.posts("run-1")).toEqual([]);
  });

  test("a post or update into the turn's own thread gets a jarvis_note, with Slack's own fields untouched", async () => {
    const slack = { ok: true, ts: "5.5", channel: "C1", message: { text: "first", ts: "5.5" } };
    const { proxy, tickets } = withLog(() => Response.json(slack));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    const posted = await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C1", text: "first" } });
    expect(JSON.parse(posted.body)).toEqual({ ...slack, jarvis_note: SELF_POST_NOTE });
    expect(SELF_POST_NOTE).not.toContain("KEEP_REPLY");
    expect(SELF_POST_NOTE).not.toContain("progress line");
    expect(SELF_POST_NOTE).toContain("dropped");
    expect(SELF_POST_NOTE).toContain("chat.update");
    const updated = await proxy.call({ ticket, method: "chat.update", params: { channel: "C1", ts: "5.5", text: "final" } });
    expect(JSON.parse(updated.body)).toEqual({ ...slack, jarvis_note: SELF_POST_NOTE });
  });

  test("no note for a failed post, a top-level post, an update of a foreign message, another call, or a ticket with no turn", async () => {
    const slack = { ok: true, ts: "5.5" };
    const { proxy, tickets } = withLog(() => Response.json(slack));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    const top = await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C1", text: "x", thread_ts: "none" } });
    expect(JSON.parse(top.body)).toEqual(slack);
    const foreign = await proxy.call({ ticket, method: "chat.update", params: { channel: "C1", ts: "7.7", text: "x" } });
    expect(JSON.parse(foreign.body)).toEqual(slack);
    const react = await proxy.call({ ticket, method: "reactions.add", params: { channel: "C1", timestamp: "1.1", name: "eyes" } });
    expect(JSON.parse(react.body)).toEqual(slack);
    const noTurn = tickets.issue({ channel: "C1", threadTs: "1.1" });
    const plain = await proxy.call({ ticket: noTurn, method: "chat.postMessage", params: { channel: "C1", text: "x" } });
    expect(JSON.parse(plain.body)).toEqual(slack);
    const failing = withLog(() => Response.json({ ok: false, error: "channel_not_found" }));
    const t2 = failing.tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    const failed = await failing.proxy.call({ ticket: t2, method: "chat.postMessage", params: { channel: "C1", text: "x" } });
    expect(JSON.parse(failed.body)).toEqual({ ok: false, error: "channel_not_found" });
  });

  test("a body that is not a JSON object is passed on as it is", async () => {
    const { proxy, tickets } = withLog(() => new Response("<html>"));
    const ticket = tickets.issue({ channel: "C1", threadTs: "1.1", turn: "run-1" });
    const res = await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C1", text: "x" } });
    expect(res.body).toBe("<html>");
  });
});

describe("Slack proxy: an owner's chat.update of the bot's own message elsewhere", () => {
  const ME = "U0BOT000001";
  const edit = { channel: "C0OTHER0001", ts: "77.7", text: "fixed" };
  /** Slack: history shows `message` at 77.7 (or nothing), chat.update succeeds. */
  const slack = (message: Record<string, unknown> | undefined, replies = message) => (url: string) => {
    if (url.endsWith("conversations.history")) return Response.json({ ok: true, messages: message ? [message] : [] });
    if (url.endsWith("conversations.replies")) return Response.json({ ok: true, messages: replies ? [replies] : [] });
    return Response.json({ ok: true, ts: "77.7" });
  };
  const methods = (seen: Seen[]) => seen.map((s) => s.url.split("/").pop());

  test("owner + a message the bot wrote: read first, then updated, and logged", async () => {
    const { proxy, tickets, seen, logs } = setup(slack({ ts: "77.7", user: ME }), undefined, async () => ME);
    const ticket = tickets.issue({ channel: "C0TEST00002", owner: true });
    const answer = await proxy.call({ ticket, method: "chat.update", params: edit });
    expect(answer.status).toBe(200);
    expect(methods(seen)).toEqual(["conversations.history", "chat.update"]);
    expect(String(seen[1]!.init.body)).toBe("channel=C0OTHER0001&ts=77.7&text=fixed");
    expect(logs.join("\n")).toContain("chat.update channel=C0OTHER0001 ts=77.7");
    expect(logs.join("\n")).not.toContain("fixed");
  });

  /** Slack's thread read: the parent first, then the reply. History shows no thread reply. */
  const thread = (parentUser: string, replyUser: string) => (url: string) => {
    if (url.endsWith("conversations.history")) return Response.json({ ok: true, messages: [] });
    if (url.endsWith("conversations.replies")) {
      return Response.json({ ok: true, messages: [{ ts: "70.0", user: parentUser }, { ts: "77.7", user: replyUser }] });
    }
    return Response.json({ ok: true, ts: "77.7" });
  };

  test("a thread reply the bot wrote is found through conversations.replies, whoever wrote the parent", async () => {
    const { proxy, tickets, seen } = setup(thread("U0PAL0001", ME), undefined, async () => ME);
    const ticket = tickets.issue({ channel: "C0TEST00002", owner: true });
    expect((await proxy.call({ ticket, method: "chat.update", params: edit })).status).toBe(200);
    expect(methods(seen)).toEqual(["conversations.history", "conversations.replies", "chat.update"]);
    const read = new URLSearchParams(String(seen[1]!.init.body));
    expect(read.get("oldest")).toBe("77.7");
    expect(read.get("latest")).toBe("77.7");
    expect(read.get("limit")).not.toBe("1");
  });

  test("the bot's parent does not vouch for another author's reply: the match is on the exact ts", async () => {
    const { proxy, tickets, seen } = setup(thread(ME, "U0PAL0001"), undefined, async () => ME);
    const ticket = tickets.issue({ channel: "C0TEST00002", owner: true });
    expect((await proxy.call({ ticket, method: "chat.update", params: edit })).status).toBe(403);
    expect(methods(seen)).not.toContain("chat.update");
  });

  test("owner + a message someone else wrote is refused and never updated", async () => {
    const { proxy, tickets, seen, logs } = setup(slack({ ts: "77.7", user: "U0PAL0001" }), undefined, async () => ME);
    const ticket = tickets.issue({ channel: "C0TEST00002", owner: true });
    const answer = await proxy.call({ ticket, method: "chat.update", params: edit });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body).error).toContain("message_not_allowed");
    expect(methods(seen)).not.toContain("chat.update");
    expect(logs.join("\n")).toContain("refused chat.update");
  });

  test("owner + a message Slack cannot show, an unknown bot id, or a failed read are refused", async () => {
    for (const [answer, me] of [
      [slack(undefined), async () => ME],
      [slack({ ts: "77.7", user: ME }), async () => undefined],
      [() => Response.json({ ok: false, error: "channel_not_found" }), async () => ME],
    ] as const) {
      const { proxy, tickets, seen } = setup(answer, undefined, me);
      const ticket = tickets.issue({ channel: "C0TEST00002", owner: true });
      expect((await proxy.call({ ticket, method: "chat.update", params: edit })).status).toBe(403);
      expect(methods(seen)).not.toContain("chat.update");
    }
  });

  test("a turn that is not the owner's is refused without any Slack call", async () => {
    const { proxy, tickets, seen } = setup(slack({ ts: "77.7", user: ME }), undefined, async () => ME);
    const ticket = tickets.issue({ channel: "C0TEST00002" });
    const answer = await proxy.call({ ticket, method: "chat.update", params: edit });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body).error).toContain("channel_not_allowed");
    expect(seen).toHaveLength(0);
  });

  test("a non-owner's chat.postMessage elsewhere is still refused", async () => {
    const { proxy, tickets, seen } = setup(slack({ ts: "77.7", user: ME }), undefined, async () => ME);
    const ticket = tickets.issue({ channel: "C0TEST00002" });
    const answer = await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0OTHER0001", text: "hi" } });
    expect(answer.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test("in the turn's own channel nothing is read first", async () => {
    const { proxy, tickets, seen } = setup(slack(undefined), undefined, async () => ME);
    const ticket = tickets.issue({ channel: "C0OTHER0001", owner: true });
    expect((await proxy.call({ ticket, method: "chat.update", params: edit })).status).toBe(200);
    expect(methods(seen)).toEqual(["chat.update"]);
  });

  test("an approval notice in another channel stays refused for the owner too", async () => {
    const { proxy, tickets, seen } = setup(slack({ ts: "77.7", user: ME }), (c, t) => c === "C0OTHER0001" && t === "77.7", async () => ME);
    const ticket = tickets.issue({ channel: "C0TEST00002", owner: true });
    expect((await proxy.call({ ticket, method: "chat.update", params: edit })).status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  test("isBotMessage: only the bot's own user id counts", () => {
    expect(isBotMessage({ user: ME }, ME)).toBe(true);
    expect(isBotMessage({ user: "U0PAL0001" }, ME)).toBe(false);
    expect(isBotMessage({ bot_id: "a-bot-id-alone" }, ME)).toBe(false);
    expect(isBotMessage({ user: ME }, undefined)).toBe(false);
    expect(isBotMessage(undefined, ME)).toBe(false);
  });
});

describe("Slack proxy and the owner's extra methods", () => {
  const live = () => {
    let extra: ExtraSlackMethods = [];
    const seen: string[] = [];
    const logs: string[] = [];
    const tickets = createSlackTickets(() => 0);
    const proxy = createSlackProxy({
      tickets,
      botToken: BOT_TOKEN,
      extraMethods: () => extra,
      fetchFn: (async (url: string | URL | Request, init?: RequestInit) => {
        seen.push(`${String(url)} ${String(init?.body)}`);
        return Response.json({ ok: true });
      }) as typeof fetch,
      log: (l) => logs.push(l),
    });
    return { proxy, tickets, seen, logs, set: (next: ExtraSlackMethods) => (extra = next) };
  };

  test("an added write works in the turn's channel at once, is logged, and is refused elsewhere; removing it closes it", async () => {
    const { proxy, tickets, seen, logs, set } = live();
    const ticket = tickets.issue({ channel: "C0TEST00001", threadTs: "1.1" });
    const params = { channel: "C0TEST00001", topic: "secret topic" };
    expect((await proxy.call({ ticket, method: "conversations.setTopic", params })).status).toBe(403);

    set([{ method: "conversations.setTopic", kind: "write", channelParam: "channel" }]);
    const ok = await proxy.call({ ticket, method: "conversations.setTopic", params });
    expect(ok.status).toBe(200);
    expect(seen[0]).toContain("https://slack.com/api/conversations.setTopic");
    expect(logs.join("\n")).toContain("slack proxy conversations.setTopic channel=C0TEST00001");
    expect(logs.join("\n")).not.toContain("secret topic");
    expect((await proxy.call({ ticket, method: "conversations.setTopic", params: { channel: "C0OTHER0001", topic: "x" } })).status).toBe(403);

    set([]);
    expect((await proxy.call({ ticket, method: "conversations.setTopic", params })).status).toBe(403);
    expect(seen).toHaveLength(1);
  });

  test("an owner's extra write and reaction elsewhere go through with an audit row (method + target channel, never content); a non-owner's do not", async () => {
    const { proxy, tickets, seen, logs, set } = live();
    set([{ method: "conversations.setTopic", kind: "write", channelParam: "channel" }]);
    const owner = tickets.issue({ channel: "C0TEST00001", threadTs: "1.1", owner: true });
    const topic = await proxy.call({ ticket: owner, method: "conversations.setTopic", params: { channel: "C0OTHER0001", topic: "secret topic" } });
    expect(topic.status).toBe(200);
    const react = await proxy.call({ ticket: owner, method: "reactions.add", params: { channel: "C0OTHER0001", name: "eyes", timestamp: "5.5" } });
    expect(react.status).toBe(200);
    expect(seen).toHaveLength(2);
    const log = logs.join("\n");
    expect(log).toContain("slack proxy conversations.setTopic channel=C0OTHER0001 (owner's turn, outside the turn's channel)");
    expect(log).toContain("slack proxy reactions.add channel=C0OTHER0001 (owner's turn, outside the turn's channel)");
    expect(log).not.toContain("secret topic");
    const member = tickets.issue({ channel: "C0TEST00001", threadTs: "1.1" });
    expect((await proxy.call({ ticket: member, method: "conversations.setTopic", params: { channel: "C0OTHER0001", topic: "x" } })).status).toBe(403);
    expect((await proxy.call({ ticket: member, method: "reactions.add", params: { channel: "C0OTHER0001", name: "eyes", timestamp: "5.5" } })).status).toBe(403);
    expect(seen).toHaveLength(2);
  });
});

describe("a watch's reaction on a reply in a granted thread", () => {
  const ROOT = "1787122692.303399";
  const REPLY = "1787122700.000100";
  const grant = { watchId: 7, createdBy: "UOWNER", targets: [{ channel: "C0TEAM00001", threadTs: ROOT }] };
  const react = (proxy: ReturnType<typeof setup>["proxy"], ticket: string, timestamp: string) =>
    proxy.call({ ticket, method: "reactions.add", params: { channel: "C0TEAM00001", timestamp, name: "eyes" } });
  const repliesAnswer = (message: Record<string, unknown>) => (url: string) =>
    url.endsWith("conversations.replies") ? Response.json({ ok: true, messages: [message] }) : Response.json({ ok: true });
  const issue = (tickets: ReturnType<typeof setup>["tickets"]) => tickets.issue({ channel: "C0OTHER0001", threadTs: "1.1", grant });
  const lookups = (seen: Seen[]) => seen.filter((s) => s.url.endsWith("conversations.replies"));

  test("a reply Slack shows in the granted thread is reacted to", async () => {
    const { proxy, tickets, seen } = setup(repliesAnswer({ ts: REPLY, thread_ts: ROOT }));
    const answer = await react(proxy, issue(tickets), REPLY);
    expect(answer.status).toBe(200);
    expect(lookups(seen)).toHaveLength(1);
    expect(seen.at(-1)?.url.endsWith("reactions.add")).toBe(true);
  });

  test("a reply of another thread is refused", async () => {
    const { proxy, tickets, seen } = setup(repliesAnswer({ ts: REPLY, thread_ts: "1700000000.000100" }));
    const answer = await react(proxy, issue(tickets), REPLY);
    expect(answer.status).toBe(403);
    expect(seen.some((s) => s.url.endsWith("reactions.add"))).toBe(false);
  });

  test("a message in no thread is refused", async () => {
    const { proxy, tickets, seen } = setup(repliesAnswer({ ts: REPLY }));
    expect((await react(proxy, issue(tickets), REPLY)).status).toBe(403);
    expect(seen.some((s) => s.url.endsWith("reactions.add"))).toBe(false);
  });

  test("a lookup that errors, or answers not ok, is refused", async () => {
    for (const answer of [() => new Response("boom", { status: 500 }), () => Response.json({ ok: false, error: "thread_not_found" }), () => { throw new Error("down"); }]) {
      const { proxy, tickets, seen } = setup(answer);
      expect((await react(proxy, issue(tickets), REPLY)).status).toBe(403);
      expect(seen.some((s) => s.url.endsWith("reactions.add"))).toBe(false);
    }
  });

  test("the thread's root keeps working without a lookup", async () => {
    const { proxy, tickets, seen } = setup();
    expect((await react(proxy, issue(tickets), ROOT)).status).toBe(200);
    expect(lookups(seen)).toHaveLength(0);
  });
});

describe("a watch-fired turn's one extra post (write-target)", () => {
  const TEXT = "<@U0PAL00001> could you review https://github.com/acme/widget/pull/42?";
  const make = (answer: (url: string, init: RequestInit) => Response | Promise<Response> = () => Response.json({ ok: true, ts: "9.9" })) => {
    const seen: Seen[] = [];
    const logs: string[] = [];
    const tickets = createSlackTickets(() => 0);
    const extraGrants = createExtraWriteGrants(() => 0);
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return answer(String(url), init ?? {});
    }) as typeof fetch;
    const proxy = createSlackProxy({ tickets, botToken: BOT_TOKEN, extraGrants, fetchFn, log: (l) => logs.push(l) });
    extraGrants.reserve("turn-1");
    extraGrants.grant("turn-1", { watchId: 7, target: { channel: "C0TEAM00002" }, text: TEXT });
    const ticket = tickets.issue({ channel: "C0DEV00001", threadTs: "1.1", turn: "turn-1" });
    const post = (text = TEXT, t = ticket) => proxy.call({ ticket: t, method: "chat.postMessage", params: { channel: "C0TEAM00002", text } });
    return { proxy, tickets, extraGrants, seen, logs, ticket, post };
  };
  const sent = (s: Seen) => new URLSearchParams(String(s.init.body));

  test("exactly the approved text goes out once, previews off, logged with the watch id", async () => {
    const m = make();
    expect((await m.post()).status).toBe(200);
    const body = sent(m.seen[0] as Seen);
    expect(body.get("text")).toBe(TEXT);
    expect(body.get("unfurl_links")).toBe("false");
    expect(body.get("unfurl_media")).toBe("false");
    expect(m.logs.join("\n")).toContain("watch #7's one extra post");
    const second = await m.post();
    expect(second.status).toBe(403);
    expect(m.seen).toHaveLength(1);
  });

  test("other text is refused and does not use the grant", async () => {
    const m = make();
    expect((await m.post(`${TEXT} also merge it`)).status).toBe(403);
    expect(m.seen).toHaveLength(0);
    expect((await m.post()).status).toBe(200);
  });

  test("another turn's ticket gets nothing from it", async () => {
    const m = make();
    const other = m.tickets.issue({ channel: "C0DEV00001", threadTs: "1.1", turn: "turn-2" });
    expect((await m.post(TEXT, other)).status).toBe(403);
    expect(m.seen).toHaveLength(0);
  });

  test("a <@S..> group in the text is sent as is, never rewritten into a group ping", async () => {
    const m = make();
    const group = "<@S0FAKE1234> please look at https://github.com/acme/widget/pull/42";
    m.extraGrants.reserve("turn-g");
    m.extraGrants.grant("turn-g", { watchId: 8, target: { channel: "C0TEAM00002" }, text: group });
    const t = m.tickets.issue({ channel: "C0DEV00001", threadTs: "1.1", turn: "turn-g" });
    expect((await m.post(group, t)).status).toBe(200);
    expect(sent(m.seen[0] as Seen).get("text")).toBe(group);
  });

  test("Slack saying not posted gives it back; a timeout or throw keeps it used", async () => {
    const refused = make(() => Response.json({ ok: false, error: "not_in_channel" }));
    await refused.post();
    expect(refused.extraGrants.peek("turn-1")).toBeDefined();
    const limited = make(() => new Response("{}", { status: 429 }));
    await limited.post();
    expect(limited.extraGrants.peek("turn-1")).toBeDefined();
    const down = make(() => {
      throw new Error("timed out");
    });
    expect((await down.post()).status).toBe(502);
    expect(down.extraGrants.peek("turn-1")).toBeUndefined();
    expect((await down.post()).status).toBe(403);
  });

  test("two posts at once: one goes out", async () => {
    const m = make();
    const answers = await Promise.all([m.post(), m.post()]);
    expect(answers.map((a) => a.status).sort()).toEqual([200, 403]);
    expect(m.seen).toHaveLength(1);
  });
});

describe("an owner-approved script loop's grant, end to end (bug #113)", () => {
  const loopGrant = { loopId: 7, createdBy: "U0OWNER0001", targets: [{ channel: "C0TEAM00002" }] };
  const loopSetup = (active: (id: number) => boolean = () => true) => {
    const seen: Seen[] = [];
    const tickets = createSlackTickets(() => 0);
    const logs: string[] = [];
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return Response.json({ ok: true, channel: "C0TEAM00002", ts: "9.9" });
    }) as typeof fetch;
    const proxy = createSlackProxy({ tickets, botToken: BOT_TOKEN, fetchFn, loopActive: active, log: (l) => logs.push(l) });
    return { proxy, tickets, seen, logs };
  };
  const post = (channel: string, extra: Record<string, string> = {}) => ({ method: "chat.postMessage", params: { channel, text: "on call this week: <@U0USER0001>", ...extra } });

  test("a top-level post into the declared channel reaches Slack, logged as the loop's grant", async () => {
    const { proxy, tickets, seen, logs } = loopSetup();
    const ticket = tickets.issue({ loopGrant });
    const answer = await proxy.call({ ticket, ...post("C0TEAM00002") });
    expect(answer.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(new URLSearchParams(String(seen[0]!.init.body)).get("channel")).toBe("C0TEAM00002");
    expect(logs.join("\n")).toContain("loop #7's grant");
  });

  test("another channel, a thread, an update and a reaction are refused before Slack", async () => {
    const { proxy, tickets, seen } = loopSetup();
    const ticket = tickets.issue({ loopGrant });
    const refused = [
      post("C0OTHER0001"),
      post("C0TEAM00002", { thread_ts: "1.1" }),
      { method: "chat.update", params: { channel: "C0TEAM00002", ts: "9.9", text: "x" } },
      { method: "reactions.add", params: { channel: "C0TEAM00002", timestamp: "9.9", name: "eyes" } },
    ];
    for (const r of refused) {
      const answer = await proxy.call({ ticket, ...r });
      expect(answer.status).toBe(403);
    }
    expect(seen).toHaveLength(0);
  });

  test("a ticket without the grant stays read-only", async () => {
    const { proxy, tickets, seen } = loopSetup();
    const answer = await proxy.call({ ticket: tickets.issue({}), ...post("C0TEAM00002") });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body).error).toContain("read_only_ticket");
    expect(seen).toHaveLength(0);
  });

  test("a loop cancelled mid-run posts no more, and no loopActive dep means no loop grant", async () => {
    let active = true;
    const { proxy, tickets, seen } = loopSetup(() => active);
    const ticket = tickets.issue({ loopGrant });
    expect((await proxy.call({ ticket, ...post("C0TEAM00002") })).status).toBe(200);
    active = false;
    const answer = await proxy.call({ ticket, ...post("C0TEAM00002") });
    expect(answer.status).toBe(403);
    expect(JSON.parse(answer.body).error).toContain("no longer active");
    expect(seen).toHaveLength(1);

    const bare = setup();
    expect((await bare.proxy.call({ ticket: bare.tickets.issue({ loopGrant }), ...post("C0TEAM00002") })).status).toBe(403);
    expect(bare.seen).toHaveLength(0);
  });

  test("at most 20 posts a run (one ticket), and a new run starts over", async () => {
    const { proxy, tickets, seen } = loopSetup();
    const ticket = tickets.issue({ loopGrant });
    for (let i = 0; i < 20; i++) expect((await proxy.call({ ticket, ...post("C0TEAM00002") })).status).toBe(200);
    const over = await proxy.call({ ticket, ...post("C0TEAM00002") });
    expect(over.status).toBe(403);
    expect(JSON.parse(over.body).error).toContain("at most 20");
    expect(seen).toHaveLength(20);
    expect((await proxy.call({ ticket: tickets.issue({ loopGrant }), ...post("C0TEAM00002") })).status).toBe(200);
  });

  test("padding the ticket does not start a new count (review round 1)", async () => {
    const { proxy, tickets, seen } = loopSetup();
    const ticket = tickets.issue({ loopGrant });
    const statuses: number[] = [];
    for (let i = 0; i < 30; i++) statuses.push((await proxy.call({ ticket: `${" ".repeat(i)}${ticket}${i % 2 ? "\n" : ""}`, ...post("C0TEAM00002") })).status);
    expect(statuses.filter((x) => x === 200)).toHaveLength(20);
    expect(seen).toHaveLength(20);
  });

  test("@channel, @here and @everyone are refused in a loop's post", async () => {
    const { proxy, tickets, seen } = loopSetup();
    const ticket = tickets.issue({ loopGrant });
    for (const text of ["<!channel> on call", "<!here|here> hi", "<!everyone>"]) {
      expect((await proxy.call({ ticket, ...post("C0TEAM00002", { text }) })).status).toBe(403);
    }
    const blocks = JSON.stringify([{ type: "section", text: { type: "mrkdwn", text: "<!here> x" } }]);
    expect((await proxy.call({ ticket, ...post("C0TEAM00002", { blocks }) })).status).toBe(403);
    expect(seen).toHaveLength(0);
  });
});

describe("Slack proxy and the voice rules (STYLE_FIX_RULES)", () => {
  const styleFix = styleFixer({ rules: new Set(["capital", "dash", "arrow"]) });
  const RAW = "The end — now → next";
  const bodyOf = (s: Seen) => new URLSearchParams(String(s.init.body));

  test("a turn's own post and update are fixed, blocks are left as sent", async () => {
    const seen: Seen[] = [];
    const tickets = createSlackTickets(() => 0);
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return Response.json({ ok: true });
    }) as typeof fetch;
    const proxy = createSlackProxy({ tickets, botToken: BOT_TOKEN, fetchFn, styleFix, log: () => {} });
    const ticket = tickets.issue({ channel: "C0TEST00001", threadTs: "1.1" });
    const blocks = JSON.stringify([{ type: "section", text: { type: "mrkdwn", text: RAW } }]);
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0TEST00001", text: RAW, blocks } });
    await proxy.call({ ticket, method: "chat.update", params: { channel: "C0TEST00001", ts: "5.5", text: RAW } });
    expect(bodyOf(seen[0]!).get("text")).toBe("the end - now -> next");
    expect(bodyOf(seen[0]!).get("blocks")).toBe(blocks);
    expect(bodyOf(seen[1]!).get("text")).toBe("the end - now -> next");
  });

  test("no styleFix dep sends the text as written", async () => {
    const { proxy, tickets, seen } = setup();
    const ticket = tickets.issue({ channel: "C0TEST00001", threadTs: "1.1" });
    await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0TEST00001", text: RAW } });
    expect(bodyOf(seen[0]!).get("text")).toBe(RAW);
  });

  test("an approved extra post goes out exactly as approved", async () => {
    const seen: Seen[] = [];
    const tickets = createSlackTickets(() => 0);
    const extraGrants = createExtraWriteGrants(() => 0);
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return Response.json({ ok: true, ts: "9.9" });
    }) as typeof fetch;
    const proxy = createSlackProxy({ tickets, botToken: BOT_TOKEN, extraGrants, fetchFn, styleFix, log: () => {} });
    extraGrants.reserve("turn-1");
    extraGrants.grant("turn-1", { watchId: 7, target: { channel: "C0TEAM00002" }, text: RAW });
    const ticket = tickets.issue({ channel: "C0DEV00001", threadTs: "1.1", turn: "turn-1" });
    const answer = await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0TEAM00002", text: RAW } });
    expect(answer.status).toBe(200);
    expect(bodyOf(seen[0]!).get("text")).toBe(RAW);
  });

  test("a script loop's post goes out as the script wrote it", async () => {
    const seen: Seen[] = [];
    const tickets = createSlackTickets(() => 0);
    const fetchFn = (async (url: string | URL | Request, init?: RequestInit) => {
      seen.push({ url: String(url), init: init ?? {} });
      return Response.json({ ok: true, channel: "C0TEAM00002", ts: "9.9" });
    }) as typeof fetch;
    const proxy = createSlackProxy({ tickets, botToken: BOT_TOKEN, fetchFn, loopActive: () => true, styleFix, log: () => {} });
    const ticket = tickets.issue({ loopGrant: { loopId: 7, createdBy: "U0OWNER0001", targets: [{ channel: "C0TEAM00002" }] } });
    const answer = await proxy.call({ ticket, method: "chat.postMessage", params: { channel: "C0TEAM00002", text: RAW } });
    expect(answer.status).toBe(200);
    expect(bodyOf(seen[0]!).get("text")).toBe(RAW);
  });
});
