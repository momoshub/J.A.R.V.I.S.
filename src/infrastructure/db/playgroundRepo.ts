/**
 * Threads the owner marked as a playground (`playground on`): see `domain/playground.ts`.
 *
 * Read once per turn (a point lookup), written by the command alone. A row is live only while `expires_at` is in the future,
 * so expiry needs no timer: an expired row is never returned and is pruned on the next write.
 */
import type { DbClient } from "./client.ts";
import { playgroundLive, type PlaygroundEntry } from "../../domain/playground.ts";

type Row = { channel_id: string; thread_ts: string; role: string; started_by: string; started_at: number; expires_at: number };

const toEntry = (r: Row): PlaygroundEntry => ({
  channelId: r.channel_id,
  threadTs: r.thread_ts,
  role: r.role,
  startedBy: r.started_by,
  startedAt: r.started_at,
  expiresAt: r.expires_at,
});

export type PlaygroundRepo = {
  /** The live playground of this thread, or undefined (none, or its time is up). */
  active: (channelId: string, threadTs: string, now: number) => PlaygroundEntry | undefined;
  /** Switch a thread on (or change its role and expiry). */
  start: (entry: PlaygroundEntry) => void;
  /** Switch a thread off. False when it was not on. */
  stop: (channelId: string, threadTs: string, now: number) => boolean;
  /** Every live playground, soonest to expire first. */
  list: (now: number) => PlaygroundEntry[];
};

export const createPlaygroundRepo = (db: DbClient): PlaygroundRepo => {
  const one = db.query<Row, [string, string]>("SELECT * FROM playground_threads WHERE channel_id = ? AND thread_ts = ?");
  const upsert = db.query(
    `INSERT INTO playground_threads (channel_id, thread_ts, role, started_by, started_at, expires_at)
     VALUES ($channelId, $threadTs, $role, $by, $at, $expires)
     ON CONFLICT (channel_id, thread_ts) DO UPDATE SET role = $role, started_by = $by, started_at = $at, expires_at = $expires`,
  );
  const del = db.query("DELETE FROM playground_threads WHERE channel_id = $channelId AND thread_ts = $threadTs");
  const prune = db.query("DELETE FROM playground_threads WHERE expires_at <= $now");
  const all = db.query<Row, []>("SELECT * FROM playground_threads ORDER BY expires_at ASC");

  return {
    active: (channelId, threadTs, now) => {
      const r = one.get(channelId, threadTs);
      const entry = r ? toEntry(r) : undefined;
      return entry && playgroundLive(entry, now) ? entry : undefined;
    },
    start: (entry) => {
      prune.run({ $now: entry.startedAt });
      upsert.run({ $channelId: entry.channelId, $threadTs: entry.threadTs, $role: entry.role, $by: entry.startedBy, $at: entry.startedAt, $expires: entry.expiresAt });
    },
    stop: (channelId, threadTs, now) => {
      const r = one.get(channelId, threadTs);
      const was = !!r && playgroundLive(toEntry(r), now);
      del.run({ $channelId: channelId, $threadTs: threadTs });
      prune.run({ $now: now });
      return was;
    },
    list: (now) => all.all().map(toEntry).filter((e) => playgroundLive(e, now)),
  };
};
