/**
 * One more place a watch-fired turn may post, asked for in the turn and decided in code (bug #100).
 *
 * A watch's grant (`writeTargets.ts`) holds only what the owner's turn named when it set the watch. A fired turn that then
 * needs to post ONCE somewhere else (ask a teammate to review the PR in their channel) was refused by the Slack proxy, and the
 * only way out was the owner coming back to say "send it". Now the turn runs `write-target <where> --purpose review|progress
 * "<exact text>"`: the coordinator approves it in code when the post is ordinary and goes nowhere sensitive, and then the proxy
 * lets exactly that text through, once, into exactly that place (`extraAllows`). Anything else is put to the owner's Approve /
 * Reject buttons, and an Approve posts the stored text in code.
 *
 * "Ordinary" is read off the text and the places, never off a flag the turn states: a fired turn reads untrusted content, so an
 * injected line must not be able to move private data into a public channel, ping a group, or unfurl a private message there.
 *
 * Pure: no I/O.
 */
import { createHash } from "node:crypto";
import { redactSecrets } from "./toolVisibility.ts";
import { isChannelId, parseMessageLink, parsePostTarget } from "./slackLinks.ts";
import { unwrapLink } from "./journey.ts";

export const WRITE_TARGET_PURPOSES = ["review", "progress"] as const;
export type WriteTargetPurpose = (typeof WRITE_TARGET_PURPOSES)[number];

/** One place: a channel's top level, or one thread of it. */
export type ExtraTarget = { readonly channel: string; readonly threadTs?: string };

/** What the proxy is told it may send for one turn: exactly `text`, once, into `target`. */
export type ExtraGrant = {
  readonly watchId: number;
  readonly target: ExtraTarget;
  readonly text: string;
};

/** How long an approved extra post stays open in the turn that asked. */
export const EXTRA_GRANT_TTL_MS = 10 * 60_000;
/** An owner's Approve on a request older than this posts nothing: the moment has passed. */
export const EXTRA_REQUEST_MAX_AGE_MS = 24 * 60 * 60_000;
export const MAX_EXTRA_TEXT = 800;
const MAX_EXTRA_LINES = 8;
const MAX_USER_MENTIONS = 3;
/** Archive links in the text that are looked up (each must be a public channel); more go to the owner. */
export const MAX_TEXT_LINKS = 3;

/** The only parameters an extra post may carry. Previews are switched off by the proxy, never by the turn. */
export const EXTRA_PARAMS: readonly string[] = ["channel", "text", "thread_ts"];

/** Parsed `write-target <where> --purpose <p> "<text>"`. */
export const parseWriteTargetArgs = (
  tokens: readonly string[],
): { ok: true; target: ExtraTarget; purpose: WriteTargetPurpose; text: string } | { ok: false; error: string } => {
  const words: string[] = [];
  let purpose: string | undefined;
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i] ?? "";
    if (t === "--purpose") purpose = (tokens[++i] ?? "").toLowerCase();
    else if (t.startsWith("--purpose=")) purpose = t.slice("--purpose=".length).toLowerCase();
    else if (t.startsWith("--") && t !== "--") return { ok: false, error: `I do not know \`${t}\`` };
    else words.push(t);
  }
  const where = parsePostTarget(unwrapLink(words[0] ?? ""));
  if (!where || where.kind === "name") return { ok: false, error: "name the place first: a thread link, `<#C..>` or a channel id" };
  if (!purpose || !(WRITE_TARGET_PURPOSES as readonly string[]).includes(purpose)) return { ok: false, error: "`--purpose` is `review` or `progress`" };
  const text = words.slice(1).join(" ").trim();
  if (!text) return { ok: false, error: "give the exact text to post, in quotes" };
  if (text.length > MAX_EXTRA_TEXT) return { ok: false, error: `the text is longer than ${MAX_EXTRA_TEXT} characters; one short message only` };
  const target: ExtraTarget = where.kind === "thread" ? { channel: where.channel, threadTs: where.threadTs } : { channel: where.channel };
  return { ok: true, target, purpose: purpose as WriteTargetPurpose, text };
};

