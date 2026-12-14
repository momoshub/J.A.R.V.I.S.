/**
 * Slack admin port - the operations the dashboard "Console" needs to manage the
 * bot's own Slack presence (the web port of Jarvis's terminal message manager).
 *
 * Concrete implementation lives in infrastructure and wraps the Slack Web API
 * with the bot token; use cases and the dashboard depend only on this shape.
 */
import type { ConversationInfo } from "../domain/slackNames.ts";
import type { InternalKind } from "../domain/internalMessages.ts";
import type { FooterUsage } from "../domain/usageFooter.ts";
import type { MemberPage } from "./slackDirectory.ts";
import type { ConversationListPage } from "./conversationDirectory.ts";

export type SlackConversation = {
  id: string;
  name: string;
  kind: "channel" | "group" | "im" | "mpim";
  /** epoch ms of the latest message, for recency sorting (0 if unknown). */
  lastActive: number;
};

/** A file shared on a Slack message. `urlPrivate` needs the bot token to fetch. */
export type SlackFile = {
  name: string;
  mimetype: string;
  /** Authenticated download url - not usable without the token. */
  urlPrivate: string;
  size?: number;
};

export type SlackMessage = {
  ts: string;
  userId: string;
  userName: string;
  text: string;
  replyCount: number;
  threadTs?: string;
  /** authored by our own bot user (editable/deletable) */
  own: boolean;
  /** posted by a bot or app (ours included - `own` tells ours apart) */
  bot?: boolean;
  /** text @-mentions our bot */
  mentionsBot: boolean;
  /** Anything attached to the message: images, documents, snippets. */
  files?: SlackFile[];
};

/** A page of history plus the cursor to fetch the next (older) page. */
export type HistoryPage = {
  messages: SlackMessage[];
  /** Slack cursor for the next older page, or undefined when at the beginning. */
  nextCursor?: string;
};

/** Where a posted message ended up. */
export type PostedRef = {
  channel: string;
  ts: string;
  /** `noticeFingerprint` of the blocks as posted, for a message whose buttons are checked on a press. */
  fingerprint?: string;
};

/** One message as it sits in Slack, enough to move it between a thread and the channel. */
export type SlackMessageRef = {
  ts: string;
  userId?: string;
  threadTs?: string;
  /** A thread reply that is also shown in the channel ("also send to channel"). */
  broadcast: boolean;
  text: string;
};

/** A button on an interactive message. */
export type InteractiveAction = {
  actionId: string;
  label: string;
  /** Opaque payload handed back when it is pressed. */
  value: string;
  style?: "primary" | "danger";
};

/** One choice in a menu. Slack's limits are applied in the domain, not here. */
export type MenuOption = {
  readonly label: string;
  readonly value: string;
  readonly description?: string;
};

/** Choices under a heading, so a long menu stays readable. */
export type MenuGroup = {
  readonly label: string;
  readonly options: readonly MenuOption[];
};

/** A picker plus optional one-click buttons, posted as one message. */
export type InteractiveMenu = {
  readonly select?: {
    readonly actionId: string;
    readonly placeholder: string;
    readonly groups: readonly MenuGroup[];
  };
  readonly actions?: readonly InteractiveAction[];
};

