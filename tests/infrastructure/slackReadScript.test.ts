import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { footerBlock } from "../../src/domain/messageFooter.ts";

// every Slack call is its own helper process (bash, python, curl), and the box is shared
setDefaultTimeout(30_000);

const SCRIPT = join(import.meta.dir, "..", "..", "bin", "slack-read.sh");

const THREAD = {
  ok: true,
  messages: [
    { user: "U0ALEX00001", ts: "1.1", text: "why does the 2-year range OOM?" },
    { user: "U0BOT000001", ts: "1.2", text: "looking, <@U0ALEX00001> - cc <@U0OWNER0001|kai>" },
    { user: "U0GONE00000", ts: "1.3", text: "ping <@U0GONE00000>" },
  ],
};

const USERS: Record<string, unknown> = {
  U0ALEX00001: { ok: true, user: { real_name: "Alex Example", profile: { display_name: "", real_name: "Alex Example" } } },
  U0BOT000001: { ok: true, user: { profile: { display_name: "Jarvis" } } },
  U0OWNER0001: { ok: true, user: { profile: { display_name: "Kai" } } },
  U0GONE00000: { ok: false, error: "user_not_found" },
};

const TICKET = "jvsl_test-ticket";

/**
 * A stand-in for the bot's Slack proxy: a local server answering conversations.history, conversations.replies and
 * users.info from fixtures, and logging every users.info call so the one-lookup-per-id cache can be asserted. The helper holds
 * a ticket, never a token, so this is the only thing it can talk to.
 */
const fakeProxy = (thread: unknown = THREAD, groups: unknown = { ok: false, error: "missing_scope" }) => {
  const lookups: string[] = [];
  const groupCalls: string[] = [];
  const tickets: unknown[] = [];
  const reads: { method: string; params: Record<string, string> }[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { ticket, method, params } = (await req.json()) as { ticket: unknown; method: string; params: Record<string, string> };
      tickets.push(ticket);
      if (method === "conversations.replies" || method === "conversations.history") {
        reads.push({ method, params });
        return typeof thread === "string" ? new Response(thread) : Response.json(thread);
      }
      if (method === "users.info") {
        lookups.push(params.user ?? "");
        return Response.json(USERS[params.user ?? ""] ?? { ok: false, error: "user_not_found" });
      }
      if (method === "usergroups.list") {
        groupCalls.push(method);
        return Response.json(groups);
      }
      return Response.json({ ok: false, error: "unexpected" });
    },
  });
  return { server, lookups, groupCalls, tickets, reads, url: `http://127.0.0.1:${server.port}/api/slack` };
};