/** What the code knows about a channel; read from Slack. Undefined (unreadable) is never public. */
export type ChannelFacts = {
  readonly kind: "channel" | "group" | "im" | "mpim";
  readonly name?: string;
  /** Shared with another workspace or org, or pending to be. */
  readonly shared?: boolean;
  readonly archived?: boolean;
  /** The bot is in it. */
  readonly member?: boolean;
};

/** A plain public channel of this workspace the bot is in. */
export const isPublicChannel = (c: ChannelFacts | undefined): boolean =>
  !!c && c.kind === "channel" && !c.shared && !c.archived && c.member === true;

// Name words that mark a channel where a stray message costs more than it saves.
const PROD_WORDS = new Set([
  "prod", "production", "prd", "live", "deploy", "deploys", "deployment", "deployments", "incident", "incidents", "inc", "alert", "alerts",
  "alarm", "alarms", "oncall", "pager", "sev", "sev1", "sev2", "hotfix", "release", "releases", "sec", "secops", "security", "ops",
  "devops", "sre", "infra", "escalation", "escalations", "customer", "customers", "support", "billing", "payments", "legal", "hr",
  "finance", "status", "announce", "announcements", "general", "exec", "execs", "leadership",
]);

/** Does the channel's name read as prod, alerts, security, ops or an announcement channel? Only ever pushes to the owner. */
export const isProdChannelName = (name: string | undefined): boolean =>
  !!name && (name.toLowerCase().split(/[^a-z0-9]+/).some((w) => PROD_WORDS.has(w)) || /(?:^|[^a-z])on-?call(?:[^a-z]|$)/i.test(name));

const PR_URL = /https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+/;
const BROADCAST = /<!(?:here|channel|everyone)(?:\|[^>]*)?>|<!subteam\^|@(?:here|channel|everyone)\b/i;
const GROUP_MENTION = /<@S[A-Z0-9]+(?:\|[^>]*)?>/;
const USER_MENTION = /<@[UW][A-Z0-9]+(?:\|[^>]*)?>/g;
const ANY_MENTION = /<@([A-Z0-9]+)(?:\|[^>]*)?>/g;
const ARCHIVE_LINK = /https?:\/\/[^\s<>|]+\/archives\/[A-Za-z0-9]+\/p\d{7,}[^\s<>|]*/g;
// Any link into Slack: one that is not an archive permalink (`app.slack.com/client/...`, a file, a canvas) cannot be checked here.
const SLACK_URL = /https?:\/\/(?:[\w-]+\.)*slack\.com\/[^\s<>|]*/gi;
// A message the owner would want to see first: credentials, prod and data changes. Narrower than `lowRisk.ts` on purpose,
// whose "approve" / "release" words appear in nearly every review request and would send all of them to the owner.
const SENSITIVE_TEXT =
  /(?<![\p{L}\p{N}_])(?:secrets?|tokens?|passwords?|passwd|credentials?|api[ -]?keys?|private[ -]keys?|ssh[ -]keys?|prod|production|customer data|pii|drop table|delete from|truncate)(?![\p{L}\p{N}_])/iu;

/** The channels of the Slack message links in a text, in order, deduplicated. */
export const linkedChannels = (text: string): string[] => {
  const out: string[] = [];
  for (const link of text.replaceAll("&amp;", "&").match(ARCHIVE_LINK) ?? []) {
    const ch = parseMessageLink(link)?.channel;
    if (ch && !out.includes(ch)) out.push(ch);
  }
  return out;
};

