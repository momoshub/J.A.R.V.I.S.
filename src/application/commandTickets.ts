/**
 * One-turn tickets for running a command on someone's behalf.
 *
 * The brain can ask the bot to run a real command, but it must not be the one
 * to say *whose* command it is: a sandboxed session that could name its own
 * actor could name the owner instead, and a `pal` would have a way to run
 * anything. So the bot mints a ticket bound to the person it is actually
 * talking to, hands that to the brain, and resolves the actor from the ticket
 * when it comes back. The brain never names anyone.
 *
 * Tickets live in memory: they are worth nothing after the conversation has
 * moved on, and losing them on restart is the correct behaviour. A ticket also
 * ends with its turn (`revoke`, called where the turn ends on success, error and
 * abort alike), so a copy of it outlives the turn by nothing; the TTL is only the
 * backstop for a turn that never ended.
 *
 * The use budget is a RUNAWAY GUARD, not a rate limit. It was five, which is
 * neither: asked to delete 26 messages the bot got through five, was told its
 * ticket was "not valid any more", guessed twice at why, and ended up offering
 * to bypass the audited command path with a raw API call - which is the exact
 * escalation this whole mechanism exists to prevent. A guard that stops
 * ordinary work turns into pressure to work around it. The number is now big
 * enough that only a loop hits it, and a spent ticket says so in those words
 * rather than looking like an expired one.
 */
import { playgroundActorId } from "../domain/playground.ts";
import type { WatchGrant, WriteTarget } from "../domain/writeTargets.ts";
import type { Clock } from "./ports.ts";

/**
 * How long a ticket stays good: the longest turn, not a session. It was 20
 * minutes, and a long self-fix turn (full test suite, then commit) outlived it
 * and was refused mid-commit with "not valid any more" (2026-11-14). 3 hours
 * matches the Slack helper ticket (`SLACK_TICKET_TTL_MS`).
 */
export const TICKET_TTL_MS = 3 * 60 * 60_000;
/**
 * Commands one turn may trigger. High enough that real bulk work finishes and
 * only an unbounded loop reaches it; the TTL bounds it in time as well.
 */
export const TICKET_USES = 50;

export type TicketContext = {
  /** Slack id the command runs as. */
  actor: string;
  channel: string;
  threadTs?: string;
  /** The message that started the turn, so a command it runs can point back at it. */
  messageTs?: string;
  /**
   * The owner's own message started this turn (the same decision that gives its Slack ticket the owner bit, made by the bot from the
   * inbound event, never by the brain). Only `watch` reads it, to let a watch it creates write where the turn named.
   */
  owner?: true;
  /** With `owner`: the channels and threads the owner's own message named (links, mentions, ids). */
  named?: readonly WriteTarget[];
  /**
   * The turn is the owner's playground (`playground on`): it acts as THIS reduced role, never the actor's own, wherever the ticket is
   * redeemed (command bridge, `gh` / `orca` shims, GitHub App actions) and its commands run under `playgroundActorId`. Set by the bot
   * from its own record, never by the brain. Absent: the actor's own role.
   */
  role?: string;
  /** A watch started this turn (`trigger: "watch"`, set by the bot's own watcher): the run bridge refuses owner-only commands in it. */
  watch?: true;
  /**
   * With `watch`: the grant the fired watch carries (set by the bot's own watcher from the watch row, never by the brain). Only `watch`
   * reads it, so a watch the fired turn re-arms inherits no more than the parent had (`commands/schedule.ts`).
   */
  watchGrant?: WatchGrant;
};

/**
 * Why a ticket did not resolve. The distinction matters: "spent" is a budget
 * the turn can report honestly, "expired" and "unknown" mean the ticket is
 * simply gone and retrying is pointless, and "revoked" means its turn has ended.
 */
export type TicketRefusal = "unknown" | "expired" | "spent" | "revoked";

export type TicketResult =
  | { readonly ok: true; readonly ctx: TicketContext; readonly left: number }
  | { readonly ok: false; readonly reason: TicketRefusal; readonly limit: number };

export type CommandTickets = {
  issue: (ctx: TicketContext) => string;
  /** Resolve and spend a use. */
  redeem: (token: string) => TicketResult;
  /**
   * Resolve without spending a use. For a read that only needs to know whose turn
   * this is. A spent ticket still resolves: its budget is for commands, not for
   * saying where a turn ran. Unknown and expired tickets refuse as `redeem` does.
   */
  peek: (token: string) => TicketResult;
  /** End a ticket with its turn. Later redeems and peeks refuse as `revoked`. Revoking twice, or an unknown token, is a no-op. */
  revoke: (token: string) => void;
  /** Revoke every live ticket (shutdown). */
  revokeAll: () => void;
};

type Entry = TicketContext & { expiresAt: number; used: number };