const run = async (proxy: ReturnType<typeof fakeProxy>, args: readonly string[]) => {
  const proc = Bun.spawn({
    cmd: ["bash", SCRIPT, ...args],
    stdout: "pipe",
    stderr: "pipe",
    // no bot token in this environment: the only thing the helper has is the ticket
    env: { ...process.env, SLACK_BOT_TOKEN: undefined, JARVIS_SLACK_TICKET: TICKET, JARVIS_SLACK_API_URL: proxy.url },
  });
  const [stdout, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { stdout, err, code };
};

const replies = async (proxy: ReturnType<typeof fakeProxy>, stderr?: { text: string }) => {
  const { stdout, err, code } = await run(proxy, ["replies", "C1", "1.1"]);
  if (stderr) stderr.text = err;
  expect(code).toBe(0);
  return JSON.parse(stdout) as { messages: { user: string; user_name?: string; text: string }[] };
};

let current: ReturnType<typeof fakeProxy> | undefined;
const proxyFor = (thread?: unknown, groups?: unknown) => (current = fakeProxy(thread, groups));
afterEach(() => current?.server.stop(true));

describe("slack-read.sh names every user id", () => {
  test("each message carries the author's name, not just the id", async () => {
    // the failure this exists for: the thread showed only U0ALEX00001 and the
    // bot guessed a name from memory for U0ALEX00001
    const { messages } = await replies(proxyFor());
    expect(messages[0]!.user_name).toBe("Alex Example");
    expect(messages[1]!.user_name).toBe("Jarvis");
  });

  test("mentions in the text read <@U…:name>, labelled ones included", async () => {
    const { messages } = await replies(proxyFor());
    expect(messages[1]!.text).toBe("looking, <@U0ALEX00001:Alex Example> - cc <@U0OWNER0001:Kai>");
  });

  test("an id users.info will not answer for stays as it is, never guessed", async () => {
    const { messages } = await replies(proxyFor());
    expect(messages[2]!.user_name).toBeUndefined();
    expect(messages[2]!.text).toBe("ping <@U0GONE00000>");
  });

  test("each id is looked up once however often it appears", async () => {
    const proxy = proxyFor();
    await replies(proxy);
    expect([...proxy.lookups].sort()).toEqual(["U0ALEX00001", "U0BOT000001", "U0GONE00000", "U0OWNER0001"]);
    // every call, the reads and the lookups, presented this turn's ticket and nothing else
    expect(new Set(proxy.tickets)).toEqual(new Set([TICKET]));
  });

  test("a read past ARG_MAX still comes back whole and named", async () => {
    // round-1 review: with the payload in the env, a ~1.2MB read failed at exec
    // with "Argument list too long" and printed nothing
    const big = {
      ok: true,
      messages: Array.from({ length: 400 }, (_, i) => ({ user: "U0ALEX00001", ts: `1.${i}`, text: "x".repeat(3000) })),
    };
    const { messages } = await replies(proxyFor(big));
    expect(messages).toHaveLength(400);
    expect(messages[399]!.user_name).toBe("Alex Example");
  });
});

describe("slack-read.sh names every user group", () => {
  const GROUP_THREAD = {
    ok: true,
    messages: [
      { user: "U0ALEX00001", ts: "1.1", text: "cc <!subteam^S0FAKE1234> and <!subteam^S0FAKE5678|@oncall> and <!subteam^S0FAKE1234>" },
      { user: "U0ALEX00001", ts: "1.2", text: "and <!subteam^S0FAKE9999>" },
    ],
  };
  const GROUPS = {
    ok: true,
    usergroups: [
      { id: "S0FAKE1234", handle: "fake-team" },
      { id: "S0FAKE5678", handle: "fake-oncall" },
    ],
  };

  test("<!subteam^S…> reads <!subteam^S…:handle>, with ONE usergroups.list for the whole read", async () => {
    const proxy = proxyFor(GROUP_THREAD, GROUPS);
    const { messages } = await replies(proxy);
    expect(messages[0]!.text).toBe("cc <!subteam^S0FAKE1234:fake-team> and <!subteam^S0FAKE5678:fake-oncall> and <!subteam^S0FAKE1234:fake-team>");
    // a group the list does not know stays as it is, never guessed
    expect(messages[1]!.text).toBe("and <!subteam^S0FAKE9999>");
    expect(proxy.groupCalls).toHaveLength(1);
  });

  test("a read with no group tag never calls usergroups.list", async () => {
    const proxy = proxyFor();
    await replies(proxy);
    expect(proxy.groupCalls).toHaveLength(0);
  });

  test("without the usergroups:read scope the tags stay as they are and stderr says why", async () => {
    const err = { text: "" };
    const { messages } = await replies(proxyFor(GROUP_THREAD), err);
    expect(messages[0]!.text).toBe("cc <!subteam^S0FAKE1234> and <!subteam^S0FAKE5678:oncall> and <!subteam^S0FAKE1234>");
    expect(err.text).toContain("usergroups.list failed (missing_scope)");
    expect(err.text).toContain("usergroups:read");
  });
});

describe("slack-read.sh never hides a footer in silence (issue #294)", () => {
  const FOOTER = "Jarvis · some-model · in 95.9k · out 1.2k · $0.42";
  const BODY = { type: "markdown", text: "done" };
  const PLAIN = { user: "U0ALEX00001", ts: "1.1", text: "how much did that cost?" };
  // the blocks come from the real builder, so a renamed block id fails here and not in a reader's conclusion
  const signed = (ts: string) => ({ user: "U0BOT000001", ts, text: "done", blocks: [BODY, footerBlock(FOOTER)] });
  const page = (...messages: unknown[]) => ({ ok: true, messages, has_more: false });
  const note = (count: string) => `${count} a hidden footer (model, tokens, cost): run again with --footer to see it`;
  const NAMED_PLAIN = { ...PLAIN, user_name: "Alex Example" };
  const namedBot = (ts: string) => ({ user: "U0BOT000001", ts, text: "done", user_name: "Jarvis" });

  const json = async (proxy: ReturnType<typeof fakeProxy>, args: readonly string[]) => {
    const { stdout, code } = await run(proxy, args);
    expect(code).toBe(0);
    return JSON.parse(stdout) as Record<string, unknown>;
  };

  for (const args of [["history", "C1"], ["replies", "C1", "1.1"]]) {
    const cmd = args[0]!;

    test(`${cmd}: hidden footers give ONE note with their count, and nothing else changes`, async () => {
      const out = await json(proxyFor(page(PLAIN, signed("1.2"), signed("1.3"))), args);
      expect(out).toEqual({ ...page(NAMED_PLAIN, namedBot("1.2"), namedBot("1.3")), note: note("2 messages have") });
      // first, so output cut short by the reader still carries it
      expect(Object.keys(out)[0]).toBe("note");
    });

    test(`${cmd}: one hidden footer reads as one`, async () => {
      expect((await json(proxyFor(page(PLAIN, signed("1.2"))), args)).note).toBe(note("1 message has"));
    });

    test(`${cmd}: no footer, no note, other dropped blocks included`, async () => {
      const unsigned = { ...signed("1.2"), blocks: [BODY, { type: "context", elements: [{ type: "mrkdwn", text: "3 steps" }] }] };
      expect(await json(proxyFor(page(PLAIN, unsigned)), args)).toEqual(page(NAMED_PLAIN, namedBot("1.2")));
    });

    test(`${cmd} --footer: the footer is a field on the messages that have one, and there is no note`, async () => {
      const out = await json(proxyFor(page(PLAIN, signed("1.2"))), [...args, "--footer"]);
      expect(out).toEqual(page(NAMED_PLAIN, { ...namedBot("1.2"), footer: FOOTER }));
    });

    test(`${cmd}: input that cannot be parsed passes through untouched, flag or not`, async () => {
      for (const flag of [[], ["--footer"]]) {
        const proxy = proxyFor("not json");
        expect((await run(proxy, [...args, ...flag])).stdout).toBe("not json");
        proxy.server.stop(true);
      }
    });
  }

  test("the positional arguments keep their places wherever the flag sits", async () => {
    const proxy = proxyFor(page(signed("1.2")));
    for (const args of [
      ["--footer", "history", "C1", "7", "1.5"],
      ["history", "--footer", "C1", "7", "1.5"],
      ["history", "C1", "7", "--footer", "1.5"],
    ])
      expect((await json(proxy, args)).messages).toEqual([{ ...namedBot("1.2"), footer: FOOTER }]);
    await json(proxy, ["replies", "C1", "--footer", "1.1", "9"]);
    expect(proxy.reads.slice(0, 3).map((r) => r.params)).toEqual(Array(3).fill({ channel: "C1", limit: "7", latest: "1.5", inclusive: "true" }));
    expect(proxy.reads[3]).toEqual({ method: "conversations.replies", params: { channel: "C1", ts: "1.1", limit: "9" } });
  });

  test("a broadcast reply's copy of its root: same rule, and a root also listed counts once", async () => {
    const thread = page(signed("1.1"), { ...PLAIN, ts: "1.4", root: signed("1.1") });
    expect((await json(proxyFor(thread), ["history", "C1"])).note).toBe(note("1 message has"));
    current!.server.stop(true);
    const { messages } = (await json(proxyFor(thread), ["history", "C1", "--footer"])) as { messages: { root?: { footer?: string } }[] };
    expect(messages[1]!.root!.footer).toBe(FOOTER);
  });

  test("replies-since and root stay raw, and refuse the flag rather than ignore it", async () => {
    const raw = page(signed("1.2"));
    const proxy = proxyFor(raw);
    for (const args of [["replies-since", "C1", "1.1", "1.1"], ["root", "C1", "1.2"]]) {
      expect(await json(proxy, args)).toEqual(raw);
      const refused = await run(proxy, [...args, "--footer"]);
      expect(refused.code).toBe(2);
      expect(refused.err).toContain("--footer only works with history and replies");
    }
  });
});
