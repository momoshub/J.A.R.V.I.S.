/**
 * What an agent turn may ask Slack for, through the bot.
 *
 * The turn does not hold the bot's Slack token. It calls a local helper that
 * presents its per-turn ticket to the bot, and the bot makes the call. That
 * only helps if the bot does not simply forward anything it is handed, so this
 * is the allowlist: a fixed set of Web API methods, and for the ones that write,
 * only into the channel the turn is running in.
 *
 * Reads are not channel-scoped: reading a linked thread elsewhere is the point
 * of them, and they cannot post, edit, delete, invite or set anything. Writes
 * are, because a prompt-injected turn that could post anywhere would be an
 * exfiltration channel of its own.
 *
 * A write in another channel is not allowed here, except in an owner's turn: every channel-scoped write
 * (`chat.postMessage`, `files.completeUploadExternal`, `reactions.add`, `assistant.threads.setTitle`, and the owner's own extras,
 * each by its own channel parameter) may name any channel id (`C`/`G`/`D`, the shape `post` accepts, never a `U` user id)
 * and thread, since the owner can already have the `post` command write anywhere; the call comes back marked `crossChannel` so the proxy logs
 * it. `chat.update` may edit a message the bot itself wrote anywhere (a bad `post` has to be fixable
 * from a DM): this file only lets it through marked `ownMessageIn`; the proxy then reads the message
 * and refuses unless the bot wrote it. `channels` is refused everywhere, and every non-owner turn
 * keeps the turn-channel rule. The turn's own thread ts is never filled in for a cross-channel write.
 *
 * One narrower exception: a turn a WATCH fired (the owner set it in their own turn, which named its targets) carries a grant
 * (`writeTargets.ts`) instead of the owner bit. It opens `chat.postMessage`, `reactions.add` and `files.completeUploadExternal`
 * into exactly the targets the watch names (a thread target holds the write to that thread; a reaction on a reply is let through only when the proxy has read that reply's thread from Slack), marked `crossChannel` with the watch
 * id so the proxy logs it; `chat.update`, added methods and every other channel stay refused as in any non-owner turn.
 * A script loop the owner approved runs with no turn and so no channel (read-only); its grant (`scope.loopGrant`) opens exactly one
 * write, a top-level `chat.postMessage` into a channel its approval DM showed, marked `crossChannel` with the loop id (bug #113).
 * Narrower still: the one extra post the coordinator approved for a watch-fired turn (`extraWriteTarget.ts`, `scope.extra`) lets
 * exactly that text through once, as a `chat.postMessage` into exactly that place, previews off.
 *
 * The built-in lists below are the floor: settings cannot remove from them. The owner may add more
 * (`slack-methods`), each a read or a channel-scoped write, and they reach this file as an argument
 * (`ExtraSlackMethods`), so the policy stays pure. An extra never overrides a built-in's kind.
 *
 * Pure: no I/O, so the whole policy is testable without Slack.
 */
import { isChannelId } from "./slackLinks.ts";
import { grantAllows, loopGrantAllows, type LoopGrant, type WatchGrant } from "./writeTargets.ts";
import { extraAllows, type ExtraGrant } from "./extraWriteTarget.ts";

/** Methods that only read. `conversations.join` is here because reading a public channel the bot is not in needs it, and Slack refuses it for private ones. */
const READ_METHODS: ReadonlySet<string> = new Set([
  "conversations.history",
  "conversations.replies",
  "conversations.info",
  "conversations.list",
  "conversations.join",
  "users.info",
  "usergroups.list",
]);

/**
 * Methods that write, with the parameter that names the channel they act in.
 * `files.getUploadURLExternal` has none: it only reserves an upload URL, so it
 * is allowed whenever the ticket has a channel (the completion that makes the
 * file visible is channel-scoped).
 */
const WRITE_METHODS: Readonly<Record<string, string | undefined>> = {
  "chat.postMessage": "channel",
  "chat.update": "channel",
  "reactions.add": "channel",
  "files.getUploadURLExternal": undefined,
  "files.completeUploadExternal": "channel_id",
  "assistant.threads.setTitle": "channel_id",
};

