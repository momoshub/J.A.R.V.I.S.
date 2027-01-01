import { describe, expect, test } from "bun:test";
import {
  classifySlackError,
  planClosing,
  replyMessages,
  STREAM_CHAR_BUDGET,
  type ClosingInput,
  type RenderAction,
  type RenderBody,
} from "../../src/domain/replyRender.ts";
import { MARKDOWN_LIMIT } from "../../src/domain/messageFooter.ts";
import type { Block } from "../../src/domain/blockKit.ts";

const FOOTER = "FOOTER-LINE-X";
const ALERT = JSON.stringify([{ type: "section", text: { type: "mrkdwn", text: "Deploy is green" } }]);

const input = (over: Partial<ClosingInput> = {}): ClosingInput => ({
  kind: "reply",
  text: "The answer.",
  ownPosts: [],
  streamed: false,
  parts: [],
  orphans: [],
  footer: FOOTER,
  ...over,
});

/** Every action of a plan, nested branches included, in order. */
const flat = (actions: readonly RenderAction[], branch: "then" | "orElse" = "then"): RenderAction[] =>
  actions.flatMap((a) => (a.kind === "update" ? [a, ...flat(a[branch] ?? [], branch)] : [a]));

const markdownChars = (blocks: readonly Block[] = []): number =>
  blocks.reduce((n, b) => n + (b.type === "markdown" && typeof b.text === "string" ? b.text.length : 0), 0);

const footers = (bodies: readonly RenderBody[]): number => bodies.filter((b) => JSON.stringify(b.primary).includes(FOOTER)).length;

/** A long reply in paragraphs, as a model writes one. */
const long = (chars: number): string => {
  const para = `${"word ".repeat(39)}end.\n\n`;
  return para.repeat(Math.ceil(chars / para.length)).slice(0, chars);
};

describe("classifySlackError", () => {
  test("names each error the log shows", () => {
    expect(classifySlackError(new Error("An API error occurred: message_not_in_streaming_state"))).toBe("closed");
    expect(classifySlackError(new Error("An API error occurred: message_not_found"))).toBe("gone");
    expect(classifySlackError(new Error("An API error occurred: channel_not_found"))).toBe("gone");
    expect(classifySlackError(new Error("An API error occurred: msg_too_long"))).toBe("too_long");
    expect(classifySlackError(new Error("An API error occurred: invalid_blocks"))).toBe("refused");
    expect(classifySlackError(new Error("An API error occurred: invalid_arguments"))).toBe("refused");
    expect(classifySlackError("ratelimited")).toBe("other");
  });
});

describe("replyMessages", () => {
  test("nothing to say is no message", () => {
    expect(replyMessages("  \n")).toEqual([]);
  });

  test("a short reply is one message with the footer", () => {
    const bodies = replyMessages("Hello there.", FOOTER);
    expect(bodies).toHaveLength(1);
    expect(footers(bodies)).toBe(1);
  });

  test("a reply past Slack's limit splits, every message under the cap, the footer once on the last", () => {
    const bodies = replyMessages(long(25_000), FOOTER);
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const b of bodies) {
      expect(markdownChars(b.primary.blocks)).toBeLessThanOrEqual(MARKDOWN_LIMIT);
      expect(b.primary.text.length).toBeLessThanOrEqual(STREAM_CHAR_BUDGET);
    }
    expect(footers(bodies)).toBe(1);
    expect(JSON.stringify(bodies.at(-1)?.primary)).toContain(FOOTER);
  });

  test("a Block Kit fence that parses posts as its blocks, words as the fallback", () => {
    const [body, ...more] = replyMessages(`Status:\n\`\`\`blockkit\n${ALERT}\n\`\`\`\nDone.`, FOOTER);
    expect(more).toEqual([]);
    expect(body?.primary.blocks?.some((b) => b.type === "section")).toBe(true);
    expect(JSON.stringify(body?.primary)).not.toContain("```blockkit");
    expect(body?.fallbacks.length).toBe(3);
    expect(footers(body ? [body] : [])).toBe(1);
  });

  test("a Block Kit fence that does not parse is shown as code, never as a raw blockkit fence", () => {
    const bodies = replyMessages("Look:\n```blockkit\n{oops\n```\n", FOOTER);
    expect(bodies).toHaveLength(1);
    const shown = JSON.stringify(bodies[0]?.primary);
    expect(shown).toContain("oops");
    expect(shown).not.toContain("```blockkit");
  });
});

