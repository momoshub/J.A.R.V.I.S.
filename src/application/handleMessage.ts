/**
 * Core chat use case: an allowed user says something, the bot replies in character
 * and both turns are remembered.
 *
 * All I/O is injected, so this reads as a straight line of business logic and is
 * covered by fast, deterministic tests.
 */
import type { StyleFix } from "../domain/styleFix.ts";
import type { InternalKind } from "../domain/internalMessages.ts";
import type { BackgroundWatch } from "./backgroundWatch.ts";
import type { StuckWork } from "../domain/stuckWork.ts";
import type { ModelCatalog } from "./modelCatalog.ts";
import type { WorkerUsagePort } from "./workerCost.ts";
import type { WorkerTickets } from "./workerTickets.ts";
import { decideAccess } from "../domain/access.ts";
import { disabledRoleReason } from "../domain/rolePolicy.ts";
import {
  buildContextWindow,
  cleanInboundText,
  ATTACHMENT_MARKER,
  DEFAULT_CONTEXT_WINDOW,
  endAtTrigger,
  reactableMessages,
} from "../domain/conversation.ts";
import { buildSystemPrompt, buildSystemPromptParts, neutralizeTurnContext } from "../domain/personality.ts";
import type { PromptGuide } from "../domain/promptGuides.ts";
import { adapterRules } from "../domain/adapter.ts";
import { hasContent } from "../domain/mentions.ts";
import type { Clock, LlmPort, LlmStreamSink, LlmUsage } from "./ports.ts";
import type { PromptContext, PromptMessage, StoredMessage, UserRole } from "../domain/types.ts";
import { tuningOf } from "./taskTuning.ts";
import { mayUseOrca, type ToolPolicy } from "../domain/toolPolicy.ts";
import { PERM, type PermissionInfo } from "../domain/permissions.ts";
import type { RoleRepo } from "../infrastructure/db/roleRepo.ts";
import { can, type RoleBook } from "../domain/roles.ts";
import { seededBook } from "../domain/roleSeed.ts";
import type { MessageRepo } from "../infrastructure/db/messageRepo.ts";
import type { UserRepo } from "../infrastructure/db/userRepo.ts";
import type { LearningsRepo } from "../infrastructure/db/learningsRepo.ts";
import type { AdapterStore } from "../infrastructure/adapter/adapterStore.ts";
import type { SystemTracker } from "../infrastructure/system/systemProbe.ts";
import type { OrcaProbe } from "../infrastructure/system/orcaProbe.ts";
import type { AdapterRevisionRepo } from "../infrastructure/db/adapterRevisionRepo.ts";
import type { CommandLogRepo } from "../infrastructure/db/commandLogRepo.ts";
import type { UsageRepo } from "../infrastructure/db/usageRepo.ts";
import type { TurnLogRepo } from "../infrastructure/db/turnLogRepo.ts";
import type { ReminderRepo } from "../infrastructure/db/reminderRepo.ts";
import type { JourneyRepo } from "../infrastructure/db/journeyRepo.ts";
import type { BugReportRepo } from "../infrastructure/db/bugReportRepo.ts";
import type { SelfIssueRepo } from "../infrastructure/db/selfIssueRepo.ts";
import type { SkillDraftRepo } from "../infrastructure/db/skillDraftRepo.ts";
import type { SkillDraftApprovalDeps } from "./learningHarvest.ts";
import type { LoopRepo } from "../infrastructure/db/loopRepo.ts";
import type { WatchRepo } from "../infrastructure/db/watchRepo.ts";
import { cancelWatchesOnWorkerStop } from "./watcher.ts";
import type { TurnActsRecorder } from "./turnActs.ts";
import type { TurnActs } from "../domain/stallGuard.ts";
import type { FollowRepo } from "../infrastructure/db/followRepo.ts";
import type { MuteRepo } from "../infrastructure/db/muteRepo.ts";
import type { AccessRequestRepo } from "../infrastructure/db/accessRequestRepo.ts";
import type { CommandApprovalRepo } from "../infrastructure/db/commandApprovalRepo.ts";
import type { CloudwatchDeps } from "./cloudwatch.ts";
import type { LoopApprovalDeps } from "./loopApproval.ts";
import type { LearningApprovalDeps } from "./learningApproval.ts";
import type { BugReportApprovalDeps } from "./bugReportApproval.ts";
import type { ReviewRunApprovalDeps } from "./reviewRunApproval.ts";
import type { CoordinatorApprovalDeps } from "./coordinatorApproval.ts";
import type { Coordinator } from "./coordinator.ts";
import type { WriterClaims } from "./writerClaims.ts";
import type { McpToolsPort } from "../infrastructure/mcp/approvals.ts";
import type { SettingsRepo } from "../infrastructure/db/settingsRepo.ts";
import { requestAccess } from "./accessRequests.ts";
import type { CommandTickets } from "./commandTickets.ts";
import type { PlaygroundPort } from "./commands/shared.ts";
import { playgroundRoleRefusal } from "../domain/playground.ts";
import { carriesText, isEmptyResume, isMissingSession, threadSessionName, tierOf, unseenTurns } from "../domain/threadSession.ts";
import { promptFingerprint } from "../domain/promptFingerprint.ts";
import type { ThreadSessionRepo } from "../infrastructure/db/threadSessionRepo.ts";
import type { ThreadBriefRepo } from "../infrastructure/db/threadBriefRepo.ts";
import { BRIEF_RECENT_LOOKBACK, RELAY_MAX_PER_WINDOW, RELAY_TTL_MS, RELAY_WINDOW_MS, pickBriefs, relayNote, renderBriefs } from "../domain/threadBrief.ts";
import type { SlackAdminPort, SlackMessage } from "./slackAdmin.ts";
import type { GitHubPort } from "./github.ts";
import type { ReviewApp } from "./commands/shared.ts";
import type { CiGate } from "./ciGate.ts";
import type { ReviewRounds } from "./reviewRounds.ts";
import type { DraftReply } from "./draftReply.ts";
import type { SelfPrAccounts } from "../domain/selfUpdate.ts";
import { targetsNamedIn, type WatchGrant } from "../domain/writeTargets.ts";
import { contextNotice, contextTokens, overContextLimit, turnCostNote } from "../domain/contextSize.ts";
import { OPEN_STATUSES } from "../domain/journey.ts";
import {
  CARRY_MAX_CHARS,
  carryBlock,
  carryNote,
  escalationRequest,
  freshContextBlock,
  mayEscalate,
  overSessionBudget,
  refusedEscalationNote,
  routeFor,
  ROUTING_OFF,
  turnKindOf,
  type ContextMode,
  type JourneyState,
  type TurnKind,
  type TurnRouting,
} from "../domain/turnRouting.ts";
import { isRestartCut } from "./runRegistry.ts";
import { logAndIgnore } from "./ignoredError.ts";
import { createNameResolver, type NameResolver } from "./nameResolver.ts";
import { annotateMentions, extractMentionIds } from "../domain/mentions.ts";