/** The methods this proxy will ever call, for help text and docs. */
export const SLACK_PROXY_METHODS = {
  read: [...READ_METHODS],
  write: Object.keys(WRITE_METHODS),
} as const;

/** One method the owner added beyond the built-in lists: a read, or a write with the parameter that names its channel. */
export type ExtraSlackMethod =
  | { readonly method: string; readonly kind: "read" }
  | { readonly method: string; readonly kind: "write"; readonly channelParam: string };

export type ExtraSlackMethods = readonly ExtraSlackMethod[];

/** `family.name`, one dot: that already leaves out the nested admin and tooling families. */
export const EXTRA_METHOD_NAME = /^[a-z]+\.[A-Za-z]+$/;

/** Families that hand out or change tokens, apps, installs and the workspace itself: never allowed, whatever the setting says. */
export const REFUSED_METHOD_FAMILIES: readonly string[] = ["auth", "admin", "apps", "oauth", "tooling", "openid"];

const PARAM_NAME = /^[a-z][a-z0-9_]{0,63}$/;

const isBuiltIn = (method: string): boolean => READ_METHODS.has(method) || Object.hasOwn(WRITE_METHODS, method);

/** Why this method cannot be added, or `undefined` when it can. */
export const refuseExtraMethod = (method: string): string | undefined => {
  if (!EXTRA_METHOD_NAME.test(method)) return `\`${method}\` is not a Slack method name (\`family.method\`, like \`conversations.setTopic\`)`;
  const family = method.slice(0, method.indexOf("."));
  if (REFUSED_METHOD_FAMILIES.includes(family)) return `\`${family}.*\` is never allowed: it touches tokens, apps or the workspace's admin`;
  if (isBuiltIn(method)) return `\`${method}\` is already built in`;
  return undefined;
};

/** Verbs that mean a method changes something: adding such a method as a `read` is almost certainly a mistake, and a read is not channel-locked. */
const WRITING_VERB = /^(set|delete|kick|archive|unarchive|invite|remove|create|rename|close|open|leave|mark|join|add|update|post|upload|pin|unpin|revoke|schedule|start|end|send|edit|clear|reset|lock|unlock)/;

/** Why this method may not be added as a read, or `undefined`. */
export const refuseAsRead = (method: string): string | undefined =>
  WRITING_VERB.test(method.slice(method.indexOf(".") + 1)) ? `\`${method}\` reads like a method that changes something: add it as a \`write\` (locked to the turn's channel), since a read is not` : undefined;

/** The parameter an allowed write names its channel by, for the audit line; `undefined` when it has none. */
export const channelParamOf = (method: string, extra: ExtraSlackMethods = []): string | undefined => {
  const added = isBuiltIn(method) ? undefined : extra.find((m) => m.method === method);
  return added?.kind === "write" ? added.channelParam : WRITE_METHODS[method];
};

/** Whether this is a valid write parameter name, for the one that names the channel. */
export const isChannelParam = (name: string): boolean => PARAM_NAME.test(name);

/** The stored value, as JSON. */
export const serializeExtraMethods = (methods: ExtraSlackMethods): string => (methods.length === 0 ? "" : JSON.stringify(methods));

/**
 * The stored value, read back. Never throws, and every entry is checked again: a hand-edited setting
 * naming `auth.test` or a write with no channel parameter is dropped, not trusted.
 */
export const parseExtraMethods = (raw: string | undefined): ExtraSlackMethods => {
  if (!raw?.trim()) return [];
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const out: ExtraSlackMethod[] = [];
  for (const item of data) {
    if (!item || typeof item !== "object") continue;
    const { method, kind, channelParam } = item as Record<string, unknown>;
    if (typeof method !== "string" || refuseExtraMethod(method) || out.some((m) => m.method === method)) continue;
    if (kind === "read") out.push({ method, kind });
    else if (kind === "write" && typeof channelParam === "string" && PARAM_NAME.test(channelParam)) out.push({ method, kind, channelParam });
  }
  return out;
};

/** Every method a turn may call right now, built-in then extra, as the prompt lists them. */
export const allowedMethodNames = (extra: ExtraSlackMethods = []): string[] => {
  const added = extra.filter((m) => !isBuiltIn(m.method));
  return [
    ...SLACK_PROXY_METHODS.read,
    ...added.filter((m) => m.kind === "read").map((m) => m.method),
    ...SLACK_PROXY_METHODS.write,
    ...added.filter((m) => m.kind === "write").map((m) => m.method),
  ];
};

