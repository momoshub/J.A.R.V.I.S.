/**
 * Shared by the Slack adapter's modules: the config and dependency types, the
 * `Incoming` turn, the Slack client seam, the small helpers more than one module
 * needs (`threadKeyOf`, `mutedAway`, `fetchDisplayName`, `idleSession` ...) and
 * `ListenerContext`, what a `register*` function takes from `createSlackApp`.
 * Kept free of imports from its siblings so none of them can form a cycle.
 */
import type { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import type { RespondDeps } from "../../application/respond.ts";
import { SET_SESSION_STATUS, idleSessionArgs } from "../../domain/agentSession.ts";
import { commandLineOf, isKnownCommandLine } from "../../application/commands.ts";
import { toMrkdwn } from "../../domain/slackFormat.ts";
import { toBlockMessage, type Block } from "../../domain/blockKit.ts";
import { isPersonMessage } from "../../domain/acceptedBots.ts";
import type { Transcriber } from "../../application/voiceTranscript.ts";
import { hasAudio, type RawAudioFile } from "../../domain/voiceMessage.ts";
import { hasForward, type RawAttachment } from "../../domain/forwardedMessage.ts";
import { isSpeech } from "../../domain/threadFollow.ts";
import type { ToolPolicy } from "../../domain/toolPolicy.ts";
import type { SelfPosts } from "../../application/selfPosts.ts";
import type { KitBlock, KitElementState } from "../../domain/kitEvents.ts";
import type { KitViewRepo } from "../db/kitViewRepo.ts";
import type { MuteRepo } from "../db/muteRepo.ts";
import type { Streamer } from "./stream.ts";
import type { StatusMessageRepo } from "../db/statusMessageRepo.ts";
import type { InboxContext, InboxReceiver } from "./inboxReceiver.ts";
import type { ConnectionHealth } from "../../domain/connectionHealth.ts";

/** Messages longer than this get a "thinking" step before content streams. */

export type SlackAppConfig = {
  botToken: string;
  appToken: string;
  /** Stream replies live via chat.startStream. Falls back to a single post. */
  streamUpdates: boolean;
  /** The single reply renderer (`RENDERER_V2`): closing reply and stream lifecycle through `domain/replyRender.ts`. Off: as before. */
  rendererV2?: boolean;
  /** Bot display name, for log lines. */
  botName: string;
  /** Live list of labels for the status header and the thinking line (read on every pick so edits apply). */
  thinkingLabels: () => readonly string[];
  /** Silence before a thinking line appears; defaults to THINKING_AFTER_MS. */
  thinkingAfterMs?: number;
  /** How long a clean turn's status message stays after the turn ends; defaults to STATUS_DELETE_DELAY_MS. Tests shorten it. */
  statusDeleteDelayMs?: number;
  /** Least time between two edits of a status message; defaults to STATUS_MIN_INTERVAL_MS. Tests shorten it. */
  statusMinIntervalMs?: number;
  /** Message command prefix (e.g. "X/jarvis") and the Slack slash command name. */
  commandPrefix: string;
  slashCommand: string;
  /**
   * Slack bot ids whose messages are answered as the person they post for
   * (`ACCEPTED_BOT_IDS`). Absent or empty: every bot message is ignored.
   */
  acceptedBotIds?: readonly string[];
  /**
   * How long the socket may stay down before the process gives up on itself.
   * Exposed for tests; production wants the default.
   */
  connectionGraceMs?: number;
  /** How often to check. */
  connectionCheckMs?: number;
  /**
   * What to do when the socket is gone for good. Defaults to exiting, so the
   * supervisor restarts into a fresh connection; tests pass their own.
   */
  onConnectionLost?: (health: ConnectionHealth) => void;
  /**
   * Read envelopes from the gateway's inbox instead of opening a socket here.
   * The gateway then owns the connection and its watchdog, so this process
   * never exits over a deaf socket - restarting it would not fix one.
   */
  inbox?: InboxReceiver;
  /**
   * Turns a voice message's audio clip into text. Absent, a voice message still
   * starts a turn, carrying a note that the audio could not be transcribed.
   */
  transcribe?: Transcriber;
};

export type Deps = RespondDeps & {
  /** Every channel message, first of all (before the mute check): fires the `watch reply` rows waiting on its thread. */
  onMessage?: (m: { channel: string; ts: string; thread_ts?: string; user?: string; bot_id?: string; subtype?: string; text?: string }) => Promise<unknown>;
  /** Optional logger override, mostly for tests. */
  log?: (msg: string) => void;
  /** Modals the brain stored, opened by a `jv:modal:<id>` button. */
  kitViews?: Pick<KitViewRepo, "get">;
  /** The log channel a stop press is reported to; empty or absent: only logged. */
  stopLogChannel?: () => string;
  /** What each turn posted into its own thread itself (via the Slack proxy), to take back a closing reply that only repeats it. */
  selfPosts?: SelfPosts;
  /**
   * The policy the follow gate's model runs on: the pal model, no tools, a
   * short timeout. Absent, the gate is off and followed threads behave as
   * they did before it existed.
   */
  gatePolicy?: () => ToolPolicy;
  /**
   * Where a turn's status message (its tool steps) is recorded while it is up,
   * so a boot can sweep one a dead process left behind. Absent: not recorded.
   */
  statusMessages?: StatusMessageRepo;
};

/** The slice of the Slack WebClient the handler needs (kept minimal for testing). */
export type SlackClient = {
  users: { info: (a: { user: string }) => Promise<unknown> };
  chatStream: (args: Record<string, unknown>) => Streamer;
  /** Optional so a test fake need not have it; the real client always does. */
  apiCall?: (method: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Optional so a test fake need not have it; the real client always does. Without it a self-post cannot get its footer. */
  conversations?: {
    replies: (a: Record<string, unknown>) => Promise<{ messages?: { ts?: string; text?: string; blocks?: Record<string, unknown>[] }[] }>;
  };
  chat: {
    update: (a: Record<string, unknown>) => Promise<unknown>;
    /** Optional so a test fake need not have it; the real client always does. Without it a turn shows no status message. */
    postMessage?: (a: Record<string, unknown>) => Promise<unknown>;
    /** Optional so a test fake need not have it; the real client always does. */
    delete?: (a: Record<string, unknown>) => Promise<unknown>;
  };
};

/** A raw Slack message payload, enough to decide whether to handle it. */
export type RawMessage = {
  channel_type?: string;
  user?: string;
  text?: string;
  subtype?: string;
  bot_id?: string;
  /** Attachments; a voice message is a clip here with no text. */
  files?: RawAudioFile[];
  /** A forwarded message lives here; `text` is only what the person typed beside it. */
  attachments?: RawAttachment[];
  /** Set when the DM is a reply inside a thread; absent on a top-level message. */
  thread_ts?: string;
};

/**
 * A slash command's ephemeral answer. A reply carrying Block Kit (`sys`) goes
 * out as its blocks with its own words as `text`; anything else as it was.
 */
export const slashReply = (
  text: string,
): { response_type: "ephemeral"; text: string; blocks?: Block[] } => {
  const rich = toBlockMessage(text, toMrkdwn);
  return rich ? { response_type: "ephemeral", text: rich.plain ?? rich.text, blocks: rich.blocks } : { response_type: "ephemeral", text };
};

/**
 * The thread a message belongs to: its parent when it is a reply, otherwise
 * itself. This is the key the bot's memory is scoped by, so getting it wrong
 * either splits one conversation apart or merges two that are unrelated.
 */
export const threadKeyOf = (m: { ts: string; thread_ts?: string }): string => m.thread_ts ?? m.ts;

/**
 * Is this person's message in a muted thread, and not a command? Then it is
 * dropped before anything starts: no turn, no reaction, no placeholder. A
 * known command is let through so `mute off` works from inside the thread.
 * Only person-originated intake asks: the bot's own work (a watch handing the
 * thread back, a loop, a tell) never passes through here.
 */
export const mutedAway = (
  mutes: Pick<MuteRepo, "isMuted"> | undefined,
  prefix: string,
  channel: string,
  threadTs: string,
  text: string,
): boolean => {
  if (mutes?.isMuted(channel, threadTs) !== true) return false;
  // Only a REAL command: the legacy `!` prefix is wide ("!!! prod is down"),
  // and an unknown command would be answered with a "do not recognise" reply.
  const line = commandLineOf(text, prefix);
  return line === undefined || !isKnownCommandLine(line);
};

/**
 * Only plain human DMs: reject bot echoes, edits/joins (subtypes) and non-DM
 * channels. An allowlisted bot posting for a person (`isPersonMessage`) is
 * that person, so its DM passes.
 */
export const shouldHandleDm = (m: RawMessage, acceptedBotIds: readonly string[] = [], ownUserId?: string): boolean =>
  isSpeech(m.subtype) && isPersonMessage(m, acceptedBotIds, ownUserId) && (!!m.text || hasAudio(m.files) || hasForward(m.attachments)) && m.channel_type === "im";

/** Best-effort display name lookup; never throws, worst case returns undefined. */
export const fetchDisplayName = async (client: SlackClient, userId: string): Promise<string | undefined> => {
  try {
    const res = (await client.users.info({ user: userId })) as {
      user?: { profile?: { display_name?: string; real_name?: string }; real_name?: string; name?: string };
    };
    const p = res.user?.profile;
    return p?.display_name || p?.real_name || res.user?.real_name || res.user?.name || undefined;
  } catch {
    return undefined;
  }
};

/** How long a `usergroups.list` answer (or a failure of it) is kept: groups are renamed rarely, and a missing scope should not be retried per message. A group created or renamed inside the window stays bare or keeps its old handle until it ends. */
export const GROUP_NAMES_TTL_MS = 10 * 60 * 1000;

/**
 * Handle (without `@`) of every user group, from ONE `usergroups.list`. Never throws: a missing
 * `usergroups:read` scope or any other failure gives an empty map and says why through `log`, so a
 * group stays a bare id and no name is guessed.
 */
export const fetchGroupHandles = async (client: SlackClient, log: (msg: string) => void): Promise<ReadonlyMap<string, string>> => {
  try {
    if (!client.apiCall) return new Map();
    const res = (await client.apiCall("usergroups.list", {})) as { ok?: boolean; error?: string; usergroups?: { id?: string; handle?: string }[] };
    if (res.ok === false) throw new Error(res.error ?? "not ok");
    return new Map((res.usergroups ?? []).flatMap((g) => (g.id && g.handle ? [[g.id, g.handle] as const] : [])));
  } catch (e) {
    const why = e instanceof Error ? e.message : String(e);
    log(`usergroups.list failed (${why}${/missing_scope/.test(why) ? ": the Slack app needs the usergroups:read scope" : ""}); user groups stay bare ids`);
    return new Map();
  }
};

/** The slice of Bolt's slash-command listener args we use. */
export type SlashArgs = {
  command: {
    channel_id: string;
    user_id: string;
    user_name?: string;
    text?: string;
    /** Only a slash command and a button click carry one, and a modal needs it. */
    trigger_id?: string;
  };
  ack: () => Promise<unknown>;
  respond: (msg: { response_type?: "ephemeral" | "in_channel"; text: string; blocks?: Block[] }) => Promise<unknown>;
  /** Bolt's WebClient. Narrowed at the one call site that needs views.open. */
  client: unknown;
};

/** The one WebClient method used outside the streaming seam. */
export type ViewOpener = { views: { open: (a: Record<string, unknown>) => Promise<unknown> } };

/** The slice of Bolt's action payload we use (kept minimal for testing). */
export type ApprovalArgs = {
  ack: () => Promise<unknown>;
  body: { user?: { id?: string }; channel?: { id?: string }; message?: { ts?: string } };
  action: { action_id?: string; value?: string };
};

/** The slice of a block-actions payload needed to open a modal from a button. */
export type ModalButtonArgs = {
  ack: () => Promise<unknown>;
  body: { user?: { id?: string }; trigger_id?: string };
  action: { value?: string };
  client: ViewOpener;
};

/** A menu press: a button, or a pick from the command select. */
export type MenuArgs = {
  ack: () => Promise<unknown>;
  body: {
    user?: { id?: string };
    channel?: { id?: string };
    message?: { ts?: string; thread_ts?: string };
    trigger_id?: string;
  };
  action: { action_id?: string; value?: string; selected_option?: { value?: string } };
  client: ViewOpener;
};

/** The slice of a view_submission payload we use. */
export type ViewArgs = {
  ack: (res?: Record<string, unknown>) => Promise<unknown>;
  body: { user?: { id?: string } };
  view: {
    private_metadata?: string;
    state?: { values?: Record<string, Record<string, { value?: string | null }>> };
  };
};

/** A press on an element the brain posted (`jv:` action id), anywhere. */
export type KitActionArgs = {
  ack: () => Promise<unknown>;
  body: {
    user?: { id?: string };
    trigger_id?: string;
    channel?: { id?: string };
    message?: { ts?: string; thread_ts?: string; text?: string; blocks?: KitBlock[] };
    /** What the message's stateful elements hold at the press. */
    state?: { values?: Record<string, Record<string, KitElementState>> };
    /** Set when the element sits inside a modal rather than on a message. */
    view?: { private_metadata?: string; title?: { text?: string } };
  };
  action: KitElementState & { action_id?: string; block_id?: string; action_ts?: string; text?: { text?: string } };
  client: unknown;
  context?: InboxContext & { teamId?: string };
};

/** A submitted or closed modal the brain built (`jv:` callback id). */
export type KitViewArgs = {
  ack: () => Promise<unknown>;
  body: { type?: string; user?: { id?: string } };
  view: {
    callback_id?: string;
    private_metadata?: string;
    title?: { text?: string };
    state?: { values?: Record<string, Record<string, KitElementState>> };
  };
  client: unknown;
  context?: InboxContext & { teamId?: string };
};

/** The two WebClient calls the Block Kit listeners make. */
export type KitClient = {
  chat: {
    postMessage: (a: Record<string, unknown>) => Promise<unknown>;
    update?: (a: Record<string, unknown>) => Promise<unknown>;
    postEphemeral?: (a: Record<string, unknown>) => Promise<unknown>;
  };
  conversations?: {
    replies: (a: Record<string, unknown>) => Promise<{ messages?: { ts?: string; user?: string; bot_id?: string; subtype?: string }[] }>;
  };
  views: {
    open: (a: Record<string, unknown>) => Promise<unknown>;
    push: (a: Record<string, unknown>) => Promise<unknown>;
  };
};

/** What Slack said when it refused a view, detailed enough to fix it from. */
export const slackRefusal = (err: unknown): string => {
  const data = (err as { data?: { error?: string; response_metadata?: { messages?: string[] } } }).data;
  const detail = data?.response_metadata?.messages?.join("; ");
  const base = data?.error ?? (err instanceof Error ? err.message : String(err));
  return detail ? `${base} (${detail})` : base;
};

/**
 * A ts for a turn that no Slack message carries. The trigger is matched
 * against the thread's history by ts, so reusing the pressed message's own
 * ts would make the turn read that message instead of the press.
 */
export const syntheticTs = (now = Date.now()): string => (now / 1000).toFixed(6);

export type Incoming = {
  channelId: string;
  userId: string;
  teamId?: string;
  text: string;
  /** Thread to reply in. Streaming requires one, so we always anchor to a ts. */
  threadTs: string;
  /** ts of this message itself, so the bot can react to it later. */
  messageTs: string;
  client: SlackClient;
  /** An untagged reply under a thread this bot started. */
  following?: boolean;
  /** Posted by an allowlisted bot with the person's user token: the turn's context marks it "via bot". */
  viaBot?: boolean;
  /** A person tagged the bot in this message (`app_mention`). */
  mentioned?: boolean;
  /**
   * What `text` carries was typed by a person and came in as a Slack message event (a tag, a DM, a followed thread's reply or
   * batch). Not set for a turn the bot builds from a button press, a reaction or an approved replay; only a typed one is
   * handed on as `humanMessages`, which is what the linked-thread relay reads.
   */
  typed?: boolean;
  /**
   * The messages a followed thread buffered, oldest first, when the turn is
   * for several at once. `text`, `userId` and `messageTs` are the newest's.
   */
  batch?: readonly { userId: string; text: string; messageTs: string }[];
  /** Set when it came from the gateway inbox: which row, and which attempt at it. */
  inbox?: { rowId: number; attempt: number };
  say: (msg: { text: string; blocks?: Block[]; thread_ts?: string; reply_broadcast?: boolean }) => Promise<unknown>;
};

/**
 * Put a thread's agent session back to idle. Best effort: a session Slack no
 * longer knows, or an old workspace without the method, must not fail a turn.
 */
export const idleSession = async (
  client: Pick<SlackClient, "apiCall">,
  channel: string,
  threadTs: string,
  log: (m: string) => void,
): Promise<void> => {
  try {
    await client.apiCall?.(SET_SESSION_STATUS, idleSessionArgs(channel, threadTs));
  } catch (err) {
    log(`${SET_SESSION_STATUS} failed for ${channel}:${threadTs}: ${err instanceof Error ? err.message : String(err)}`);
  }
};

/** What a listener module takes from `createSlackApp`'s closure. */
export type ListenerContext = {
  app: App;
  config: SlackAppConfig;
  deps: Deps;
  log: (msg: string) => void;
  handle: (msg: Incoming) => Promise<void>;
  asClient: (client: WebClient) => SlackClient;
};
