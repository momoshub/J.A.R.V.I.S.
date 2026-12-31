import { describe, expect, test } from "bun:test";
import {
  extraAllows,
  extraBlockerKey,
  extraTargetNote,
  isProdChannelName,
  linkedChannels,
  notOrdinaryPost,
  parseWriteTargetArgs,
  priorExtraAsk,
  routeExtraTarget,
  WRITE_TARGET_REFUSAL_MS,
  type PriorExtraAsk,
  type ChannelFacts,
  type ExtraGrant,
  type ExtraRouteFacts,
} from "../../src/domain/extraWriteTarget.ts";
import { checkSlackCall } from "../../src/domain/slackProxy.ts";

const PR = "https://github.com/acme/widget/pull/42";
const REVIEW = `<@U0PAL00001> could you review ${PR}? It moves the parser to the new module.`;
const TS = "1787122692.303399";
const DAY = 24 * 60 * 60_000;
const pub: ChannelFacts = { kind: "channel", name: "team-web", member: true };

const facts = (over: Partial<ExtraRouteFacts> = {}): ExtraRouteFacts => ({
  purpose: "review",
  text: REVIEW,
  target: { channel: "C0TEAM00002" },
  source: { kind: "channel", name: "builds", member: true },
  targetInfo: pub,
  linked: [],
  watchUsed: false,
  ...over,
});

describe("write-target arguments", () => {
  test("a thread link, a channel mention or an id, a purpose and the exact text", () => {
    const link = parseWriteTargetArgs([`<https://acme.slack.com/archives/C0TEAM00002/p1787122692303399|thread>`, "--purpose", "review", REVIEW]);
    expect(link).toEqual({ ok: true, target: { channel: "C0TEAM00002", threadTs: TS }, purpose: "review", text: REVIEW });
    const mention = parseWriteTargetArgs(["<#C0TEAM00002|team-web>", "--purpose=progress", "build", "is", "green"]);
    expect(mention).toEqual({ ok: true, target: { channel: "C0TEAM00002" }, purpose: "progress", text: "build is green" });
    expect(parseWriteTargetArgs(["C0TEAM00002", "--purpose", "progress", "done"]).ok).toBe(true);
  });

  test("refuses a missing place, a bare name, an unknown purpose or flag, and no text", () => {
    expect(parseWriteTargetArgs(["--purpose", "review", REVIEW]).ok).toBe(false);
    expect(parseWriteTargetArgs(["#team-web", "--purpose", "review", REVIEW]).ok).toBe(false);
    expect(parseWriteTargetArgs(["C0TEAM00002", "--purpose", "announce", "hi"]).ok).toBe(false);
    expect(parseWriteTargetArgs(["C0TEAM00002", "--purpose", "review", "--broadcast", "hi"]).ok).toBe(false);
    expect(parseWriteTargetArgs(["C0TEAM00002", "--purpose", "review"]).ok).toBe(false);
    expect(parseWriteTargetArgs(["U0PAL000001", "--purpose", "review", REVIEW]).ok).toBe(false);
  });
});

