/**
 * Slack adapter (Socket Mode).
 *
 * Listens for direct messages and @-mentions, turns a Slack event into a neutral
 * `InboundMessage`, and hands it to `respond`. When streaming is enabled and the
 * brain supports it, the reply streams live via Slack's text-streaming API with
 * tool calls shown as a task timeline; otherwise it posts once. No business
 * logic lives here.
 */
// TODO(split): big file, deliberately not refactored in one go. Rule: split the part you
//   touch into its own module; the markers below name where each section should go.
import { createLabelPicker } from "../../domain/thinkingLabels.ts";
import { App } from "@slack/bolt";
import type { WebClient } from "@slack/web-api";
import { respond, type RespondDeps } from "../../application/respond.ts";
import { decideAccessRequest, type ReplayRequest } from "../../application/accessRequests.ts";
import { actOnMessageReaction, messageActionFor } from "../../application/messageReactions.ts";
import { APPROVE_ACTION, decideCommandApproval, REJECT_ACTION } from "../../application/commandLimits.ts";
import { decideCloudwatch } from "../../application/cloudwatch.ts";
import { decideLoop } from "../../application/loopApproval.ts";
import { LOOP_ACTION_PREFIX } from "../../domain/loop.ts";
import { decideLearningPress } from "../../application/learningApproval.ts";
import { bugPressNotice, decideBugReportPress, type BugReportApprovalDeps } from "../../application/bugReportApproval.ts";
import { BUG_REPORT_ACTION_PREFIX } from "../../domain/bugReport.ts";
import { decideCoordinatorPress, coordinatorPressNotice, type CoordinatorApprovalDeps } from "../../application/coordinatorApproval.ts";
import { COORDINATOR_ACTION_PREFIX, LEGACY_ACTION_PREFIX, isCoordinatorAction } from "../../domain/coordinator.ts";
import { REVIEW_RUN_ACTION_PREFIX } from "../../domain/reviewIdentity.ts";
import { decideReviewRunPress, reviewRunPressNoticeOf, type ReviewRunApprovalDeps } from "../../application/reviewRunApproval.ts";
import { LEARNING_ACTION_PREFIX, refusalText } from "../../domain/learning.ts";
import { HARVEST_ACTION_PREFIX } from "../../domain/harvest.ts";
import { decideSkillDraftPress, draftPressNotice } from "../../application/learningHarvest.ts";
import { CODE_ACTION_PREFIX } from "../../domain/cloudwatch.ts";
import { forHowLong, mayStopRun } from "../../domain/runControl.ts";
import { streamsToClose } from "../../application/runRegistry.ts";
import {
  AGENT_SESSION_STOPPED,
  SET_SESSION_STATUS,
  idleSessionArgs,
  mayIdleSession,
  type AgentSessionStoppedEvent,
  planSessionStop,
  sessionStopIgnoredLog,
  sessionStopIgnoredNotice,
  sessionStoppedLog,
} from "../../domain/agentSession.ts";
import {
  decodeRequest,
  submitClaudeToken,
  TOKEN_ACTION,
  TOKEN_BLOCK,
  TOKEN_INPUT,
  TOKEN_VIEW,
} from "../../application/claudeTokens.ts";
import {
  decodeTotpRequest,
  submitTotpSecret,
  TOTP_ACTION,
  TOTP_BLOCK,
  TOTP_INPUT,
  TOTP_VIEW,
} from "../../application/totp.ts";
import { tokenGuide, tokenHint, TOKEN_PREFIX } from "../../domain/claudeToken.ts";
import { bookOf, commandLineOf, dispatchCommand, isKnownCommandLine, listCommandInfo } from "../../application/commands.ts";
import {
  clip,
  decodeMenuRequest,
  encodeMenuRequest,
  MENU_BLOCK,
  MENU_INPUT,
  MENU_RUN_PATTERN,
  MENU_SELECT_ACTION,
  MENU_VIEW,
  needsArguments,
} from "../../domain/commandMenu.ts";
import { annotateGroups, annotateMentions, extractGroupIds, extractMentionIds, hasContent } from "../../domain/mentions.ts";
import { isTimeout } from "../../domain/threadSession.ts";
import { toMrkdwn } from "../../domain/slackFormat.ts";
import { MAX_BLOCKS, readableText, toBlockMessage, type Block } from "../../domain/blockKit.ts";
import { createBotLoopGuard, isAcceptedBot, isPersonMessage } from "../../domain/acceptedBots.ts";
import { textWithVoice, type Transcriber } from "../../application/voiceTranscript.ts";
import { hasAudio, type RawAudioFile } from "../../domain/voiceMessage.ts";
import { couldFollowThread, followVerdict, isOneOnOneThread, isSpeech, startsAutoFollow } from "../../domain/threadFollow.ts";
import {
  formatBatchInput,
  gateRoute,
  takesOverBatch,
  gateSettings,
  GATE_CONTEXT_LINES,
  leastPrivilegedAuthor,
  type GateContextLine,
} from "../../domain/followGate.ts";
import { rankOf as roleRank } from "../../domain/roles.ts";
import { seededBook } from "../../domain/roleSeed.ts";
import { decideAccess } from "../../domain/access.ts";
import { can } from "../../domain/roles.ts";
import { PERM } from "../../domain/permissions.ts";
import { opensWithBotTag, reviewRequestIn } from "../../domain/reviewRequest.ts";
import { createFollowGate } from "../../application/followGate.ts";
import { createGateModel } from "../../application/followGateModel.ts";
import type { ToolPolicy } from "../../domain/toolPolicy.ts";
import { unfollowOnReaction } from "../../application/followReaction.ts";
import { collapsedBlocks } from "../../domain/collapseSteps.ts";
import { usageFooter } from "../../domain/usageFooter.ts";
import { footerLine, footerUpdate, signedText, SIGNATURES, withFooter } from "../../domain/messageFooter.ts";
import { isSilenceNote } from "../../domain/silence.ts";
import { closingReply, hasKeepMarker, replaceableSelfPost, stripKeepMarker } from "../../domain/selfPost.ts";
import type { SelfPosts } from "../../application/selfPosts.ts";
import {
  decodeKitMeta,
  describeAction,
  describeClosed,
  describeSubmission,
  elementValue,
  castVote,
  describeVote,
  hasLiveKit,
  isSettled,
  isSubmit,
  isVote,
  submitRefusal,
  voteSubmitters,
  KIT_PATTERN,
  locksOnPress,
  modalIdOf,
  pickedLabel,
  picksOf,
  pressedNote,
  repliedNote,
  retireKit,
  snapsBack,
  snapBackBlocks,
  submittedNote,
  voteLines,
  waitsForButton,
  prepareModal,
  stateLines,
  type KitBlock,
  type KitElementState,
  type KitThread,
} from "../../domain/kitEvents.ts";
import type { KitViewRepo } from "../db/kitViewRepo.ts";
import type { MuteRepo } from "../db/muteRepo.ts";
import { createSlackStream, STREAM_CHAR_BUDGET, type Streamer } from "./stream.ts";
import { createStatusMessage, type StatusMessage } from "./statusMessage.ts";
import type { StatusMessageRepo } from "../db/statusMessageRepo.ts";
import type { InboxContext, InboxReceiver } from "./inboxReceiver.ts";
import {
  CONNECTION_GRACE_MS,
  describeConnection,
  shouldGiveUp,
  type ConnectionHealth,
  type ConnectionState,
} from "../../domain/connectionHealth.ts";
import { ignoreQuietly, logAndIgnore } from "../../application/ignoredError.ts";

/** Messages longer than this get a "thinking" step before content streams. */