/** What the ticket allows: the channel a write may target (none means read-only) and the thread the turn runs in. */
export type SlackScope = {
  readonly channel?: string;
  readonly threadTs?: string;
  /** The owner started this turn with their own message or command (never merely billed to them). Nobody else's turn may write outside its channel. */
  readonly owner?: boolean;
  /** A fired watch's grant: cross-channel writes into its named targets only, never the owner bit. Ignored when `owner` is set. */
  readonly grant?: WatchGrant;
  /** The `thread_ts` Slack showed for the message a grant's `reactions.add` names (see `needsThreadLookup`); absent when not looked up, failed or none. */
  readonly reactedThreadTs?: string;
  /**
   * The one extra post the coordinator approved for this watch-fired turn (`extraWriteTarget.ts`): exactly that text, once, into
   * exactly that place. Ignored when `owner` is set.
   */
  readonly extra?: ExtraGrant;
  /**
   * An owner-approved script loop's grant, on a ticket with no channel (a script runs with no turn): a top-level
   * `chat.postMessage` into the loop's approved channels and nothing else (`loopGrantAllows`). Ignored when the ticket has a channel.
   */
  readonly loopGrant?: LoopGrant;
};

/**
 * Writes that act in a thread, with the parameter that names it: the ones that post a new message (a turn running in a
 * thread that forgets it lands a top-level message instead) and `assistant.threads.setTitle` (Slack needs the thread to title).
 */
const THREADED_WRITES: Readonly<Record<string, string>> = {
  "chat.postMessage": "thread_ts",
  "files.completeUploadExternal": "thread_ts",
  "assistant.threads.setTitle": "thread_ts",
};

/** Threaded writes that make no sense at the top level: `thread_ts=none` is refused for them, never stripped. */
const THREAD_REQUIRED: ReadonlySet<string> = new Set(["assistant.threads.setTitle"]);

/** `thread_ts=none` asks for a deliberate top-level post; the proxy strips it, Slack never sees it (a write that needs a thread refuses it). */
export const TOP_LEVEL_THREAD = "none";

export type SlackCallCheck =
  | {
      readonly ok: true;
      readonly method: string;
      readonly params: Readonly<Record<string, string>>;
      /** Set on an owner's `chat.update` outside the turn's channel: the proxy must first confirm the bot wrote this message. */
      readonly ownMessageIn?: { readonly channel: string; readonly ts: string };
      /** Set on an owner's channel-scoped write (not `chat.update`) outside the turn's channel: the proxy logs it, method and target channel. */
      readonly crossChannel?: true;
      /** Set with `crossChannel` when a watch's grant (not the owner bit) let it through: the id of that watch, for the log. */
      readonly viaWatch?: number;
      /**
       * Set with `crossChannel` when the turn's one approved extra post (`SlackScope.extra`) let it through: the id of the watch.
       * The proxy must take the grant before the call (single use) and send these params as they are (no mention rewriting).
       */
      readonly viaExtra?: number;
      /** Set with `crossChannel` when a script loop's grant (`SlackScope.loopGrant`) let it through: the id of that loop, for the log. */
      readonly viaLoop?: number;
    }
  | { readonly ok: false; readonly status: 400 | 403; readonly error: string };

/** One call carries no more than this, which keeps a runaway loop from posting a book. */
export const MAX_PARAMS_BYTES = 1_000_000;

const METHOD_NAME = /^[a-zA-Z][a-zA-Z0-9.]{0,63}$/;

const refuse = (status: 400 | 403, error: string): SlackCallCheck => ({ ok: false, status, error });

/** Strings, numbers and booleans become form values; anything else is not a Slack form parameter. */
const toParams = (raw: unknown): Record<string, string> | undefined => {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  let bytes = 0;
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") return undefined;
    const text = String(value);
    bytes += name.length + text.length;
    if (bytes > MAX_PARAMS_BYTES) return undefined;
    out[name] = text;
  }
  return out;
};