describe("routing an extra post", () => {
  test("allow: a review request into a public, non-prod channel the bot is in, from a public channel", () => {
    expect(routeExtraTarget(facts())).toEqual({ route: "approve" });
    expect(routeExtraTarget(facts({ purpose: "progress", text: "The migration branch is green, merging after lunch." }))).toEqual({ route: "approve" });
  });

  test("a private channel, a DM or a group DM as the target goes to the owner", () => {
    for (const kind of ["group", "im", "mpim"] as const) expect(routeExtraTarget(facts({ targetInfo: { kind, name: "x", member: true } })).route).toBe("owner");
  });

  test("a prod-named target goes to the owner", () => {
    expect(routeExtraTarget(facts({ targetInfo: { ...pub, name: "prod-deploys" } })).route).toBe("owner");
    expect(routeExtraTarget(facts({ targetInfo: { ...pub, name: "incident-review" } })).route).toBe("owner");
  });

  test("shared, archived, not a member, or unreadable goes to the owner", () => {
    expect(routeExtraTarget(facts({ targetInfo: { ...pub, shared: true } })).route).toBe("owner");
    expect(routeExtraTarget(facts({ targetInfo: { ...pub, archived: true } })).route).toBe("owner");
    expect(routeExtraTarget(facts({ targetInfo: { ...pub, member: false } })).route).toBe("owner");
    expect(routeExtraTarget(facts({ targetInfo: undefined })).route).toBe("owner");
  });

  test("a watch running in a DM or private group cannot carry what it read out to a public channel", () => {
    expect(routeExtraTarget(facts({ source: { kind: "im" } })).route).toBe("owner");
    expect(routeExtraTarget(facts({ source: { kind: "group", name: "secret-proj", member: true } })).route).toBe("owner");
    expect(routeExtraTarget(facts({ source: undefined })).route).toBe("owner");
  });

  test("a link to a message in a private place goes to the owner; one in the target channel or a public one does not", () => {
    expect(routeExtraTarget(facts({ linked: [{ channel: "G0TEAM00001", info: { kind: "group", member: true } }] })).route).toBe("owner");
    expect(routeExtraTarget(facts({ linked: [{ channel: "C0OTHER0001", info: undefined }] })).route).toBe("owner");
    expect(routeExtraTarget(facts({ linked: [{ channel: "C0TEAM00002", info: undefined }] })).route).toBe("approve");
    expect(routeExtraTarget(facts({ linked: [{ channel: "C0OTHER0001", info: pub }] })).route).toBe("approve");
  });

  test("one approval per watch: the next ask of the same watch goes to the owner", () => {
    expect(routeExtraTarget(facts({ watchUsed: true }))).toEqual({ route: "owner", why: "this watch already had its one post approved by me" });
  });

  test("prod channel names", () => {
    for (const n of ["prod", "alerts-web", "team-oncall", "on-call", "sec-reviews", "general", "release-train", "deploy-live", "customer-escalations", "secops", "web-production", "oncall-web"]) expect(isProdChannelName(n)).toBe(true);
    for (const n of ["team-web", "design-review", "product", "producthunt", undefined]) expect(isProdChannelName(n)).toBe(false);
  });
});

describe("an ordinary post", () => {
  test("a review request names its PR", () => {
    expect(notOrdinaryPost(REVIEW, "review")).toBeUndefined();
    expect(notOrdinaryPost("<@U0PAL00001> could you take a look at my change?", "review")).toBe("a review request names the GitHub PR it is about");
  });

  test("group, channel and here pings go to the owner, including a <@S..> group the proxy would rewrite", () => {
    expect(notOrdinaryPost(`<!here> ${PR}`, "review")).toBeDefined();
    expect(notOrdinaryPost(`<!subteam^S0FAKE1234> ${PR}`, "review")).toBeDefined();
    expect(notOrdinaryPost(`<@S0FAKE1234> ${PR}`, "review")).toBe("the text pings a user group");
    expect(notOrdinaryPost(`@channel ${PR}`, "review")).toBeDefined();
  });

  test("many people, credential-shaped text, prod words, long or many lines go to the owner", () => {
    expect(notOrdinaryPost(`<@U01> <@U02> <@U03> <@U04> ${PR}`, "review")).toBe("the text pings many people");
    expect(notOrdinaryPost(`${PR} uses token xoxb-123456789012-abcdefghijkl`, "review")).toBe("the text holds something credential-shaped");
    expect(notOrdinaryPost(`${PR} needs a prod deploy after`, "review")).toBe("the text names credentials, prod or a data change");
    expect(notOrdinaryPost(`${PR} ${"x".repeat(900)}`, "review")).toBe("the text is long");
    expect(notOrdinaryPost(`${PR}\n1\n2\n3\n4\n5\n6\n7\n8`, "review")).toBe("the text is many lines");
  });

  test("a Slack link that is not an archive permalink cannot be checked, so it goes to the owner", () => {
    expect(notOrdinaryPost(`${PR} see https://app.slack.com/client/TACME/G0TEAM00001/thread/G0TEAM00001-1787122692.303399`, "review")).toBe("the text links Slack in a form I cannot check");
    expect(notOrdinaryPost(`${PR} see <https://acme.slack.com/files/U0TEST00001/FNOTES/notes.txt|notes>`, "review")).toBe("the text links Slack in a form I cannot check");
    expect(notOrdinaryPost(`${PR} see https://acme.slack.com/archives/C0TEST00011/p1787122692303399`, "review")).toBeUndefined();
  });

  test("approve and release words alone do not send a review request to the owner", () => {
    expect(notOrdinaryPost(`<@U0PAL00001> please review and approve ${PR} before the release`, "review")).toBeUndefined();
  });

  test("the linked channels of a text", () => {
    expect(linkedChannels("see https://acme.slack.com/archives/C0TEST00011/p1787122692303399 and <https://acme.slack.com/archives/G0TEST00012/p1787122692303399?thread_ts=1.1|here>")).toEqual(["C0TEST00011", "G0TEST00012"]);
  });
});

