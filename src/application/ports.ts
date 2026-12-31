/**
 * Application ports - the seams the use cases depend on.
 *
 * Concrete adapters (Anthropic, the system clock) live in infrastructure and are
 * injected at the composition root. Use cases only ever see these shapes, which
 * keeps them pure enough to test with fakes.
 */
import type { PromptMessage } from "../domain/types.ts";
import type { ToolPolicy } from "../domain/toolPolicy.ts";
import type { BackgroundLaunch, BackgroundStopResult } from "../domain/threadBackground.ts";
import type { WatchGrant } from "../domain/writeTargets.ts";
import type { ContextMode, TurnKind } from "../domain/turnRouting.ts";

/** An incremental event produced while the model is generating a reply. */
export type LlmStreamEvent =
  | { readonly type: "text"; readonly delta: string }
  | {
      readonly type: "tool";
      readonly id: string;
      readonly title: string;
      readonly details?: string;
      /**
       * The full, untruncated shell command (Bash tool only). `title`/`details`
       * are clipped for display, so anything matching on what actually ran - e.g.
       * spotting `gh pr review` at the end of a heredoc - must use this.
       */
      readonly command?: string;
      /** The tool's own one-line description of the step (unclipped; the status card scrubs and clips). */
      readonly detail?: string;
      /** What the step touched: a file path, a search pattern or query, a url (Bash has `command`). */
      readonly target?: string;
      /** What the result said, or the error; set on the finishing event only. */
      readonly output?: string;
      readonly status: "in_progress" | "complete" | "error";
    }
  /**
   * The run was killed before it finished (timeout, or a crash after it had
   * already produced text). Whatever was streamed is a fragment, not an answer -
   * a consumer that would otherwise present it as the result must say so.
   */
  | { readonly type: "aborted"; readonly reason: string }
  /**
   * What the run cost, from the CLI's final `result` line. Arrives once, at
   * the end, so a renderer can put it under the reply.
   */
  | { readonly type: "usage"; readonly usage: LlmUsage };

/** Consumer of streaming events (e.g. the Slack streaming renderer). */
export type LlmStreamSink = (event: LlmStreamEvent) => void;

/**
 * What one run of the model actually cost.
 *
 * Every turn spawns a CLI process and some of them run for ten minutes, and
 * until now nothing anywhere recorded what that came to - not per person, not
 * per command, not in total. "We have no idea what this costs" is a bad answer
 * to the only question a finance team ever asks about an AI tool.
 *
 * `costUsd` is the CLI's own figure at LIST price (its `total_cost_usd`). On a
 * subscription credential nobody is literally invoiced that, so it is an
 * estimate of consumption rather than a bill, and it is labelled that way
 * wherever it is shown.
 */
export type LlmUsage = {
  readonly model: string;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly costUsd: number;
  readonly durationMs: number;
  /** API calls the run made (the CLI's `num_turns`), when it said. */
  readonly calls?: number;
};

/** Who a run is charged to, and what it was for. */
export type BillingContext = {
  /** Slack id of the person whose request this is. */
  readonly actor: string;
  /** `chat`, or the command's name. */
  readonly kind: string;
  readonly channel?: string;
  /** Thread the run belongs to, so its tool calls land in that thread's log. */
  readonly threadTs?: string;
  /**
   * The actor's own message or command started this run, so they wrote its prompt. Absent on anything billed to
   * them that runs over other people's text (the dashboard draft, a triage, a stale-promise nudge, a follow gate):
   * only an owner-started turn gets the owner's cross-channel Slack writes.
   */
  readonly ownMessage?: true;
  /**
   * Set only by a fired watch the owner created in their own turn: where it may write (`domain/writeTargets.ts`). Never the owner
   * bit; `slackTicketContext` turns it into a scoped grant on the Slack ticket.
   */
  readonly watchGrant?: WatchGrant;
  /** A thread turn's kind (`domain/turnRouting.ts`), recorded on its usage row. */
  readonly turnKind?: TurnKind;
  /** How the thread turn's context was built, recorded on its usage row. */
  readonly contextMode?: ContextMode;
  /** This run re-does a fresh turn on the full session, because the fresh run asked for it. */
  readonly escalated?: true;
};

/**
 * One tool call or its result, in full - the cards in Slack are clipped to a
 * line, so this is the record to read when a turn has to be debugged later.
 * `parent` is set for a subagent's own steps: the Task call that spawned it.
 */
export type ToolTrace =
  | { readonly kind: "call"; readonly id: string; readonly name: string; readonly input: string; readonly parent?: string }
  | { readonly kind: "result"; readonly id: string; readonly isError: boolean; readonly output: string; readonly parent?: string };

/** Where a trace line landed: the log file (relative to the repo root) and its 1-based line. */
export type TraceSpot = { readonly file: string; readonly line: number };

/**
 * Told about every tool call and result; wired at the composition root. A sink
 * that keeps the line says where, so a card can point at it.
 */
export type ToolTraceSink = (trace: ToolTrace, bill: BillingContext | undefined) => void | TraceSpot;

/**
 * The background agents a thread's turns started outside their own process
 * tree (`claude --bg` sessions, Orca workers), found from the thread's tool
 * trace and stopped through each tool's own CLI. Never throws.
 */
export type BackgroundAgentsPort = {
  stopForThread: (q: {
    channelId: string;
    threadTs: string;
    /** Who asked: their own launches are theirs to stop. */
    actor: string;
    /** An admin may stop anyone's. */
    mayStopOthers: boolean;
    /** Called right before each one is stopped (a stopped worker's watches end first). Must not throw. */
    beforeStop?: (launch: BackgroundLaunch) => void;
  }) => Promise<BackgroundStopResult>;
  /**
   * Whether anything the thread started is still running, or could not be
   * checked (counted as running: the answer is used to leave a thread alone).
   */
  liveForThread?: (q: { channelId: string; threadTs: string }) => Promise<boolean>;
};

