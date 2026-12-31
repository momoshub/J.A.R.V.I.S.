/**
 * Things the bot is waiting for.
 *
 * Durable on purpose: a watch that vanished on restart would be the same
 * broken promise it exists to prevent, only harder to notice. A restart
 * re-reads them and carries on polling.
 */
import type { DbClient } from "./client.ts";
import { mergeJobCheck, watchJobKey, type WatchState } from "../../domain/watch.ts";
import { MAX_WRITE_TARGETS, normalizeTargets, parseTargets, serializeTargets, type WriteTarget } from "../../domain/writeTargets.ts";

export type Watch = {
  readonly id: number;
  readonly channelId: string;
  readonly threadTs: string;
  readonly slackUserId: string;
  readonly note: string;
  readonly check: string;
  readonly everyMs: number;
  readonly deadlineAt: number;
  readonly nextAt: number;
  readonly state: WatchState;
  readonly attempts: number;
  readonly errors: number;
  /** Consecutive check timeouts of a critical watch (not counted in `errors`); any answer resets it. */
  readonly timeouts: number;
  readonly lastError: string;
  readonly createdAt: number;
  /**
   * The owner's Slack id when the watch was created in the owner's own turn; empty for every other watch (and every row from
   * before the column), which then fires exactly as it always did.
   */
  readonly createdBy: string;
  /** Where the fired turn may write besides its own thread, as the owner's turn named them; empty means nowhere. */
  readonly writeTargets: readonly WriteTarget[];
  /** The watch whose fired turn re-armed this one and handed it (a subset of) its grant; 0 for any other watch. For the audit trail only. */
  readonly parentWatchId: number;
  /** Set with `watch --critical`: it may not stop without a successor (see {@link WatchRepo.hasCriticalSuccessor}). */
  readonly critical: boolean;
  /** The owner's one "it stopped" DM for this watch's chain: empty (none owed), `held:<why>` (owed, waiting out quiet hours) or `sent`. */
  readonly alert: string;
  /** The fired critical watch this one was set to follow (`--of <id>`); 0 for any other watch. */
  readonly successorOf: number;
  /** `watch reply` only (empty for every other watch): the thread it waits on, so a Slack event can fire it without a poll. */
  readonly replyChannel: string;
  readonly replyRoot: string;
  /** The person or bot it waits for; empty means anyone but the bot itself. */
  readonly replyFrom: string;
  /** A message must be newer than this ts to count; once fired, the ts of the message that fired it. */
  readonly replyAfter: string;
};

export type NewWatch = Omit<Watch, "id" | "state" | "attempts" | "errors" | "timeouts" | "lastError" | "nextAt" | "createdBy" | "writeTargets" | "parentWatchId" | "critical" | "alert" | "successorOf" | "replyChannel" | "replyRoot" | "replyFrom" | "replyAfter"> & {
  readonly replyChannel?: string;
  readonly replyRoot?: string;
  readonly replyFrom?: string;
  readonly replyAfter?: string;
  readonly createdBy?: string;
  readonly writeTargets?: readonly WriteTarget[];
  readonly parentWatchId?: number;
  readonly critical?: boolean;
  /** A watch re-armed from one whose owner DM was already sent or held starts as `sent`, so the chain is told once. */
  readonly alerted?: boolean;
  readonly successorOf?: number;
};

type Row = {
  id: number;
  channel_id: string;
  thread_ts: string;
  slack_user_id: string;
  note: string;
  check_cmd: string;
  every_ms: number;
  deadline_at: number;
  next_at: number;
  state: string;
  attempts: number;
  errors: number;
  timeouts: number | null;
  last_error: string;
  created_at: number;
  created_by: string | null;
  write_targets: string | null;
  parent_watch_id: number | null;
  critical: number | null;
  alert: string | null;
  successor_of: number | null;
  reply_channel: string | null;
  reply_root: string | null;
  reply_from: string | null;
  reply_after: string | null;
};

