import { describe, expect, test } from "bun:test";
import {
  MAX_WRITE_TARGETS,
  missingPostTargetWarning,
  postsNamedIn,
  grantAllows,
  grantNote,
  isReviewPing,
  parseReviewPingChannels,
  reviewPingTargets,
  coveredBy,
  needsThreadLookup,
  normalizeTargets,
  parseTargets,
  serializeTargets,
  targetsNamedIn,
} from "../../src/domain/writeTargets.ts";

const THREAD = "https://team.slack.com/archives/C0TEAM00001/p1787122692303399";
const TS = "1787122692.303399";

describe("targetsNamedIn", () => {
  test("a message link names the thread it starts, a reply link its thread", () => {
    expect(targetsNamedIn(`post it in ${THREAD} when ready`)).toEqual([{ channel: "C0TEAM00001", threadTs: TS }]);
    const reply = `${THREAD}?thread_ts=1787000000.000100&cid=C0TEAM00001`;
    expect(targetsNamedIn(reply)).toEqual([{ channel: "C0TEAM00001", threadTs: "1787000000.000100" }]);
  });

  test("a Slack-wrapped link and an escaped ampersand still count", () => {
    expect(targetsNamedIn(`<${THREAD}|the thread>`)).toEqual([{ channel: "C0TEAM00001", threadTs: TS }]);
    expect(targetsNamedIn(`${THREAD}?thread_ts=1787000000.000100&amp;cid=C0TEAM00001`)).toEqual([{ channel: "C0TEAM00001", threadTs: "1787000000.000100" }]);
  });

  test("a channel mention and a bare id name the whole channel", () => {
    expect(targetsNamedIn("tell <#C0TEAM00002|eng> and also G0TEAM00009")).toEqual([{ channel: "C0TEAM00002" }, { channel: "G0TEAM00009" }]);
  });

  test("a thread link never widens into its channel, even though the channel id sits inside it", () => {
    expect(targetsNamedIn(`${THREAD} and ${THREAD}`)).toEqual([{ channel: "C0TEAM00001", threadTs: TS }]);
  });

  test("user ids, ordinary words and other urls name nothing", () => {
    expect(targetsNamedIn("ping <@U0USER00001> and U0USER00001, see https://example.com/C0TEAM00003/x and CHECKS and ABCDEFGHIJ")).toEqual([]);
  });

  test("a bare id needs a digit: capitalised words are not channels", () => {
    expect(targetsNamedIn("post it after the DEPLOYMENT and the CHANGELOG are in, for GITHUBPAGES")).toEqual([]);
    expect(targetsNamedIn("post it in C0TEAM00005")).toEqual([{ channel: "C0TEAM00005" }]);
  });

  test("a channel named as a whole absorbs a thread in it", () => {
    expect(targetsNamedIn(`${THREAD} <#C0TEAM00001|eng>`)).toEqual([{ channel: "C0TEAM00001" }]);
  });
});

describe("stored targets", () => {
  test("round trip, and nothing is the empty string", () => {
    const targets = [{ channel: "C0TEAM00001", threadTs: TS }, { channel: "C0TEAM00002" }];
    expect(parseTargets(serializeTargets(targets))).toEqual(targets);
    expect(serializeTargets([])).toBe("");
  });

  test("an old row, an empty value and junk all read as no targets, never throw", () => {
    for (const raw of [undefined, null, "", "  ", "not json", "{}", "[1,\"x\",null]"]) expect(parseTargets(raw)).toEqual([]);
  });

  test("a hand-edited entry naming a user id, a bad ts or no channel is dropped", () => {
    const raw = JSON.stringify([{ channel: "U0USER00001" }, { channel: "C0TEAM00001", threadTs: "tomorrow" }, { threadTs: TS }, { channel: "C0TEAM00002" }]);
    expect(parseTargets(raw)).toEqual([{ channel: "C0TEAM00002" }]);
  });

  test("never more than the cap", () => {
    const many = Array.from({ length: MAX_WRITE_TARGETS + 5 }, (_, i) => ({ channel: `C0TEAM${String(i).padStart(5, "0")}` }));
    expect(parseTargets(JSON.stringify(many))).toHaveLength(MAX_WRITE_TARGETS);
  });

  test("normalize drops duplicates", () => {
    expect(normalizeTargets([{ channel: "C0TEAM00001" }, { channel: "C0TEAM00001" }])).toEqual([{ channel: "C0TEAM00001" }]);
  });
});

