import { describe, expect, test } from "bun:test";
import { FORWARD_BODY_CAP, FORWARD_MARKER, FORWARD_MAX, FORWARD_READ_NOTE, hasForward, isForward, withForwards } from "../../src/domain/forwardedMessage.ts";

const alert = {
  is_share: true,
  author_name: "alerts-bot",
  channel_name: "ops-alerts",
  ts: "1700000000.000100",
  text: "CPU above 90% on host-1 for 10 minutes",
  fallback: "[1700000000] alerts-bot: CPU above 90%",
};

describe("withForwards", () => {
  test("a short line plus a forward carries the forward's author, channel, ts and body, then the read note", () => {
    const out = withForwards("check this", [alert]);
    expect(out.startsWith("check this\n\n")).toBe(true);
    expect(out).toContain(`${FORWARD_MARKER} from alerts-bot, in #ops-alerts, ts 1700000000.000100:`);
    expect(out).toContain("CPU above 90% on host-1 for 10 minutes");
    expect(out.endsWith(FORWARD_READ_NOTE)).toBe(true);
  });

  test("no attachments, an empty list or non-forward attachments leave the text unchanged", () => {
    expect(withForwards("hello")).toBe("hello");
    expect(withForwards("hello", [])).toBe("hello");
    expect(withForwards("hello", [{ text: "a link preview", fallback: "x" }])).toBe("hello");
  });

  test("a forward with no text falls back to its nested message blocks, then to its fallback", () => {
    const nested = { is_share: true, message_blocks: [{ message: { blocks: [{ elements: [{ elements: [{ text: "disk full on db-2" }] }] }] } }] };
    expect(withForwards("see", [nested])).toContain("disk full on db-2");
    expect(withForwards("see", [{ is_msg_unfurl: true, fallback: "only the fallback" }])).toContain("only the fallback");
  });

  test("an empty forward adds nothing", () => {
    expect(withForwards("see", [{ is_share: true }])).toBe("see");
  });

  test("a long forward is cut at the cap and says so", () => {
    const out = withForwards("check", [{ is_share: true, text: "x".repeat(FORWARD_BODY_CAP + 500) }]);
    expect(out).toContain("x".repeat(FORWARD_BODY_CAP));
    expect(out).not.toContain("x".repeat(FORWARD_BODY_CAP + 1));
    expect(out).toContain(`forward cut at ${FORWARD_BODY_CAP} characters`);
  });

  test("a message with only a forward (no typed text) has no leading blank lines, and the list is bounded", () => {
    expect(withForwards("", [alert]).startsWith(FORWARD_MARKER)).toBe(true);
    const many = Array.from({ length: FORWARD_MAX + 3 }, (_, i) => ({ is_share: true, text: `item-${i}` }));
    const out = withForwards("x", many);
    expect(out).toContain(`item-${FORWARD_MAX - 1}`);
    expect(out).not.toContain(`item-${FORWARD_MAX}`);
  });
});

describe("hasForward", () => {
  test("only a forward with words counts", () => {
    expect(hasForward([alert])).toBe(true);
    expect(hasForward([{ is_share: true }])).toBe(false);
    expect(hasForward([{ text: "plain" }])).toBe(false);
    expect(hasForward()).toBe(false);
  });
  test("the author falls back to the subname when the name is empty", () => {
    expect(withForwards("", [{ is_share: true, author_name: "", author_subname: "pat", text: "x" }])).toContain("from pat:");
  });
});

describe("malformed attachments", () => {
  test("null entries, wrong types and absurd nesting never throw and add nothing", () => {
    const bad = JSON.parse('[null, 5, "x", {"is_share": true, "text": 7, "author_name": {}, "message_blocks": [null, {"message": 3}]}]');
    expect(withForwards("hi", bad)).toBe("hi");
    expect(hasForward(bad)).toBe(false);
    expect(withForwards("hi", "not a list" as never)).toBe("hi");
    let deep: Record<string, unknown> = { text: "bottom" };
    for (let i = 0; i < 20000; i++) deep = { elements: [deep] };
    expect(() => withForwards("hi", [{ is_share: true, message_blocks: [{ message: { blocks: [deep] } }] }])).not.toThrow();
  });
  test("a good forward next to a bad entry is still read", () => {
    expect(withForwards("hi", [null as never, alert])).toContain("CPU above 90%");
  });
});

describe("isForward", () => {
  test("is_share and is_msg_unfurl count, a plain attachment does not", () => {
    expect(isForward({ is_share: true })).toBe(true);
    expect(isForward({ is_msg_unfurl: true })).toBe(true);
    expect(isForward({ text: "x" })).toBe(false);
  });
});