const STATES: readonly string[] = ["waiting", "fired", "expired", "cancelled", "failed"];
const asState = (v: string): WatchState => (STATES.includes(v) ? (v as WatchState) : "waiting");

const toWatch = (r: Row): Watch => ({
  id: r.id,
  channelId: r.channel_id,
  threadTs: r.thread_ts,
  slackUserId: r.slack_user_id,
  note: r.note,
  check: r.check_cmd,
  everyMs: r.every_ms,
  deadlineAt: r.deadline_at,
  nextAt: r.next_at,
  state: asState(r.state),
  attempts: r.attempts,
  errors: r.errors,
  timeouts: r.timeouts ?? 0,
  lastError: r.last_error,
  createdAt: r.created_at,
  createdBy: r.created_by ?? "",
  writeTargets: parseTargets(r.write_targets),
  parentWatchId: r.parent_watch_id ?? 0,
  critical: (r.critical ?? 0) === 1,
  alert: r.alert ?? "",
  successorOf: r.successor_of ?? 0,
  replyChannel: r.reply_channel ?? "",
  replyRoot: r.reply_root ?? "",
  replyFrom: r.reply_from ?? "",
  replyAfter: r.reply_after ?? "",
});

/** What {@link WatchRepo.arm} did: a new row, or the waiting copy of the same job it folded the new arm into (`merged`). */
export type Armed = { readonly watch: Watch; readonly merged: boolean };

export type WatchRepo = {
  /** {@link WatchRepo.arm}, for callers that only need the row that now waits. */
  add: (w: NewWatch, at: number) => Watch;
  /**
   * The one way a watch row is written (create, a fired turn's re-arm, `rearmWatch`, a `--of` successor, a CI gate), so one job
   * in one thread waits once (bug #105). A waiting row on the same channel and thread, set by the same person with the same
   * creator and the same note, whose check is the same job (`watchJobKey`), takes the new arm in place instead of a second row:
   * the newer check (merged by `mergeJobCheck`, so respawns, seen and after-ts never step back), the later deadline, the sooner
   * next check, the union of the write targets (both were granted to that creator for that thread), critical if either was and
   * the newer `--of`; its id, chain parent and counters stay, and so does its owner-DM state, except that an `alerted` arm marks a twin that owed nothing as `sent`. Anything else is a new row: a different note or
   * creator is a different job. Read and write are one IMMEDIATE transaction, so two arms racing cannot both insert.
   */
  arm: (w: NewWatch, at: number) => Armed;
  /** Watches whose next check is due, oldest first. */
  due: (now: number, limit?: number) => Watch[];
  /** Still waiting, for `watch list` and for the mindful report. */
  waiting: (limit?: number) => Watch[];
  get: (id: number) => Watch | undefined;
  /** Push the next check out, counting the attempt (and any error). */
  reschedule: (id: number, nextAt: number, at: number, error?: string) => void;
  /** Swap a waiting watch's stored check (the estimation watch carries its state in it) and push its next look out. */
  setCheck: (id: number, check: string, nextAt: number, deadlineAt: number, at: number) => void;
  /** A watched worker ended dead or stalled: the next estimated watch on its thread carries `successors` (the job's respawn count) unless told otherwise. */
  noteRespawn: (id: number, successors: number, at: number) => void;
  /** The respawn count a new estimated watch on this thread inherits (the latest unclaimed note since `since`), claimed so no later job inherits it too; undefined when none. */
  takeRespawn: (channelId: string, threadTs: string, since: number) => number | undefined;
  /** A check of a critical watch timed out: push the next check out and count it in `timeouts`, leaving `errors` (the give-up streak) alone. Returns the new streak. */
  rescheduleTimeout: (id: number, nextAt: number, at: number, error: string) => number;
  settle: (id: number, state: WatchState, at: number, error?: string) => void;
  /** End one watch if it is still waiting; false when it had already ended (or never existed). */
  cancel: (id: number, at: number) => boolean;
  /** End every watch on a thread; returns how many. */
  cancelThread: (channelId: string, threadTs: string, at: number) => number;
  /** Waiting watches bound to a thread. */
  waitingAt: (channelId: string, threadTs: string) => number;
  /** Watches that ran out of time or kept failing (`expired`, `failed`) since `since` (ms), newest first. */
  lapsedSince: (since: number, limit?: number) => Watch[];
  /** Re-bind the waiting watches of one thread to another; returns how many. */
  rebind: (channelId: string, fromTs: string, toTs: string) => number;
  /** Whether a critical watch (not cancelled) was set to follow watch `id` (`--of <id>`): the successor a fired critical watch's turn owes. */
  hasCriticalSuccessor: (id: number) => boolean;
  /** Clear (or set) the critical flag on one watch in any state (`watch done`); false when there is no such watch. */
  setCritical: (id: number, critical: boolean) => boolean;
  /** Record that the owner is owed the "it stopped" DM for this watch (`held:<why>`) or has had it (`sent`). */
  setAlert: (id: number, alert: string) => void;
  /** Watches whose owner DM is owed and held for quiet hours. */
  alertsHeld: (limit?: number) => Watch[];
  /** Waiting `watch reply` rows on one thread (channel + root ts), for the Slack event path. */
  waitingReply: (channelId: string, rootTs: string) => Watch[];
  /**
   * Settle a waiting watch as fired, once: true for the caller that won, false when it had already ended (the event and the poll
   * race for the same row, and only one may hand the thread a turn). `seenTs` is the message that fired it; the next watch on
   * that thread starts after it.
   */
  claim: (id: number, at: number, seenTs?: string) => boolean;
  /** {@link WatchRepo.settle}, but only a row still waiting: false when something else ended it first (the job engine's give-up). */
  settleWaiting: (id: number, state: WatchState, at: number, error?: string) => boolean;
  /**
   * Swap a waiting row's check only if it is still `from` (a compare-and-set): the job engine following a hand-on must not
   * overwrite an arm folded into the row while it looked. The next look is due at once.
   */
  swapCheck: (id: number, from: string, to: string, at: number) => boolean;
};