describe("grantAllows", () => {
  const thread = [{ channel: "C0TEAM00001", threadTs: TS }];
  const wide = [{ channel: "C0TEAM00002" }];

  test("only the three grant methods", () => {
    for (const method of ["chat.postMessage", "reactions.add", "files.completeUploadExternal"]) {
      expect(grantAllows(wide, method, "C0TEAM00002", { thread_ts: "1.1", timestamp: "1.1" })).toBe(true);
    }
    for (const method of ["chat.update", "chat.delete", "conversations.join", "files.getUploadURLExternal", "users.setPresence"]) {
      expect(grantAllows(wide, method, "C0TEAM00002", {})).toBe(false);
    }
  });

  test("a channel nobody named is refused", () => {
    expect(grantAllows(wide, "chat.postMessage", "C0OTHER0001", {})).toBe(false);
    expect(grantAllows([], "chat.postMessage", "C0TEAM00002", {})).toBe(false);
  });

  test("a thread target holds the post and the upload to that thread", () => {
    expect(grantAllows(thread, "chat.postMessage", "C0TEAM00001", { thread_ts: TS })).toBe(true);
    expect(grantAllows(thread, "files.completeUploadExternal", "C0TEAM00001", { thread_ts: TS })).toBe(true);
    expect(grantAllows(thread, "chat.postMessage", "C0TEAM00001", {})).toBe(false);
    expect(grantAllows(thread, "chat.postMessage", "C0TEAM00001", { thread_ts: "none" })).toBe(false);
    expect(grantAllows(thread, "chat.postMessage", "C0TEAM00001", { thread_ts: "1700000000.000100" })).toBe(false);
    expect(grantAllows(thread, "chat.postMessage", "C0TEAM00001", { thread_ts: TS, reply_broadcast: "true" })).toBe(false);
  });

  test("a thread target lets a reaction land on the thread's root, or on a reply Slack showed to be in that thread", () => {
    expect(grantAllows(thread, "reactions.add", "C0TEAM00001", { timestamp: TS })).toBe(true);
    expect(grantAllows(thread, "reactions.add", "C0TEAM00001", { timestamp: "1700000000.000100" })).toBe(false);
    expect(grantAllows(thread, "reactions.add", "C0TEAM00001", { timestamp: "1700000000.000100" }, TS)).toBe(true);
    expect(grantAllows(thread, "reactions.add", "C0TEAM00001", { timestamp: "1700000000.000100" }, "1700000000.000200")).toBe(false);
  });

  test("a reply's thread only widens a reaction, never a post", () => {
    expect(grantAllows(thread, "chat.postMessage", "C0TEAM00001", {}, TS)).toBe(false);
  });

  test("only a reaction on a message that is not a granted thread's root needs a lookup", () => {
    expect(needsThreadLookup(thread, "reactions.add", "C0TEAM00001", { timestamp: "1700000000.000100" })).toBe(true);
    expect(needsThreadLookup(thread, "reactions.add", "C0TEAM00001", { timestamp: TS })).toBe(false);
    expect(needsThreadLookup(thread, "reactions.add", "C0TEAM00001", {})).toBe(false);
    expect(needsThreadLookup(thread, "chat.postMessage", "C0TEAM00001", { timestamp: "1.1" })).toBe(false);
    expect(needsThreadLookup(thread, "reactions.add", "C0OTHER0001", { timestamp: "1.1" })).toBe(false);
    expect(needsThreadLookup(wide, "reactions.add", "C0TEAM00002", { timestamp: "9.9" })).toBe(false);
  });

  test("a channel target takes a top-level post and any thread in it", () => {
    expect(grantAllows(wide, "chat.postMessage", "C0TEAM00002", {})).toBe(true);
    expect(grantAllows(wide, "chat.postMessage", "C0TEAM00002", { thread_ts: "none" })).toBe(true);
    expect(grantAllows(wide, "reactions.add", "C0TEAM00002", { timestamp: "9.9" })).toBe(true);
  });
});