export type HandleMessageDeps = {
  /**
   * The persona's mechanical voice rules fixed on the reply before it is stored and posted (`domain/styleFix.ts`,
   * `STYLE_FIX_RULES`). Stored fixed, so the drift detector judges what people saw. Absent: the reply as written.
   */
  styleFix?: StyleFix;
  /** Tells a thread when background work its turn started was cut off. */
  backgroundWatch?: BackgroundWatch;
  users: UserRepo;
  messages: MessageRepo;
  llm: LlmPort;
  clock: Clock;
  ownerSlackId: string;
  contextWindow?: number;
  /** Prompt tokens per call past which a reply says the thread is too long; 0 or absent = never. */
  contextWarnTokens?: number;
  /** Model and context by turn kind, and session rotation past a budget (`domain/turnRouting.ts`); absent = off. */
  turnRouting?: TurnRouting;
  /** Supplies the editable base prompt + learnings; defaults to the built-in personality. */
  promptContext?: (channelId?: string) => PromptContext;
  /** Learnings repo, for the `learn`/`learnings` commands. */
  learnings?: LearningsRepo;
  /** The memory adapter, for the `adapter` command; replaces `learnings`. */
  adapterStore?: AdapterStore;
  adapterRevisions?: AdapterRevisionRepo;
  adapterBudget?: () => number;
  /** Host and process vitals, for the `sys` command. */
  system?: SystemTracker;
  /** Orca for `sys`. */
  orca?: OrcaProbe;
  /** Commands one turn may run, so the brain can plan rather than discover it. */
  commandBudget?: () => number;
  /** Bot name + model, for the `model`/`status` command. */
  botInfo?: () => { botName: string; model: string };
  /** Audit log for command executions. */
  commandLog?: CommandLogRepo;
  /** What each run of the model consumed, for `spend` and the dashboard. */
  usage?: UsageRepo;
  /** How each turn ended, for `mindful` and for continuing a failed thread. */
  turns?: TurnLogRepo;
  /** Things the bot is waiting for, so a turn knows it can set one. */
  watches?: WatchRepo;
  /** Threads it was asked to keep up with, tag or no tag. */
  follows?: FollowRepo;
  /** Threads it was told to stay out of, even when tagged. */
  mutes?: MuteRepo;
  /** Reminders people asked for, for the `remind` command. */
  reminders?: ReminderRepo;
  /** The bot's own record of its work, for the `journey` command. */
  journeys?: JourneyRepo;
  /** What each turn did that picks its thread back up (a worker started, a `jv:` question), for the stall guard. */
  turnActs?: TurnActsRecorder;
  /** The coordinator, the owner's housekeeping coordinator, for the internal `coordinator` command. */
  coordinator?: Coordinator;
  coordinatorName?: string;
  /** `COORDINATOR=off`, for the commands (see `CommandDeps`). */
  coordinatorOff?: boolean;
  /** `SELF_FIX=off`, for the commands (see `CommandDeps`). */
  selfFixOff?: boolean;
  /** Who holds which writer job, for the internal `claim` command. */
  writerClaims?: WriterClaims;
  /** The bug reports the bot raised about itself, for the `bug-report` command. */
  bugReports?: BugReportRepo;
  /** The inner child's issue queue, for the `inner-child` command. */
  selfIssues?: SelfIssueRepo;
  /** The learning harvest's skill drafts, for the `harvest` command. */
  skillDrafts?: SkillDraftRepo;
  /** The owner's Approve / Reject on a skill draft, decided by the Slack listener in code. */
  skillDraftApproval?: SkillDraftApprovalDeps;
  /** The owner's Approve / Reject on a bug report, decided by the Slack listener in code. */
  bugReportApproval?: BugReportApprovalDeps;
  /** The owner's Approve / Reject on a review whose asker is not a known, linked user, decided in code. */
  reviewRunApproval?: ReviewRunApprovalDeps;
  /** The owner's Approve / Reject on a coordinator blocker, decided in code; the press never reaches a turn. */
  coordinatorApproval?: CoordinatorApprovalDeps;
  /** Recurring prompts, for the `loop` command. */
  loops?: LoopRepo;
  /** Owner approval of a script loop a turn wrote, and its Approve / Reject buttons. */
  loopApproval?: LoopApprovalDeps;
  /** `LOOP_MAX_PER_USER`, for the `loop` command (see `CommandDeps`). */
  loopMaxPerUser?: number;
  /** Owner approval of a learning that is not the owner's own typing, and its Approve / Reject buttons. */
  learningApproval?: LearningApprovalDeps;
  /** Dispatched Orca tasks with no live worker and quiet PRs on the bot's own repo, for `mindful`. */
  stuckWork?: () => Promise<StuckWork>;
  /** The workspace domain, so `mindful` can print clickable thread links. */
  slackTeam?: () => string | undefined;
  /** Run a chat turn in a thread from outside the Slack handler (`mindful`). */
  runTurn?: (req: {
    channelId: string;
    threadTs: string;
    slackUserId: string;
    text: string;
    keepSession?: boolean;
    /** Started by the bot, nobody typed it. */
    unprompted?: boolean;
    /** A loop's scheduled fire: runs on the `loop` model (see `InboundMessage.model`). */
    loop?: boolean;
    /** Return the final reply (when it is a real answer) instead of posting it; a loop's fire. */
    hold?: boolean;
    /** What the bot's own sender is, for the reply's footer. */
    trigger?: InternalKind;
  }) => Promise<{ text: string; trigger?: InternalKind } | void>;
  /** Set of disabled command names (managed from the dashboard). */
  disabledCommands?: () => ReadonlySet<string>;
  /** The stored roles: what each is granted (see `CommandDeps`). Absent means the seeded defaults. */
  roles?: RoleBook;
  /**
   * The role an allowlisted person holds when that role is switched off. They
   * are told so in one line rather than raised to the owner as a stranger.
   */
  roleDisabled?: (slackId: string) => UserRole | undefined;
  /** The allowlist without role policies, for the commands that manage people. */
  rawUsers?: UserRepo;
  /** The role store and its permission catalogue, for the `role` command. */
  roleRepo?: RoleRepo;
  roleCatalogue?: () => readonly PermissionInfo[];
  /** Fixed scratch directory of the sandboxed tier, for side questions. */
  sandboxCwd?: string;
  /** Slack Web API operations, for the power-tool commands (br, jrp). */
  slack?: SlackAdminPort;
  /** GitHub actions the bot takes itself - the up-front approve in `quick-review`. */
  github?: GitHubPort;
  /** The GitHub App as the identity a review's comments go out as (see `CommandDeps`). */
  reviewApp?: ReviewApp;
  /** CI gate of `quick-review` (see `CommandDeps`). */
  ciGate?: CiGate;
  /** AI reply drafting, for jrp. */
  draft?: DraftReply;
  /** Per-role CLI tool policy (sandbox/allow-list) applied to the chat brain. */
  toolPolicy?: (role: UserRole, channelId?: string) => ToolPolicy;
  /** `--disallowedTools` for a no-tools turn (`noTools(DB_MCP_SERVERS)`), for `btw`. */
  noTools?: readonly string[];
  /** Review rounds a finished review reports to (see `CommandDeps`). */
  reviewRounds?: Pick<ReviewRounds, "reviewed"> & { maxRounds?: () => number };
  /** One CLI session per thread, so a follow-up costs a follow-up. */
  threadSessions?: ThreadSessionRepo;
  /** Whether thread sessions are switched on. Read per turn, so it needs no restart. */
  threadSessionsOn?: () => boolean;
  /** Briefs other threads left for this one, handed to the next turn here. */
  briefs?: ThreadBriefRepo;
  /** Absolute path of the reaction helper, granted to every role. */
  reactScript?: string;
  /**
   * Where the how-to guides are written. Set, a turn that can read files gets
   * the procedure blocks as files it reads on demand rather than inlined.
   */
  guideDir?: string;
  /** Absolute path of the generated feature list, which every role may read. */
  featuresPage?: string;
  /** Writes the guides a prompt points at, before the turn that reads them. */
  writeGuides?: (dir: string, guides: readonly PromptGuide[]) => void;
  /** Absolute path of the Slack file downloader, granted to every role. */
  fileScript?: string;
  /** Absolute path of the read-only Grafana helper, granted to every role. */
  grafanaGetScript?: string;
  /** Absolute path of the read-only Slack reader, granted to every role. */
  slackReadScript?: string;
  /** Absolute path of `bin/slack-api.sh`, so a sandboxed turn is told to call it by path. */
  slackCallScript?: string;
  /** Absolute path of the "has anything new been said" helper, for `watch reply`. */
  slackWaitScript?: string;
  /** The bot's own Slack user id, so a `watch reply` never counts the bot's own post as the answer. */
  botUserId?: () => Promise<string | undefined>;
  /** Why a watch's shell check may not be armed (`sh -n` and one dry run), or `undefined` when it may; absent skips the check. */
  validateCheck?: (cmd: string) => Promise<string | undefined>;
  /** The command that runs `bin/orca-worker-wait.ts` (bun + script), for `watch worker`. */
  orcaWorkerWait?: readonly string[];
  /** The command that runs `bin/pr-review-wait.ts` (bun + script), for `watch review`. */
  prReviewWait?: readonly string[];
  /** The command that runs `bin/pr-watch-wait.ts` (bun + script), for `watch pr`. */
  prWatchWait?: readonly string[];
  /** Scoped GitHub App tickets for Orca workers, for `worker-ticket`. */
  workerTickets?: WorkerTickets;
  /** `MERGE_GATE_ROLE_TICKETS`: `worker-ticket` may mint a verdict role. Absent = off. */
  roleTickets?: boolean;
  /** Measures what an Orca worker used, for `worker-cost`. */
  workerUsage?: WorkerUsagePort;
  /** What each model alias means now, for the `model` command. */
  modelCatalog?: ModelCatalog;
  /** Absolute path of the desktop driver (`bin/mac-ui.js`). */
  macUiScript?: string;
  /** Absolute path of the agent-desktop binary, when it is installed. */
  agentDesktop?: string;
  /** Absolute path of `bin/desktop.ts`, which runs either driver under a desktop-wide lock. */
  desktopScript?: string;
  /** Absolute path of the claude.ai artifact reader. */
  artifactScript?: string;
  /** Absolute path of the verify-and-restart helper. Admin+ only; see below. */
  restartScript?: string;
  /** The bot's own source tree, so it can work on itself. Admin+ only. */
  repoPath?: string;
  /** Who opens the bot's own PRs and who reviews and merges them. Admin+ only, with repoPath. */
  selfPrAccounts?: SelfPrAccounts;
  /** Pending access requests, so a stranger is put to the owner rather than refused. */
  accessRequests?: AccessRequestRepo;
  /** Commands parked for approval once a limited role runs out of allowance. */
  commandApprovals?: CommandApprovalRepo;
  /** CloudWatch Logs Insights for the `cloudwatch` command and its Confirm / Cancel buttons. */
  cloudwatch?: CloudwatchDeps;
  /** Settings, for per-person command allowances. */
  settings?: SettingsRepo;
  /** Owner approval of new MCP tools, for `mcp-tools` (see `CommandDeps`). */
  mcpTools?: McpToolsPort;
  /** Observability backends in preference order; empty means none configured. */
  logSources?: () => readonly string[];
  /** Whether a ticket tracker is configured, so chat bug reports can be raised. */
  canRaiseTickets?: () => boolean;
  /** Fresh CLI session id for a thread session; injected for tests. */
  newSessionId?: () => string;
  /** Local endpoint the bot can POST a learning to, if the listener may teach. */
  learnUrl?: string;
  /** Local endpoint the bot can POST a command to. */
  runUrl?: string;
  /** Local endpoint the bot stores a modal at, for a `jv:modal:` button to open. */
  kitUrl?: string;
  /** Absolute path of the command helper, granted to every role. */
  runScript?: string;
  /** Absolute path of the GitHub App action helper (admin-gated by the bot). */
  githubAppScript?: string;
  /** The GitHub App's slug, named in the prompt next to the helper. */
  githubAppSlug?: string;
  /** Mints the per-turn ticket that decides who a triggered command runs as. */
  commandTickets?: CommandTickets;
  /**
   * The owner's playground threads (`playground on`): the owner's turns in a live one run as the playground's reduced role, in the
   * container, with a ticket that carries that role. Absent: no thread is a playground.
   */
  playground?: PlaygroundPort;
  /** Configured message command prefix + slash name, for the command layer. */
  commandPrefix?: string;
  slashCommand?: string;
  /** Channel for the owner's copy of other people's slash commands; unset is the owner's DM. */
  slashMirrorChannel?: string;
};