describe("planClosing", () => {
  test("nothing streamed: the reply is posted", () => {
    const plan = planClosing(input());
    expect(plan.outcome).toBe("posted");
    expect(plan.actions.map((a) => a.kind)).toEqual(["post"]);
  });

  test("one streamed message: edited in place (post vs edit), the footer added", () => {
    const plan = planClosing(input({ streamed: true, parts: [{ ts: "1.1", text: "The answer." }] }));
    expect(plan.outcome).toBe("posted");
    expect(plan.actions).toHaveLength(1);
    const [a] = plan.actions;
    expect(a?.kind).toBe("update");
    if (a?.kind === "update") {
      expect(a.ts).toBe("1.1");
      expect(JSON.stringify(a.body.primary)).toContain(FOOTER);
    }
  });

  test("a long reply that streamed into one message is not rewritten past the cap: the rest follows as posts", () => {
    const text = long(20_000);
    const plan = planClosing(input({ text, streamed: true, parts: [{ ts: "1.1", text: text.slice(0, 10_000) }] }));
    const all = flat(plan.actions);
    expect(all[0]?.kind).toBe("update");
    expect(all.slice(1).every((a) => a.kind === "post")).toBe(true);
    const bodies = all.flatMap((a) => (a.kind === "update" || a.kind === "post" ? [a.body] : []));
    for (const b of bodies) expect(markdownChars(b.primary.blocks)).toBeLessThanOrEqual(MARKDOWN_LIMIT);
    expect(footers(bodies)).toBe(1);
  });

  test("a rolled-over reply that fits one message again is merged onto the first and the rest deleted", () => {
    const plan = planClosing(input({ streamed: true, parts: [{ ts: "1.1", text: "part one " }, { ts: "1.2", text: "part two" }] }));
    const [a] = plan.actions;
    expect(a?.kind).toBe("update");
    if (a?.kind !== "update") return;
    expect(a.ts).toBe("1.1");
    expect(a.then).toEqual([{ kind: "delete", ts: "1.2" }]);
    // a merge Slack refuses falls back to rebuilding each part, the footer on the last
    const orElse = (a.orElse ?? []).flatMap((x) => (x.kind === "update" ? [x] : []));
    expect(orElse.map((x) => x.ts)).toEqual(["1.1", "1.2"]);
    expect(footers(orElse.map((x) => x.body))).toBe(1);
  });

  test("several full streamed parts are each rebuilt from what they showed, empty ones deleted, footer once", () => {
    const big = long(10_500);
    const plan = planClosing(input({ streamed: true, parts: [{ ts: "1.1", text: big }, { ts: "1.2", text: big }, { ts: "1.3", text: " " }] }));
    const updates = plan.actions.flatMap((a) => (a.kind === "update" ? [a] : []));
    expect(updates.map((u) => u.ts)).toEqual(["1.1", "1.2"]);
    expect(plan.actions).toContainEqual({ kind: "delete", ts: "1.3" });
    expect(footers(updates.map((u) => u.body))).toBe(1);
  });

  test("the stream died part way: its message is rewritten, and if that fails the parts go and the reply is posted", () => {
    const plan = planClosing(input({ streamed: false, parts: [{ ts: "1.1", text: "The ans" }, { ts: "1.2", text: "wer" }], orphans: ["1.3"] }));
    expect(plan.actions[0]).toEqual({ kind: "delete", ts: "1.3" });
    expect(plan.actions[1]).toEqual({ kind: "outcome", outcome: "stream-rewritten" });
    const update = plan.actions[2];
    expect(update?.kind).toBe("update");
    if (update?.kind !== "update") return;
    expect(update.then).toEqual([{ kind: "delete", ts: "1.2" }]);
    expect(update.orElse?.map((a) => a.kind)).toEqual(["outcome", "delete", "delete", "post"]);
  });

  test("the edited message was deleted (stream lists no parts): the reply is simply posted", () => {
    const plan = planClosing(input({ streamed: false, parts: [] }));
    expect(plan.actions.map((a) => a.kind)).toEqual(["post"]);
  });

  test("NO_REPLY posts nothing and takes the stream back", () => {
    const plan = planClosing(input({ text: "NO_REPLY", streamed: true, parts: [{ ts: "1.1", text: "NO_REPLY" }] }));
    expect(plan.outcome).toBe("dropped-silence-note");
    expect(plan.discardStatus).toBe(true);
    expect(plan.actions).toEqual([{ kind: "delete", ts: "1.1" }]);
  });

  test("NO_REPLY with nothing streamed makes no call at all", () => {
    expect(planClosing(input({ text: "NO_REPLY" })).actions).toEqual([]);
  });

  test("a turn that posted itself drops the reply and foots its last own post", () => {
    const plan = planClosing(input({ ownPosts: [{ ts: "9.1" }, { ts: "9.2" }], parts: [{ ts: "1.1", text: "narration" }] }));
    expect(plan.outcome).toBe("dropped-own-post");
    expect(plan.actions).toEqual([{ kind: "footOwnPost", ts: "9.2" }, { kind: "delete", ts: "1.1" }]);
  });

  test("a quiet stream and a quiet reply: dropped, nothing posted", () => {
    const plan = planClosing(input({ text: "", streamed: true, parts: [{ ts: "1.1", text: " " }] }));
    expect(plan.outcome).toBe("dropped-no-reply");
    expect(plan.actions).toEqual([{ kind: "delete", ts: "1.1" }]);
  });

  test("a denied turn is never counted as posted, and own posts do not apply to it", () => {
    const plan = planClosing(input({ kind: "denied", text: "Not for you.", ownPosts: [{ ts: "9.1" }] }));
    expect(plan.outcome).toBe("dropped-no-reply");
    expect(plan.actions.map((a) => a.kind)).toEqual(["post"]);
  });

  test("the voice fix runs on what is put up", () => {
    const plan = planClosing(input({ text: "hello", styled: (t) => t.toUpperCase() }));
    const [a] = plan.actions;
    expect(a?.kind === "post" && a.body.primary.text).toBe("HELLO");
  });
});