test("the note a fired turn is handed names every target and the limits", () => {
  const note = grantNote(12, [{ channel: "C0TEAM00001", threadTs: TS }, { channel: "C0TEAM00002" }]);
  expect(note).toContain("Watch #12");
  expect(note).toContain(TS);
  expect(note).toContain("<#C0TEAM00002>");
  expect(note).toContain("no edits");
  expect(note).toContain("reply in that thread");
});

describe("review-ping default targets", () => {
  const ping = [{ channel: "C0TEST00001", ping: true as const }];
  const line = "<@U0OWNER0001> review https://github.com/acme/app/pull/12";

  test("the setting is read as channel ids only, deduplicated", () => {
    expect(parseReviewPingChannels("C0TEST00001, C0TEST00001 U0OWNER0001 nope")).toEqual(["C0TEST00001"]);
    expect(parseReviewPingChannels(undefined)).toEqual([]);
    expect(reviewPingTargets("C0TEST00001")).toEqual(ping);
  });

  test("the text must be exactly one review line", () => {
    expect(isReviewPing(line)).toBe(true);
    expect(isReviewPing("<@U0OWNER0001> review <https://github.com/acme/app/pull/12|acme/app#12>")).toBe(true);
    expect(isReviewPing("<@U0OWNER0001> review <https://github.com/acme/app/pull/12>")).toBe(true);
    for (const bad of [
      `${line}\nand more`,
      `hi ${line}`,
      `${line} please`,
      "<@U0OWNER0001> review https://evil.example/acme/app/pull/12",
      "<@U0OWNER0001> review https://github.com/acme/app/issues/12",
      "<!channel> review https://github.com/acme/app/pull/12",
      "<@U0OWNER0001> review <https://github.com/acme/app/pull/12|a>b>",
      "<@U0OWNER0001> review <https://github.com/acme/app/pull/12|a\rb>",
      "<@U0OWNER0001> review <https://github.com/acme/app/pull/12|a\u2028b>",
      "",
    ]) {
      expect(isReviewPing(bad)).toBe(false);
    }
  });

  test("it opens one post and nothing else", () => {
    expect(grantAllows(ping, "chat.postMessage", "C0TEST00001", { channel: "C0TEST00001", text: line })).toBe(true);
    expect(grantAllows(ping, "chat.postMessage", "C0TEST00001", { channel: "C0TEST00001", text: line, thread_ts: TS })).toBe(true);
    expect(grantAllows(ping, "chat.postMessage", "C0TEST00001", { channel: "C0TEST00001", text: "please review" })).toBe(false);
    expect(grantAllows(ping, "chat.postMessage", "C0TEST00001", { channel: "C0TEST00001", text: line, blocks: "[]" })).toBe(false);
    expect(grantAllows(ping, "chat.postMessage", "C0TEST00001", { channel: "C0TEST00001", text: line, reply_broadcast: "true" })).toBe(false);
    expect(grantAllows(ping, "reactions.add", "C0TEST00001", { timestamp: TS })).toBe(false);
    expect(grantAllows(ping, "files.completeUploadExternal", "C0TEST00001", { thread_ts: TS })).toBe(false);
    expect(grantAllows(ping, "chat.postMessage", "C0OTHER0001", { channel: "C0OTHER0001", text: line })).toBe(false);
    expect(needsThreadLookup(ping, "reactions.add", "C0TEST00001", { timestamp: TS })).toBe(false);
  });

  test("an explicit target for the same channel keeps today's behaviour, and the default never widens a --to", () => {
    const both = normalizeTargets([...ping, { channel: "C0TEST00001" }]);
    expect(both).toEqual([{ channel: "C0TEST00001" }]);
    expect(grantAllows(both, "chat.postMessage", "C0TEST00001", { text: "anything" })).toBe(true);
    expect(coveredBy(ping, { channel: "C0TEST00001" })).toBe(false);
  });

  test("it survives the stored form", () => {
    expect(parseTargets(serializeTargets([{ channel: "C0TEAM00002" }, ...ping]))).toEqual([{ channel: "C0TEAM00002" }, ...ping]);
    expect(parseTargets('[{"channel":"C0TEST00001","ping":true,"threadTs":"1700000000.000100"}]')).toEqual([]);
  });

  test("the note tells the turn what is open and not to ask the owner", () => {
    const note = grantNote(7, ping);
    expect(note).toContain("<#C0TEST00001>");
    expect(note).toContain("never ask the owner to post it");
    expect(grantNote(7, [{ channel: "C0TEAM00002" }])).not.toContain("Review pings");
  });
});