describe("the proxy and an approved extra post", () => {
  const grant: ExtraGrant = { watchId: 9, target: { channel: "C0TEAM00002" }, text: REVIEW };
  const thread: ExtraGrant = { watchId: 9, target: { channel: "C0TEAM00002", threadTs: TS }, text: REVIEW };
  const scope = (extra: ExtraGrant, owner = false) => ({ channel: "C0DEV00001", threadTs: "1.1", extra, ...(owner ? { owner: true } : {}) });

  test("exactly the approved text into the approved place goes through, previews switched off", () => {
    const r = checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: ` ${REVIEW} ` }, scope(grant));
    expect(r).toEqual({ ok: true, method: "chat.postMessage", params: { channel: "C0TEAM00002", text: ` ${REVIEW} `, unfurl_links: "false", unfurl_media: "false" }, crossChannel: true, viaExtra: 9 });
    const t = checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: REVIEW, thread_ts: TS }, scope(thread));
    expect(t.ok && t.params.thread_ts).toBe(TS);
  });

  test("scope is exact: other text, channel, thread, method or parameters are refused", () => {
    const refused = (method: string, params: Record<string, string>, g = grant) => expect(checkSlackCall(method, params, scope(g)).ok).toBe(false);
    refused("chat.postMessage", { channel: "C0TEAM00002", text: `${REVIEW} and also this` });
    refused("chat.postMessage", { channel: "C0OTHER0001", text: REVIEW });
    refused("chat.postMessage", { channel: "C0TEAM00002", text: REVIEW, thread_ts: TS });
    refused("chat.postMessage", { channel: "C0TEAM00002", text: REVIEW }, thread);
    refused("chat.postMessage", { channel: "C0TEAM00002", text: REVIEW, thread_ts: "1700000000.000100" }, thread);
    refused("chat.postMessage", { channel: "C0TEAM00002", text: REVIEW, blocks: "[]" });
    refused("chat.postMessage", { channel: "C0TEAM00002", text: REVIEW, unfurl_links: "true" });
    refused("chat.postMessage", { channel: "C0TEAM00002", text: REVIEW, link_names: "true" });
    refused("chat.postMessage", { channel: "C0TEAM00002", text: REVIEW, thread_ts: TS, reply_broadcast: "true" }, thread);
    refused("chat.update", { channel: "C0TEAM00002", text: REVIEW, ts: TS });
    refused("reactions.add", { channel: "C0TEAM00002", name: "eyes", timestamp: TS });
    refused("files.completeUploadExternal", { channel_id: "C0TEAM00002", files: "[]" });
  });

  test("a channel target posts at the top level only", () => {
    expect(extraAllows(grant, "chat.postMessage", "C0TEAM00002", { channel: "C0TEAM00002", text: REVIEW, thread_ts: "none" })).toBe(true);
    expect(extraAllows(grant, "chat.postMessage", "C0TEAM00002", { channel: "C0TEAM00002", text: REVIEW, thread_ts: TS })).toBe(false);
  });

  test("an owner's turn does not use it, and its own channel keeps its own rules", () => {
    const owner = checkSlackCall("chat.postMessage", { channel: "C0TEAM00002", text: "anything" }, scope(grant, true));
    expect(owner.ok && owner.viaExtra).toBeFalsy();
    const own = checkSlackCall("chat.postMessage", { channel: "C0DEV00001", text: "anything" }, scope(grant));
    expect(own.ok && own.viaExtra).toBeFalsy();
  });
});