/** Author id recorded for the bot's own turns (never a real Slack id). */
export const ASSISTANT_AUTHOR = "assistant";

export type InboundMessage = {
  channelId: string;
  slackUserId: string;
  text: string;
  /** best-effort display name from Slack, used to keep the allowlist fresh */
  displayName?: string;
  /** thread to reply into (message commands); absent for a top-level DM */
  threadTs?: string;
  /** Slack ts of this very message, so it can later be reacted to */
  messageTs?: string;
  /** true when the command came in via a Slack slash command, not a message */
  viaSlash?: boolean;
  /** An untagged reply under a thread the bot started; nobody asked it. */
  following?: boolean;
  /** An allowlisted bot posted this with `slackUserId`'s user token: it speaks for them, but is not them. */
  viaBot?: boolean;
  /**
   * A person tagged the bot in this message (an `app_mention`). The only kind
   * of message a spoken `review <pr>` / `approve <pr>` may become a
   * quick-review from (`reviewRequestIn`, `respond`).
   */
  mentioned?: boolean;
  /**
   * The text is several messages a followed thread buffered, joined into one
   * input. It is not something anybody typed as a whole, so a request pieced
   * together from two authors must not be read as a spoken command.
   */
  batched?: boolean;
  /**
   * The bot assembled this text itself from content its sender did not write (a GitHub issue body the app was called on, a
   * fix brief). Whoever it runs as, it is not what a person typed, so the turn log records it as not typed and the learning
   * harvest never reviews it.
   */
  composed?: boolean;
  /**
   * How many messages this turn stands for: set by `respond` when everything one person typed while a turn was running is
   * answered in a single turn. `text` then carries all of them, and `messageTs` is the newest's.
   */
  coalesced?: number;
  /** A retry: a restart cut the first attempt at this message off part way. */
  interrupted?: boolean;
  /** The gateway inbox row this came in on, so a restart can cut its turn. */
  inboxRowId?: number;
  /**
   * Resume the thread's session even if it was opened under older rules.
   * A watch handing a thread back is finishing work that session started -
   * the build it kicked off, the PR it opened - and a restart to ship a new
   * feature changes the rules, so the ordinary "abandon a stale session" rule
   * would hand the job to a cold turn that never saw any of it.
   */
  keepSession?: boolean;
  /**
   * Started by the bot itself, not typed by anyone: a watch handing the
   * thread back. It still queues behind a running turn.
   */
  unprompted?: boolean;
  /** A watch the owner set in their own turn fired this turn: it may write into the targets that turn named (see `domain/writeTargets.ts`). Set only by the watcher. */
  watchGrant?: WatchGrant;
  /**
   * The human messages this turn stands for, exactly as people typed them (author, text, ts): one for a message, several for a
   * followed thread's buffered batch. Set ONLY by the Slack event intake. It is the one thing `relayToLinkedThreads` reads, so a
   * turn the bot builds itself (`reply`, `mindful`, a GitHub mention, a flagged-format nudge) can never be relayed as if a person
   * had said it, whatever else its inbound carries.
   */
  humanMessages?: readonly { userId: string; text: string; messageTs: string }[];
  /** Forces the turn's model, over the role and channel model (a loop's fire). */
  model?: string;
  /**
   * What started the turn when the bot's own sender (watch, loop, tell, ...)
   * did, named by that sender. Never set from a Slack event, and never read off
   * the text: a person typing a look-alike opening is still just chatting.
   * Shown in the reply's footer (domain/messageFooter.ts).
   */
  trigger?: InternalKind;
  /**
   * The turn's kind when no `trigger` names it: set only by a bot sender that has no trigger of its own (the
   * background-cut hand-back sets `background`). Never set from a Slack event. `unprompted` alone does not make a turn
   * routable: the coordinator's chat and a bug-report approval are unprompted too (`domain/turnRouting.ts`).
   */
  turnKind?: TurnKind;
  /**
   * The turn's sink only watches it (a bot-started turn's status message): the run goes through `complete`, whose
   * answer and failures are what the caller posts, with the sink as its `onEvent`, never through `stream`, which
   * hands back a stopped or killed run's fragment as if it were the answer.
   */
  observeOnly?: true;
};

/** The message was typed by the person it is from: not started by the bot (`trigger`, `unprompted`), not a followed thread's chatter. */
export const typedByPerson = (m: InboundMessage): boolean => !m.trigger && !m.unprompted && !m.composed && !m.following && !m.batched;