export const createWatchRepo = (db: DbClient): WatchRepo => {
  const insertStmt = db.query(
    `INSERT INTO watches
       (channel_id, thread_ts, slack_user_id, note, check_cmd, every_ms, deadline_at, next_at,
        state, attempts, errors, last_error, created_at, updated_at, created_by, write_targets, parent_watch_id, critical, alert, successor_of,
        reply_channel, reply_root, reply_from, reply_after)
     VALUES ($channelId, $threadTs, $slackUserId, $note, $check, $everyMs, $deadlineAt, $nextAt,
        'waiting', 0, 0, '', $at, $at, $createdBy, $writeTargets, $parentWatchId, $critical, $alert, $successorOf,
        $replyChannel, $replyRoot, $replyFrom, $replyAfter)
     RETURNING *`,
  );
  const dueStmt = db.query<Row, [number, number]>(
    "SELECT * FROM watches WHERE state = 'waiting' AND next_at <= ? ORDER BY next_at ASC LIMIT ?",
  );
  const waitingStmt = db.query<Row, [number]>(
    "SELECT * FROM watches WHERE state = 'waiting' ORDER BY id ASC LIMIT ?",
  );
  const getStmt = db.query<Row, [number]>("SELECT * FROM watches WHERE id = ?");
  const rescheduleStmt = db.query(
    `UPDATE watches SET next_at = $nextAt, attempts = attempts + 1, updated_at = $at,
       errors = CASE WHEN $error = '' THEN 0 ELSE errors + 1 END,
       timeouts = 0,
       last_error = $error
     WHERE id = $id`,
  );
  const noteRespawnStmt = db.query("UPDATE watches SET last_error = $note, updated_at = $at WHERE id = $id AND state = 'fired'");
  const takeRespawnStmt = db.query<{ id: number; last_error: string }, { $channel: string; $thread: string; $since: number }>(
    "SELECT id, last_error FROM watches WHERE channel_id = $channel AND thread_ts = $thread AND last_error LIKE 'respawn:%' AND updated_at >= $since ORDER BY updated_at DESC, id DESC LIMIT 1",
  );
  const claimRespawnStmt = db.query("UPDATE watches SET last_error = 'respawn-taken:' || substr(last_error, 9) WHERE id = $id");
  const setCheckStmt = db.query("UPDATE watches SET check_cmd = $check, next_at = $nextAt, deadline_at = $deadlineAt, errors = 0, timeouts = 0, updated_at = $at WHERE id = $id AND state = 'waiting'");
  const rescheduleTimeoutStmt = db.query<{ timeouts: number }, { $id: number; $nextAt: number; $at: number; $error: string }>(
    `UPDATE watches SET next_at = $nextAt, attempts = attempts + 1, updated_at = $at,
       timeouts = timeouts + 1, last_error = $error
     WHERE id = $id RETURNING timeouts`,
  );
  const settleStmt = db.query(
    "UPDATE watches SET state = $state, updated_at = $at, last_error = COALESCE($error, last_error) WHERE id = $id",
  );
  const cancelStmt = db.query(
    "UPDATE watches SET state = 'cancelled', updated_at = $at WHERE id = $id AND state = 'waiting'",
  );
  const settleWaitingStmt = db.query(
    "UPDATE watches SET state = $state, updated_at = $at, last_error = COALESCE($error, last_error) WHERE id = $id AND state = 'waiting'",
  );
  const swapCheckStmt = db.query(
    "UPDATE watches SET check_cmd = $to, next_at = $at, errors = 0, timeouts = 0, updated_at = $at WHERE id = $id AND state = 'waiting' AND check_cmd = $from",
  );
  const cancelThreadStmt = db.query(
    "UPDATE watches SET state = 'cancelled', updated_at = $at WHERE channel_id = $channelId AND thread_ts = $threadTs AND state = 'waiting'",
  );

  const lapsedStmt = db.query<Row, [number, number]>(
    "SELECT * FROM watches WHERE state IN ('expired', 'failed') AND updated_at >= ? ORDER BY updated_at DESC LIMIT ?",
  );
  const waitingAtStmt = db.query<{ n: number }, [string, string]>(
    "SELECT COUNT(*) AS n FROM watches WHERE channel_id = ? AND thread_ts = ? AND state = 'waiting'",
  );
  const rebindStmt = db.query(
    "UPDATE watches SET thread_ts = $toTs WHERE channel_id = $channelId AND thread_ts = $fromTs AND state = 'waiting'",
  );

  const waitingReplyStmt = db.query<Row, [string, string]>(
    "SELECT * FROM watches WHERE reply_channel = ? AND reply_root = ? AND state = 'waiting' ORDER BY id ASC",
  );
  const claimStmt = db.query(
    "UPDATE watches SET state = 'fired', updated_at = $at, reply_after = CASE WHEN $seen = '' THEN reply_after ELSE $seen END WHERE id = $id AND state = 'waiting'",
  );

  const twinsStmt = db.query<Row, { $channel: string; $thread: string; $user: string; $createdBy: string; $note: string }>(
    `SELECT * FROM watches WHERE state = 'waiting' AND channel_id = $channel AND thread_ts = $thread AND slack_user_id = $user
       AND created_by = $createdBy AND note = $note AND check_cmd != '' ORDER BY id ASC`,
  );
  const foldStmt = db.query(
    `UPDATE watches SET check_cmd = $check, every_ms = $everyMs, deadline_at = $deadlineAt, next_at = $nextAt, write_targets = $writeTargets,
       critical = $critical, successor_of = $successorOf, reply_after = $replyAfter, alert = $alert, updated_at = $at
     WHERE id = $id AND state = 'waiting'`,
  );
  const successorStmt = db.query<{ n: number }, [number]>(
    "SELECT COUNT(*) AS n FROM watches WHERE successor_of = ? AND critical = 1 AND state != 'cancelled'",
  );
  const setCriticalStmt = db.query("UPDATE watches SET critical = $critical WHERE id = $id");
  const setAlertStmt = db.query("UPDATE watches SET alert = $alert WHERE id = $id");
  const alertsHeldStmt = db.query<Row, [number]>("SELECT * FROM watches WHERE alert LIKE 'held:%' ORDER BY id ASC LIMIT ?");

  const insert = (w: NewWatch, at: number): Watch =>
    toWatch(
      insertStmt.get({
        $channelId: w.channelId,
        $threadTs: w.threadTs,
        $slackUserId: w.slackUserId,
        $note: w.note.slice(0, 2000),
        $check: w.check.slice(0, 2000),
        $everyMs: w.everyMs,
        $deadlineAt: w.deadlineAt,
        // The first check waits one interval: whatever it is watching has
        // only just been started, so asking immediately is a wasted probe.
        $nextAt: at + w.everyMs,
        $at: at,
        // Targets only mean something with a creator: the grant is the owner's turn's, never anyone else's.
        $createdBy: w.createdBy ?? "",
        $writeTargets: w.createdBy ? serializeTargets((w.writeTargets ?? []).slice(0, MAX_WRITE_TARGETS)) : "",
        // Only an owner-created watch has a parent worth naming (with or without targets: the chain caps count it).
        $parentWatchId: w.createdBy ? (w.parentWatchId ?? 0) : 0,
        $critical: w.critical ? 1 : 0,
        $alert: w.alerted ? "sent" : "",
        $successorOf: w.critical ? (w.successorOf ?? 0) : 0,
        $replyChannel: w.replyChannel ?? "",
        $replyRoot: w.replyRoot ?? "",
        $replyFrom: w.replyFrom ?? "",
        $replyAfter: w.replyAfter ?? "",
      }) as Row,
    );

  const stored = (w: NewWatch) => ({ note: w.note.slice(0, 2000), check: w.check.slice(0, 2000), createdBy: w.createdBy ?? "" });
  const arm = db.transaction((w: NewWatch, at: number): Armed => {
    const s = stored(w);
    const key = s.check ? watchJobKey(s.check) : "";
    const twin = key
      ? twinsStmt
          .all({ $channel: w.channelId, $thread: w.threadTs, $user: w.slackUserId, $createdBy: s.createdBy, $note: s.note })
          .map(toWatch)
          .find((x) => watchJobKey(x.check) === key)
      : undefined;
    if (!twin) return { watch: insert(w, at), merged: false };
    const critical = twin.critical || !!w.critical;
    const targets = s.createdBy ? normalizeTargets([...twin.writeTargets, ...(w.writeTargets ?? [])]).slice(0, MAX_WRITE_TARGETS) : [];
    const newer = w.replyAfter ?? "";
    foldStmt.run({
      $id: twin.id,
      $check: mergeJobCheck(twin.check, s.check).slice(0, 2000),
      $everyMs: w.everyMs,
      $deadlineAt: Math.max(twin.deadlineAt, w.deadlineAt),
      $nextAt: Math.min(twin.nextAt, at + w.everyMs),
      $writeTargets: s.createdBy ? serializeTargets(targets) : "",
      $critical: critical ? 1 : 0,
      // The newer `--of` is the fired watch whose guard is asking right now; without one the waiting copy's stays.
      $successorOf: critical ? (w.critical && w.successorOf ? w.successorOf : twin.successorOf) : 0,
      $replyAfter: Number(newer || 0) > Number(twin.replyAfter || 0) ? newer : twin.replyAfter,
      // A re-arm whose owner DM is already accounted for (`alerted`) marks the twin so; one still owed (`held:`) is never dropped.
      $alert: w.alerted && twin.alert === "" ? "sent" : twin.alert,
      $at: at,
    });
    return { watch: toWatch(getStmt.get(twin.id) as Row), merged: true };
  });
  // IMMEDIATE: the write lock is taken before the read, so a second connection cannot read the same "no twin" in between.
  const armNow = (w: NewWatch, at: number): Armed => arm.immediate(w, at);

  return {
    waitingReply: (channelId, rootTs) => (channelId && rootTs ? waitingReplyStmt.all(channelId, rootTs).map(toWatch) : []),
    claim: (id, at, seenTs = "") => claimStmt.run({ $id: id, $at: at, $seen: seenTs }).changes > 0,
    hasCriticalSuccessor: (id) => (successorStmt.get(id)?.n ?? 0) > 0,
    setCritical: (id, critical) => setCriticalStmt.run({ $id: id, $critical: critical ? 1 : 0 }).changes > 0,
    setAlert: (id, alert) => void setAlertStmt.run({ $id: id, $alert: alert.slice(0, 40) }),
    alertsHeld: (limit = 20) => alertsHeldStmt.all(Math.max(1, limit)).map(toWatch),
    lapsedSince: (since, limit = 50) => lapsedStmt.all(since, Math.max(1, limit)).map(toWatch),
    waitingAt: (channelId, threadTs) => waitingAtStmt.get(channelId, threadTs)?.n ?? 0,
    arm: armNow,
    add: (w, at) => armNow(w, at).watch,
    rebind: (channelId, fromTs, toTs) => rebindStmt.run({ $channelId: channelId, $fromTs: fromTs, $toTs: toTs }).changes,
    due: (now, limit = 20) => dueStmt.all(now, Math.max(1, limit)).map(toWatch),
    waiting: (limit = 50) => waitingStmt.all(Math.max(1, limit)).map(toWatch),
    get: (id) => {
      const r = getStmt.get(id);
      return r ? toWatch(r) : undefined;
    },
    reschedule: (id, nextAt, at, error = "") =>
      void rescheduleStmt.run({ $id: id, $nextAt: nextAt, $at: at, $error: error.slice(0, 300) }),
    setCheck: (id, check, nextAt, deadlineAt, at) => void setCheckStmt.run({ $id: id, $check: check, $nextAt: nextAt, $deadlineAt: deadlineAt, $at: at }),
    noteRespawn: (id, successors, at) => void noteRespawnStmt.run({ $id: id, $note: `respawn:${successors}`, $at: at }),
    takeRespawn: (channelId, threadTs, since) => {
      const row = takeRespawnStmt.get({ $channel: channelId, $thread: threadTs, $since: since });
      if (!row) return undefined;
      claimRespawnStmt.run({ $id: row.id });
      const n = Number(row.last_error.slice(8));
      return Number.isInteger(n) && n >= 0 ? n : undefined;
    },
    rescheduleTimeout: (id, nextAt, at, error) =>
      rescheduleTimeoutStmt.get({ $id: id, $nextAt: nextAt, $at: at, $error: error.slice(0, 300) })?.timeouts ?? 0,
    settle: (id, state, at, error) =>
      void settleStmt.run({ $id: id, $state: state, $at: at, $error: error?.slice(0, 300) ?? null }),
    cancel: (id, at) => cancelStmt.run({ $id: id, $at: at }).changes > 0,
    settleWaiting: (id, state, at, error) =>
      settleWaitingStmt.run({ $id: id, $state: state, $at: at, $error: error?.slice(0, 300) ?? null }).changes > 0,
    swapCheck: (id, from, to, at) => swapCheckStmt.run({ $id: id, $from: from, $to: to, $at: at }).changes > 0,
    cancelThread: (channelId, threadTs, at) =>
      Number(cancelThreadStmt.run({ $channelId: channelId, $threadTs: threadTs, $at: at }).changes),
  };
};