/** Whose credential paid: the bot's own or the host login. Older usage rows may say `caller` (per-user tokens, now gone). */
export type UsagePayer = "bot" | "host";

/** Told about every finished run; wired at the composition root. */
export type UsageSink = (
  usage: LlmUsage,
  payer: UsagePayer,
  bill: BillingContext | undefined,
) => void;

/**
 * A durable CLI session. The first turn creates it, later turns resume it, so
 * the model keeps its own context (and its files) between messages instead of
 * being replayed a transcript each time.
 */
export type LlmSession = {
  readonly id: string;
  /** false on the turn that creates the session, true for every one after. */
  readonly resume: boolean;
  /**
   * The display name other sessions see it under. A thread's session is named
   * after the thread, so one thread can find and message another's.
   */
  readonly name?: string;
};

export type LlmCompleteParams = {
  readonly system: string;
  readonly messages: readonly PromptMessage[];
  /** Label for the bot's own turns in a rendered transcript. */
  readonly assistantName?: string;
  /** Per-call tool/sandbox policy (CLI adapter only); overrides adapter defaults. */
  readonly policy?: ToolPolicy;
  /**
   * Run on whatever interactive login the host holds, rather than on any setup
   * token (CLI adapter only).
   *
   * A `claude setup-token` credential carries NO claude.ai connector
   * authorisation - under one the CLI loads zero `mcp__` tools, verified - so a
   * task that genuinely needs a connector cannot run on one. Tickets need
   * Notion, and there is no Notion credential of our own to give them, so they
   * run on the host session instead. Everything else keeps the bot's own token, apart from a turn the
   * owner's own message started: that one holds an owner ticket instead (`application/ownerTickets.ts`)
   * and gets the host login and the connectors without this flag (falling back to the bot's token without connectors when that login is refused).
   */
  readonly useHostLogin?: boolean;
  /**
   * Extra environment for this run's process (CLI adapter only), set after the
   * bot's own is scrubbed of secrets. Used to hand a review ONE short-lived,
   * repo-scoped credential (`GH_TOKEN`) so its `gh` writes as the GitHub App.
   */
  readonly env?: Readonly<Record<string, string>>;
  /**
   * Ends the run when aborted (CLI adapter only): the child process is killed,
   * exactly as the timeout does. A turn can last the better part of an hour, so
   * there has to be a way to stop one that is going the wrong way.
   */
  readonly signal?: AbortSignal;
  /**
   * This turn's command ticket, placed in the spawned CLI's environment rather
   * than written into its prompt (CLI adapter only).
   *
   * A thread holds one long-lived session, so the model's context accumulates
   * every prompt it has been handed. A ticket printed there is one the model
   * will eventually retype from memory - dead by then, and belonging to
   * whoever was speaking at the time. A process environment cannot be stale.
   */
  readonly runTicket?: string;
  /** Continue a durable session instead of a one-shot call (CLI adapter only). */
  readonly session?: LlmSession;
  /**
   * Who this run is for, so what it cost can be attributed. Optional because a
   * run that cannot say whose it is should still happen - it is recorded
   * without an owner rather than not recorded at all.
   */
  readonly bill?: BillingContext;
  /**
   * Told what the run cost when the CLI reported it (CLI adapter only), for a
   * caller that has no stream sink to hear the `usage` event on - a turn nobody
   * watched live still signs its reply with what it cost.
   */
  readonly onUsage?: (usage: LlmUsage) => void;
  /**
   * Told each time the CLI's list of live background tasks changes (CLI adapter
   * only), so whoever keeps it knows what a dying process takes with it. An
   * empty list means none left.
   */
  readonly onBackgroundTasks?: (tasks: readonly string[]) => void;
  /**
   * Told, right after the CLI exits, which background tasks it took with it (CLI
   * adapter only) - never for a run the caller aborted itself. When set, the
   * caller owns telling the thread, and the notice is no longer appended to the
   * reply: by then that reply's Slack stream is usually closed.
   */
  readonly onBackgroundCutOff?: (tasks: readonly string[]) => void;
  /**
   * Shown the run's events (tool steps, text, usage) as they happen, without changing what `complete` returns or
   * throws: a turn nobody streams (a bot-started one) shows its tool steps through it, while a stopped or killed run
   * still throws instead of handing back a fragment, as `stream` would. CLI adapter, traced runs only (the one-shot
   * json run has no events); must not throw, a throw is ignored.
   */
  readonly onEvent?: LlmStreamSink;
  /**
   * Told each Bash command the moment the model has written it, before the
   * shell runs it (CLI adapter only, streamed and traced runs alike, so a turn
   * with no Slack sink is seen too). Must not throw; a throw is ignored.
   */
  readonly onBashCommand?: (command: string) => void;
};

/** Anything that can turn a system prompt + history into a reply. */
export type LlmPort = {
  /** One-shot: resolve with the full reply text. */
  complete: (params: LlmCompleteParams) => Promise<string>;
  /**
   * Optional streaming: emit deltas/tool events through `sink` as they arrive,
   * and resolve with the final reply text. Adapters without streaming omit this
   * and callers fall back to `complete`.
   */
  stream?: (params: LlmCompleteParams, sink: LlmStreamSink) => Promise<string>;
};

/** Injectable clock so time-dependent logic stays deterministic in tests. */
export type Clock = () => number;