/** Why the text is not an ordinary post of this purpose, or undefined when it is. */
export const notOrdinaryPost = (text: string, purpose: WriteTargetPurpose): string | undefined => {
  const t = text.trim();
  if (!t) return "the text is empty";
  if (t.length > MAX_EXTRA_TEXT) return "the text is long";
  if (t.split("\n").length > MAX_EXTRA_LINES) return "the text is many lines";
  if (redactSecrets(t) !== t) return "the text holds something credential-shaped";
  if ((t.replaceAll("&amp;", "&").match(SLACK_URL) ?? []).some((u) => !/\/archives\/[A-Za-z0-9]+\/p\d{7,}/.test(u))) return "the text links Slack in a form I cannot check";
  if (BROADCAST.test(t)) return "the text pings a whole channel or group";
  if (GROUP_MENTION.test(t)) return "the text pings a user group";
  for (const m of t.matchAll(ANY_MENTION)) if (!/^[UW]/.test(m[1] ?? "")) return "the text mentions something that is not a person";
  if ((t.match(USER_MENTION) ?? []).length > MAX_USER_MENTIONS) return "the text pings many people";
  if (SENSITIVE_TEXT.test(t)) return "the text names credentials, prod or a data change";
  if (purpose === "review" && !PR_URL.test(t)) return "a review request names the GitHub PR it is about";
  return undefined;
};

export type ExtraRouteFacts = {
  readonly purpose: WriteTargetPurpose;
  readonly text: string;
  readonly target: ExtraTarget;
  /** The channel the watch-fired turn runs in, where it read what it is acting on. */
  readonly source: ChannelFacts | undefined;
  readonly targetInfo: ChannelFacts | undefined;
  /** Every channel a Slack message link in the text points at, as Slack showed it (undefined: unreadable). */
  readonly linked: readonly { readonly channel: string; readonly info: ChannelFacts | undefined }[];
  /** This watch already had its one auto-approved post. */
  readonly watchUsed: boolean;
};

export type ExtraRoute = { readonly route: "approve" } | { readonly route: "owner"; readonly why: string };

/**
 * Approve in code only when every one of these holds; otherwise the owner decides. The target is a plain public channel the bot
 * is in (not private, a DM, shared with another org, archived) whose name does not read as prod, alerts, security or ops; the
 * turn's own channel is public too, so nothing read in a DM or a private group flows out; every message link in the text points
 * at a public channel; the text is an ordinary post of the stated purpose; and this watch has not had its one approval yet.
 */
export const routeExtraTarget = (f: ExtraRouteFacts): ExtraRoute => {
  if (f.watchUsed) return { route: "owner", why: "this watch already had its one post approved by me" };
  if (!f.targetInfo) return { route: "owner", why: "Slack did not show me the target channel" };
  if (f.targetInfo.kind !== "channel") return { route: "owner", why: "the target is private or a DM" };
  if (f.targetInfo.shared) return { route: "owner", why: "the target is shared with another workspace" };
  if (f.targetInfo.archived) return { route: "owner", why: "the target is archived" };
  if (f.targetInfo.member !== true) return { route: "owner", why: "I am not in the target channel" };
  if (isProdChannelName(f.targetInfo.name)) return { route: "owner", why: "the target reads as a prod, alert, security or announcement channel" };
  if (!isPublicChannel(f.source)) return { route: "owner", why: "this watch runs in a private place, and what it read there must not flow out unasked" };
  if (f.linked.length > MAX_TEXT_LINKS) return { route: "owner", why: "the text links many Slack messages" };
  for (const l of f.linked) {
    if (l.channel !== f.target.channel && !isPublicChannel(l.info)) return { route: "owner", why: "the text links a message in a private place" };
  }
  const odd = notOrdinaryPost(f.text, f.purpose);
  if (odd) return { route: "owner", why: odd };
  return { route: "approve" };
};

/**
 * Does an approved extra grant let this call through? Exactly one `chat.postMessage` into the target, with the approved text
 * (trimmed), no parameter beyond `EXTRA_PARAMS` (so no blocks, attachments, broadcast, `link_names`, `parse` or preview switch),
 * and the target's thread: a thread target needs that `thread_ts`, a channel target posts at the top level only.
 */
export const extraAllows = (grant: ExtraGrant, method: string, channel: string, params: Readonly<Record<string, string>>): boolean => {
  if (method !== "chat.postMessage" || channel !== grant.target.channel) return false;
  if (!Object.keys(params).every((k) => EXTRA_PARAMS.includes(k))) return false;
  if ((params.text ?? "").trim() !== grant.text.trim()) return false;
  const thread = params.thread_ts?.trim();
  if (grant.target.threadTs) return thread === grant.target.threadTs;
  return !thread || thread === "none";
};