/**
 * The turn runs on words that `actor` typed themselves, followed thread or not. `typedByPerson` is false for a followed thread's
 * untagged message and for its buffered batch (somebody else's chatter may ride in), which is what kept the owner's own untagged
 * reply in a followed thread from being an owner's turn. Here such a turn still counts when the Slack intake recorded every
 * human message it stands for (`humanMessages`, never set by the bot's own senders) and each one is the actor's. A bot-started
 * turn (`trigger`, `unprompted`) or composed text never counts, and one other author in the batch ends it.
 */
export const typedByActor = (m: InboundMessage, actor: string): boolean =>
  typedByPerson(m) ||
  (!m.trigger && !m.unprompted && !m.composed && !!m.humanMessages?.length && m.humanMessages.every((h) => h.userId === actor));

/**
 * A person wrote this message's text: the bot did not start the turn itself (`trigger`, `unprompted`) and did not compose the text (`composed`).
 * Looser than `typedByPerson`: a followed thread's chatter and a queued batch are still people's words. Recorded on the turn log,
 * because the text alone cannot say (a hand-back the bot wrote to itself reads like any message).
 */
export const writtenByPeople = (m: InboundMessage): boolean => !m.trigger && !m.unprompted && !m.composed;

/** What a turn says when the model said nothing. A placeholder, not an answer. */
export const EMPTY_REPLY_FALLBACK = "I do not have anything useful to add there.";

export type HandleResult =
  /**
   * `by` names who wrote the reply when it is not plain Jarvis (a command,
   * a watch), for the footer signature (domain/messageFooter.ts).
   * `usage` is what the turn cost when the model reported it, so a reply
   * posted after the fact (nobody watched it stream) carries the same usage
   * line in its footer as a live one. `trigger` is what started the turn when
   * it was an internal message (watch, loop, nudge, ...), for the footer.
   * `turn` is the turn's run ticket, the key of what it posted itself.
   * `acts` is what the turn did that picks its thread back up (a worker started, a `jv:` question), for the stall guard.
   */
  | { kind: "reply"; text: string; by?: string; usage?: LlmUsage; trigger?: InternalKind; turn?: string; contextNotice?: string; acts?: TurnActs }
  | { kind: "denied"; text: string }
  /** `cut`: a restart cut it at its budget, so the next process runs the message again (not a message nobody answers). */
  | { kind: "ignored"; cut?: true };

/**
 * Human messages that reached the bot in a thread another thread wrote into (a cross-thread post or upload, `post`) are told
 * back to that thread as briefs: who wrote and a cut quote, as data for its next turn. Nothing is posted and no turn starts,
 * exactly like `brief`. Opt-in: only what the Slack intake marked as typed by a person (`humanMessages`: a tag, a DM, or a
 * thread the bot follows, which includes the ones it opened), never a turn the bot built itself, never the bot's own words, and
 * only while the link is fresh (`RELAY_TTL_MS`). The access decision has already passed, so a stranger is never relayed.
 */
const relayToLinkedThreads = (deps: HandleMessageDeps, inbound: InboundMessage, botUserId: string | undefined): void => {
  if (!deps.briefs || !inbound.threadTs || !inbound.humanMessages?.length) return;
  try {
    const now = deps.clock();
    const here = { channelId: inbound.channelId, threadTs: inbound.threadTs };
    const sources = deps.briefs.relaySources(here.channelId, here.threadTs, now - RELAY_TTL_MS);
    if (sources.length === 0) return;
    for (const said of inbound.humanMessages) {
      const quote = cleanInboundText(said.text);
      if (!said.messageTs || !hasContent(quote) || said.userId === botUserId) continue;
      for (const source of sources) {
        deps.briefs.addRelay(
          {
            fromChannel: here.channelId,
            fromThread: here.threadTs,
            toChannel: source.channelId,
            toThread: source.threadTs,
            author: said.userId,
            text: relayNote(said.userId, quote),
            sourceTs: said.messageTs,
          },
          now,
          { windowMs: RELAY_WINDOW_MS, maxPerWindow: RELAY_MAX_PER_WINDOW },
        );
      }
    }
  } catch (e) {
    console.error(`[relay] could not relay a message to its linked threads: ${e instanceof Error ? e.message : String(e)}`);
  }
};

/** The turn's shell observer: a `worker-stop` cancels that worker's watches first, a `worker-start` is noted for the stall guard. */
const onTurnCommand = (deps: HandleMessageDeps, runTicket: string | undefined): ((command: string) => void) => {
  const cancel = deps.watches ? cancelWatchesOnWorkerStop(deps.watches, deps.clock, (m) => console.log(`[watch] ${m}`)) : undefined;
  return (command) => {
    cancel?.(command);
    deps.turnActs?.noteCommand(runTicket, command);
  };
};

/**
 * One turn. Its run ticket is revoked when the turn ends, however it ends (answer, error, abort, restart cut): a copy of
 * it taken by the turn is worth nothing afterwards. A watch-fired turn, a resumed one and a hand-back each run through
 * here and mint their own; nothing legitimate redeems a turn's ticket after it (workers hold worker tickets).
 */
export const handleMessage = async (
  deps: HandleMessageDeps,
  inbound: InboundMessage,
  sink?: LlmStreamSink,
  signal?: AbortSignal,
  onRunTicket?: (ticket: string) => void,
): Promise<HandleResult> => {
  let minted: string | undefined;
  try {
    return await runTurn(deps, inbound, sink, signal, (ticket) => {
      minted = ticket;
      onRunTicket?.(ticket);
    });
  } finally {
    if (minted) deps.commandTickets?.revoke(minted);
  }
};