describe("postsNamedIn / missingPostTargetWarning: a job that posts somewhere the watch cannot reach (bug #103)", () => {
  test("a #name beside a posting verb is read, a PR number and a url anchor are not", () => {
    expect(postsNamedIn("CI result. if green: post one line 'review <pr>' in #Reviews (also #4158), mute it")).toEqual({ names: ["reviews"], channelWord: false });
    expect(postsNamedIn("tell the owner the result, see https://example.com/doc#section and #4159").names).toEqual([]);
    expect(postsNamedIn("read #reviews and summarise").names).toEqual([]);
    expect(postsNamedIn("ping the reviewer in the review channel").channelWord).toBe(true);
  });

  test("a name the targets cover, or the watch's own channel, is fine; one they do not (or that cannot be looked up) is named", () => {
    const posts = postsNamedIn("post the result in #reviews and #ops");
    const resolved = new Map([["reviews", "C0TEAM00001"], ["ops", "C0TEAM00002"]]);
    expect(missingPostTargetWarning(posts, [{ channel: "C0TEAM00001" }, { channel: "C0TEAM00002", threadTs: "1.2" }], resolved, 9, "C1")).toBe("");
    expect(missingPostTargetWarning(posts, [{ channel: "C0TEAM00001" }], new Map([["reviews", "C0TEAM00001"], ["ops", "C1"]]), 9, "C1")).toBe("");
    const warn = missingPostTargetWarning(posts, [{ channel: "C0TEAM00001" }], new Map([["reviews", "C0TEAM00001"]]), 9, "C1");
    expect(warn).toContain("#ops");
    expect(warn).not.toContain("#reviews");
    expect(warn).toContain("watch cancel 9");
  });

  test("a review-ping default covers its channel: the one-line review ping is what that grant is for", () => {
    const posts = postsNamedIn("if green: post one line 'review <pr>' in #reviews");
    expect(missingPostTargetWarning(posts, [{ channel: "C0TEAM00001", ping: true }], new Map([["reviews", "C0TEAM00001"]]), 3, "C1")).toBe("");
  });

  test("'a channel' with no name warns only when the watch names no place at all", () => {
    const posts = postsNamedIn("ping the reviewer in the review channel");
    expect(missingPostTargetWarning(posts, [], new Map(), 4, "C1")).toContain("another channel");
    expect(missingPostTargetWarning(posts, [{ channel: "C0TEAM00001" }], new Map(), 4, "C1")).toBe("");
    expect(missingPostTargetWarning(postsNamedIn("tell the owner in this thread"), [], new Map(), 4, "C1")).toBe("");
  });
});
