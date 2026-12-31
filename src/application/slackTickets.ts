/**
 * One-turn tickets for calling Slack through the bot.
 *
 * Same idea as `commandTickets`, and deliberately a separate store: this ticket
 * names no actor and carries no role, so it cannot run a command or act on
 * GitHub, and a command ticket cannot call Slack. All it can do is ask the
 * Slack proxy for the methods on its allowlist, writing only into the channel
 * it was minted for (an owner's turn may also write into any other channel by
 * its id, and edit the bot's own messages there). A turn a watch fired carries a grant instead: three writes, into the targets
 * the owner's turn named when it set the watch, and nothing else (`domain/writeTargets.ts`).
 *
 * A ticket belongs to ONE spawned process: the CLI adapter mints it when the
 * turn starts, puts it in that process's environment and revokes it when the
 * process exits, so a copy taken out of a turn is dead by the time anyone could
 * use it. The TTL is only the backstop for a revoke that never ran.
 *
 * Tickets live in memory; a restart ends every turn anyway.
 */
import type { LoopGrant, WatchGrant } from "../domain/writeTargets.ts";
import type { BillingContext, Clock } from "./ports.ts";

/** Longer than any turn the bot allows, so a long investigation keeps its Slack access. */
export const SLACK_TICKET_TTL_MS = 3 * 60 * 60_000;
/**
 * Slack calls one turn may make. A runaway guard like the command budget, but a
 * read of a busy thread names every author with one call each, so it is much
 * higher than the command one.
 */
export const SLACK_TICKET_CALLS = 1000;

export type SlackTicketContext = {
  /** The channel writes may target; none makes the ticket read-only. */
  channel?: string;
  threadTs?: string;
  /**
   * The turn this process belongs to: the run ticket every process of one turn
   * shares (a turn may spawn several, each with its own Slack ticket). It is
   * the key of what the turn posted itself (`selfPosts`); none, no such record.
   */
  turn?: string;
  /**
   * The owner started this turn with their own message or command: its channel-scoped writes may name any channel id and its
   * `chat.update` may reach a message the bot wrote anywhere (`domain/slackProxy.ts`). Not "billed to the owner": a run charged to
   * them over other people's text (the dashboard draft, a triage) never gets it. Never a role or a person, only this one bit.
   */
  owner?: boolean;
  /**
   * A watch the owner set in their own turn fired this turn: cross-channel `chat.postMessage`, `reactions.add` and
   * `files.completeUploadExternal` into its named targets, logged with the watch id. Not the owner bit and never both.
   */
  grant?: WatchGrant;
  /**
   * An owner-approved script loop's run (no turn, no channel): a top-level `chat.postMessage` into the channels its approval DM
   * showed, and nothing else (`loopGrantAllows`, bug #113). Only ever on a channel-less ticket minted by the loop runner's shell.
   */
  loopGrant?: LoopGrant;
};

/**
 * The ticket a run gets: its channel and thread, its turn, and the owner bit only when the owner's own message started it. A
 * watch's grant rides along only when the bot's own record says the watch was the current owner's (set by the owner's turn, fired
 * as the owner) and it names at least one target.
 */
export const slackTicketContext = (bill: BillingContext | undefined, turn: string | undefined, ownerSlackId: string): SlackTicketContext | undefined => {
  if (!bill?.channel) return undefined;
  const ownerBit = bill.ownMessage && bill.actor === ownerSlackId;
  const grant = bill.watchGrant;
  return {
    channel: bill.channel,
    ...(bill.threadTs ? { threadTs: bill.threadTs } : {}),
    ...(turn ? { turn } : {}),
    ...(ownerBit ? { owner: true } : {}),
    ...(!ownerBit && grant && ownerSlackId && grant.createdBy === ownerSlackId && bill.actor === ownerSlackId && grant.targets.length > 0 ? { grant } : {}),
  };
};

export type SlackTicketRefusal = "unknown" | "expired" | "spent";

export type SlackTicketResult =
  | { readonly ok: true; readonly ctx: SlackTicketContext; readonly left: number }
  | { readonly ok: false; readonly reason: SlackTicketRefusal; readonly limit: number };

export type SlackTickets = {
  issue: (ctx: SlackTicketContext) => string;
  /** Resolve the ticket and spend one call. */
  redeem: (token: string) => SlackTicketResult;
  /** End it now; a ticket that is already gone is fine. */
  revoke: (token: string) => void;
  /**
   * Count one loop-grant post on this ticket (one ticket is one script run, bug #113): true while it has made fewer than `max`.
   * Kept on the ticket itself, looked up the way `redeem` does, so the count dies with the ticket and no spelling of the token
   * starts a second one.
   */
  takeLoopPost: (token: string, max: number) => boolean;
};

type Entry = SlackTicketContext & { expiresAt: number; used: number; loopPosts?: number };

export const createSlackTickets = (
  clock: Clock,
  newToken: () => string = () => `jvsl_${crypto.randomUUID().replaceAll("-", "")}`,
  calls: number = SLACK_TICKET_CALLS,
): SlackTickets => {
  const live = new Map<string, Entry>();

  const sweep = (now: number): void => {
    for (const [token, e] of live) if (e.expiresAt <= now) live.delete(token);
  };

  return {
    issue: (ctx) => {
      const now = clock();
      sweep(now);
      const token = newToken();
      live.set(token, { ...ctx, expiresAt: now + SLACK_TICKET_TTL_MS, used: 0 });
      return token;
    },
    redeem: (token) => {
      const entry = live.get(token);
      if (!entry) return { ok: false, reason: "unknown", limit: calls };
      if (entry.expiresAt <= clock()) {
        live.delete(token);
        return { ok: false, reason: "expired", limit: calls };
      }
      if (entry.used >= calls) return { ok: false, reason: "spent", limit: calls };
      entry.used += 1;
      return {
        ok: true,
        ctx: {
          ...(entry.channel ? { channel: entry.channel } : {}),
          ...(entry.threadTs ? { threadTs: entry.threadTs } : {}),
          ...(entry.turn ? { turn: entry.turn } : {}),
          ...(entry.owner ? { owner: true } : {}),
          ...(entry.grant ? { grant: entry.grant } : {}),
          ...(entry.loopGrant ? { loopGrant: entry.loopGrant } : {}),
        },
        left: calls - entry.used,
      };
    },
    revoke: (token) => void live.delete(token),
    takeLoopPost: (token, max) => {
      const entry = live.get(token.trim());
      if (!entry || entry.expiresAt <= clock()) return false;
      const posts = entry.loopPosts ?? 0;
      if (posts >= max) return false;
      entry.loopPosts = posts + 1;
      return true;
    },
  };
};
