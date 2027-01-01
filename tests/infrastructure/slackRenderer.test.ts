import { describe, expect, test } from "bun:test";
import { runRender, type RenderClient } from "../../src/infrastructure/slack/renderer.ts";
import type { MessageBody, RenderAction, RenderBody } from "../../src/domain/replyRender.ts";

const slackError = (code: string) => new Error(`An API error occurred: ${code}`);

type Call = { op: "update" | "remove" | "post" | "foot"; ts?: string; body?: MessageBody };

/** A fake client: records calls; `fail` answers the error a call should throw, if any. */
const fake = (fail: (c: Call) => Error | undefined = () => undefined) => {
  const calls: Call[] = [];
  const run = async (c: Call) => {
    calls.push(c);
    const e = fail(c);
    if (e) throw e;
  };
  const client: RenderClient = {
    update: (ts, body) => run({ op: "update", ts, body }),
    remove: (ts) => run({ op: "remove", ts }),
    post: (body) => run({ op: "post", body }),
    footOwnPost: async (ts) => {
      calls.push({ op: "foot", ts });
    },
  };
  return { client, calls };
};

const body = (text: string): RenderBody => ({
  primary: { text, blocks: [{ type: "markdown", text }] },
  fallbacks: [{ text: `${text} as sections`, blocks: [{ type: "section", text: { type: "mrkdwn", text } }] }, { text: `${text} bare` }],
});

describe("runRender", () => {
  test("runs the actions in order and answers the outcome set last", async () => {
    const { client, calls } = fake();
    const actions: RenderAction[] = [
      { kind: "delete", ts: "1.3" },
      { kind: "outcome", outcome: "stream-rewritten" },
      { kind: "update", ts: "1.1", body: body("hi"), then: [{ kind: "delete", ts: "1.2" }], orElse: [{ kind: "outcome", outcome: "posted" }] },
    ];
    const outcome = await runRender(client, actions, () => {});
    expect(outcome).toBe("stream-rewritten");
    expect(calls.map((c) => `${c.op}:${c.ts ?? ""}`)).toEqual(["remove:1.3", "update:1.1", "remove:1.2"]);
  });

  test("an edit Slack refuses as blocks is retried with the fallbacks that still carry blocks, never bare text", async () => {
    const { client, calls } = fake((c) => (c.op === "update" && c.body?.blocks?.[0]?.type === "markdown" ? slackError("invalid_blocks") : undefined));
    const logs: string[] = [];
    await runRender(client, [{ kind: "update", ts: "1.1", body: body("hi") }], (m) => logs.push(m));
    expect(calls.map((c) => c.body?.text)).toEqual(["hi", "hi as sections"]);
    expect(logs.some((l) => l.includes("rewrite refused"))).toBe(true);
  });

  test("an edit of a message that is gone takes the orElse path, with no retry of the edit", async () => {
    const { client, calls } = fake((c) => (c.op === "update" ? slackError("message_not_found") : undefined));
    const logs: string[] = [];
    const outcome = await runRender(
      client,
      [
        { kind: "outcome", outcome: "stream-rewritten" },
        { kind: "update", ts: "1.1", body: body("hi"), then: [{ kind: "delete", ts: "1.2" }], orElse: [{ kind: "outcome", outcome: "posted" }, { kind: "post", body: body("hi") }] },
      ],
      (m) => logs.push(m),
    );
    expect(outcome).toBe("posted");
    expect(calls.map((c) => c.op)).toEqual(["update", "post"]);
    expect(logs).toEqual(["rewrite of 1.1 failed (gone): An API error occurred: message_not_found"]);
  });

  test("deleting a message that is already gone is not an error; any other delete failure is logged", async () => {
    const { client } = fake((c) => (c.ts === "1.1" ? slackError("message_not_found") : c.ts === "1.2" ? slackError("ratelimited") : undefined));
    const logs: string[] = [];
    await runRender(client, [{ kind: "delete", ts: "1.1" }, { kind: "delete", ts: "1.2" }], (m) => logs.push(m));
    expect(logs).toEqual(["delete of stream message failed: An API error occurred: ratelimited"]);
  });

  test("a post falls back through every body until one lands", async () => {
    const { client, calls } = fake((c) => (c.op === "post" && c.body?.blocks ? slackError("invalid_blocks") : undefined));
    await runRender(client, [{ kind: "post", body: body("hi") }], () => {});
    expect(calls.map((c) => c.body?.text)).toEqual(["hi", "hi as sections", "hi bare"]);
  });

  test("a post that fails every way is logged, and the rest of the plan still runs", async () => {
    const { client, calls } = fake((c) => (c.op === "post" ? slackError("channel_not_found") : undefined));
    const logs: string[] = [];
    await runRender(client, [{ kind: "post", body: body("hi") }, { kind: "delete", ts: "1.1" }], (m) => logs.push(m));
    expect(logs).toEqual(["reply post failed: An API error occurred: channel_not_found"]);
    expect(calls.at(-1)).toEqual({ op: "remove", ts: "1.1" });
  });

  test("the footer goes under the turn's own post", async () => {
    const { client, calls } = fake();
    await runRender(client, [{ kind: "footOwnPost", ts: "9.1" }], () => {});
    expect(calls).toEqual([{ op: "foot", ts: "9.1" }]);
  });

  test("no outcome action: undefined, so the caller keeps the plan's outcome", async () => {
    const { client } = fake();
    expect(await runRender(client, [{ kind: "post", body: body("hi") }], () => {})).toBeUndefined();
  });
});