/**
 * Is this message one of the bot's own approval notices (a learning, loop,
 * command approval, access request or cloudwatch request)? Answered from what
 * the bot stored when it posted them, so no Slack read is needed per call.
 */
export type IsNotice = (channel: string, ts: string) => boolean;

/** Decide whether this call may go to Slack. Never throws. */
export const checkSlackCall = (
  method: unknown,
  rawParams: unknown,
  scope: SlackScope,
  isNotice?: IsNotice,
  extra: ExtraSlackMethods = [],
): SlackCallCheck => {
  if (typeof method !== "string" || !METHOD_NAME.test(method)) return refuse(400, "method is required");
  // The built-ins decide first; an extra only matters for a method they do not know, and only if it still passes the name rules.
  const added = isBuiltIn(method) || refuseExtraMethod(method) ? undefined : extra.find((m) => m.method === method);
  const isRead = READ_METHODS.has(method) || added?.kind === "read";
  const isWrite = Object.hasOwn(WRITE_METHODS, method) || added?.kind === "write";
  if (!isRead && !isWrite) {
    return refuse(403, `method_not_allowed: ${method} is not one of the Slack methods a turn may call`);
  }
  const params = toParams(rawParams);
  if (!params) return refuse(400, "params must be an object of strings (blocks and files are JSON strings)");
  for (const name of Object.keys(params)) {
    if (!PARAM_NAME.test(name)) return refuse(400, `invalid parameter name: ${name}`);
    // The bot's own token is added on its side; a caller-supplied one is never wanted.
    if (name === "token") return refuse(403, "param_not_allowed: token");
  }
  if (isRead) {
    // The directory of public channels, not a listing of DMs and private groups.
    if (method === "conversations.list" && params.types !== undefined && params.types !== "public_channel") {
      return refuse(403, "param_not_allowed: conversations.list may only list public_channel");
    }
    return { ok: true, method, params };
  }
  if (!scope.channel) {
    // An approved script loop: one top-level post into a channel the owner approved, nothing else.
    if (scope.loopGrant && loopGrantAllows(scope.loopGrant.targets, method, params)) {
      const rest = { ...params };
      if (rest.thread_ts !== undefined) delete rest.thread_ts;
      return { ok: true, method, params: rest, crossChannel: true, viaLoop: scope.loopGrant.loopId };
    }
    const why = scope.loopGrant
      ? `, and loop #${scope.loopGrant.loopId}'s grant opens only a top-level chat.postMessage into the channels its approval named`
      : "";
    return refuse(403, `read_only_ticket: ${method} writes, and this ticket has no channel${why}`);
  }
  const channelParam = added?.kind === "write" ? added.channelParam : WRITE_METHODS[method];
  const target = channelParam ? params[channelParam] : undefined;
  if (added) {
    // An owner's entry can name the wrong parameter (`channel_id` for a method that takes `channel`), and then the lock below
    // would check nothing. So an extra write also may not carry any other channel-ish parameter that points elsewhere than the
    // one it is locked on (the turn's channel; in an owner's turn the channel that parameter names), and `channels` (a list)
    // is refused outright, as for the built-in upload completion.
    if (params.channels !== undefined) return refuse(403, `param_not_allowed: ${method} may not take channels`);
    const allowed = scope.owner && target ? target : scope.channel;
    for (const name of ["channel", "channel_id"]) {
      if (params[name] !== undefined && params[name] !== allowed) {
        return refuse(403, `channel_not_allowed: ${method} may only act in the channel this turn runs in (${scope.channel})`);
      }
    }
  }
  let ownMessageIn: { channel: string; ts: string } | undefined;
  let crossChannel = false;
  let viaWatch: number | undefined;
  if (channelParam && target !== scope.channel) {
    // The owner's turn only, and a channel id named (not a `U...` user id, which would DM anyone; the shape `post` accepts). A chat.update also needs a message named (whose message it is gets checked
    // against Slack by the proxy); every other channel-scoped write (a post, an upload completion, a reaction, an extra) goes through.
    const asOwner = !!scope.owner && !!target && isChannelId(target) && !(method === "chat.update" && !params.ts);
    // A fired watch's grant: only the three grant methods, only into a target the watch named, never as the owner.
    const asWatch = !scope.owner && !!scope.grant && !!target && isChannelId(target) && grantAllows(scope.grant.targets, method, target, params, scope.reactedThreadTs);
    // The coordinator's one approved extra post: only that text, once, into that place, previews off (a private permalink must not unfold there).
    const extra = !scope.owner && !asWatch && !!scope.extra && !!target && isChannelId(target) && extraAllows(scope.extra, method, target, params) ? scope.extra : undefined;
    if (extra) {
      const sent: Record<string, string> = { channel: target as string, text: params.text ?? "", unfurl_links: "false", unfurl_media: "false" };
      if (extra.target.threadTs) sent.thread_ts = extra.target.threadTs;
      return { ok: true, method, params: sent, crossChannel: true, viaExtra: extra.watchId };
    }
    if (!asOwner && !asWatch) {
      return refuse(403, `channel_not_allowed: ${method} may only act in the channel this turn runs in (${scope.channel})${scope.grant && !scope.owner ? `, or a target watch #${scope.grant.watchId} was set with` : ""}${scope.extra && !scope.owner ? ", or the one post the coordinator approved (exactly that text, once, there)" : ""}`);
    }
    if (asWatch) {
      crossChannel = true;
      viaWatch = scope.grant?.watchId;
    } else if (method === "chat.update") ownMessageIn = { channel: target as string, ts: params.ts as string };
    else crossChannel = true;
  }
  // A notice's buttons decide things, and a notice can sit in a thread the turn runs in: a turn that could rewrite one
  // could relabel a button so the owner's click means something else. The turn's own messages stay editable.
  if (method === "chat.update" && params.ts && isNotice?.(params.channel ?? scope.channel, params.ts)) {
    return refuse(403, "message_not_allowed: chat.update may not rewrite an approval notice, only the turn's own messages");
  }
  // `channels` is the older way to share a file into several places at once.
  if (method === "files.completeUploadExternal" && params.channels !== undefined) {
    return refuse(403, "param_not_allowed: files.completeUploadExternal takes channel_id, never channels");
  }
  const threadParam = THREADED_WRITES[method];
  if (threadParam) {
    const given = params[threadParam]?.trim();
    if (given === TOP_LEVEL_THREAD) {
      if (THREAD_REQUIRED.has(method)) return refuse(400, `thread_ts_required: ${method} titles a thread, so thread_ts=${TOP_LEVEL_THREAD} makes no sense`);
      const rest = { ...params };
      delete rest[threadParam];
      return { ok: true, method, params: rest, ...(crossChannel ? { crossChannel } : {}), ...(viaWatch !== undefined ? { viaWatch } : {}) };
    }
    // Not given (or blank) and the turn runs in a thread: the reply belongs there. An explicit thread_ts is kept as is.
    // Not for a post elsewhere (owner's turn): the turn's thread ts means nothing in another channel, so it lands at the top level.
    if (!given && scope.threadTs && !crossChannel) return { ok: true, method, params: { ...params, [threadParam]: scope.threadTs } };
  }
  return { ok: true, method, params, ...(ownMessageIn ? { ownMessageIn } : {}), ...(crossChannel ? { crossChannel } : {}), ...(viaWatch !== undefined ? { viaWatch } : {}) };
};

/** Calls worth a log line: everything that writes (extra writes too), and a join (visible to the whole channel). */
export const isAuditedMethod = (method: string, extra: ExtraSlackMethods = []): boolean =>
  Object.hasOwn(WRITE_METHODS, method) || method === "conversations.join" || extra.some((m) => m.method === method && m.kind === "write");

/** Where Slack serves a private file from: files.slack.com, or a workspace's files-pri path. */
export const isSlackFileUrl = (raw: unknown): boolean => {
  if (typeof raw !== "string") return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username || url.password || url.port) return false;
  // `url_private` is always /files-pri/ (thumbnails are /files-tmb/); nothing else on the host gets the token.
  if (url.hostname === "files.slack.com") return url.pathname.startsWith("/files-pri/") || url.pathname.startsWith("/files-tmb/");
  return url.hostname.endsWith(".slack.com") && url.pathname.startsWith("/files-pri/");
};