const runTurn = async (
  deps: HandleMessageDeps,
  inbound: InboundMessage,
  sink?: LlmStreamSink,
  /** Ends the turn when aborted, so a long one can be stopped. */
  signal?: AbortSignal,
  /** Told the turn's run ticket once it is minted (before the model runs). */
  onRunTicket?: (ticket: string) => void,
): Promise<HandleResult> => {
  const text = cleanInboundText(inbound.text);
  if (!hasContent(text)) return { kind: "ignored" };

  const decision = decideAccess(inbound.slackUserId, deps.ownerSlackId, deps.users.get);
  if (!decision.allowed) {
    // Following a thread, nobody asked: a stranger chatting there is not a
    // request, and answering each of them is just noise.
    if (inbound.following) return { kind: "ignored" };
    // On the list, but their role is switched off: say so, do not ask the owner
    // to let in someone the owner already chose to shut out.
    const off = deps.roleDisabled?.(inbound.slackUserId);
    if (off) return { kind: "denied", text: disabledRoleReason(off) };
    // Ask the owner rather than turning them away.
    const asked = await requestAccess(
      deps,
      {
        slackUserId: inbound.slackUserId,
        displayName: inbound.displayName,
        channelId: inbound.channelId,
        threadTs: inbound.threadTs,
        text,
        messageTs: inbound.messageTs,
      },
      decision.reason,
    );
    return asked === undefined ? { kind: "ignored" } : { kind: "denied", text: asked };
  }

  // Keep the allowlist's view of who this is current (owner is auto-provisioned).
  ensureUserRecord(deps, decision.user.slackId, decision.user.role, inbound.displayName);

  const now = deps.clock();
  // The owner's own turn in a thread they marked as a playground: it runs as the playground's reduced role, in the container.
  // Anything the owner's identity starts there counts (a watch, a loop, a hand-back), not only a typed message.
  const playground =
    inbound.threadTs && !!deps.ownerSlackId && decision.user.slackId === deps.ownerSlackId
      ? deps.playground?.active(inbound.channelId, inbound.threadTs, now)
      : undefined;
  if (playground) {
    // Fail closed: a role that lost its standing since `on` (deleted, switched off, granted full access) ends the playground's turns.
    const why = playgroundRoleRefusal(deps.roles ?? seededBook(), playground.role);
    if (why) return { kind: "denied", text: `This thread is a playground, but its role no longer qualifies: ${why} Switch it off and on again.` };
    if (!deps.toolPolicy) return { kind: "denied", text: "This thread is a playground and this process cannot build the contained turn's tool policy." };
  }
  // What the turn is judged as: the playground's role, never the owner's.
  const turnRole = playground?.role ?? decision.user.role;
  deps.messages.append(
    {
      channelId: inbound.channelId,
      slackUserId: inbound.slackUserId,
      role: "user",
      content: text,
      ...(inbound.messageTs ? { slackTs: inbound.messageTs } : {}),
      threadTs: inbound.threadTs ?? "",
      ...(inbound.viaBot ? { viaBot: true } : {}),
    },
    now,
  );

  // Its own id, so a mention of itself is recognised as itself.
  const botUserId = await deps.slack?.botUserId().catch(logAndIgnore("bot user id lookup"));
  relayToLinkedThreads(deps, inbound, botUserId);
  // Minted once for this turn. It reaches the CLI through its environment, not
  // its prompt: a thread's session remembers every prompt it was ever handed,
  // and a remembered ticket is both dead and somebody else's.
  const runTicket = deps.commandTickets?.issue({
    actor: decision.user.slackId,
    channel: inbound.channelId,
    threadTs: inbound.threadTs,
    messageTs: inbound.messageTs,
    // The owner's own message: what `watch` may later let a watch write to. Same decision as the Slack ticket's owner bit.
    ...(!playground && !!deps.ownerSlackId && typedByActor(inbound, decision.user.slackId) && decision.user.slackId === deps.ownerSlackId
      ? { owner: true as const, named: targetsNamedIn(inbound.text) }
      : {}),
    // The playground's ticket acts as its reduced role everywhere the broker redeems it, and carries no owner bit.
    ...(playground ? { role: playground.role } : {}),
    // A turn a watch fired runs as whoever set it (the owner, say), but it read untrusted content: no owner-only command from it.
    // Its grant rides along (from the watch row, via the watcher) so a watch it re-arms can inherit it, never widen it.
    ...(inbound.trigger === "watch" ? { watch: true as const, ...(!playground && inbound.watchGrant ? { watchGrant: inbound.watchGrant } : {}) } : {}),
  });
  if (runTicket) onRunTicket?.(runTicket);
  const window = deps.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
  // The thread itself is the context, read from Slack: the whole of this thread
  // and nothing from the ones beside it. Stored memory is only the fallback -
  // it holds just the turns the bot handled, so anything said while it was not
  // listening (or before it joined) is missing from it.
  const history =
    (await loadThread(deps, inbound)) ??
    deps.messages.recentForThread(inbound.channelId, inbound.threadTs ?? "", window);
  const ctx = deps.promptContext?.(inbound.channelId) ?? { learnings: [] };
  const names = nameResolverFor(deps);
  const participants = await collectParticipants(deps, names, history, inbound);
  // Needed before the prompt is built: a sandboxed turn cannot read the
  // adapter's files, so it must not be offered skills it could never open.
  const book = deps.roles ?? seededBook();
  const builtPolicy = deps.toolPolicy?.(turnRole, inbound.channelId);
  const rolePolicy = builtPolicy && playground ? { ...builtPolicy, requireContainer: true } : builtPolicy;
  const chatTuning = tuningOf(deps.settings, "chat");
  // The chat task's model is the floor: a role or channel model (already in the policy) and an explicit per-message model win over it.
  const tunedChat = rolePolicy
    ? { ...rolePolicy, ...(rolePolicy.model || !chatTuning.model ? {} : { model: chatTuning.model }), ...(chatTuning.effort ? { effort: chatTuning.effort } : {}) }
    : rolePolicy;
  const policy = tunedChat && inbound.model ? { ...tunedChat, model: inbound.model } : tunedChat;
  const promptOptions: Parameters<typeof buildSystemPromptParts>[0] = {
    botName: ctx.botName,
    base: ctx.base,
    learnings: ctx.learnings,
    slackExtraMethods: ctx.slackExtraMethods,
    addresseeName: inbound.displayName ?? decision.user.displayName,
    participants,
    // Lets the bot react to earlier messages with its own token, if it wants to.
    channelId: inbound.channelId,
    reactable: reactableMessages(history),
    reactScript: deps.reactScript,
    fileScript: deps.fileScript,
    botUserId,
    logSources: deps.logSources?.(),
    canRaiseTickets: deps.canRaiseTickets?.(),
    grafanaGetScript: deps.grafanaGetScript,
    slackReadScript: deps.slackReadScript,
    slackCallScript: deps.slackCallScript,
    // It drives the real screen somebody is sitting at, so it is offered only
    // to the roles whose tool policy grants it: full access, and executers for
    // browser testing.
    macUiScript: canDrive(book, turnRole) ? deps.macUiScript : undefined,
    agentDesktop: canDrive(book, turnRole) ? deps.agentDesktop : undefined,
    desktopScript: canDrive(book, turnRole) ? deps.desktopScript : undefined,
    // ... and keep a durable fact, but only when talking to someone who could
    // have taught it one by hand. Learnings apply to everyone, everywhere.
    learnUrl: canTeach(book, turnRole) ? deps.learnUrl : undefined,
    // Working on its own source is admin+, and not as a formality: a bad change
    // restarted into is a crash-loop that cannot be fixed from Slack.
    repoPath: canTeach(book, turnRole) ? deps.repoPath : undefined,
    restartScript: canTeach(book, turnRole) ? deps.restartScript : undefined,
    selfPrAccounts: canTeach(book, turnRole) ? deps.selfPrAccounts : undefined,
    // Offered to everyone: the command's own role gate decides what actually
    // runs, so asking in words can never do more than typing it would.
    runUrl: deps.runUrl,
    runScript: deps.runScript,
    githubAppScript: deps.githubAppScript,
    githubAppSlug: deps.githubAppSlug,
    // Offered to everyone too: a press runs as whoever pressed it, under
    // their own role, so a button can do no more than typing would.
    kitUrl: deps.kitUrl,
    runTicket,
    commandBudget: deps.commandBudget?.(),
    // A watch belongs to a thread it can come back to, and setting one needs
    // the role that `watch` is gated on - offering it to anyone else would be
    // describing a door that is locked.
    canWatch: !!deps.watches && !!inbound.threadTs && canTeach(book, turnRole),
    // Orca workers run with full permissions on the host: owner only, everyone
    // else is told to use the Agent tool in their own process.
    orca: mayUseOrca(turnRole, book),
    // An allow-listed shell denies a chained line whole, so it is told to split.
    sandboxed: tierOf(policy) === "sandbox",
    playgroundRole: playground?.role,
    // The owner's threads only (the coordinator is the owner's), and not with COORDINATOR=off.
    coordinatorName: !!deps.ownerSlackId && decision.user.slackId === deps.ownerSlackId && !deps.coordinatorOff && !playground ? deps.coordinatorName : undefined,
    following: inbound.following === true,
    interrupted: inbound.interrupted === true,
    coalesced: inbound.coalesced,
    commandPrefix: deps.commandPrefix,
    adapter: ctx.adapter,
    // Scoped memory resolves against who is actually here and where.
    adapterScope: {
      channelId: inbound.channelId,
      participantIds: participants.map((p) => p.id),
      canReadFiles: tierOf(policy) === "full",
    },
    // Only with somewhere to write them: a guide the turn cannot open is a
    // rule it never sees.
    guideDir: deps.writeGuides ? deps.guideDir : undefined,
    featuresPage: deps.featuresPage,
  };
  const built = buildSystemPromptParts(promptOptions);
  // The prompt names the guide files, so they must exist before it runs. A
  // failed write falls back to the inlined prompt rather than pointing at
  // files that are not there.
  let system = built.system;
  let turnContext = built.volatile;
  if (built.guides.length > 0 && deps.guideDir && deps.writeGuides) {
    try {
      deps.writeGuides(deps.guideDir, built.guides);
    } catch {
      const inlined = buildSystemPromptParts({ ...promptOptions, guideDir: undefined });
      system = inlined.system;
      turnContext = inlined.volatile;
    }
  }

  // One CLI session per thread, per access tier: the model keeps its own context
  // between turns, so it is handed only what it has not seen rather than the
  // whole thread replayed into a memory that already holds it.
  const tier = tierOf(policy);
  const sessions = deps.threadSessionsOn?.() === false ? undefined : deps.threadSessions;
  const key = sessions && inbound.threadTs ? { channelId: inbound.channelId, threadTs: inbound.threadTs } : undefined;
  // A session opened under different rules is abandoned: it carries everything
  // it has already said, so a rule change would otherwise never reach a thread
  // that was already running.
  const fingerprint = promptFingerprint(
    buildSystemPrompt as never,
    ctx.base,
    ctx.adapter ? adapterRules(ctx.adapter) : undefined,
  );
  const found = key ? sessions?.find(key.channelId, key.threadTs, tier) : undefined;
  const stale = !!found?.promptHash && found.promptHash !== fingerprint;
  // A hand-back keeps the stale session for its own turn only and leaves the
  // old fingerprint in place, so the next ordinary turn still picks up the
  // new rules.
  if (found && stale && key && !inbound.keepSession) {
    sessions?.drop(key.channelId, key.threadTs, tier);
  }
  const resumable = found && (!stale || inbound.keepSession) ? found : undefined;
  // Turn routing (off by default: then every line below is a no-op). The kind is read off the inbound's fields only.
  const routing = deps.turnRouting ?? ROUTING_OFF;
  const turnKind = turnKindOf(inbound);
  const route = routeFor(routing, turnKind);
  // A session whose last turn re-read more than the budget per call is replaced by a new one now, at this turn's start,
  // never during a turn: the new id is claimed on the same thread row below (bind-before-run), so the thread keeps its
  // link, and the claim resets the size, so a rotated turn that is cut is resumed by the next one, not rotated again.
  const rotated = !!resumable && !!key && overSessionBudget(routing, resumable.ctxTokens);
  if (rotated && resumable) {
    console.log(`[session] ${resumable.sessionId} is ${resumable.ctxTokens ?? 0} tokens per call, over ${routing.sessionBudgetTokens}: a new session for this turn`);
  }
  const bound = rotated ? undefined : resumable;
  const cold = () => buildContextWindow(history, window);
  // Names ride in each turn: the speaker and every `<@U…>` in the text as `<@U…:Name>`, the shape the trigger message already has.
  const named = (messages: PromptMessage[]) => nameTurns(names, messages);

  // Notes another thread left for this one ride in the MESSAGE of the turn, not
  // the system prompt: the CLI keeps messages in the resumed session's
  // transcript, so a brief stays in context on the turns after it, while the
  // system prompt is rebuilt per call and would lose it. Read state is per tier,
  // because a tier's session only knows what its own turns carried. A session
  // with no transcript (cold start, dropped, or one that would not resume) has
  // seen none of them, so it is handed the newest ones read or not. Only what was
  // shown is marked read, and only once the turn has run: a failed or cut turn
  // must show them again.
  let handedBriefs: number[] = [];
  const withBriefs = (messages: PromptMessage[], fresh: boolean): PromptMessage[] => {
    handedBriefs = [];
    if (!deps.briefs || !inbound.threadTs) return messages;
    const notes = fresh
      ? deps.briefs.recent(inbound.channelId, inbound.threadTs, BRIEF_RECENT_LOOKBACK)
      : deps.briefs.unread(inbound.channelId, inbound.threadTs, tier);
    const block = renderBriefs(notes, {
      now: deps.clock(),
      prefix: deps.commandPrefix ?? "//bot",
      ref: deps.briefs.ref,
    });
    if (!block) return messages;
    handedBriefs = pickBriefs(notes).shown.map((n) => n.id);
    const last = messages[messages.length - 1];
    return last
      ? [...messages.slice(0, -1), { ...last, content: `${last.content}${block}` }]
      : [{ role: "user", content: block.trim() }];
  };
  // This turn's own context (who is addressed, who is here, what can be reacted
  // to, the follow rules) rides at the end of the message too, never in the
  // system prompt: that stays byte-identical for every thread so the prompt
  // cache can reuse it. Rebuilt every turn, and the prompt says the newest wins.
  const withTurnContext = (messages: PromptMessage[]): PromptMessage[] => {
    if (!turnContext) return messages;
    // What people wrote may hold the block's own marker lines: defang them first.
    const safe = messages.map((m) => ({ ...m, content: neutralizeTurnContext(m.content) }));
    const last = safe[safe.length - 1];
    return last
      ? [...safe.slice(0, -1), { ...last, content: `${last.content}${turnContext}` }]
      : [{ role: "user", content: turnContext.trim() }];
  };
  const newestTs = history[history.length - 1]?.slackTs ?? inbound.messageTs ?? "";

  // The last run's figures win, as they do under a live stream.
  let usage: LlmUsage | undefined;
  const bgWatch = deps.backgroundWatch;
  const bgThreadTs = inbound.threadTs ?? inbound.messageTs;
  const bgThread = bgThreadTs ? { channelId: inbound.channelId, threadTs: bgThreadTs, slackUserId: decision.user.slackId } : undefined;
  const base = {
    system,
    assistantName: ctx.botName,
    policy,
    signal,
    runTicket,
    // Whose turn this is, so what it consumed lands against them.
    bill: {
      actor: decision.user.slackId,
      kind: "chat",
      channel: inbound.channelId,
      threadTs: inbound.threadTs ?? inbound.messageTs,
      // Typed by the person themselves: not a bot-started turn (watch, loop, tell, nudge), not a followed
      // thread's chatter written by anyone else. A followed thread's
      // untagged message (or buffered batch) that only this actor wrote counts (`typedByActor`).
      // (never in a playground: the Slack ticket's owner bit and a watch's grant are the owner's power over other channels)
      ...(!playground && typedByActor(inbound, decision.user.slackId) ? { ownMessage: true as const } : {}),
      // A watch the owner created fires with a grant to the places it named, not with the owner bit.
      ...(!playground && inbound.watchGrant ? { watchGrant: inbound.watchGrant } : {}),
    },
    onUsage: (u: LlmUsage) => {
      usage = u;
    },
    // A worker this turn stops on purpose is not a death: its watches end
    // before the shell runs the stop - in every turn, a sinkless hand-back too.
    // A worker it starts is noted for the stall guard (`turnActs`).
    ...(deps.watches || deps.turnActs ? { onBashCommand: onTurnCommand(deps, runTicket) } : {}),
    // Background work this turn leaves running dies with the CLI; the thread is
    // told when it does, by whoever keeps the list.
    ...(bgWatch && bgThread
      ? {
          onBackgroundTasks: (tasks: readonly string[]) => {
            // A restart's cut kills the CLI and the list empties with it, but the
            // work died with the restart, not by finishing: the row stays so the
            // next boot reports it. (A `stop` still clears it.)
            if (tasks.length === 0 && isRestartCut(signal)) return;
            bgWatch.track(bgThread, tasks);
          },
          onBackgroundCutOff: (tasks: readonly string[]) => void bgWatch.cutOff(bgThread, tasks),
        }
      : {}),
  };
  const run = (p: Parameters<typeof deps.llm.complete>[0]) =>
    sink && inbound.observeOnly
      ? deps.llm.complete({ ...p, onEvent: sink })
      : sink && deps.llm.stream
        ? deps.llm.stream(p, sink)
        : deps.llm.complete(p);

  // Named after the thread, so another thread's session can find this one.
  const name = key ? threadSessionName(key.channelId, key.threadTs) : undefined;
  let sessionId = bound?.sessionId ?? deps.newSessionId?.() ?? crypto.randomUUID();
  let resumed = !!bound;
  // What a resumed session is handed when the thread holds nothing new for it (a hand-back whose text Slack lags on, a
  // stored memory without it): the turn's own text. A resume with an empty prompt is the CLI's deferred-tool path
  // ("No deferred tool marker found in the resumed session", exit 1), which a session that was never deferred cannot take.
  const ownText = async (): Promise<PromptMessage[]> => {
    const text = cleanInboundText(inbound.text);
    return text.trim() ? [{ role: "user", content: text }] : [];
  };
  // A fresh or rotated turn's structured state (open journeys, how to read more) rides at the end of its message, before the turn context.
  const withState = (messages: PromptMessage[], state: string | undefined): PromptMessage[] => {
    const last = messages[messages.length - 1];
    if (!state || !last) return messages;
    return [...messages.slice(0, -1), { ...last, content: `${last.content}${state}` }];
  };
  const prefix = deps.commandPrefix ?? "//bot";
  const threadJourneys = (): JourneyState[] =>
    (deps.journeys?.list({ statuses: OPEN_STATUSES }) ?? [])
      .filter((j) => j.channelId === inbound.channelId && j.threadTs === inbound.threadTs)
      .sort((a, b) => b.id - a.id)
      .map((j) => ({ id: j.id, title: j.title, status: j.status, now: j.now, next: j.next, prs: j.prs }));
  const decorated = async (turns: PromptMessage[], fresh: boolean, state?: string): Promise<PromptMessage[]> =>
    withTurnContext(withState(withBriefs(await named(turns), fresh), state));
  // The model a routed kind runs on (its fresh run, or its whole turn on a resume route); the turn's own on escalation.
  const routedPolicy = route.model && policy ? { ...policy, model: route.model } : policy;

  // A fresh turn (routing on, a kind routed `fresh`): a throwaway session, unnamed and never bound to the thread, sees
  // the thread's last few messages and its open journeys instead of resuming the whole session. Its answer is the
  // turn's, and the thread's session is left exactly as it was, so the next resumed turn is handed this one as unseen.
  // It may answer `ESCALATE: <why>` to be re-run on the full session and the turn's own model, but only when it was
  // seen to the end and made no tool call (`mayEscalate`): a run that already acted would act twice.
  let freshReply: string | undefined;
  let escalated = false;
  if (route.context === "fresh" && inbound.threadTs) {
    const seen = { observed: false, toolCalls: 0 };
    const recent = route.recent ?? routing.freshRecent;
    const state = `${freshContextBlock({ journeys: threadJourneys(), mode: "fresh", shown: Math.min(recent, history.length), prefix })}${carryBlock(found?.carry)}`;
    const answer = await deps.llm.complete({
      ...base,
      policy: routedPolicy,
      bill: { ...base.bill, turnKind, contextMode: "fresh" },
      messages: await decorated(buildContextWindow(history, recent), true, state),
      session: { id: deps.newSessionId?.() ?? crypto.randomUUID(), resume: false },
      onEvent: (e) => {
        if (e.type === "tool") seen.toolCalls += 1;
        if (e.type === "usage") seen.observed = true;
        if (sink && inbound.observeOnly) sink(e);
      },
      onBashCommand: (command) => {
        seen.toolCalls += 1;
        base.onBashCommand?.(command);
      },
    });
    // What it was shown is not what the thread's session has seen: those briefs stay unread for it.
    handedBriefs = [];
    if (isRestartCut(signal)) return { kind: "ignored", cut: true };
    const ask = escalationRequest(answer);
    if (ask === undefined) {
      freshReply = answer;
    } else if (mayEscalate(seen)) {
      escalated = true;
      usage = undefined;
      console.log(`[route] ${turnKind} turn in ${inbound.channelId}/${inbound.threadTs} escalated to the full session: ${ask || "no reason given"}`);
    } else {
      console.log(`[route] ${turnKind} turn in ${inbound.channelId}/${inbound.threadTs} asked to escalate after ${seen.toolCalls} tool call(s)${seen.observed ? "" : " (unobserved)"}: not re-run`);
      freshReply = refusedEscalationNote(ask);
    }
    // The hand-back's text is not in Slack: leave it, and what was answered, for the thread session's next run (`carryNote`).
    if (freshReply !== undefined && key && found) {
      sessions?.addCarry(key.channelId, key.threadTs, tier, carryNote({ kind: turnKind, handBack: text, reply: freshReply }), CARRY_MAX_CHARS);
    }
  }
  const mode: ContextMode = bound ? "resume" : rotated ? "rotated" : "cold";
  // The run on the thread's own session: an escalation runs on the turn's own model, a resume route on its routed one.
  const onSession = {
    ...base,
    policy: escalated ? policy : routedPolicy,
    bill: { ...base.bill, turnKind, contextMode: mode, ...(escalated ? { escalated: true as const } : {}) },
  };
  // What the session missed while fresh turns ran outside it rides on every run on it (resume, cold, rotated); `touch` clears it.
  const sessionState =
    [rotated ? freshContextBlock({ journeys: threadJourneys(), mode: "rotated", shown: Math.min(window, history.length), prefix }) : "", carryBlock(found?.carry)].join("") ||
    undefined;
  let raw: string;
  if (freshReply !== undefined) {
    raw = freshReply;
  } else {
    // Bind BEFORE the run, not after. A turn that dies - and a turn that dies is
    // usually the long, expensive one - would otherwise leave nothing bound, so
    // the retry starts cold and repeats the same expensive discovery that ran it
    // out of time in the first place. The CLI writes its session as it goes, so
    // resuming a killed one picks up everything it had already done.
    if (key && !bound) sessions?.claim(key.channelId, key.threadTs, tier, sessionId, newestTs, deps.clock(), fingerprint);
    try {
      let turns = bound ? buildContextWindow(unseenTurns(history, bound.lastTs), window) : cold();
      if (bound && !carriesText(turns)) turns = await ownText();
      raw = await run({
        ...onSession,
        messages: await decorated(turns, !bound, sessionState),
        ...(key ? { session: { id: sessionId, resume: resumed, name } } : {}),
      });
    } catch (err) {
      // The same refusal from a prompt that looked non-empty to us: resume plainly, with the turn's own text.
      const plain = bound && isEmptyResume(err) ? await ownText() : [];
      if (bound && plain.length > 0) {
        console.log(`[session] ${sessionId} refused a bare resume, resuming it with the turn's text: ${err instanceof Error ? err.message : String(err)}`);
        raw = await run({ ...onSession, messages: await decorated(plain, false, sessionState), session: { id: sessionId, resume: true, name } });
      } else {
        // The CLI prunes its own history and a database outlives the machine it was
        // written on, so a session that will not resume is expected, not an error to
        // put in front of anyone: start a new one and hand it the thread cold.
        if (!bound || !isMissingSession(err)) throw err;
        sessionId = deps.newSessionId?.() ?? crypto.randomUUID();
        resumed = false;
        if (key) sessions?.claim(key.channelId, key.threadTs, tier, sessionId, newestTs, deps.clock(), fingerprint);
        raw = await run({
          ...onSession,
          bill: { ...onSession.bill, contextMode: "cold" },
          messages: await decorated(cold(), true, sessionState),
          session: { id: sessionId, resume: false, name },
        });
      }
    }
  }
  const reply = raw.trim();

  // Cut for a restart: what came back is a fragment, and the next process
  // picks the message up again on this session. Recording the fragment as the
  // answer, or moving the session past the message, would hand the retry its
  // own half-reply as the new turn instead of the question.
  if (isRestartCut(signal)) return { kind: "ignored", cut: true };

  // Already bound above; this only records that the turn landed and how far the
  // session has now been shown.
  // A fresh turn never ran on it: the session stays as it was, and is handed this turn as unseen next time.
  if (key && freshReply === undefined) sessions?.touch(key.channelId, key.threadTs, tier, newestTs, deps.clock(), usage ? contextTokens(usage) : undefined);
  if (handedBriefs.length > 0) deps.briefs?.markRead(handedBriefs, tier, deps.clock());

  const safeReply = reply.length > 0 ? (deps.styleFix?.(reply) ?? reply) : EMPTY_REPLY_FALLBACK;

  deps.messages.append(
    {
      channelId: inbound.channelId,
      // The bot authored this turn, not the human who prompted it.
      slackUserId: ASSISTANT_AUTHOR,
      role: "assistant",
      content: safeReply,
      threadTs: inbound.threadTs ?? "",
    },
    deps.clock(),
  );

  // What the turn cost goes on the thread's open journey, and a thread whose context has grown past the limit is told.
  let notice: string | undefined;
  if (usage && key) {
    const open = deps.journeys?.list({ statuses: OPEN_STATUSES }).find((j) => j.channelId === key.channelId && j.threadTs === key.threadTs);
    if (open) deps.journeys?.annotate(open.id, turnCostNote(usage), deps.clock(), ASSISTANT_AUTHOR);
    const limit = deps.contextWarnTokens ?? 0;
    if (overContextLimit(usage, limit)) {
      console.log(`[context] ${key.channelId}/${key.threadTs} ${contextTokens(usage)} tokens per call, over ${limit}: ${turnCostNote(usage)}`);
      notice = contextNotice(usage, limit);
    }
  }
  // Read only by a hand-back's stall guard; taken here so the record never outlives the turn.
  const acts = runTicket && deps.turnActs ? deps.turnActs.take(runTicket) : undefined;
  return { kind: "reply", text: safeReply, ...(notice ? { contextNotice: notice } : {}), ...(usage ? { usage } : {}), ...(inbound.trigger ? { trigger: inbound.trigger } : {}), ...(runTicket ? { turn: runTicket } : {}), ...(acts ? { acts } : {}) };
};