export type SlackAppConfig = {
  botToken: string;
  appToken: string;
  /** Stream replies live via chat.startStream. Falls back to a single post. */
  streamUpdates: boolean;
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

type Deps = RespondDeps & {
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
  isSpeech(m.subtype) && isPersonMessage(m, acceptedBotIds, ownUserId) && (!!m.text || hasAudio(m.files)) && m.channel_type === "im";

/** Best-effort display name lookup; never throws, worst case returns undefined. */
const fetchDisplayName = async (client: SlackClient, userId: string): Promise<string | undefined> => {
  try {
    const res = (await client.users.info({ user: userId })) as {
      user?: { profile?: { display_name?: string; real_name?: string }; real_name?: string };
    };
    const p = res.user?.profile;
    return p?.display_name || p?.real_name || res.user?.real_name || undefined;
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
type SlashArgs = {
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
type ViewOpener = { views: { open: (a: Record<string, unknown>) => Promise<unknown> } };

/** The slice of Bolt's action payload we use (kept minimal for testing). */
export type ApprovalArgs = {
  ack: () => Promise<unknown>;
  body: { user?: { id?: string }; channel?: { id?: string }; message?: { ts?: string } };
  action: { action_id?: string; value?: string };
};

/** The slice of a block-actions payload needed to open a modal from a button. */
type ModalButtonArgs = {
  ack: () => Promise<unknown>;
  body: { user?: { id?: string }; trigger_id?: string };
  action: { value?: string };
  client: ViewOpener;
};

/** A menu press: a button, or a pick from the command select. */
type MenuArgs = {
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
type ViewArgs = {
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
type KitClient = {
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
const slackRefusal = (err: unknown): string => {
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
const syntheticTs = (now = Date.now()): string => (now / 1000).toFixed(6);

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
 * Build the transport-agnostic message handler. Exported so it can be tested
 * with fake clients/streamers without standing up a real Slack connection.
 */
// TODO(split): move createHandler (message intake) to src/infrastructure/slack/handler.ts
export const createHandler =
  (config: SlackAppConfig, deps: Deps, log: (msg: string) => void) => {
  // Cache resolved display names across messages for this connection.
  const nameCache = new Map<string, string | undefined>();
  const resolveName = async (client: SlackClient, id: string): Promise<string | undefined> => {
    if (nameCache.has(id)) return nameCache.get(id);
    const name = await fetchDisplayName(client, id);
    nameCache.set(id, name);
    return name;
  };
  // User-group handles, one `usergroups.list` kept for GROUP_NAMES_TTL_MS (a failure too).
  let groups: { at: number; handles: ReadonlyMap<string, string> } | undefined;
  const groupHandles = async (client: SlackClient): Promise<ReadonlyMap<string, string>> => {
    if (groups && Date.now() - groups.at < GROUP_NAMES_TTL_MS) return groups.handles;
    const handles = await fetchGroupHandles(client, log);
    groups = { at: Date.now(), handles };
    return handles;
  };
  // Annotate every `<@ID>` and `<!subteam^ID>` in the text with the resolved name for the model.
  const annotate = async (client: SlackClient, text: string): Promise<string> => {
    await Promise.all(extractMentionIds(text).map((id) => resolveName(client, id)));
    const named = annotateMentions(text, (id) => nameCache.get(id));
    if (extractGroupIds(named).length === 0) return named;
    const handles = await groupHandles(client);
    return annotateGroups(named, (id) => handles.get(id));
  };

  return async (msg: Incoming): Promise<void> => {
    // Also here, not only at the intake: a batch the follow gate buffered
    // before the mute, a button press and a reaction all arrive this way.
    if (mutedAway(deps.mutes, config.commandPrefix, msg.channelId, msg.threadTs, msg.text)) {
      log(`mute drop channel=${msg.channelId} thread=${msg.threadTs} user=${msg.userId}`);
      return;
    }
    // The owner writing to the coordinator (a reply under one of its messages, or a message that opens with its name, in their
    // DM) is answered by the coordinator itself, on its own session and signed with its name, not by a normal thread turn.
    // Only what a person typed counts: no followed thread's chatter, no bot's message, no command line (a command typed there is a command).
    if (msg.typed && !msg.following && !msg.viaBot && !msg.batch?.length && deps.coordinator && commandLineOf(msg.text, config.commandPrefix) === undefined) {
      const took = await deps.coordinator
        .chat({ channelId: msg.channelId, userId: msg.userId, threadTs: msg.threadTs, messageTs: msg.messageTs, text: msg.text, ...(msg.inbox ? { inboxRowId: msg.inbox.rowId } : {}) })
        .catch((e: unknown) => {
          log(`coordinator chat failed, the message goes to the normal bot: ${e instanceof Error ? e.message : String(e)}`);
          return false;
        });
      if (took) {
        log(`coordinator chat user=${msg.userId} channel=${msg.channelId} thread=${msg.threadTs}`);
        return;
      }
    }
    const displayName = await resolveName(msg.client, msg.userId);
    const batched = msg.batch && msg.batch.length > 1 ? msg.batch : undefined;
    // One input for the whole batch, in order, each line under its author.
    const text = batched
      ? formatBatchInput(
          await Promise.all(
            batched.map(async (b) => ({
              author: (await resolveName(msg.client, b.userId)) ?? `<@${b.userId}>`,
              text: await annotate(msg.client, b.text),
            })),
          ),
        )
      : await annotate(msg.client, msg.text);

    // When following, held until the turn is plainly working: most of those
    // say nothing, and a stream opened up front is in the channel before
    // anyone can check it is not a note about staying quiet.
    let streamOpened = false;
    // True when the stream opened after this turn's run was already untracked,
    // so the registry never saw it and the finally below has to say so.
    let openedUntracked = false;
    // One picker per turn: each status update shows a random label, never the one just shown.
    const pickLabel = createLabelPicker(config.thinkingLabels);
    // The thinking line's own title (shown only when no status message carries the placeholder): its pick is independent.
    const pickThinking = createLabelPicker(config.thinkingLabels);
    // The turn's tool steps: one message of their own in the thread, apart from
    // the answer's stream. Posted when the first step is worth showing, deleted
    // (or collapsed to its failures) when the turn ends.
    // Set once the status message is up: the session is then `processing` (Slack draws its stop button),
    // which a turn that only runs tools would otherwise never be, as no stream opens for it.
    let statusBusy = false;
    let statusBusyCall: Promise<unknown> | undefined;
    const status: StatusMessage | undefined =
      config.streamUpdates && msg.client.chat.postMessage
        ? createStatusMessage({
            label: pickLabel,
            api: {
              post: async (view) => {
                const res = (await msg.client.chat.postMessage?.({
                  channel: msg.channelId,
                  ...(msg.threadTs ? { thread_ts: msg.threadTs } : {}),
                  text: view.text,
                  blocks: view.blocks,
                })) as { ts?: string } | undefined;
                if (res?.ts && msg.threadTs && !statusBusy) {
                  statusBusy = true;
                  // Best effort: a workspace without the method simply has no button during tool-only phases.
                  // Awaited in the `finally` before the session is idled, so it can never land after it.
                  statusBusyCall = msg.client
                    .apiCall?.(SET_SESSION_STATUS, { channel_id: msg.channelId, thread_ts: msg.threadTs, status: "processing" })
                    .catch(ignoreQuietly("mark session processing"));
                }
                return res?.ts;
              },
              update: (ts, view) => msg.client.chat.update({ channel: msg.channelId, ts, text: view.text, blocks: view.blocks }),
              remove: (ts) => msg.client.chat.delete?.({ channel: msg.channelId, ts }) ?? Promise.resolve(),
            },
            ...(deps.statusMessages
              ? {
                  store: {
                    add: (ts: string, at: number) => deps.statusMessages?.add(msg.channelId, ts, at),
                    remove: (ts: string) => deps.statusMessages?.remove(msg.channelId, ts),
                  },
                }
              : {}),
            ...(config.statusDeleteDelayMs !== undefined ? { deleteDelayMs: config.statusDeleteDelayMs } : {}),
            ...(config.statusMinIntervalMs !== undefined ? { minIntervalMs: config.statusMinIntervalMs } : {}),
            log,
          })
        : undefined;
    // The run ticket of this turn, known once it starts: what the turn posted into its thread is keyed by it.
    let runTicketOfTurn: string | undefined;
    const stream = config.streamUpdates
      ? createSlackStream(
          () =>
            msg.client.chatStream({
              channel: msg.channelId,
              thread_ts: msg.threadTs,
              recipient_user_id: msg.userId,
              recipient_team_id: msg.teamId,
            }) as Streamer,
          log,
          {
            ...(status ? { status } : {}),
            // A turn that has posted into its own thread no longer streams its answer live: its closing reply
            // is dropped unless it keeps it, which only the end of the turn tells (see the decision below).
            bufferText: () => runTicketOfTurn !== undefined && (deps.selfPosts?.posts(runTicketOfTurn).length ?? 0) > 0,
            holdUntilWorking: msg.following === true,
            // Remember where the reply is being written, so a crash mid-stream
            // can be tidied up by the next process instead of left half done.
            // And which turn it belongs to, so a stop press closes only the
            // stream of the turn it stopped.
            onOpen: (ts: string) => {
              streamOpened = true;
              if (msg.inbox && config.inbox) config.inbox.recordStream(msg.inbox.rowId, msg.channelId, ts);
              if (deps.runs && !deps.runs.streamOpened(msg.channelId, msg.messageTs, ts)) openedUntracked = true;
            },
          },
        )
      : undefined;

    // Arm a thinking step for streamable, non-command messages. It only appears
    // if the turn is still silent a few seconds in - how long the answer takes
    // is the thing worth reassuring about, and message length never predicted it.
    // Not when following: nobody asked, so nobody is waiting, and a "thinking"
    // card in a channel announces a turn that is quite likely to say nothing.
    // Armed when the turn starts, not on arrival: a message queued behind a
    // running turn would otherwise open its reply above that turn's answer.
    const armThinking =
      stream && deps.llm.stream && !msg.following && commandLineOf(text, config.commandPrefix) === undefined
        ? () => stream.showThinkingAfter(pickThinking(), config.thinkingAfterMs)
        : undefined;

    let turnTicket: string | undefined;
    // Set when the turn's reply is dropped or empty: its steps (failures too) are then deleted, not collapsed.
    let discardStatus = false;
    try {
      const result = await respond(
        deps,
        {
          channelId: msg.channelId,
          slackUserId: msg.userId,
          text,
          displayName,
          threadTs: msg.threadTs,
          messageTs: msg.messageTs,
          viaSlash: false,
          following: msg.following === true,
          ...(msg.viaBot ? { viaBot: true } : {}),
          ...(msg.mentioned ? { mentioned: true } : {}),
          ...(batched ? { batched: true } : {}),
          // what people actually typed, for the linked-thread relay: the buffered batch item by item, else this message
          ...(msg.typed
            ? { humanMessages: msg.batch?.length ? msg.batch : [{ userId: msg.userId, text: msg.text, messageTs: msg.messageTs }] }
            : {}),
          interrupted: (msg.inbox?.attempt ?? 1) > 1,
          ...(msg.inbox ? { inboxRowId: msg.inbox.rowId } : {}),
        },
        stream?.sink,
        armThinking,
        (ticket) => {
          runTicketOfTurn = ticket;
        },
      );
      log(`handled user=${msg.userId} channel=${msg.channelId} kind=${result.kind}`);
      if (result.kind === "reply") turnTicket = result.turn;
      if (result.kind === "ignored") {
        // Queued, dropped, or not for us. Returning here used to leave the
        // armed "thinking" timer to fire a few seconds later into a turn that
        // no longer existed - which is where a busy thread collected a row of
        // placeholder cards that never completed.
        const { emptyTs } = (await stream?.abandon()) ?? {};
        if (emptyTs) await deps.slack?.remove(msg.channelId, emptyTs).catch(ignoreQuietly("remove empty placeholder"));
        // A stopped turn that said nothing has no answer to keep, and a
        // message with no words reads as a blank reply.
        await dropQuiet(msg, stream?.parts.filter((p) => p.ts !== emptyTs && isQuiet(p.text)) ?? [], log);
        return;
      }

      // If the reply streamed successfully, Slack already has it; otherwise post.
      // An empty reply means the command already delivered itself into the thread
      // (e.g. review posts progress + result directly), so post nothing more.
      // Always finish, started or not: an unfired placeholder timer is still
      // armed, and only finishing cancels it.
      const streamed = stream ? await stream.finish() : false;
      const parts = stream?.parts ?? [];
      // A stream that broke may have opened a message it never wrote into. That
      // one is blank, so it goes before the reply is rewritten or posted whole.
      if (!streamed) await dropQuiet(msg, (stream?.orphans ?? []).map((ts) => ({ ts })), log);
      // A turn that posted its answer into this thread itself does not stream a closing reply: the stream stops
      // at its first post (`bufferText`, so nothing of the closing reply is ever shown only to be deleted), and
      // every stream message goes - the narration that streamed before the post - while the messages the turn
      // posted are never touched. Only the posts of THIS turn
      // count (keyed by its run ticket). The turn keeps its reply by putting KEEP_REPLY on a line of it, or
      // implicitly when every post of the turn was only a short progress line (the answer is never swallowed by one).
      // A turn that closed with NO_REPLY is dropped too, even when its stream already shows some narration.
      const posted = result.kind === "reply" && result.turn ? (deps.selfPosts?.posts(result.turn) ?? []) : [];
      const closing = closingReply(result.text, posted);
      // The reply goes into the turn's own thread, so it is signed.
      const footer = footerLine(
        (result.kind === "reply" ? result.by : undefined) ?? SIGNATURES.jarvis,
        stream?.usage ? usageFooter(stream.usage) : undefined,
        result.kind === "reply" ? result.trigger : undefined,
      );
      if (closing.kind === "drop" || isSilenceNote(result.text)) {
        if (closing.kind === "drop" && posted.length > 0 && !isQuiet(result.text)) {
          log(`closing reply dropped, the turn posted its own answer channel=${msg.channelId} thread=${msg.threadTs} length=${result.text.length}`);
        }
        discardStatus = true;
        // The footer would have gone on the closing reply: with the reply dropped, the turn's last own post carries it.
        const last = closing.kind === "drop" ? posted.at(-1) : undefined;
        if (last) await footSelfPost(msg, last.ts, footer, log);
        return dropQuiet(msg, parts, log);
      }
      if (closing.implicit) {
        log(`closing reply kept, the turn's own posts were progress lines channel=${msg.channelId} thread=${msg.threadTs} length=${result.text.length}`);
      }
      const replyText = closing.text;
      const fail = (e: unknown) => log(`collapse failed: ${e instanceof Error ? e.message : String(e)}`);
      // Every text the tidy-up writes goes through here, so the KEEP_REPLY marker never reaches Slack
      // whichever path (single message, merged or split rollover, dead stream) rebuilt it.
      const tidy = (raw: string, withTail: boolean, asWords = false) => {
        const text = stripKeepMarker(raw);
        const tailFooter = withTail ? footer : undefined;
        // `asWords`: Slack refused the blocks, so send what they said - never
        // the raw ```blockkit fence.
        const body = toMrkdwn(asWords ? readableText(text) : text);
        const rich = asWords ? undefined : toBlockMessage(text, toMrkdwn);
        const tail = collapsedBlocks("", undefined, tailFooter);
        // The fence may already hold Slack's 50; the tail must still fit.
        const blocks = rich?.blocks
          ? [...rich.blocks.slice(0, MAX_BLOCKS - tail.length), ...tail]
          : collapsedBlocks(body, undefined, tailFooter);
        return { text: rich?.text ?? body, blocks };
      };
      /**
       * Rewrite a message of this reply. Blocks Slack refuses are retried as
       * their words, so a refused block costs the block, not the footer or the
       * rewrite of the message.
       */
      const updateTidy = (ts: string, text: string, withTail: boolean) =>
        msg.client.chat.update({ channel: msg.channelId, ts, ...tidy(text, withTail) }).catch((e: unknown) => {
          if (!/invalid_blocks|invalid_arguments/.test(e instanceof Error ? e.message : String(e))) throw e;
          log(`rewrite refused, retrying as words: ${e instanceof Error ? e.message : String(e)}`);
          return msg.client.chat.update({ channel: msg.channelId, ts, ...tidy(text, withTail, true) });
        });
      /** Put the whole answer on the first message the stream opened, and drop the rest. */
      const rewriteDeadStream = async (): Promise<boolean> => {
        const [first, ...rest] = parts;
        if (!first) return false;
        const rewritten = await updateTidy(first.ts, replyText, true)
          .then(() => true)
          .catch((e: unknown) => {
            log(`rewrite of dead stream failed: ${e instanceof Error ? e.message : String(e)}`);
            return false;
          });
        if (!rewritten) return false;
        for (const part of rest) {
          await msg.client.chat.delete?.({ channel: msg.channelId, ts: part.ts }).catch(fail);
        }
        return true;
      };
      // KEEP_REPLY (or the implicit keep after progress lines) after exactly one plain text post of the turn: one ask is one message, so the closing reply
      // takes the place of that post (footer included) and the stream messages go. Several posts, a post with
      // blocks, an upload, or an update Slack refuses: the reply is sent as its own message, as before.
      const replaceable = result.kind === "reply" && result.turn && (hasKeepMarker(result.text) || closing.implicit) ? replaceableSelfPost(posted, deps.selfPosts?.uploaded(result.turn) ?? false) : undefined;
      if (replaceable) {
        const replaced = await updateTidy(replaceable.ts, replyText, true)
          .then(() => true)
          .catch((e: unknown) => {
            log(`closing reply could not replace the turn's own post, sending it as a message: ${e instanceof Error ? e.message : String(e)}`);
            return false;
          });
        if (replaced) {
          log(`closing reply replaced the turn's own post channel=${msg.channelId} thread=${msg.threadTs}`);
          return dropQuiet(msg, parts, log);
        }
      }
      // A stream that showed no words - only blocks that came to nothing, or only a note about not
      // replying - must not stay behind as a blank or a "No response
      // requested" message. With nothing worth saying it is taken back, and
      // a real answer that never streamed as text is written onto it instead.
      if (parts.length > 0 && isQuiet(parts.map((p) => p.text).join(""))) {
        if (isQuiet(replyText)) {
          discardStatus = true;
          return dropQuiet(msg, parts, log);
        }
        if (await rewriteDeadStream()) return;
      }
      if (streamed) {
        // The tool steps are not in these messages (they have a status message
        // of their own, ended with the stream), so each message is rebuilt from
        // the part IT showed, and the footer goes on the last one with content.
        // Rewriting the last with the whole answer posted the reply twice.
        // A message left holding nothing is deleted.
        // A reply that rolled over is several messages, and `stream.ts` is
        // only the last. When the whole text fits in one again (a rollover
        // Slack forced early), it is put back together on the first message
        // and the continuations are deleted.
        const joined = parts.map((p) => p.text).join("");
        const [first, ...rest] = parts;
        const merged =
          parts.length > 1 &&
          first !== undefined &&
          joined.length <= STREAM_CHAR_BUDGET &&
          (await updateTidy(first.ts, joined, true)
            .then(() => true)
            .catch((e: unknown) => {
              fail(e);
              return false;
            }));
        if (merged) {
          for (const part of rest) {
            await msg.client.chat.delete?.({ channel: msg.channelId, ts: part.ts }).catch(fail);
          }
        } else if (parts.length === 1 && stream?.ts) {
          // Always rewritten now, not only when there is something to
          // collapse: every message carries its signature footer.
          await updateTidy(stream.ts, replyText, true)
            // A tidy-up that fails must leave the answer exactly as it was.
            .catch(fail);
        } else if (parts.length > 1) {
          const lastWithText = parts.map((p) => p.text.trim() !== "").lastIndexOf(true);
          for (const [i, part] of parts.entries()) {
            if (!part.text.trim()) {
              if (lastWithText >= 0) {
                await msg.client.chat.delete?.({ channel: msg.channelId, ts: part.ts }).catch(fail);
              }
              continue;
            }
            await updateTidy(part.ts, part.text, i === lastWithText).catch(fail);
          }
        }
      } else if (replyText.trim() && !isSilenceNote(replyText)) {
        // The stream died part way - Slack closes one left open for about ten
        // minutes, so a long turn finds it gone at the end - but its message
        // is still there, showing half the reply. Posting the answer as a new
        // message under it read as the reply twice, so it is rewritten instead.
        if (await rewriteDeadStream()) return;
        // The rewrite was refused (a reply past Slack's markdown cap, or a message it no longer
        // edits): the stream's messages hold a partial or blank copy, and the whole post below
        // replaces them - left in place they sit above it and repeat part of it.
        await dropQuiet(msg, parts, log);
        // Converted at the boundary, not merely asked for in the prompt: a rule
        // the model may ignore is not a guarantee, and what it ignores is the
        // one thing the reader sees.
        // A reply carrying a ```blockkit fence posts as blocks, its prose in
        // markdown blocks around them; anything else stays a plain text post.
        // Blocks Slack refuses (`invalid_blocks`) fall back to the plain post.
        // Either way it carries the signature footer.
        const rich = toBlockMessage(replyText, toMrkdwn);
        const extra = { thread_ts: msg.threadTs };
        // A refused signed post still gets the words out, bare.
        const words = rich?.plain ?? toMrkdwn(replyText);
        const bare = () => msg.say({ text: words, ...extra });
        const plain = () => msg.say({ ...signedText(words, footer), ...extra }).catch(bare);
        if (rich) await msg.say({ text: rich.text, blocks: withFooter(rich.blocks, footer), ...extra }).catch(plain);
        else await plain();
      } else {
        // Nothing to say and nothing streamed: no reply, so no steps to explain either.
        discardStatus = true;
      }
    } catch (err) {
      log(`respond failed: ${err instanceof Error ? err.message : String(err)}`);
      // Not `started`: an armed-but-unfired placeholder is the exact case that
      // leaves a stray card behind, and only finishing cancels its timer.
      if (stream) await stream.finish().catch(ignoreQuietly("finish stream after failure"));
      await dropQuiet(msg, stream?.parts.filter((p) => isQuiet(p.text)) ?? [], log);
      // A turn reaped for running long is not a bug, and saying "I hit an error"
      // invites the same question again rather than a narrower one.
      const text = isTimeout(err)
        ? "that one ran past my time limit for a single turn, so I lost it. it usually means I was digging through a lot - ask me again with a narrower scope, or hand it to an Orca worker, which has no such limit"
        : "Sorry, I hit an error handling that. Please try again in a moment.";
      await msg
        .say({ ...signedText(text, footerLine(SIGNATURES.jarvis)), thread_ts: msg.threadTs })
        .catch(() => msg.say({ text, thread_ts: msg.threadTs }))
        .catch(logAndIgnore("error reply to thread"));
    } finally {
      // However the turn ended (reply, failure, abort, ignored after its stream
      // opened): a streamed reply leaves the agent session in `processing`
      // unless told otherwise, and Slack keeps drawing a stop button on it. The
      // registry idles it when the last run of the thread ends (see
      // `onSessionIdle`), which this turn's own `done()` already did unless its
      // stream opened after that.
      if (turnTicket) deps.selfPosts?.clear(turnTicket);
      // The one place the status message ends (`abandon` already discarded it on an ignored turn, and
      // ending twice does nothing): by now it is known whether the reply is kept.
      await status?.end({ discard: discardStatus });
      await statusBusyCall;
      // A stream whose first append failed never reported `onOpen`, yet Slack may
      // already have put the session in `processing` (startStream) and keeps the
      // stop button up: `started` covers that, so a broken stream cannot stick the thread.
      const touched = streamOpened || stream?.started === true || statusBusy;
      if (touched && !deps.runs) await idleSession(msg.client, msg.channelId, msg.threadTs, log);
      else if (openedUntracked || (touched && !streamOpened)) deps.runs?.sessionMayIdle(msg.channelId, msg.threadTs ?? msg.messageTs);
    }
  };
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

/** Nothing a reader would count as a reply: no words, or a note about not replying. */
const isQuiet = (text: string): boolean => !text.trim() || isSilenceNote(text);

/**
 * Put the turn's footer under a message the turn posted itself, when its closing reply (which would have carried
 * it) was dropped. The message is read back for its blocks, so the update keeps them. Nothing here may break the
 * turn: a missing client method, a message that is gone, a footer already there or a refused update is logged and left.
 */
const footSelfPost = async (msg: Incoming, ts: string, line: string, log: (m: string) => void): Promise<void> => {
  const where = `channel=${msg.channelId} thread=${msg.threadTs} ts=${ts}`;
  try {
    const replies = msg.client.conversations?.replies;
    if (!replies) return log(`footer for the turn's own post skipped, no way to read it ${where}`);
    const res = await replies({ channel: msg.channelId, ts: msg.threadTs, latest: ts, oldest: ts, inclusive: true, limit: 10 });
    // `replies` starts at the thread's parent whatever the bounds, so the post is matched by its exact ts, never `messages[0]`
    const post = res.messages?.find((m) => m.ts === ts);
    if (!post) return log(`footer for the turn's own post skipped, message not found ${where}`);
    const update = footerUpdate(post, line);
    if (!update) return log(`footer for the turn's own post skipped, already there or nothing to build on ${where}`);
    await msg.client.chat.update({ channel: msg.channelId, ts, ...update });
    log(`footer added to the turn's own post ${where}`);
  } catch (e) {
    log(`footer for the turn's own post failed: ${e instanceof Error ? e.message : String(e)} ${where}`);
  }
};

/** Delete stream messages that ended up saying nothing. */
const dropQuiet = async (msg: Incoming, parts: readonly { ts: string }[], log: (m: string) => void): Promise<void> => {
  for (const part of parts) {
    await msg.client.chat.delete?.({ channel: msg.channelId, ts: part.ts }).catch((e: unknown) => {
      log(`delete of quiet stream message failed: ${e instanceof Error ? e.message : String(e)}`);
    });
  }
};

/**
 * Block Kit the brain built: any element with a `jv:` action id, and any
 * modal with a `jv:` callback id. Acked at once - Slack shows the person an
 * error after three seconds - and handed to the thread as a turn from
 * whoever pressed, so their role decides what it may do, as if they typed.
 */
// TODO(split): move createKitListeners and retireOpenKit to src/infrastructure/slack/kitListeners.ts
export const createKitListeners = (
  kitViews: Deps["kitViews"],
  handle: (msg: Incoming) => Promise<void>,
  log: (msg: string) => void,
  inboxOf: (context: InboxContext) => Incoming["inbox"] = () => undefined,
  bugReportApproval?: BugReportApprovalDeps,
  reviewRunApproval?: ReviewRunApprovalDeps,
  acceptedBotIds: readonly string[] = [],
  coordinatorApproval?: CoordinatorApprovalDeps,
) => {
  type Context = InboxContext & { teamId?: string };
  const kitTurn = async (client: unknown, context: Context | undefined, userId: string, thread: KitThread, text: string, composed = false) => {
    const web = client as KitClient;
    await handle({
      channelId: thread.channelId,
      userId,
      teamId: context?.teamId,
      inbox: context ? inboxOf(context) : undefined,
      text,
      // A text the bot built (a bug report's brief) is no one's typed message: the turn gets no owner bit.
      ...(composed ? { composed: true } : {}),
      threadTs: thread.threadTs,
      messageTs: syntheticTs(),
      client: client as SlackClient,
      say: (m) => web.chat.postMessage({ channel: thread.channelId, ...m }),
    });
  };

  // The blocks each vote message was last written with, and a queue per
  // message so concurrent picks do not overwrite each other.
  const latestBlocks = new Map<string, KitBlock[]>();
  const queues = new Map<string, Promise<void>>();
  const onMessage = (ts: string, job: () => Promise<void>): Promise<void> => {
    const next = (queues.get(ts) ?? Promise.resolve()).then(job, job);
    queues.set(ts, next);
    void next.finally(() => queues.get(ts) === next && queues.delete(ts));
    return next;
  };

  // Only the thread owner and the person asked may close a vote. Anyone else
  // is told so privately and the vote stays open. A failed lookup refuses too:
  // a vote closed by the wrong person cannot be reopened.
  const maySubmit = async (web: KitClient, by: string, channel: string, threadTs: string, voteTs: string) => {
    let allowed = new Set<string>();
    try {
      const res = await web.conversations?.replies({ channel, ts: threadTs, limit: 200 });
      allowed = voteSubmitters(res?.messages ?? [], threadTs, voteTs, acceptedBotIds);
    } catch (err) {
      log(`kit vote submit check on ${voteTs} failed: ${slackRefusal(err)}`);
    }
    if (allowed.has(by)) return true;
    log(`kit vote submit on ${voteTs} by ${by} refused`);
    await web.chat
      .postEphemeral?.({ channel, user: by, thread_ts: threadTs, text: submitRefusal(allowed) })
      .catch((err: unknown) => log(`kit vote refusal to ${by} failed: ${slackRefusal(err)}`));
    return false;
  };

  /**
   * Approve / Reject on a bug report the bot raised about itself. Decided HERE
   * and never handed to the model (`onKitAction` skips `BUG_REPORT_ACTION_PREFIX`):
   * an owner turn in the owner's DM would pass every check a command could make.
   * Only an approve starts the fix, in the notice's thread, as the owner.
   */
  const onBugReportPress = async ({ ack, body, action, client, context }: KitActionArgs) => {
    await ack();
    const by = body.user?.id;
    const value = action.value;
    if (!by || !value || !bugReportApproval) return;
    try {
      const outcome = await decideBugReportPress(bugReportApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
      });
      log(`bug report press ${outcome.kind} by ${by}`);
      const notice = bugPressNotice(outcome);
      const channel = body.channel?.id;
      if (notice && channel) {
        await (client as KitClient).chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("bug report press notice"));
      }
      if (outcome.kind === "approved") {
        await kitTurn(client, context, by, { channelId: outcome.channel, threadTs: outcome.threadTs }, outcome.brief, true);
      } else if (outcome.kind === "rejected" && outcome.stop) {
        await kitTurn(client, context, by, { channelId: outcome.stop.channel, threadTs: outcome.stop.threadTs }, outcome.stop.brief, true);
      }
    } catch (err) {
      log(`bug report press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /**
   * Approve / Reject on a coordinator blocker. Decided HERE and never handed to the model
   * (`onKitAction` skips `isCoordinatorAction`, the current and the legacy ids): only the owner's press on the latest
   * notice counts, checked in `decideCoordinatorPress`. An approval is stored and the coordinator's next tick acts on it; one about another person
   * (an unblock) is acted on here, in THEIR thread.
   */
  const onCoordinatorPress = async ({ ack, body, action, client, context }: KitActionArgs) => {
    await ack();
    const by = body.user?.id;
    const value = action.value;
    if (!by || !value || !coordinatorApproval) return;
    try {
      const outcome = await decideCoordinatorPress(coordinatorApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
      });
      log(`coordinator press ${outcome.kind} by ${by}`);
      const notice = coordinatorPressNotice(outcome);
      const channel = body.channel?.id;
      if (notice && channel) {
        await (client as KitClient).chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("coordinator press notice"));
      }
      // A blocker about another person: carry on in THEIR thread, as the owner who pressed (an approve),
      // or tell them no in one line (a reject, plain code, no turn).
      if (outcome.kind === "approved" && outcome.unblock) {
        const { channelId, threadTs, brief } = outcome.unblock;
        // The brief carries text a non-owner session wrote (the need and the plan): the turn is no one's typed message, so it runs without the owner bit.
        await kitTurn(client, context, by, { channelId, threadTs }, brief, true);
      } else if (outcome.kind === "rejected" && outcome.unblock) {
        const { channelId, threadTs, notice: text } = outcome.unblock;
        await (client as KitClient).chat
          .postMessage({ channel: channelId, thread_ts: threadTs, text })
          .catch(logAndIgnore("coordinator unblock reject post"));
      }
    } catch (err) {
      log(`coordinator press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  /**
   * Approve / Reject on a review that has no token to run on. Decided HERE and
   * never handed to the model (`onKitAction` skips `REVIEW_RUN_ACTION_PREFIX`):
   * only the owner's press counts, checked in `decideReviewRunPress`.
   */
  const onReviewRunPress = async ({ ack, body, action, client }: KitActionArgs) => {
    await ack();
    const by = body.user?.id;
    const value = action.value;
    if (!by || !value || !reviewRunApproval) return;
    try {
      const outcome = await decideReviewRunPress(reviewRunApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
      });
      log(`review run press ${outcome.kind} by ${by}`);
      const notice = reviewRunPressNoticeOf(outcome);
      const channel = body.channel?.id;
      if (notice && channel) {
        await (client as KitClient).chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("review run press notice"));
      }
    } catch (err) {
      log(`review run press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };

  const onKitAction = async ({ ack, body, action, client, context }: KitActionArgs) => {
    await ack();
    const by = body.user?.id;
    const actionId = action.action_id ?? "";
    if (!by || !actionId) return;
    // Handled in code by their own listener, never a turn for the model.
    if (
      actionId.startsWith(CODE_ACTION_PREFIX) ||
      actionId.startsWith(LOOP_ACTION_PREFIX) ||
      actionId.startsWith(LEARNING_ACTION_PREFIX) ||
      actionId.startsWith(HARVEST_ACTION_PREFIX) ||
      actionId.startsWith(BUG_REPORT_ACTION_PREFIX) ||
      isCoordinatorAction(actionId) ||
      actionId.startsWith(REVIEW_RUN_ACTION_PREFIX)
    ) return;
    const modal = body.view;
    const thread: KitThread | undefined = modal
      ? decodeKitMeta(modal.private_metadata).thread
      : body.channel?.id && body.message?.ts
        ? { channelId: body.channel.id, threadTs: body.message.thread_ts ?? body.message.ts }
        : undefined;
    if (!thread) {
      log(`kit action ${actionId} by ${by}: no thread to route it to`);
      return;
    }

    const modalId = modalIdOf(actionId);
    if (modalId) {
      const stored = kitViews?.get(modalId);
      let refused = stored ? undefined : "that modal is not stored, so there was nothing to open";
      if (stored && body.trigger_id) {
        try {
          const view = prepareModal(stored, modalId, thread);
          // From inside a modal it stacks on top; from a message it opens fresh.
          const web = client as KitClient;
          const args = { trigger_id: body.trigger_id, view };
          await (modal ? web.views.push(args) : web.views.open(args));
          log(`kit modal ${modalId} opened for ${by}`);
          return;
        } catch (err) {
          refused = `Slack refused to open it: ${slackRefusal(err)}`;
        }
      }
      refused ??= "the click carried no trigger_id";
      log(`kit modal ${modalId} for ${by} failed: ${refused}`);
      // Back to the thread, so whoever built it can fix it rather than the
      // person who pressed staring at a button that does nothing.
      await kitTurn(client, context, by, thread, `${describeAction({ userId: by, actionId })} - but ${refused}`);
      return;
    }

    const pressed = body.message;
    const channel = body.channel?.id;
    if (!modal && isSettled(actionId)) {
      // An answered question: the press means nothing now, but a box ticked
      // or unticked on screen has to go back to what was settled.
      if (snapsBack(action.type) && pressed?.ts && pressed.blocks && channel) {
        try {
          await (client as KitClient).chat.update?.({
            channel,
            ts: pressed.ts,
            text: pressed.text ?? "",
            blocks: snapBackBlocks(pressed.blocks),
          });
          log(`kit snap back ${actionId} on ${pressed.ts}`);
        } catch (err) {
          log(`kit snap back ${actionId} on ${pressed.ts} failed: ${slackRefusal(err)}`);
        }
      }
      return;
    }

    // A vote: picks only change the tally on the message, and the turn waits
    // for submit. Presses on one message run one after another, each on the
    // blocks the last one wrote, so two people picking at once both count.
    if (!modal && pressed?.ts && pressed.blocks && channel && isVote(latestBlocks.get(pressed.ts) ?? pressed.blocks)) {
      const ts = pressed.ts;
      const blockId = action.block_id;
      const submit = isSubmit(actionId);
      if (!submit && (action.type !== "button" || !blockId)) return;
      if (submit && !(await maySubmit(client as KitClient, by, channel, thread.threadTs, ts))) return;
      let lines: string[] = [];
      await onMessage(ts, async () => {
        const current = latestBlocks.get(ts) ?? pressed.blocks ?? [];
        const blocks = submit
          ? retireKit(current, submittedNote(by), actionId, picksOf(body.state?.values))
          : castVote(current, blockId ?? "", by, pickedLabel(action) ?? elementValue(action) ?? actionId);
        if (submit) lines = voteLines(current);
        latestBlocks.set(ts, blocks);
        try {
          await (client as KitClient).chat.update?.({
            channel,
            ts,
            text: pressed.text ?? "",
            blocks,
          });
        } catch (err) {
          log(`kit vote ${actionId} on ${ts} failed: ${slackRefusal(err)}`);
        }
      });
      if (submit) {
        latestBlocks.delete(ts);
        await kitTurn(client, context, by, thread, describeVote(by, actionId, lines));
      }
      return;
    }

    // A tick on a checkbox next to a button is not an answer yet: the button
    // is, and its turn reads every pick from the message state.
    if (!modal && waitsForButton(action.type, pressed?.blocks)) return;

    // Settle the question before the turn starts: a turn takes seconds, and a
    // button still live in that gap gets pressed again.
    if (!modal && pressed?.ts && pressed.blocks && channel && locksOnPress(action.type, actionId)) {
      try {
        await (client as KitClient).chat.update?.({
          channel,
          ts: pressed.ts,
          text: pressed.text ?? "",
          blocks: retireKit(pressed.blocks, pressedNote(by, pickedLabel(action)), actionId, picksOf(body.state?.values)),
        });
      } catch (err) {
        log(`kit lock ${actionId} on ${pressed.ts} failed: ${slackRefusal(err)}`);
      }
    }

    await kitTurn(
      client,
      context,
      by,
      thread,
      describeAction({
        userId: by,
        actionId,
        type: action.type,
        value: elementValue(action),
        blockId: action.block_id,
        inModal: modal ? (modal.title?.text ?? "untitled") : undefined,
        state: !modal && action.type === "button" ? stateLines(body.state?.values) : undefined,
      }),
    );
  };

  const onKitView = async ({ ack, body, view, client, context }: KitViewArgs) => {
    await ack();
    const by = body.user?.id;
    const callbackId = view.callback_id ?? "";
    const { thread, own } = decodeKitMeta(view.private_metadata);
    if (!by || !thread) {
      log(`kit view ${callbackId}: no ${by ? "thread" : "user"} to route it to`);
      return;
    }
    const title = view.title?.text;
    const text =
      body.type === "view_closed"
        ? describeClosed({ userId: by, callbackId, title })
        : describeSubmission({ userId: by, callbackId, title, own, fields: stateLines(view.state?.values) });
    await kitTurn(client, context, by, thread, text);
  };

  return { onKitAction, onKitView, onBugReportPress, onReviewRunPress, onCoordinatorPress };
};

/** The calls retiring open questions makes. */
type RetireClient = {
  conversations: {
    replies: (a: Record<string, unknown>) => Promise<{ messages?: (RawMessage & { ts?: string; blocks?: KitBlock[] })[] }>;
  };
  chat: { update: (a: Record<string, unknown>) => Promise<unknown> };
};

/**
 * Someone answered in text instead of pressing: every question of ours still
 * open in the thread is retired, so nobody presses a stale button later.
 * Best effort - a failure here never touches the turn.
 */
export const retireOpenKit = async (
  client: unknown,
  botUserId: string | undefined,
  m: { channel: string; ts: string; thread_ts?: string; user?: string },
  log: (msg: string) => void,
): Promise<number> => {
  if (!botUserId || !m.user || !m.thread_ts || m.thread_ts === m.ts) return 0;
  const web = client as RetireClient;
  try {
    const res = await web.conversations.replies({ channel: m.channel, ts: m.thread_ts, limit: 200 });
    const open = (res.messages ?? []).filter(
      (x) => x.user === botUserId && x.ts && Number(x.ts) < Number(m.ts) && hasLiveKit(x.blocks) && !isVote(x.blocks),
    );
    for (const x of open) {
      await web.chat.update({
        channel: m.channel,
        ts: x.ts,
        text: x.text ?? "",
        blocks: retireKit(x.blocks ?? [], repliedNote(m.user)),
      });
    }
    if (open.length) log(`kit retired ${open.length} open question(s) in ${m.channel}/${m.thread_ts}: answered in text`);
    return open.length;
  } catch (err) {
    log(`kit retire in ${m.channel}/${m.thread_ts} failed: ${slackRefusal(err)}`);
    return 0;
  }
};

/**
 * What a press on Slack's own stop button does: stop the work, close the
 * streams no live run owns, and put the session idle unless a run that was not
 * stopped is still going in the thread. Only the turn's own actor or someone
 * allowed to stop other people's turns (`mayStopRun`, the `stop` command's
 * rule) may stop it: any other press changes nothing - the run goes on, its
 * streams stay open - and the presser is told privately. With nothing running
 * the press still closes streams and idles the session. Exported so it can be
 * tested without Bolt.
 */
export const createSessionStopHandler =
  (deps: Pick<Deps, "runs" | "slack" | "stopLogChannel" | "users" | "ownerSlackId" | "roles">, log: (m: string) => void) =>
  async ({ event, client }: { event: unknown; client: unknown }): Promise<void> => {
    const plan = planSessionStop(event as AgentSessionStoppedEvent);
    if (plan.kind === "ignored") {
      log(`agent session stop ignored: ${plan.why}`);
      return;
    }

    const api = client as { apiCall: (method: string, args: Record<string, unknown>) => Promise<unknown> };
    const logChannel = deps.stopLogChannel?.() ?? "";

    // The same rule as the `stop` command: your own turn, or admin/owner. A
    // press that fails it touches nothing - not the run, not its streams (it is
    // still writing into them), not the session - and is told so, privately.
    const user = decideAccess(plan.by, deps.ownerSlackId, deps.users.get);
    const mayStopOthers = user.allowed && can(bookOf(deps), user.user.role, PERM.stopAny);
    const running = [deps.runs?.current(plan.key)].filter((r) => r !== undefined);
    const refused = running.find((r) => !mayStopRun(r, plan.by, mayStopOthers));
    if (refused) {
      const link = logChannel ? await deps.slack?.permalink?.(plan.channel, plan.threadTs).catch(logAndIgnore("stop log permalink")) : undefined;
      if (logChannel) {
        await deps.slack
          ?.post(
            logChannel,
            sessionStopIgnoredLog(refused, { by: plan.by, channel: plan.channel, threadTs: plan.threadTs, ...(link ? { link } : {}) }, Date.now(), forHowLong),
          )
          .catch(logAndIgnore("stop log post"));
      }
      await (client as Partial<Pick<KitClient, "chat">>).chat
        ?.postEphemeral?.({ channel: plan.channel, user: plan.by, thread_ts: plan.threadTs, text: sessionStopIgnoredNotice(refused) })
        .catch(logAndIgnore("stop ignored notice"));
      log(`agent session stop by ${plan.by} ignored: ${refused.id} is ${refused.actor}'s`);
      return;
    }

    const stopped = deps.runs?.stopThread(plan.key, plan.by);

    // Only the streams of what was stopped (or of nothing): a queued
    // message's reply is in the same session, and Slack names it too.
    const streams = deps.runs ? streamsToClose(deps.runs, plan.streams) : plan.streams;
    let closed = 0;
    for (const ts of streams) {
      try {
        await api.apiCall("chat.stopStream", { channel: plan.channel, ts });
        closed += 1;
      } catch (err) {
        log(`stopStream failed for ${ts}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    // Closing streams does not end the session: only setStatus does, and a
    // press with nothing running (the turn already finished) still has to
    // leave `processing` or the button stays. Not while a run that was NOT
    // stopped is still going in the thread (a queued turn): the run this press
    // just stopped stays in the registry as `stopping` until its turn unwinds,
    // so it must not hold the session open.
    const live = (deps.runs?.inThread(plan.key) ?? []).filter((r) => r.state !== "stopping");
    if (mayIdleSession(live.length)) await idleSession(api, plan.channel, plan.threadTs, log);

    // Nothing goes into the thread: Slack's UI already showed the presser it
    // stopped. The context goes to the log channel, and only when something
    // was actually stopped (a press with nothing running has nothing to say).
    if (stopped && logChannel) {
      const link = await deps.slack?.permalink?.(plan.channel, plan.threadTs).catch(logAndIgnore("stop log permalink"));
      await deps.slack
        ?.post(
          logChannel,
          sessionStoppedLog(stopped, { by: plan.by, channel: plan.channel, threadTs: plan.threadTs, ...(link ? { link } : {}) }, Date.now(), forHowLong),
        )
        .catch(logAndIgnore("stop log post"));
    }
    log(
      `agent session stop by ${plan.by}: ${stopped ? `stopped ${stopped.id}` : "nothing running"}, ${closed}/${streams.length} streams closed (${plan.streams.length - streams.length} kept)`,
    );
  };

export const createSlackApp = (config: SlackAppConfig, deps: Deps) => {
  const log = deps.log ?? ((m: string) => console.log(`[slack] ${m}`));
  const acceptedBotIds = config.acceptedBotIds ?? [];
  // Caps how long two bots may answer each other in one thread; a person writing resets it.
  const botLoops = createBotLoopGuard();
  // Keyed by channel too: thread timestamps are only unique within one.
  const loopKey = (channel: string, threadTs: string): string => `${channel}:${threadTs}`;
  /** An accepted bot's message may be answered unless its thread already ran a full cap of bot turns. */
  const admitBotTurn = (channel: string, threadTs: string, user: string | undefined): boolean => {
    const verdict = botLoops.admit(loopKey(channel, threadTs));
    if (!verdict.ok) log(`bot skip channel=${channel} thread=${threadTs} user=${user}: ${verdict.reason}`);
    return verdict.ok;
  };
  const app = config.inbox
    ? new App({ token: config.botToken, receiver: config.inbox as never })
    : new App({ token: config.botToken, appToken: config.appToken, socketMode: true });
  // Whichever run of a thread ends last idles its agent session, whatever kind
  // of run it was (chat turn, queued turn).
  deps.runs?.onSessionIdle((channel, threadTs) => {
    void idleSession(app.client as unknown as Pick<SlackClient, "apiCall">, channel, threadTs, log);
  });

  // Socket Mode goes deaf silently: the process lives, the supervisor sees it
  // running, and nothing distinguishes "nobody is talking to me" from "I cannot
  // hear anyone". Watch the connection itself and exit if it does not come
  // back, which is the only way KeepAlive can do its job.
  const health: ConnectionHealth = { state: "unknown", since: Date.now() };
  const enter = (state: ConnectionState): void => {
    if (health.state === state) return;
    health.state = state;
    health.since = Date.now();
    log(`socket ${state}`);
  };
  const socket = config.inbox
    ? undefined
    : (app as unknown as { receiver?: { client?: { on?: (e: string, f: () => void) => void } } })
    .receiver?.client;
  if (config.inbox) {
    log("reading the gateway inbox - the socket and its watchdog live in the gateway");
  } else if (socket?.on) {
    socket.on("connected", () => enter("connected"));
    socket.on("connecting", () => enter("connecting"));
    socket.on("reconnecting", () => enter("reconnecting"));
    socket.on("disconnecting", () => enter("disconnected"));
    socket.on("disconnected", () => enter("disconnected"));
    // Any traffic at all proves the socket is carrying events, whatever the
    // state machine believes about itself.
    socket.on("slack_event", () => enter("connected"));
  } else {
    log("socket state is not observable on this Bolt build - the watchdog is off");
  }

  const graceMs = config.connectionGraceMs ?? CONNECTION_GRACE_MS;
  const giveUp =
    config.onConnectionLost ??
    ((h: ConnectionHealth) => {
      log(`giving up: ${describeConnection(h, Date.now())}. Exiting so the supervisor restarts me.`);
      process.exit(1);
    });
  let watchdog: ReturnType<typeof setInterval> | undefined;
  const handle = createHandler(config, deps, log);
  /** Which inbox row a listener is handling, read from Bolt's context. */
  const inboxOf = (context: InboxContext): Incoming["inbox"] =>
    typeof context.inboxRowId === "number"
      ? { rowId: context.inboxRowId, attempt: context.inboxAttempt ?? 1 }
      : undefined;
  // The real WebClient is a superset of the minimal SlackClient seam.
  const asClient = (client: WebClient) => client as unknown as SlackClient;

  /**
   * The gate in front of untagged messages in a followed thread: buffer, wait
   * for quiet, ask the cheap model, and only then run the main turn on the
   * whole batch (`domain/followGate.ts`, `application/followGate.ts`).
   */
  type GateItem = {
    userId: string;
    text: string;
    ts: string;
    client: SlackClient;
    say: Incoming["say"];
    teamId?: string;
    inbox?: Incoming["inbox"];
    viaBot?: boolean;
  };
  const gateNames = new Map<string, string>();
  const gateNameOf = async (client: SlackClient, id: string): Promise<string> => {
    const hit = gateNames.get(id);
    if (hit) return hit;
    const name = (await fetchDisplayName(client, id)) ?? id;
    gateNames.set(id, name);
    return name;
  };
  /** The few messages before the batch, oldest first; empty when Slack will not say. */
  const gateContext = async (
    client: SlackClient,
    channel: string,
    threadTs: string,
    beforeTs: string,
    me: string | undefined,
  ): Promise<GateContextLine[]> => {
    try {
      const res = (await (client as unknown as {
        conversations: {
          replies: (a: unknown) => Promise<{ messages?: { user?: string; bot_id?: string; text?: string; ts?: string }[] }>;
        };
      }).conversations.replies({ channel, ts: threadTs, limit: 200 })) ?? {};
      const before = (res.messages ?? []).filter((x) => x.text?.trim() && x.ts !== undefined && x.ts < beforeTs);
      return await Promise.all(
        before.slice(-GATE_CONTEXT_LINES).map(async (x) => ({
          author: x.user ? await gateNameOf(client, x.user) : "a bot",
          text: x.text ?? "",
          ...(x.user && x.user === me ? { own: true } : {}),
        })),
      );
    } catch (err) {
      log(`follow gate context failed channel=${channel} thread=${threadTs}: ${err instanceof Error ? err.message : String(err)}`);
      return [];
    }
  };
  const gateModel = deps.gatePolicy
    ? createGateModel({ llm: deps.llm, policy: deps.gatePolicy, botName: () => config.botName })
    : undefined;
  const followGate = createFollowGate<GateItem>({
    settings: () => gateSettings((k) => deps.settings?.get(k)),
    now: () => deps.clock(),
    log,
    decide: async ({ channel, threadTs, items }) => {
      if (!gateModel) throw new Error("no gate model wired");
      // Muted after the batch was buffered: `handle` would drop it anyway, so
      // do not spend the cheap model's call on it either.
      if (deps.mutes?.isMuted(channel, threadTs)) return { verdict: "skip", reason: "thread muted" };
      const last = items[items.length - 1]!;
      const me = await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup"));
      return gateModel({
        channel,
        threadTs,
        actor: last.userId,
        context: await gateContext(last.client, channel, threadTs, items[0]!.ts, me),
        batch: await Promise.all(
          items.map(async (i) => ({ author: await gateNameOf(i.client, i.userId), text: i.text })),
        ),
      });
    },
    run: async ({ channel, threadTs, items }) => {
      const last = items[items.length - 1]!;
      // Role, tool policy and access come from whoever the turn runs as: the
      // least-privileged author in the batch, never just the newest.
      const rankOf = (userId: string): number => {
        const d = decideAccess(userId, deps.ownerSlackId, deps.users.get);
        // Higher outranks lower; someone not allowed ranks below every role.
        return d.allowed ? roleRank(deps.roles ?? seededBook(), d.user.role) + 1 : 0;
      };
      const runAs = leastPrivilegedAuthor(items, rankOf);
      await handle({
        channelId: channel,
        userId: runAs.userId,
        teamId: runAs.teamId,
        inbox: last.inbox,
        text: last.text,
        threadTs,
        messageTs: last.ts,
        client: last.client,
        following: true,
        ...(items.some((i) => i.viaBot) ? { viaBot: true } : {}),
        typed: true,
        batch: items.map((i) => ({ userId: i.userId, text: i.text, messageTs: i.ts })),
        say: last.say,
      });
    },
  });
  const retireOnReply = async (client: unknown, m: Parameters<typeof retireOpenKit>[2]) =>
    retireOpenKit(client, await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup")), m, log);

  // @-mentions in channels -> reply in the same thread.
  app.event("app_mention", async ({ event, client, say, context }) => {
    const e = event as { channel: string; user?: string; bot_id?: string; text: string; ts: string; thread_ts?: string };
    if (!e.user) return;
    // A person writing starts the run of bot turns over, muted or not.
    if (!e.bot_id) botLoops.human(loopKey(e.channel, threadKeyOf(e)));
    const ownId = e.bot_id && acceptedBotIds.length ? await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup")) : undefined;
    // Bolt already drops the bot's own events, so an unknown own id does not unaccept a tag.
    const mentionBot = isAcceptedBot(e, acceptedBotIds, ownId);
    if (mutedAway(deps.mutes, config.commandPrefix, e.channel, threadKeyOf(e), e.text)) {
      log(`mute drop channel=${e.channel} thread=${threadKeyOf(e)} user=${e.user}: tagged`);
      return;
    }
    if (mentionBot && !admitBotTurn(e.channel, threadKeyOf(e), e.user)) return;
    // A tag that runs a chat turn for an allowed user takes the buffered batch
    // over (the turn reads it in the thread). A stranger's tag (an access
    // request) or a command line answers none of it: the batch fires on its own.
    if (
      takesOverBatch({
        allowed: decideAccess(e.user, deps.ownerSlackId, deps.users.get).allowed,
        isCommand: commandLineOf(e.text, config.commandPrefix) !== undefined || reviewRequestIn(e.text) !== undefined,
        hasText: hasContent(e.text),
      })
    ) {
      followGate.cancel({ channel: e.channel, threadTs: threadKeyOf(e) }, "tagged message");
    }
    void retireOnReply(client, { ...e, user: e.user });
    await autoFollow(asClient(client), e.channel, threadKeyOf(e), e.user);
    await handle({
      channelId: e.channel,
      userId: e.user,
      teamId: context.teamId,
      inbox: inboxOf(context as InboxContext),
      text: e.text,
      mentioned: true,
      ...(mentionBot ? { viaBot: true } : {}),
      typed: true,
      threadTs: threadKeyOf(e),
      messageTs: e.ts,
      client: asClient(client),
      say: say as Incoming["say"],
    });
  });

  // Approve / Reject on a held command. Only owner and admin get anywhere.
  const onApprovalButton = async ({ ack, body, action }: ApprovalArgs) => {
    await ack();
    const clicked = body.user?.id;
    const value = action?.value;
    if (!clicked || !value) return;
    try {
      const outcome = await decideCommandApproval(
        deps,
        { slackUserId: clicked, actionId: action.action_id ?? "", value },
        ({ actor, line, channelId, threadTs }) =>
          dispatchCommand(deps, actor, channelId, line, {
            prefix: config.commandPrefix,
            slash: config.slashCommand,
            threadTs,
            preApproved: true,
            reply: deps.slack
              ? async (text: string) => void (await deps.slack!.post(channelId, text, threadTs, SIGNATURES.command))
              : undefined,
          }),
      );
      log(`command approval ${outcome.kind}`);
      // Settle the notice so a decided request cannot be clicked again.
      const settled =
        outcome.kind === "approved"
          ? `✅ approved - <@${outcome.requester}> ran \`${outcome.line}\``
          : outcome.kind === "rejected"
            ? `❌ rejected <@${outcome.requester}>'s command`
            : undefined;
      if (settled && body.channel?.id && body.message?.ts) {
        await deps.slack?.settleInteractive(body.channel.id, body.message.ts, settled).catch(logAndIgnore("settle interactive message"));
      }
    } catch (err) {
      log(`command approval failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  app.action({ action_id: APPROVE_ACTION }, onApprovalButton as never);
  app.action({ action_id: REJECT_ACTION }, onApprovalButton as never);

  // Confirm / Cancel on a `cloudwatch` request. `jv:` like every element of
  // ours, but decided HERE and never handed to the model (the kit listener
  // skips `CODE_ACTION_PREFIX`): a press that ran a billed query by way of a
  // model turn could be talked into running without one.
  app.action(new RegExp(`^${CODE_ACTION_PREFIX}`), (async ({ ack, body, action, client }: Omit<ApprovalArgs, "body"> & { body: ApprovalArgs["body"] & { message?: { ts?: string; thread_ts?: string } }; client: KitClient }) => {
    await ack();
    const by = body.user?.id;
    const value = action?.value;
    if (!by || !value || !deps.cloudwatch) return;
    try {
      const outcome = await decideCloudwatch(deps.cloudwatch, { slackUserId: by, actionId: action.action_id ?? "", value });
      log(`cloudwatch press ${outcome.kind} by ${by}`);
      const channel = body.channel?.id;
      const refusal =
        outcome.kind === "refused"
          ? `Only <@${outcome.requester}> or the owner can answer this CloudWatch request.`
          : outcome.kind === "expired"
            ? "That CloudWatch request expired, so nothing ran. Ask again."
            : outcome.kind === "decided"
              ? "That CloudWatch request was already answered."
              : undefined;
      // Told privately, so a stray press in a shared thread does not add noise.
      if (refusal && channel) {
        await client.chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: refusal })
          .catch(logAndIgnore("cloudwatch press notice"));
      }
    } catch (err) {
      log(`cloudwatch press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  // Approve / Reject on a script loop a turn wrote. Decided HERE and never
  // handed to the model (the kit listener skips `LOOP_ACTION_PREFIX`): a press
  // that went through a model turn could be talked into approving its own shell.
  app.action(new RegExp(`^${LOOP_ACTION_PREFIX}`), (async ({ ack, body, action, client }: Omit<ApprovalArgs, "body"> & { body: ApprovalArgs["body"] & { message?: { ts?: string; thread_ts?: string; edited?: unknown; blocks?: { text?: { text?: string } }[] } }; client: KitClient }) => {
    await ack();
    const by = body.user?.id;
    const value = action?.value;
    if (!by || !value || !deps.loopApproval) return;
    try {
      const outcome = await decideLoop(deps.loopApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
        edited: body.message?.edited !== undefined,
        shown: (body.message?.blocks ?? []).flatMap((b) => (typeof b.text?.text === "string" ? [b.text.text] : [])),
      });
      log(`loop press ${outcome.kind} by ${by}`);
      const channel = body.channel?.id;
      const refusal =
        outcome.kind === "refused"
          ? "Only the owner can approve or reject a script loop."
          : outcome.kind === "forged"
            ? "That button is not on the approval DM I posted for this loop, so it changed nothing."
            : outcome.kind === "expired"
            ? "That script loop expired with no answer and was deleted. Ask me again."
            : outcome.kind === "decided"
              ? "That script loop was already answered."
              : undefined;
      if (refusal && channel) {
        await client.chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: refusal })
          .catch(logAndIgnore("loop press notice"));
      }
    } catch (err) {
      log(`loop press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  // Approve / Reject on a learning that is not the owner's own typing. Decided
  // HERE and never handed to the model (the kit listener skips
  // `LEARNING_ACTION_PREFIX`): a press that went through a model turn could be
  // talked into approving the very fact a prompt injection just proposed.
  app.action(new RegExp(`^${LEARNING_ACTION_PREFIX}`), (async ({ ack, body, action, client }: Omit<ApprovalArgs, "body"> & { body: ApprovalArgs["body"] & { message?: { ts?: string; thread_ts?: string; edited?: unknown; blocks?: ({ text?: { text?: string } } & Record<string, unknown>)[] } }; client: KitClient }) => {
    await ack();
    const by = body.user?.id;
    const value = action?.value;
    if (!by || !value || !deps.learningApproval) return;
    try {
      const outcome = await decideLearningPress(deps.learningApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
        edited: body.message?.edited !== undefined,
        shown: (body.message?.blocks ?? []).flatMap((b) => (typeof b.text?.text === "string" ? [b.text.text] : [])),
        blocks: body.message?.blocks ?? [],
      });
      log(`learning press ${outcome.kind} by ${by}`);
      const channel = body.channel?.id;
      const notice =
        outcome.kind === "refused"
          ? refusalText(outcome.why, outcome.id)
          : outcome.kind === "failed"
            ? `I could not keep that, so it is still pending: ${outcome.violations.join("; ")}`
            : undefined;
      if (notice && channel) {
        await client.chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("learning press notice"));
      }
    } catch (err) {
      log(`learning press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  // Approve / Reject on a skill draft the learning harvest proposed. Decided
  // HERE and never handed to the model (the kit listener skips
  // `HARVEST_ACTION_PREFIX`), by the same rule as a learning: a press that went
  // through a model turn could be talked into approving what a prompt injection
  // just drafted.
  app.action(new RegExp(`^${HARVEST_ACTION_PREFIX}`), (async ({ ack, body, action, client }: Omit<ApprovalArgs, "body"> & { body: ApprovalArgs["body"] & { message?: { ts?: string; thread_ts?: string; edited?: unknown; blocks?: Record<string, unknown>[] } }; client: KitClient }) => {
    await ack();
    const by = body.user?.id;
    const value = action?.value;
    if (!by || !value || !deps.skillDraftApproval) return;
    try {
      const outcome = await decideSkillDraftPress(deps.skillDraftApproval, {
        slackUserId: by,
        actionId: action.action_id ?? "",
        value,
        channel: body.channel?.id,
        messageTs: body.message?.ts,
        edited: body.message?.edited !== undefined,
        blocks: body.message?.blocks ?? [],
      });
      log(`skill draft press ${outcome.kind} by ${by}`);
      const channel = body.channel?.id;
      const notice = draftPressNotice(outcome);
      if (notice && channel) {
        await client.chat
          .postEphemeral?.({ channel, user: by, thread_ts: body.message?.thread_ts ?? body.message?.ts, text: notice })
          .catch(logAndIgnore("skill draft press notice"));
      }
    } catch (err) {
      log(`skill draft press failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  // TODO(split): move tokenModal/totpModal to src/infrastructure/slack/credentialModals.ts
  // A token never travels as a Slack message: the button opens a modal, and a
  // modal's input is not posted, not searchable, and not in the bot's memory.
  const tokenModal = (metadata: string) => ({
    type: "modal",
    callback_id: TOKEN_VIEW,
    private_metadata: metadata,
    title: { type: "plain_text", text: "Claude Code token" },
    submit: { type: "plain_text", text: "Save" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: tokenGuide(config.slashCommand) } },
      {
        type: "input",
        block_id: TOKEN_BLOCK,
        label: { type: "plain_text", text: "Your token" },
        hint: {
          type: "plain_text",
          text: `starts with ${TOKEN_PREFIX} - stored encrypted, never shown in a channel`,
        },
        element: {
          type: "plain_text_input",
          action_id: TOKEN_INPUT,
          placeholder: { type: "plain_text", text: `${TOKEN_PREFIX}...` },
        },
      },
    ],
  });

  app.action({ action_id: TOKEN_ACTION }, (async ({ ack, body, action, client }: ModalButtonArgs) => {
    await ack();
    if (!body.trigger_id) return;
    try {
      await client.views.open({ trigger_id: body.trigger_id, view: tokenModal(action.value ?? "") });
    } catch (err) {
      log(`token modal failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  app.view(TOKEN_VIEW, (async ({ ack, body, view }: ViewArgs) => {
    const userId = body.user?.id;
    const token = view.state?.values?.[TOKEN_BLOCK]?.[TOKEN_INPUT]?.value ?? "";
    const outcome = submitClaudeToken(deps, {
      slackUserId: userId ?? "",
      token,
      request: decodeRequest(view.private_metadata),
    });
    if (outcome.kind !== "saved") {
      // Keep the modal open with the reason on the field, so a mistyped paste is
      // fixed where it happened rather than re-explained in a channel.
      const error =
        outcome.kind === "invalid" ? outcome.error.replace(/`/g, "") : "I have nowhere to store that right now";
      await ack({ response_action: "errors", errors: { [TOKEN_BLOCK]: error } });
      return;
    }
    await ack();
    if (!userId) return;

    const req = outcome.request;
    const channel = req?.channelId;
    const saved = `🔐 got it, token ${tokenHint(token)} saved for <@${userId}>`;
    try {
      if (channel) await deps.slack?.post(channel, saved, req?.threadTs, SIGNATURES.command);
      else await deps.slack?.postDm(userId, saved, SIGNATURES.command);
      log(`claude token saved for ${userId}`);
      // Resume whatever was blocked on it, so nobody has to type it twice.
      const actor = deps.users.get(userId);
      if (req?.line && channel && actor) {
        await dispatchCommand(deps, actor, channel, req.line, {
          prefix: config.commandPrefix,
          slash: config.slashCommand,
          threadTs: req.threadTs,
          reply: deps.slack
            ? async (text: string) => void (await deps.slack!.post(channel, text, req.threadTs, SIGNATURES.command))
            : undefined,
        });
      }
    } catch (err) {
      log(`token follow-up failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  // A 2FA setup key travels the same way a token does, and for the same reason:
  // a modal's input is not a message, so it is not in history, not searchable,
  // and not in the bot's memory. The label rides along in private_metadata.
  const totpModal = (metadata: string) => {
    const label = decodeTotpRequest(metadata)?.label ?? "this login";
    return {
      type: "modal",
      callback_id: TOTP_VIEW,
      private_metadata: metadata,
      title: { type: "plain_text", text: "2FA setup key" },
      submit: { type: "plain_text", text: "Save" },
      close: { type: "plain_text", text: "Cancel" },
      blocks: [
        {
          type: "section",
          text: {
            type: "mrkdwn",
            text: `Filed under \`${label}\`. Paste the \`otpauth://\` link the QR code encodes, or the base32 key printed beside it.`,
          },
        },
        {
          type: "input",
          block_id: TOTP_BLOCK,
          label: { type: "plain_text", text: "Setup key" },
          hint: {
            type: "plain_text",
            text: "stored encrypted, never shown in a channel - only the six digits come back out",
          },
          element: {
            type: "plain_text_input",
            action_id: TOTP_INPUT,
            placeholder: { type: "plain_text", text: "otpauth://totp/..." },
          },
        },
      ],
    };
  };

  app.action({ action_id: TOTP_ACTION }, (async ({ ack, body, action, client }: ModalButtonArgs) => {
    await ack();
    if (!body.trigger_id) return;
    try {
      await client.views.open({ trigger_id: body.trigger_id, view: totpModal(action.value ?? "") });
    } catch (err) {
      log(`2fa modal failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  app.view(TOTP_VIEW, (async ({ ack, body, view }: ViewArgs) => {
    const userId = body.user?.id;
    const secret = view.state?.values?.[TOTP_BLOCK]?.[TOTP_INPUT]?.value ?? "";
    const outcome = submitTotpSecret(deps, {
      slackUserId: userId ?? "",
      secret,
      request: decodeTotpRequest(view.private_metadata),
    });
    if (outcome.kind !== "saved") {
      // Keep the modal open with the reason on the field, so a bad paste is
      // fixed where it happened rather than re-explained in a channel.
      const error =
        outcome.kind === "invalid" ? outcome.error.replace(/`/g, "") : "I have nowhere to store that right now";
      await ack({ response_action: "errors", errors: { [TOTP_BLOCK]: error } });
      return;
    }
    await ack();
    if (!userId) return;

    const req = outcome.request;
    const channel = req?.channelId;
    // The key itself is never echoed - only what it is called and who it is for.
    const saved = `🔐 setup key saved as \`${outcome.label}\`${outcome.account ? ` (${outcome.account})` : ""}. \`${config.slashCommand} 2fa ${outcome.label}\` for a code.`;
    try {
      if (channel) await deps.slack?.post(channel, saved, req?.threadTs, SIGNATURES.command);
      else await deps.slack?.postDm(userId, saved, SIGNATURES.command);
      log(`totp secret saved as ${outcome.label} by ${userId}`);
    } catch (err) {
      log(`2fa follow-up failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }) as never);

  /**
   * The command menu: a pick runs the command, or asks for its arguments first.
   *
   * It runs as whoever pressed it, through the ordinary dispatcher, so the
   * command's own role gate still decides. A button is never a way to run
   * something you could not have typed.
   */
  // TODO(split): move menuModal, runFromMenu and onMenuPress to src/infrastructure/slack/menuHandlers.ts
  const menuModal = (command: string, usage: string, summary: string, metadata: string, confirmOnly = false) => ({
    type: "modal" as const,
    callback_id: MENU_VIEW,
    private_metadata: metadata,
    title: { type: "plain_text" as const, text: clip(command, 24) },
    submit: { type: "plain_text" as const, text: confirmOnly ? "Yes, do it" : "Run" },
    close: { type: "plain_text" as const, text: "Cancel" },
    blocks: confirmOnly
      ? [{ type: "section", text: { type: "mrkdwn", text: `*${command}* - ${summary}.\n\nThis cannot be undone.` } }]
      : [
          {
            type: "input",
            block_id: MENU_BLOCK,
            label: { type: "plain_text", text: clip(usage || "arguments", 48) },
            hint: { type: "plain_text", text: clip(summary, 150) },
            element: {
              type: "plain_text_input",
              action_id: MENU_INPUT,
              placeholder: { type: "plain_text", text: clip(usage || "…", 150) },
            },
          },
        ],
  });

  /** Run a command on behalf of whoever pressed, answering where they pressed. */
  const runFromMenu = async (by: string, channelId: string, threadTs: string | undefined, line: string) => {
    const user = deps.users.get(by);
    if (!user) return;
    const reply = async (text: string) => {
      await deps.slack?.post(channelId, text, threadTs, SIGNATURES.command);
    };
    try {
      const text = await dispatchCommand(deps, user, channelId, line, {
        prefix: deps.commandPrefix,
        slash: deps.slashCommand,
        threadTs,
        reply,
      });
      if (text.trim()) await reply(text);
    } catch (err) {
      log(`menu command failed: ${err instanceof Error ? err.message : String(err)}`);
      await reply("that one did not go through - try typing it").catch(logAndIgnore("menu command failure reply"));
    }
  };

  const onMenuPress = async ({ ack, body, action, client }: MenuArgs) => {
    await ack();
    const by = body.user?.id;
    const channelId = body.channel?.id;
    const command = action.selected_option?.value ?? action.value;
    if (!by || !channelId || !command) return;
    // Answer under the menu rather than beside it: the menu is often posted at
    // the top of a channel, and a thread keeps the reply with the question.
    const threadTs = body.message?.thread_ts ?? body.message?.ts;

    const info = listCommandInfo().find((c) => c.name === command);
    // Arguments, or a destructive command that should be asked about first.
    const wantsArgs = !!info && needsArguments(info.usage);
    if (info && (wantsArgs || info.destructive) && body.trigger_id) {
      try {
        await client.views.open({
          trigger_id: body.trigger_id,
          view: menuModal(
            command,
            info.usage,
            info.summary,
            encodeMenuRequest({ channelId, threadTs, command }),
            !wantsArgs,
          ) as never,
        });
      } catch (err) {
        log(`menu modal failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    await runFromMenu(by, channelId, threadTs, command);
  };
  app.action({ action_id: MENU_SELECT_ACTION }, onMenuPress as never);
  // One id per button, so they are matched by prefix rather than by name.
  app.action(MENU_RUN_PATTERN, onMenuPress as never);

  app.view(MENU_VIEW, (async ({ ack, body, view }: ViewArgs) => {
    await ack();
    const req = decodeMenuRequest(view.private_metadata);
    const by = body.user?.id;
    if (!req?.command || !by) return;
    const args = view.state?.values?.[MENU_BLOCK]?.[MENU_INPUT]?.value ?? "";
    await runFromMenu(by, req.channelId, req.threadTs, `${req.command} ${args}`.trim());
  }) as never);


  const { onKitAction, onKitView, onBugReportPress, onReviewRunPress, onCoordinatorPress } = createKitListeners(deps.kitViews, handle, log, inboxOf, deps.bugReportApproval, deps.reviewRunApproval, acceptedBotIds, deps.coordinatorApproval);
  app.action(new RegExp(`^${BUG_REPORT_ACTION_PREFIX}`), onBugReportPress as never);
  app.action(new RegExp(`^${REVIEW_RUN_ACTION_PREFIX}`), onReviewRunPress as never);
  // The legacy prefix too: blocker messages posted before the rename still carry those ids.
  app.action(new RegExp(`^(${COORDINATOR_ACTION_PREFIX}|${LEGACY_ACTION_PREFIX})`), onCoordinatorPress as never);
  app.action(KIT_PATTERN, onKitAction as never);
  app.view({ callback_id: KIT_PATTERN, type: "view_submission" }, onKitView as never);
  app.view({ callback_id: KIT_PATTERN, type: "view_closed" }, onKitView as never);

  /**
   * Slack's OWN stop button, on an agent session.
   *
   * Subscribing to this event is what makes that button interactive at all -
   * without the subscription Slack draws a loading indicator nobody can press,
   * which looks like a control and does nothing. Two things are owed on a
   * press, and the second is the one easy to miss: stop the work, and close
   * the streams Slack names, or the session sits in `processing` with no way
   * out. The streams are closed either way, because a press with nothing left
   * running still has to leave that state.
   */
  app.event(AGENT_SESSION_STOPPED as never, createSessionStopHandler(deps, log) as never);

  // TODO(split): move reaction handlers to src/infrastructure/slack/reactionHandlers.ts
  // The owner reacting on an access-request notice decides it; the owner
  // reacting on one of the bot's messages moves or deletes it.
  app.event("reaction_added", async ({ event, client, context }) => {
    const e = event as {
      user?: string;
      reaction?: string;
      item?: { type?: string; channel?: string; ts?: string };
    };
    if (!e.user || !e.reaction || e.item?.type !== "message" || !e.item.channel || !e.item.ts) return;
    if (messageActionFor(e.reaction)) {
      try {
        const outcome = await actOnMessageReaction(deps, {
          slackUserId: e.user,
          reaction: e.reaction,
          channel: e.item.channel,
          ts: e.item.ts,
        });
        if (outcome.kind === "format_flagged") {
          const channelId = e.item.channel;
          await handle({
            channelId,
            userId: e.user,
            teamId: context.teamId,
            text: outcome.prompt,
            threadTs: outcome.threadTs,
            messageTs: syntheticTs(),
            client: asClient(client),
            say: (m) =>
              client.chat.postMessage({
                channel: channelId,
                text: m.text,
                thread_ts: m.thread_ts ?? outcome.threadTs,
                ...(m.blocks ? { blocks: m.blocks } : {}),
              }),
          });
        }
        if (outcome.kind === "notice_skipped") {
          await client.chat
            .postEphemeral({ channel: e.item.channel, user: e.user, thread_ts: outcome.threadTs, text: outcome.notice })
            .catch(logAndIgnore("format fix notice skipped"));
        }
        log(`message reaction ${e.reaction} on ${e.item.channel}/${e.item.ts}: ${outcome.kind}${outcome.kind === "ignored" ? ` (${outcome.why})` : ""}`);
      } catch (err) {
        log(`message reaction failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      return;
    }
    try {
      const unfollow = await unfollowOnReaction(deps, {
        slackUserId: e.user,
        reaction: e.reaction,
        channel: e.item.channel,
        ts: e.item.ts,
      });
      if (unfollow.kind === "unfollowed") {
        log(`follow off by reaction channel=${e.item.channel} thread=${unfollow.threadTs}`);
        return;
      }
    } catch (err) {
      log(`follow-off reaction failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    try {
      // An approved person's original message is answered through the same
      // intake an allowed user's message takes, fetched by ts so it is the
      // whole text and not the excerpt the owner was shown.
      const replay: ReplayRequest = async (req) => {
        const original = req.messageTs ? await deps.slack?.lookup?.(req.channelId, req.messageTs) : undefined;
        if (original?.userId && original.userId !== req.slackUserId) throw new Error("original message is not theirs");
        const text = original?.text.trim() || req.text;
        if (!text) throw new Error("nothing stored to answer");
        const messageTs = req.messageTs || syntheticTs();
        await handle({
          channelId: req.channelId,
          userId: req.slackUserId,
          teamId: context.teamId,
          text,
          threadTs: req.threadTs || messageTs,
          messageTs,
          client: asClient(client),
          say: (m) =>
            client.chat.postMessage({
              channel: req.channelId,
              text: m.text,
              thread_ts: m.thread_ts ?? (req.threadTs || messageTs),
              ...(m.blocks ? { blocks: m.blocks } : {}),
            }),
        });
      };
      const outcome = await decideAccessRequest(
        deps,
        { slackUserId: e.user, reaction: e.reaction, channel: e.item.channel, ts: e.item.ts },
        replay,
      );
      if (outcome.kind !== "ignored") {
        log(`access ${outcome.kind} for ${outcome.request.slackUserId}${outcome.kind === "approved" ? (outcome.replayed ? ", original message answered" : ", replay fell back to the ack") : ""}`);
      }
    } catch (err) {
      log(`access request failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  });

  // Direct messages -> reply inline. Ignore bot echoes and non-DM channels.
  /**
   * Who wrote a thread's parent, and who has written in it, cached per thread.
   *
   * One lookup answers both: the parent message carries `reply_users`. The
   * author cannot change, but the participants can, so an entry only lives
   * for a short while - long enough that a busy thread does not spend a Slack
   * call on every line, short enough that a second person joining ends a
   * one-on-one within seconds.
   */
  type ThreadInfo = { author?: string; participants: string[]; at: number };
  // TODO(split): move threadInfo and autoFollow to src/infrastructure/slack/threadFollow.ts
  const threadInfos = new Map<string, ThreadInfo>();
  const THREAD_INFO_TTL_MS = 30_000;
  const threadInfo = async (client: SlackClient, channel: string, threadTs: string): Promise<ThreadInfo> => {
    const key = `${channel}:${threadTs}`;
    const cached = threadInfos.get(key);
    if (cached && Date.now() - cached.at < THREAD_INFO_TTL_MS) return cached;
    let info: ThreadInfo = { participants: [], at: Date.now() };
    try {
      const res = (await (client as unknown as {
        conversations: {
          replies: (a: unknown) => Promise<{ messages?: { user?: string; reply_users?: string[] }[] }>;
        };
      }).conversations.replies({ channel, ts: threadTs, limit: 1 })) ?? {};
      const parent = res.messages?.[0];
      const participants = [...(parent?.user ? [parent.user] : []), ...(parent?.reply_users ?? [])];
      info = { author: parent?.user, participants, at: Date.now() };
    } catch (err) {
      // Cannot see the thread: treat it as not ours and stay quiet, but say
      // so - a lookup that fails reads exactly like a thread that is not ours.
      log(`thread lookup failed channel=${channel} thread=${threadTs}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Cached either way, including the failure - retrying on every message in
    // a thread we cannot read is a loop, not a recovery.
    threadInfos.delete(key);
    threadInfos.set(key, info);
    if (threadInfos.size > 500) {
      const oldest = threadInfos.keys().next().value;
      if (oldest) threadInfos.delete(oldest);
    }
    return info;
  };

  /**
   * A thread that is just one person and the bot is followed for good, so it
   * keeps answering untagged after others join. Checked as a tagged message
   * comes in, before the bot has even replied; an earlier "off" wins.
   */
  const autoFollow = async (client: SlackClient, channel: string, threadTs: string, author: string): Promise<void> => {
    const follows = deps.follows;
    if (!follows || channel.startsWith("D")) return;
    if (follows.isFollowed(channel, threadTs) || follows.isOptedOut(channel, threadTs)) return;
    const me = await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup"));
    if (!me) return;
    const info = await threadInfo(client, channel, threadTs);
    if (!startsAutoFollow({ participants: info.participants, author, botUserId: me })) return;
    if (follows.autoAdd(channel, threadTs, author, deps.clock())) {
      log(`follow auto channel=${channel} thread=${threadTs} user=${author}: one-on-one`);
    }
  };

  app.message(async ({ message, client, say, context }) => {
    const m = message as RawMessage & { channel: string; ts: string };
    // A reply watch is owed its answer whether or not the bot may talk in the thread, so this comes before the mute check and
    // before any decision about handling the message at all. Never awaited into the message's own path: it must not delay or break it.
    if (deps.onMessage) void deps.onMessage(m).catch(ignoreQuietly("reply watch event"));
    // A bot's message counts as a person's only when its id is allowlisted and
    // it carries a user that is not the bot itself; the bot's own id is needed
    // for that, so an unknown one leaves every bot message dropped.
    const ownId = m.bot_id && acceptedBotIds.length ? await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup")) : undefined;
    const viaBot = !!ownId && isAcceptedBot(m, acceptedBotIds, ownId);
    const asPerson = !m.bot_id || viaBot;
    // Muted: nothing from a person gets through, tagged, followed or a DM
    // reply - and nothing is touched on the way, not even a retired card.
    if (m.user && asPerson && isSpeech(m.subtype) && (m.text || hasAudio(m.files)) && mutedAway(deps.mutes, config.commandPrefix, m.channel, threadKeyOf(m), m.text ?? "")) {
      log(`mute drop channel=${m.channel} thread=${threadKeyOf(m)} user=${m.user}`);
      return;
    }
    // Any human reply in a thread, handled or not: a typed answer settles a
    // question whoever it was asked of.
    if (m.user && asPerson && isSpeech(m.subtype)) void retireOnReply(client, m);
    // Only an actual person ends a run of bot turns, not another bot's post.
    if (m.user && !m.bot_id && isSpeech(m.subtype)) botLoops.human(loopKey(m.channel, threadKeyOf(m)));
    if (!shouldHandleDm(m, viaBot ? acceptedBotIds : [])) {
      // Three ways a thread is one it keeps up with, tag or no tag. It OPENED
      // this one - it started the conversation, so it is expected to follow
      // it. Or somebody ASKED it to, with `follow`, which is how a thread
      // started by a person gets the same treatment. Or it is just it and
      // one person talking, who should not have to tag it on every line.
      const me = await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup"));
      if (!couldFollowThread(m, me, viaBot ? acceptedBotIds : [])) return;
      if (!me) {
        log(`follow skip channel=${m.channel} thread=${m.thread_ts} user=${m.user}: bot id unknown`);
        return;
      }
      const asked = deps.follows?.isFollowed(m.channel, m.thread_ts!) === true;
      const ownThreadsOff =
        deps.settings?.get("follow_own_threads")?.trim().toLowerCase() === "off";
      // Only look the thread up when the answer could still depend on it: the
      // lookup is a Slack call, and an explicit follow already settles it. A
      // thread that is just it and one person is followed too, setting or not.
      // Always looked up (cached 30s): a one-on-one thread must be recognised
      // from the thread even after auto-follow made it `asked`.
      const info = await threadInfo(asClient(client), m.channel, m.thread_ts!);
      const ownThread = !!info && !ownThreadsOff && info.author === me;
      const oneOnOne =
        !!info && isOneOnOneThread({ participants: info.participants, author: m.user!, botUserId: me });
      // Every human reply in a thread gets one line, follow or not. So a reply
      // with NO line here never reached the bot at all - Slack did not deliver
      // the event - and that is a different fix from a decision that said no.
      const optedOut = !asked && deps.follows?.isOptedOut(m.channel, m.thread_ts!) === true;
      const verdict = followVerdict({ asked, ownThread, ownThreadsOff, oneOnOne, optedOut });
      // A one-on-one is followed for good from here, so a second person
      // joining does not end it.
      if (verdict.why === "one-on-one") deps.follows?.autoAdd(m.channel, m.thread_ts!, m.user!, deps.clock());
      log(
        `follow ${verdict.follow ? "yes" : "skip"} channel=${m.channel} (${m.channel_type ?? "?"}) ` +
          `thread=${m.thread_ts} user=${m.user}: ${verdict.why}` +
          (info ? ` author=${info.author ?? "?"} participants=${info.participants.join(",") || "none"}` : ""),
      );
      if (!verdict.follow) return;
      if (viaBot && !admitBotTurn(m.channel, threadKeyOf(m), m.user)) return;
      // A voice message is heard before anything else sees it: its transcript is its text.
      // Only for somebody on the allowlist: a stranger's message is ignored anyway, and
      // must not cost a download, ffmpeg and a whisper run.
      const allowed = decideAccess(m.user!, deps.ownerSlackId, deps.users.get).allowed;
      const said = await textWithVoice(m.text ?? "", allowed ? m.files : undefined, config.transcribe, log);
      // Tagged messages, DMs, one-on-one threads and command lines are never
      // held: they are answered at once, as before. Only the untagged routes
      // into a thread it is a guest in wait for a quiet moment and the gate.
      // Somebody off the allowlist is not buffered either - their message
      // would be ignored anyway, and must not cost a gate call.
      const route = gateRoute({
        wired: !!deps.gatePolicy,
        enabled: gateSettings((k) => deps.settings?.get(k)).enabled,
        route: verdict.why,
        isCommand: commandLineOf(m.text ?? "", config.commandPrefix) !== undefined,
        oneOnOne,
        allowed,
      });
      if (route === "gate") {
        // Held until the batch is skipped or answered, so the inbox row stays
        // `running` meanwhile and a restart redelivers it.
        await followGate.submit(
          { channel: m.channel, threadTs: m.thread_ts! },
          {
            userId: m.user!,
            text: said,
            ts: m.ts,
            client: asClient(client),
            say: say as Incoming["say"],
            teamId: context.teamId,
            inbox: inboxOf(context as InboxContext),
            ...(viaBot ? { viaBot: true } : {}),
          },
        );
        return;
      }
      // Answered at once (a one-on-one thread, the gate off): a batch still
      // buffered for this thread is taken over, not answered later out of order
      // - but only by a message that runs a chat turn for an allowed user. A
      // stranger or a command line leaves it to fire on its own.
      if (
        takesOverBatch({
          allowed,
          isCommand: commandLineOf(m.text ?? "", config.commandPrefix) !== undefined,
          hasText: hasContent(said),
        })
      ) {
        followGate.cancel({ channel: m.channel, threadTs: m.thread_ts! }, "message answered at once");
      }
      await handle({
        channelId: m.channel,
        userId: m.user!,
        teamId: context.teamId,
        inbox: inboxOf(context as InboxContext),
        text: said,
        threadTs: threadKeyOf(m),
        messageTs: m.ts,
        client: asClient(client),
        following: true,
        ...(viaBot ? { viaBot: true } : {}),
        typed: true,
        say: say as Incoming["say"],
      });
      return;
    }
    if (viaBot && !admitBotTurn(m.channel, threadKeyOf(m), m.user)) return;
    // A voice message is heard before anything else sees it: its transcript is its text.
    const said = await textWithVoice(m.text ?? "", m.files, config.transcribe, log);
    await handle({
      channelId: m.channel,
      userId: m.user!,
      teamId: context.teamId,
      inbox: inboxOf(context as InboxContext),
      text: said,
      threadTs: threadKeyOf(m),
      messageTs: m.ts,
      typed: true,
      ...(viaBot ? { viaBot: true } : {}),
      client: asClient(client),
      // Slack never sends `app_mention` for a DM, so a tag that opens the text
      // is the only sign the bot was addressed - which `respond` needs before a
      // spoken "review <pr>" may run. Only the bot's own tag counts, not every
      // DM. A thread reply in a DM comes through here too (never `following`).
      ...(opensWithBotTag(m.text!, await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup")))
        ? { mentioned: true }
        : {}),
      say: say as Incoming["say"],
    });
  });

  // TODO(split): move slash command registration to src/infrastructure/slack/slashCommands.ts
  // Slash commands, all routed through the same command registry as the message
  // prefix. Register each in the Slack app config. The configured slash command is
  // the general dispatcher; /rv, /br, /jrp are shortcuts to those commands.
  const runSlash =
    (sub: string) =>
    async ({ command, ack, respond: reply, client }: SlashArgs) => {
      await ack();
      const line = `${sub} ${command.text ?? ""}`.trim();
      // `token` is the one command whose input must not be a message, and a
      // slash command is the only place a trigger_id exists to open a box with.
      // Anyone off the allowlist gets the ordinary path, which turns them away.
      if (/^token(\s+(add|set))?$/i.test(line) && command.trigger_id && deps.users.get(command.user_id)) {
        try {
          await (client as ViewOpener).views.open({
            trigger_id: command.trigger_id,
            view: tokenModal(JSON.stringify({ channelId: command.channel_id })),
          });
          await reply({ response_type: "ephemeral", text: "opening a box for it 🔐" });
          return;
        } catch (err) {
          log(`token modal failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      const result = await respond(deps, {
        channelId: command.channel_id,
        slackUserId: command.user_id,
        text: `${config.commandPrefix} ${line}`,
        displayName: command.user_name,
        viaSlash: true,
      });
      // An empty reply means the command delivered itself to the user's DM
      // (progress + result), so the slash just acknowledges quietly.
      const text =
        result.kind === "ignored"
          ? "Nothing to do."
          : result.text.trim() || "on it — I'll reply in your DM 📩";
      const ephemeral = slashReply(text);
      // Blocks the response_url refuses still get the words out.
      await reply(ephemeral).catch(() => reply({ response_type: "ephemeral", text: ephemeral.text }));
    };
  app.command(config.slashCommand, runSlash(""));
  app.command("/rv", runSlash("quick-review"));
  app.command("/br", runSlash("bomb"));
  app.command("/jrp", runSlash("reply"));

  return {
    start: async () => {
      await app.start();
      // `start()` resolving means the socket opened, even if the event did not
      // reach us before this point.
      if (!config.inbox && health.state === "unknown") enter("connected");
      if (socket?.on) {
        watchdog = setInterval(() => {
          if (shouldGiveUp(health, Date.now(), graceMs)) giveUp(health);
        }, config.connectionCheckMs ?? 30_000);
        // A watchdog is not a reason to keep an otherwise-finished process alive.
        watchdog.unref?.();
      }
      log(`${config.botName} is online via ${config.inbox ? "the gateway inbox" : "Socket Mode"}.${config.streamUpdates ? " streaming on." : ""}`);
    },
    stop: async () => {
      if (watchdog) clearInterval(watchdog);
      await app.stop();
    },
    /** Whether the bot can currently hear Slack, for the dashboard. */
    health: () => (config.inbox ? config.inbox.health() : { ...health }),
    /** Envelopes being handled right now; zero when not reading an inbox. */
    inFlight: () => config.inbox?.inFlight() ?? 0,
    /** Stop taking envelopes from the inbox, ahead of a restart. No-op on a socket. */
    pauseIntake: (): void => config.inbox?.pause(),
    /** A restart waits: envelopes taken from now on run on `ms`. No-op on a socket. */
    budgetIntake: (ms: number): void => config.inbox?.budget(ms),
    /** Envelopes being handled that were taken before a restart was asked for. */
    unbudgetedInFlight: () => config.inbox?.unbudgetedInFlight() ?? 0,
    /** Mark the envelopes still running as cut by a planned restart. */
    markCut: (): number => config.inbox?.markCut() ?? 0,
  };
};