/** `thread 1700000000.000100 in <#C123>` or `<#C123> (top level)`. */
export const describeExtraTarget = (t: ExtraTarget): string => (t.threadTs ? `thread \`${t.threadTs}\` in <#${t.channel}>` : `<#${t.channel}> (top level)`);

/**
 * The coordinator blocker key: one ask per watch THREAD and place (bug #114). Never the watch id (a watch that keeps following
 * a PR re-arms as a new id in the same thread) and never the text (each turn words the post a little differently): either made
 * every turn a new key, so an ask the owner had refused was put to them again. Ids longer than usual are hashed rather than
 * left to `cleanKey`'s 80-character cut, which would fold two target threads into one key.
 */
export const extraBlockerKey = (source: { readonly channelId: string; readonly threadTs: string }, t: ExtraTarget): string => {
  const plain = `write-target:${source.channelId}:${source.threadTs || "top"}:${t.channel}:${t.threadTs ?? "top"}`;
  return plain.length <= 80 ? plain : `write-target:h:${createHash("sha256").update(plain).digest("hex").slice(0, 32)}`;
};

/** How long an owner's Reject of an extra post stands for the same watch thread and place: asks there are refused unasked. */
export const WRITE_TARGET_REFUSAL_MS = 7 * 24 * 60 * 60_000;

/** An earlier `write-target` row, as far as the decision on it goes. */
export type PriorExtraAsk = {
  readonly id: number;
  readonly state: "pending" | "approved" | "rejected" | "fixed";
  readonly createdAt: number;
  readonly decidedAt: number;
};

/** Is this ask still one an Approve would post (pressed no later than `EXTRA_REQUEST_MAX_AGE_MS` after it was made)? */
export const extraAskLive = (createdAt: number, at: number): boolean => at - createdAt <= EXTRA_REQUEST_MAX_AGE_MS;

/**
 * What the earlier asks from the same watch thread into the same place mean for a new one, read before anything is approved
 * or asked (bug #114). `refusal` is the newest rejected row, `latest` the newest row of any state (the two differ when a Reject
 * was followed by more asks). A Reject in the last `WRITE_TARGET_REFUSAL_MS` refuses it, in code or to the owner alike; an ask
 * still waiting on the owner while its Approve could post holds it; an Approve that did post, in the last day, holds it too.
 * A late Approve posted nothing and told the thread to ask again, so it asks; so does anything older, or nothing.
 */
export const priorExtraAsk = (
  refusal: PriorExtraAsk | undefined,
  latest: PriorExtraAsk | undefined,
  now: number,
): "refused" | "pending" | "approved" | "ask" => {
  if (refusal?.state === "rejected" && now - refusal.decidedAt < WRITE_TARGET_REFUSAL_MS) return "refused";
  if (!latest) return "ask";
  if (latest.state === "pending" && extraAskLive(latest.createdAt, now)) return "pending";
  if (latest.state === "approved" && extraAskLive(latest.createdAt, latest.decidedAt) && now - latest.decidedAt < EXTRA_REQUEST_MAX_AGE_MS) return "approved";
  return "ask";
};

/** A channel id stored on a blocker row read back; anything else is no target. */
export const storedExtraTarget = (channel: string, threadTs: string): ExtraTarget | undefined =>
  isChannelId(channel) ? (threadTs ? { channel, threadTs } : { channel }) : undefined;

/**
 * The line a fired watch of the owner's is handed: how to ask for one more place, and that it never asks the owner to post
 * for it. Only ever on a watch the owner set (one with a creator), with or without targets.
 */
export const extraTargetNote = (watchId: number): string =>
  `If this turn must post ONE message somewhere watch #${watchId} was not set to write (asking someone to review a PR in their channel, a progress update in another thread), do not ask the owner to send it: run \`write-target <thread link | <#C..>> --purpose review|progress "<the exact message>"\` first. Approved, you may post exactly that text there once with \`chat.postMessage\` (top level for a channel, that \`thread_ts\` for a thread link); otherwise it was put to the owner, whose Approve posts it, and you leave it. One ask per turn, no edits, reactions or uploads there.`;