export const createCommandTickets = (
  clock: Clock,
  newToken: () => string = () => crypto.randomUUID().replaceAll("-", ""),
  uses: number = TICKET_USES,
): CommandTickets => {
  const live = new Map<string, Entry>();
  // Tokens of ended turns, kept (with their expiry) so a late copy is told "revoked", not "never heard of it".
  const revoked = new Map<string, number>();

  const sweep = (now: number): void => {
    for (const [token, e] of live) if (e.expiresAt <= now) live.delete(token);
    for (const [token, until] of revoked) if (until <= now) revoked.delete(token);
  };

  const resolve = (token: string, spend: boolean): TicketResult => {
    const entry = live.get(token);
    if (!entry) return { ok: false, reason: revoked.has(token) ? "revoked" : "unknown", limit: uses };
    const now = clock();
    if (entry.expiresAt <= now) {
      live.delete(token);
      return { ok: false, reason: "expired", limit: uses };
    }
    // Kept until it expires rather than deleted on the last use, so the next
    // attempt can say "you have spent this turn's budget" instead of the
    // indistinguishable "I have never heard of that ticket".
    if (spend && entry.used >= uses) return { ok: false, reason: "spent", limit: uses };
    if (spend) entry.used += 1;
    return {
      ok: true,
      ctx: {
        actor: entry.actor,
        channel: entry.channel,
        threadTs: entry.threadTs,
        messageTs: entry.messageTs,
        ...(entry.role ? { role: entry.role } : {}),
        ...(entry.owner ? { owner: true as const, named: entry.named ?? [] } : {}),
        ...(entry.watch ? { watch: true as const, ...(entry.watchGrant ? { watchGrant: entry.watchGrant } : {}) } : {}),
      },
      left: Math.max(0, uses - entry.used),
    };
  };

  return {
    issue: (ctx) => {
      const now = clock();
      sweep(now);
      const token = newToken();
      live.set(token, { ...ctx, expiresAt: now + TICKET_TTL_MS, used: 0 });
      return token;
    },
    redeem: (token) => resolve(token, true),
    peek: (token) => resolve(token, false),
    revoke: (token) => {
      const entry = live.get(token);
      if (!entry) return;
      live.delete(token);
      revoked.set(token, entry.expiresAt);
    },
    revokeAll: () => {
      for (const [token, e] of live) revoked.set(token, e.expiresAt);
      live.clear();
    },
  };
};

/**
 * The standing a ticket's turn acts with: the actor's record, as the ticket's role when it carries one (the owner's playground).
 * Every place that turns a redeemed ticket into a user goes through here, so a reduced ticket is reduced everywhere.
 */
export const ticketUser = <U extends { readonly role: string }>(user: U | undefined, role: string | undefined): U | undefined =>
  user && role ? { ...user, role } : user;

/**
 * What the exec proxy asks of a turn ticket: who, where and the ticket's own role. Without the role the owner's playground would
 * be judged as the owner there (`dashboardWiring.ts` wires exactly this, and the test holds it).
 */
export const peekStanding =
  (tickets: Pick<CommandTickets, "peek">) =>
  (token: string): { actor: string; channel: string; role?: string } | undefined => {
    const r = tickets.peek(token);
    return r.ok ? { actor: r.ctx.actor, channel: r.ctx.channel, ...(r.ctx.role ? { role: r.ctx.role } : {}) } : undefined;
  };

/** What the GitHub App actions ask of a turn ticket: the same, spending a use, and the thread; a refused ticket throws its reason. */
export const redeemStanding =
  (tickets: Pick<CommandTickets, "redeem">) =>
  (token: string): { actor: string; channel: string; threadTs?: string; role?: string } => {
    const r = tickets.redeem(token);
    if (!r.ok) throw new Error(refusalMessage(r.reason, r.limit));
    return { actor: r.ctx.actor, channel: r.ctx.channel, ...(r.ctx.threadTs ? { threadTs: r.ctx.threadTs } : {}), ...(r.ctx.role ? { role: r.ctx.role } : {}) };
  };

/**
 * The user a command from a turn runs as. A plain ticket: the stored user. A playground ticket: the reduced role AND an id no
 * owner comparison matches (`playgroundActorId`), so `claim release --force`, `watch --critical`, `coordinator` and `unblock`,
 * which compare the id with the owner's, fail closed too.
 */
export const bridgeUser = <U extends { readonly role: string; readonly slackId: string }>(stored: U, ctx: { readonly role?: string }): U =>
  ctx.role ? { ...stored, role: ctx.role, slackId: playgroundActorId(stored.slackId) } : stored;

/** What the brain is told when a ticket will not resolve. */
export const refusalMessage = (reason: TicketRefusal, limit: number): string =>
  reason === "spent"
    ? `this turn has already run its ${limit} commands, which is the runaway guard. Do NOT work around it with raw API calls - finish up, say plainly what you did and what is left, and let them ask again.`
    : reason === "revoked"
      ? "that ticket belonged to a turn that has already ended"
      : "that ticket is not valid any more";
