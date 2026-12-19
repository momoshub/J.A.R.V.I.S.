import { describe, expect, test } from "bun:test";
import { applySelfPostCall, closingLogLine, closingReply, type SelfPost } from "../../src/domain/selfPost.ts";

const posted: SelfPost[] = [{ ts: "9.1" }];

const VI_REPLY =
  "Dạ stuck thật anh :man-bowing::skin-tone-2: Sub agent Fable cũ chết theo turn hôm đó. Em cập nhật hết trong message em đã post ở thread này rồi.";

describe("closingReply", () => {
  test("a turn that posted nothing sends its reply as it is", () => {
    expect(closingReply("The answer.", [])).toEqual({ kind: "send", text: "The answer." });
  });
  test("a turn with an own post drops the reply, whatever its length or wording", () => {
    expect(closingReply(VI_REPLY, posted)).toEqual({ kind: "drop" });
    expect(closingReply("Correction: staging is NOT green.", posted)).toEqual({ kind: "drop" });
    expect(closingReply("y".repeat(5000), posted)).toEqual({ kind: "drop" });
  });
  test("a short progress post is an own post like any other: the long reply is dropped", () => {
    expect(closingReply("x".repeat(1172), posted)).toEqual({ kind: "drop" });
    expect(closingReply("x".repeat(1172), [{ ts: "9.1" }, { ts: "9.2" }])).toEqual({ kind: "drop" });
  });
  test("the old marker has no meaning any more: it is plain text", () => {
    expect(closingReply("done\nKEEP_REPLY", posted)).toEqual({ kind: "drop" });
    expect(closingReply("done\nKEEP_REPLY", [])).toEqual({ kind: "send", text: "done\nKEEP_REPLY" });
  });
});

describe("closingLogLine", () => {
  test("a turn that was run again says so", () => {
    expect(closingLogLine({ outcome: "posted", channel: "C1", thread: "1.1", ticket: undefined, ownPosts: 0, replyLength: 5, retried: true })).toEndWith(" retried=1");
  });

  test("one line with outcome, channel, thread, a ticket prefix, own-post count and reply length", () => {
    const line = closingLogLine({ outcome: "dropped-own-post", channel: "C1", thread: "1.1", ticket: "abcdef0123456789secret", ownPosts: 2, replyLength: 258 });
    expect(line).toBe("closing reply outcome=dropped-own-post channel=C1 thread=1.1 ticket=abcdef01 own_posts=2 reply_length=258");
    expect(line).not.toContain("secret");
    expect(line).not.toContain("\n");
  });
  test("a missing thread or ticket is a dash", () => {
    expect(closingLogLine({ outcome: "posted", channel: "D1", thread: undefined, ticket: undefined, ownPosts: 0, replyLength: 0 })).toBe(
      "closing reply outcome=posted channel=D1 thread=- ticket=- own_posts=0 reply_length=0",
    );
  });
});

describe("applySelfPostCall", () => {
  const ok = (ts: string) => JSON.stringify({ ok: true, ts });
  const inThread = { channel: "C1", thread_ts: "1.1", text: "first answer" };

  test("a successful post into the turn's thread is recorded", () => {
    expect(applySelfPostCall([], { method: "chat.postMessage", params: inThread, answer: ok("5.5") }, "1.1")).toEqual([{ ts: "5.5" }]);
  });
  test("a failed post, a top-level post and a post into another thread are not", () => {
    const failed = JSON.stringify({ ok: false, error: "channel_not_found" });
    expect(applySelfPostCall([], { method: "chat.postMessage", params: inThread, answer: failed }, "1.1")).toEqual([]);
    expect(applySelfPostCall([], { method: "chat.postMessage", params: { channel: "C1", text: "x" }, answer: ok("5.5") }, "1.1")).toEqual([]);
    expect(applySelfPostCall([], { method: "chat.postMessage", params: { ...inThread, thread_ts: "2.2" }, answer: ok("5.5") }, "1.1")).toEqual([]);
    expect(applySelfPostCall([], { method: "chat.postMessage", params: inThread, answer: "<html>" }, "1.1")).toEqual([]);
  });
  test("a turn with no thread records nothing", () => {
    expect(applySelfPostCall([], { method: "chat.postMessage", params: inThread, answer: ok("5.5") }, undefined)).toEqual([]);
  });
  test("an update of a message the turn posted counts; any other ts does not", () => {
    const first = applySelfPostCall([], { method: "chat.postMessage", params: inThread, answer: ok("5.5") }, "1.1");
    const updated = applySelfPostCall(first, { method: "chat.update", params: { channel: "C1", ts: "5.5", text: "final" }, answer: ok("5.5") }, "1.1");
    expect(updated).toEqual([{ ts: "5.5" }]);
    expect(updated).not.toBe(first);
    expect(applySelfPostCall(updated, { method: "chat.update", params: { channel: "C1", ts: "7.7", text: "x" }, answer: ok("7.7") }, "1.1")).toBe(updated);
  });
});
