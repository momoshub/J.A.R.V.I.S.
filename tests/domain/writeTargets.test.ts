import { describe, expect, test } from "bun:test";
import {
  MAX_WRITE_TARGETS,
  missingPostTargetWarning,
  postsNamedIn,
  grantAllows,
  grantNote,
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

describe("no default ping channel (bug #119): a watch writes only where it was named", () => {
  const line = "<@U0OWNER0001> review https://github.com/acme/app/pull/12";

  test("an old stored review-ping entry is dropped, never read as a channel grant", () => {
    const old = '[{"channel":"C0TEAM00002"},{"channel":"C0TEST00001","ping":true}]';
    expect(parseTargets(old)).toEqual([{ channel: "C0TEAM00002" }]);
    expect(parseTargets('[{"channel":"C0TEST00001","ping":true}]')).toEqual([]);
    expect(parseTargets('[{"channel":"C0TEST00001","ping":false}]')).toEqual([]);
    const grant = parseTargets(old);
    expect(grantAllows(grant, "chat.postMessage", "C0TEST00001", { channel: "C0TEST00001", text: line })).toBe(false);
    expect(grantAllows(grant, "chat.postMessage", "C0TEST00001", { channel: "C0TEST00001", text: line, thread_ts: TS })).toBe(false);
  });

  test("a plain channel target lets the same line through, top level or in a thread", () => {
    const to = [{ channel: "C0TEST00001" }];
    expect(grantAllows(to, "chat.postMessage", "C0TEST00001", { channel: "C0TEST00001", text: line })).toBe(true);
    expect(grantAllows(to, "chat.postMessage", "C0TEST00001", { channel: "C0TEST00001", text: line, thread_ts: TS })).toBe(true);
    expect(parseTargets(serializeTargets(to))).toEqual(to);
  });

  test("the note for a grant with no targets opens nothing outside the thread", () => {
    const note = grantNote(7, []);
    expect(note).toContain("may write nowhere");
    expect(note).not.toContain("review");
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

  test("'a channel' with no name warns only when the watch names no place at all", () => {
    const posts = postsNamedIn("ping the reviewer in the review channel");
    expect(missingPostTargetWarning(posts, [], new Map(), 4, "C1")).toContain("another channel");
    expect(missingPostTargetWarning(posts, [{ channel: "C0TEAM00001" }], new Map(), 4, "C1")).toBe("");
    expect(missingPostTargetWarning(postsNamedIn("tell the owner in this thread"), [], new Map(), 4, "C1")).toBe("");
  });
});