export type SlackAdminPort = {
  /** Conversations the bot is a member of (joined channels, DMs, groups), recent first. */
  listConversations: () => Promise<SlackConversation[]>;
  /**
   * A page of messages, oldest-last. Pass the previous page's `nextCursor` to
   * fetch the next (older) page - Slack paginates backward in time.
   */
  history: (channel: string, limit: number, cursor?: string) => Promise<HistoryPage>;
  /** Full thread for a root message, oldest first. */
  replies: (channel: string, threadTs: string) => Promise<SlackMessage[]>;
  /**
   * A clickable link to one message. `team.info` would give the workspace
   * domain directly but needs a scope this token does not have; this one works
   * with `chat:write`, so it is how a thread link gets built at all.
   */
  permalink?: (channel: string, ts: string) => Promise<string | undefined>;
  /**
   * The workspace's base url (`https://team.slack.com`, no trailing slash),
   * from `auth.test` - no scope needed - and cached. The Console builds every
   * message link from it locally. `undefined` when Slack gave none.
   */
  workspaceUrl?: () => Promise<string | undefined>;
  /**
   * Edit one of the bot's own messages. Every post and edit below carries the
   * signature footer (domain/messageFooter.ts): `by` names who wrote it (the
   * instance's bot name when left out), and an edit rebuilds the footer as it was (no
   * "updated" stamp). `by` of `UNSIGNED` (null) - for a message that is not in
   * the turn's own thread, like a console edit - leaves the footer off.
   */
  update: (channel: string, ts: string, text: string, by?: string | null, usage?: FooterUsage | string) => Promise<void>;
  /** Delete one of the bot's own messages. */
  remove: (channel: string, ts: string) => Promise<void>;
  /** One message by its ts, top-level or inside a thread. */
  lookup?: (channel: string, ts: string) => Promise<SlackMessageRef | undefined>;
  /**
   * The thread root a message belongs to: its own ts when it is not in a thread, the parent's ts when it is a reply, undefined when Slack
   * cannot say. `lookup` cannot answer this: asked about a reply, Slack's thread read starts at the PARENT.
   * undefined also means the message or thread does not exist (a dead link); Slack being unreachable THROWS, so `bug-report` can fail
   * closed on that and refuse on the other.
   */
  threadRoot?: (channel: string, ts: string) => Promise<string | undefined>;
  /** Turn one of the bot's own thread replies into "also send to channel". */
  broadcast?: (channel: string, ts: string) => Promise<void>;
  /** Take a broadcast reply off the channel and keep it in its thread - same ts. */
  unbroadcast?: (channel: string, ts: string) => Promise<void>;
  /**
   * Post a message, optionally into a thread. Returns where it landed when the
   * transport knows, so a temporary notice can be taken down again. `by` of
   * `UNSIGNED` (null) posts with no footer: the message is not in the turn's own
   * thread (the `post` command, a console post). `usage`,
   * when a turn reported it, goes into the footer as the same usage line a
   * live-streamed reply carries (domain/usageFooter.ts).
   */
  post: (channel: string, text: string, threadTs?: string, by?: string | null, usage?: FooterUsage, trigger?: InternalKind) => Promise<PostedRef | void>;
  /**
   * Open (or reuse) a DM with a user and post there. Returns where it landed,
   * so a message can later be found again - matching a reaction to it, say.
   * `usage` goes into the footer like `post`'s; a string is a usage line already
   * written (the coordinator's digest adds the day's total to it).
   */
  postDm: (userId: string, text: string, by?: string, trigger?: InternalKind, usage?: FooterUsage | string) => Promise<PostedRef | undefined>;
  /** The id of the DM with a user, opened when needed, posting nothing. */
  openDm?: (userId: string) => Promise<string | undefined>;
  /**
   * DM a message with buttons on it. The transport owns how they are rendered;
   * callers only say what the buttons are and what they carry.
   */
  postDmInteractive: (
    userId: string,
    text: string,
    actions: readonly InteractiveAction[],
    by?: string,
  ) => Promise<PostedRef | undefined>;
  /**
   * Post a message with buttons into a channel or thread, rather than a DM.
   * Used where the ask belongs in the conversation it came from - asking someone
   * for a 2FA setup key in the thread they ran the command in.
   */
  postInteractive: (
    channel: string,
    text: string,
    actions: readonly InteractiveAction[],
    threadTs?: string,
    by?: string,
  ) => Promise<PostedRef | undefined>;
  /**
   * Post a message carrying a picker (and optionally buttons).
   *
   * Separate from `postInteractive` because a select is not a button: it has
   * grouped options and hands back a selection rather than a press, and the
   * one caller that wants both wants them in a single message.
   */
  postMenu: (
    channel: string,
    text: string,
    menu: InteractiveMenu,
    threadTs?: string,
    by?: string,
  ) => Promise<PostedRef | undefined>;
  /** Replace an interactive message's buttons with settled text. */
  settleInteractive: (channel: string, ts: string, text: string, by?: string) => Promise<void>;
  /**
   * Rewrite an interactive message to `text` and keep `actions` as its buttons
   * (a decided notice that can still be flipped). `settleInteractive` is for
   * everything that must not be pressed again; this is not. Resolves to the
   * `noticeFingerprint` of what it wrote, or undefined when the rewrite was
   * refused and the message was settled plainly instead.
   */
  updateInteractive?: (
    channel: string,
    ts: string,
    text: string,
    actions: readonly InteractiveAction[],
    by?: string,
  ) => Promise<string | undefined>;
  /** Add reactions to a message (tolerant of already-reacted / invalid names). Returns how many landed. */
  addReactions: (channel: string, ts: string, names: readonly string[]) => Promise<number>;
  /** The bot's own Slack user id, so it can recognise itself being tagged. */
  botUserId: () => Promise<string | undefined>;
  /** The bot's own `bot_id` (`B...`), which a post that carries no `user` (a `bot_message`) is known by. */
  botId?: () => Promise<string | undefined>;
  /** Resolve Slack display names for a set of user ids (cached, best-effort). */
  resolveNames: (ids: readonly string[]) => Promise<Record<string, string>>;
  /**
   * One conversation's kind and name (`conversations.info`), uncached - the
   * dashboard's name resolver caches. Undefined when Slack will not say.
   */
  conversationInfo?: (id: string) => Promise<ConversationInfo | undefined>;
  /**
   * One page of `conversations.list` (read-only): every public and private channel, or every DM,
   * not just the page of memberships the sidebar lists. Feeds the console's search.
   */
  listConversationPage?: (what: "channels" | "dms", cursor?: string) => Promise<ConversationListPage>;
  /** One page of the workspace's members (`users.list`), deleted and bot accounts included. */
  listMembers?: (cursor?: string) => Promise<MemberPage>;
};
