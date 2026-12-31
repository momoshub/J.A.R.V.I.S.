/**
 * Thread session repository - the CLI session bound to a Slack thread.
 *
 * Keeping the id in the database rather than in memory means a thread survives
 * a restart: the next message resumes the same session instead of starting the
 * conversation over. One row per (thread, tier); see `domain/threadSession.ts`
 * for why the tier is part of the key.
 */
import type { DbClient } from "./client.ts";
import type { SessionTier } from "../../domain/threadSession.ts";

export type ThreadSession = {
  sessionId: string;
  /** Fingerprint of the rules this session was opened under. */
  promptHash: string;
  /** Slack ts of the newest turn this session has already been shown. */
  lastTs: string;
  /** Turns taken on this session, for the dashboard and for sanity checks. */
  turns: number;
  createdAt: number;
  usedAt: number;
  /**
   * Per-call context tokens of the last turn that ran on this session (`domain/contextSize.ts`), or undefined before
   * one landed. Turn routing rotates a session past its budget at the next turn's start (`domain/turnRouting.ts`).
   */
  ctxTokens?: number;
  /**
   * What fresh turns were handed and answered outside this session since its last turn (`domain/turnRouting.ts`
   * `carryNote`), or undefined. Kept across `claim` (a new session missed it too), cleared by `touch`.
   */
  carry?: string;
};

export type ThreadSessionRepo = {
  /** The session driving this thread at this tier, if there is one. */
  find: (channelId: string, threadTs: string, tier: SessionTier) => ThreadSession | undefined;
  /** Bind a new session to the thread, replacing any that was there. Its context size starts unknown (a new session). */
  claim: (
    channelId: string,
    threadTs: string,
    tier: SessionTier,
    sessionId: string,
    lastTs: string,
    now: number,
    promptHash: string,
  ) => void;
  /**
   * Record a turn taken on the session, and how far it has now been shown. `ctxTokens`: the turn's per-call context,
   * when it reported usage (left as it was otherwise).
   */
  touch: (channelId: string, threadTs: string, tier: SessionTier, lastTs: string, now: number, ctxTokens?: number) => void;
  /**
   * Append to the row's carry, keeping only its newest `maxChars`; touch clears it once a run on the session was handed it.
   * No row, nothing stored.
   */
  addCarry: (channelId: string, threadTs: string, tier: SessionTier, text: string, maxChars: number) => void;
  /** Rebind every tier's session of one thread to another thread (same channel or not), e.g. a made-up key onto the message later posted. */
  move: (fromChannel: string, fromTs: string, toChannel: string, toTs: string, lastTs: string) => void;
  /** Forget it - the CLI no longer has it, or someone asked for a fresh start. */
  drop: (channelId: string, threadTs: string, tier?: SessionTier) => void;
  /** Forget every thread session in one channel. */
  dropChannel: (channelId: string) => void;
};

type Row = { session_id: string; last_ts: string; turns: number; created_at: number; used_at: number; prompt_hash: string; ctx_tokens: number | null; carry: string | null };

export const createThreadSessionRepo = (db: DbClient): ThreadSessionRepo => {
  const findStmt = db.query<Row, [string, string, string]>(
    "SELECT session_id, last_ts, turns, created_at, used_at, prompt_hash, ctx_tokens, carry FROM thread_sessions WHERE channel_id = ? AND thread_ts = ? AND tier = ?",
  );
  const claimStmt = db.query(
    `INSERT INTO thread_sessions (channel_id, thread_ts, tier, session_id, last_ts, turns, created_at, used_at, prompt_hash)
     VALUES ($channel, $thread, $tier, $session, $lastTs, 1, $now, $now, $hash)
     ON CONFLICT(channel_id, thread_ts, tier)
     DO UPDATE SET session_id = excluded.session_id, last_ts = excluded.last_ts, turns = 1,
                   created_at = excluded.created_at, used_at = excluded.used_at,
                   prompt_hash = excluded.prompt_hash, ctx_tokens = NULL`,
  );
  const touchStmt = db.query(
    "UPDATE thread_sessions SET turns = turns + 1, last_ts = $lastTs, used_at = $now, ctx_tokens = COALESCE($ctx, ctx_tokens), carry = NULL WHERE channel_id = $channel AND thread_ts = $thread AND tier = $tier",
  );
  const carryStmt = db.query(
    `UPDATE thread_sessions SET carry = substr(COALESCE(carry || char(10) || char(10), '') || $text, -$max)
     WHERE channel_id = $channel AND thread_ts = $thread AND tier = $tier`,
  );
  const dropStmt = db.query(
    "DELETE FROM thread_sessions WHERE channel_id = $channel AND thread_ts = $thread AND tier = $tier",
  );
  const dropAllStmt = db.query(
    "DELETE FROM thread_sessions WHERE channel_id = $channel AND thread_ts = $thread",
  );

  const dropChannelStmt = db.query("DELETE FROM thread_sessions WHERE channel_id = $channel");

  const moveStmt = db.query(
    "UPDATE thread_sessions SET channel_id = $toChannel, thread_ts = $toTs, last_ts = $lastTs WHERE channel_id = $channel AND thread_ts = $thread",
  );

  return {
    move: (fromChannel, fromTs, toChannel, toTs, lastTs) => {
      moveStmt.run({ $toChannel: toChannel, $toTs: toTs, $lastTs: lastTs, $channel: fromChannel, $thread: fromTs });
    },
    find: (channelId, threadTs, tier) => {
      const row = findStmt.get(channelId, threadTs, tier);
      return row
        ? {
            sessionId: row.session_id,
            promptHash: row.prompt_hash,
            lastTs: row.last_ts,
            turns: row.turns,
            createdAt: row.created_at,
            usedAt: row.used_at,
            ...(row.ctx_tokens !== null ? { ctxTokens: row.ctx_tokens } : {}),
            ...(row.carry ? { carry: row.carry } : {}),
          }
        : undefined;
    },
    claim: (channelId, threadTs, tier, sessionId, lastTs, now, promptHash) => {
      claimStmt.run({ $channel: channelId, $thread: threadTs, $tier: tier, $session: sessionId, $lastTs: lastTs, $now: now, $hash: promptHash });
    },
    touch: (channelId, threadTs, tier, lastTs, now, ctxTokens) => {
      touchStmt.run({ $channel: channelId, $thread: threadTs, $tier: tier, $lastTs: lastTs, $now: now, $ctx: ctxTokens ?? null });
    },
    addCarry: (channelId, threadTs, tier, text, maxChars) => {
      carryStmt.run({ $channel: channelId, $thread: threadTs, $tier: tier, $text: text, $max: maxChars });
    },
    dropChannel: (channelId) => {
      dropChannelStmt.run({ $channel: channelId });
    },
    drop: (channelId, threadTs, tier) => {
      if (tier) dropStmt.run({ $channel: channelId, $thread: threadTs, $tier: tier });
      else dropAllStmt.run({ $channel: channelId, $thread: threadTs });
    },
  };
};