/**
 * Read this thread out of Slack, shaped like stored turns so everything
 * downstream is unchanged.
 *
 * Only this thread: `conversations.replies` is scoped to one root, so the
 * neighbouring conversations in the same channel never come along. Returns
 * undefined when there is nothing to read or the call fails (missing scope, a
 * rate limit), and the caller falls back to stored memory.
 */
const loadThread = async (
  deps: HandleMessageDeps,
  inbound: InboundMessage,
): Promise<StoredMessage[] | undefined> => {
  if (!deps.slack || !inbound.threadTs) return undefined;
  let thread: readonly SlackMessage[];
  try {
    thread = await deps.slack.replies(inbound.channelId, inbound.threadTs);
  } catch {
    return undefined; // no scope / API trouble - stored memory still works
  }
  if (thread.length === 0) return undefined;

  const read = thread
    .filter((m) => m.text.trim().length > 0 || (m.files?.length ?? 0) > 0)
    .map((m, i) => ({
      id: i,
      channelId: inbound.channelId,
      slackUserId: m.own ? ASSISTANT_AUTHOR : m.userId,
      role: (m.own ? "assistant" : "user") as StoredMessage["role"],
      content: withAttachments(m),
      createdAt: Math.round(Number(m.ts) * 1000) || 0,
      slackTs: m.ts,
      threadTs: inbound.threadTs,
      // A bot post that carries a user is a bot speaking for that person (`ACCEPTED_BOT_IDS`);
      // the trigger itself is marked from what the intake decided.
      ...((m.bot && m.userId && !m.own) || (m.ts === inbound.messageTs && inbound.viaBot) ? { viaBot: true } : {}),
    }));
  const turns = endAtTrigger(read, inbound.messageTs);

  // Slack can lag a beat on the message that triggered us; it has to be last.
  if (!turns.some((t) => t.slackTs === inbound.messageTs)) {
    turns.push({
      id: turns.length,
      channelId: inbound.channelId,
      slackUserId: inbound.slackUserId,
      role: "user",
      content: cleanInboundText(inbound.text),
      createdAt: deps.clock(),
      slackTs: inbound.messageTs ?? "",
      threadTs: inbound.threadTs,
      ...(inbound.viaBot ? { viaBot: true } : {}),
    });
  }
  return turns;
};