describe("the hand-back line and the blocker key", () => {
  test("the note names the command and that the owner is never asked to post", () => {
    const note = extraTargetNote(4);
    expect(note).toContain("write-target");
    expect(note).toContain("watch #4");
    expect(note).toContain("do not ask the owner to send it");
  });

  test("one key per watch thread and place: never the watch id or the text (bug #114)", () => {
    const src = { channelId: "C0DEV00001", threadTs: TS };
    const a = extraBlockerKey(src, { channel: "C0TEAM00002" });
    expect(a).toBe(`write-target:C0DEV00001:${TS}:C0TEAM00002:top`);
    expect(a).toBe(extraBlockerKey({ ...src }, { channel: "C0TEAM00002" }));
    expect(a).not.toBe(extraBlockerKey(src, { channel: "C0TEAM00002", threadTs: TS }));
    expect(a).not.toBe(extraBlockerKey(src, { channel: "C0TEAM00003" }));
    expect(a).not.toBe(extraBlockerKey({ channelId: "C0DEV00001", threadTs: "1787122692.000001" }, { channel: "C0TEAM00002" }));
    expect(extraBlockerKey({ channelId: "C0DEV00001", threadTs: "" }, { channel: "C0TEAM00002" })).toBe("write-target:C0DEV00001:top:C0TEAM00002:top");
    expect(extraBlockerKey(src, { channel: "C0TEAM00002", threadTs: TS }).length).toBeLessThanOrEqual(80);
  });

  test("an earlier ask: a Reject stands 7 days, a waiting ask and a posted Approve one day", () => {
    const now = 100 * DAY;
    const row = (state: PriorExtraAsk["state"], at: number, decidedAt = at): PriorExtraAsk => ({ id: 1, state, createdAt: at, decidedAt });
    // As the coordinator reads it: the newest rejected row and the newest row of any state.
    const latest = (r: PriorExtraAsk) => priorExtraAsk(r.state === "rejected" ? r : undefined, r, now);
    expect(priorExtraAsk(undefined, undefined, now)).toBe("ask");
    expect(latest(row("rejected", now - 6 * DAY))).toBe("refused");
    expect(latest(row("rejected", now - WRITE_TARGET_REFUSAL_MS))).toBe("ask");
    expect(latest(row("pending", now - DAY))).toBe("pending");
    expect(latest(row("pending", now - DAY - 1))).toBe("ask");
    expect(latest(row("approved", now - DAY + 1))).toBe("approved");
    expect(latest(row("approved", now - DAY))).toBe("ask");
    // A late Approve posted nothing and told the thread to ask again.
    expect(latest(row("approved", now - 3 * DAY, now - 60_000))).toBe("ask");
    expect(latest(row("fixed", now))).toBe("ask");
    // A Reject followed by newer asks still refuses: the newest row is not the only one read.
    expect(priorExtraAsk(row("rejected", now - 2 * DAY), row("pending", now - 2 * DAY + 1), now)).toBe("refused");
  });

  test("a key too long for the cap is hashed, never cut", () => {
    const long = "C0VERYLONGCHANNELID000001";
    const a = extraBlockerKey({ channelId: long, threadTs: TS }, { channel: long, threadTs: TS });
    expect(a.length).toBeLessThanOrEqual(80);
    expect(a).toMatch(/^write-target:h:[0-9a-f]{32}$/);
    expect(a).not.toBe(extraBlockerKey({ channelId: long, threadTs: TS }, { channel: long, threadTs: "1787122692.303398" }));
  });
});