/**
 * A turn as the model should see it: its text, plus anything attached.
 *
 * An attachment is invisible in `text`, so without this the model cannot know a
 * screenshot or a document was ever shared - let alone open it.
 */
const withAttachments = (m: SlackMessage): string => {
  const text = m.text.trim();
  if (!m.files || m.files.length === 0) return text;
  const attached = m.files
    .map((f) => `- ${f.name} (${f.mimetype})${f.urlPrivate ? ` ${f.urlPrivate}` : ""}`)
    .join("\n");
  return `${text}${text ? "\n" : ""}${ATTACHMENT_MARKER}\n${attached}`;
};

/** Roles allowed to teach the bot - the same gate the `learn` command applies. */
const canTeach = (book: RoleBook, role: UserRole): boolean => can(book, role, PERM.selfUpdate);
const canDrive = (book: RoleBook, role: UserRole): boolean => can(book, role, PERM.desktop);

/** Longest a turn waits for Slack to name people: a slow `users.info` leaves them as bare ids rather than holding the turn. */
const NAME_LOOKUP_TIMEOUT_MS = 3_000;

const resolvers = new WeakMap<HandleMessageDeps, NameResolver>();

/** One cached resolver per deps (users.info through the Slack port), so a person is looked up once, not once per turn. */
const nameResolverFor = (deps: HandleMessageDeps): NameResolver => {
  const found = resolvers.get(deps);
  if (found) return found;
  const made = createNameResolver({
    clock: deps.clock,
    knownName: (id) => deps.users.get(id)?.displayName || undefined,
    lookups: deps.slack ? { users: (ids) => deps.slack!.resolveNames([...ids]), conversation: async () => undefined } : undefined,
  });
  resolvers.set(deps, made);
  return made;
};

/** Names for these ids, "" where unknown. Never throws and never waits past `NAME_LOOKUP_TIMEOUT_MS`. */
const lookUpNames = async (names: NameResolver, ids: readonly string[]): Promise<Record<string, string>> => {
  if (ids.length === 0) return {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  const slow = new Promise<Record<string, string>>((resolve) => {
    timer = setTimeout(() => resolve({}), NAME_LOOKUP_TIMEOUT_MS);
  });
  try {
    return await Promise.race([names.userNames(ids).catch(logAndIgnore("prompt name lookup", {} as Record<string, string>)), slow]);
  } finally {
    clearTimeout(timer);
  }
};

/** One line without `<`, `>` or `|`, so a display name cannot break the transcript's layout or a `<@U1:Name>` tag. */
const tidyName = (name: string | undefined): string | undefined => name?.replace(/[<>|]/g, "").replace(/\s+/g, " ").trim() || undefined;

/** The turns with each speaker's name and every mention in the text named; ids nobody could name stay bare. */
const nameTurns = async (names: NameResolver, messages: PromptMessage[]): Promise<PromptMessage[]> => {
  const ids = new Set<string>();
  for (const m of messages) {
    if (m.role === "user" && m.speakerId) ids.add(m.speakerId);
    for (const id of extractMentionIds(m.content)) if (/^[UW]/.test(id)) ids.add(id);
  }
  const found = await lookUpNames(names, [...ids]);
  return messages.map((m) => {
    const speakerName = m.role === "user" && m.speakerId ? tidyName(found[m.speakerId]) : undefined;
    return { ...m, content: annotateMentions(m.content, (id) => tidyName(found[id])), ...(speakerName ? { speakerName } : {}) };
  });
};

/** Distinct people who have spoken in this channel, resolved to names we know (the users table first, then Slack). */
const collectParticipants = async (
  deps: HandleMessageDeps,
  names: NameResolver,
  history: readonly { role: "user" | "assistant"; slackUserId: string }[],
  inbound: InboundMessage,
) => {
  const ids = new Set<string>();
  for (const m of history) if (m.role === "user") ids.add(m.slackUserId);
  ids.add(inbound.slackUserId);
  const known = (id: string): string | undefined =>
    deps.users.get(id)?.displayName || (id === inbound.slackUserId ? inbound.displayName : undefined) || undefined;
  const unknown = [...ids].filter((id) => !known(id));
  const found = await lookUpNames(names, unknown);
  return [...ids].map((id) => ({ id, name: tidyName(known(id) ?? found[id]) }));
};

const ensureUserRecord = (
  deps: HandleMessageDeps,
  slackId: string,
  role: UserRole,
  displayName?: string,
): void => {
  const existing = deps.users.get(slackId);
  if (!existing) {
    deps.users.upsert({
      slackId,
      role,
      displayName: displayName ?? "",
      addedBy: "system",
      createdAt: deps.clock(),
    });
    return;
  }
  if (displayName && displayName !== existing.displayName) {
    deps.users.setDisplayName(slackId, displayName);
  }
};
