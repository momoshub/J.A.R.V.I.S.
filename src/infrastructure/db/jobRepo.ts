/**
 * The job engine's rows (`jobs`, `job_events`; migration v66). See `application/jobEngine.ts` for what they mean.
 *
 * Events are deduped by key: {@link JobRepo.record} is `INSERT OR IGNORE`, so the same sighting recorded twice (a re-poll, a
 * restart that replays a poll) is one event. Recording an event and moving its job to the step it leads to is one transaction,
 * so a crash cannot leave an event with no job step to apply it, or the reverse.
 */
import type { DbClient } from "./client.ts";

export type JobStep = "wait-for-event" | "timer" | "run-turn" | "done";

export type Job = {
  readonly id: number;
  readonly kind: string;
  readonly watchId: number;
  /** The dispatch it last looked at (for grouping and the log; the live watch row is the authority). */
  readonly subject: string;
  readonly step: JobStep;
  readonly payload: string;
  readonly nextAt: number;
  readonly errors: number;
  readonly lastError: string;
  readonly createdAt: number;
  readonly updatedAt: number;
};

export type JobEvent = {
  readonly id: number;
  readonly jobId: number;
  readonly key: string;
  readonly kind: string;
  readonly body: string;
  /** The watch's check when the event was seen: a row changed since (a fold, the shell path while the flag was off) makes it stale. */
  readonly seenCheck: string;
  readonly createdAt: number;
  readonly appliedAt: number | null;
};

export type JobRepo = {
  /** Waiting watch rows with no job yet whose check names `helper` (a coarse filter; the caller matches exactly). */
  unadopted: (helper: string, limit?: number) => { readonly watchId: number; readonly check: string }[];
  /** A job for this watch; false when it already had one. */
  adopt: (watchId: number, kind: string, subject: string, at: number) => boolean;
  get: (id: number) => Job | undefined;
  ofWatch: (watchId: number) => Job | undefined;
  /** Every job not done. */
  active: (limit?: number) => Job[];
  /** Jobs whose poll is due: waiting for an event or backing off, `next_at` passed. */
  due: (now: number, limit?: number) => Job[];
  /** Whether the engine holds this watch: a job for it that is not done. */
  owns: (watchId: number) => boolean;
  /** Record an event and move the job to `step` in one transaction; false (and nothing changed) when the key was seen already. */
  record: (jobId: number, ev: { key: string; kind: string; body: string; seenCheck: string }, step: JobStep, at: number) => boolean;
  /** Events not applied yet, oldest first. */
  pending: (jobId: number) => JobEvent[];
  applied: (eventId: number, at: number) => void;
  /** Forget a stale event, so the same key can be recorded afresh by the next poll. */
  discard: (eventId: number) => void;
  /** Run `fn` in one immediate transaction on this database (the watch rows share it): all of it lands or none. */
  atomically: <T>(fn: () => T) => T;
  /** Move a job on; `errors` reset unless `error` is given, which counts one. Returns the error streak. */
  step: (jobId: number, step: JobStep, nextAt: number, at: number, opts?: { subject?: string; payload?: string; error?: string }) => number;
};

type Row = {
  id: number;
  kind: string;
  watch_id: number;
  subject: string;
  step: JobStep;
  payload: string;
  next_at: number;
  errors: number;
  last_error: string;
  created_at: number;
  updated_at: number;
};
type EventRow = {
  id: number;
  job_id: number;
  event_key: string;
  kind: string;
  body: string;
  seen_check: string;
  created_at: number;
  applied_at: number | null;
};

const toJob = (r: Row): Job => ({
  id: r.id,
  kind: r.kind,
  watchId: r.watch_id,
  subject: r.subject,
  step: r.step,
  payload: r.payload,
  nextAt: r.next_at,
  errors: r.errors,
  lastError: r.last_error,
  createdAt: r.created_at,
  updatedAt: r.updated_at,
});
const toEvent = (r: EventRow): JobEvent => ({
  id: r.id,
  jobId: r.job_id,
  key: r.event_key,
  kind: r.kind,
  body: r.body,
  seenCheck: r.seen_check,
  createdAt: r.created_at,
  appliedAt: r.applied_at,
});

export const createJobRepo = (db: DbClient): JobRepo => {
  const unadoptedStmt = db.query<{ id: number; check_cmd: string }, { $like: string; $limit: number }>(
    `SELECT w.id, w.check_cmd FROM watches w LEFT JOIN jobs j ON j.watch_id = w.id
     WHERE w.state = 'waiting' AND j.id IS NULL AND instr(w.check_cmd, $like) > 0 ORDER BY w.id LIMIT $limit`,
  );
  const adoptStmt = db.query(
    `INSERT OR IGNORE INTO jobs (kind, watch_id, subject, step, next_at, created_at, updated_at)
     VALUES ($kind, $watch, $subject, 'wait-for-event', $at, $at, $at)`,
  );
  const getStmt = db.query<Row, [number]>("SELECT * FROM jobs WHERE id = ?");
  const ofWatchStmt = db.query<Row, [number]>("SELECT * FROM jobs WHERE watch_id = ?");
  const activeStmt = db.query<Row, [number]>("SELECT * FROM jobs WHERE step != 'done' ORDER BY id LIMIT ?");
  const dueStmt = db.query<Row, [number, number]>(
    "SELECT * FROM jobs WHERE step IN ('wait-for-event', 'timer') AND next_at <= ? ORDER BY next_at, id LIMIT ?",
  );
  const ownsStmt = db.query<{ n: number }, [number]>("SELECT COUNT(*) AS n FROM jobs WHERE watch_id = ? AND step != 'done'");
  const recordStmt = db.query(
    `INSERT OR IGNORE INTO job_events (job_id, event_key, kind, body, seen_check, created_at)
     VALUES ($job, $key, $kind, $body, $seen, $at)`,
  );
  const pendingStmt = db.query<EventRow, [number]>("SELECT * FROM job_events WHERE job_id = ? AND applied_at IS NULL ORDER BY id");
  const appliedStmt = db.query("UPDATE job_events SET applied_at = $at WHERE id = $id AND applied_at IS NULL");
  const discardStmt = db.query("DELETE FROM job_events WHERE id = ? AND applied_at IS NULL");
  const stepStmt = db.query<{ errors: number }, { $id: number; $step: JobStep; $next: number; $at: number; $error: string | null }>(
    `UPDATE jobs SET step = $step, next_at = $next, updated_at = $at,
       errors = CASE WHEN $error IS NULL THEN 0 ELSE errors + 1 END,
       last_error = COALESCE($error, last_error)
     WHERE id = $id RETURNING errors`,
  );
  const subjectStmt = db.query("UPDATE jobs SET subject = $subject WHERE id = $id");
  const payloadStmt = db.query("UPDATE jobs SET payload = $payload WHERE id = $id");

  const step: JobRepo["step"] = (jobId, to, nextAt, at, opts = {}) => {
    const run = db.transaction(() => {
      if (opts.subject !== undefined) subjectStmt.run({ $id: jobId, $subject: opts.subject });
      if (opts.payload !== undefined) payloadStmt.run({ $id: jobId, $payload: opts.payload });
      return stepStmt.get({ $id: jobId, $step: to, $next: nextAt, $at: at, $error: opts.error === undefined ? null : opts.error.slice(0, 300) })?.errors ?? 0;
    });
    return run.immediate();
  };

  return {
    atomically: (fn) => db.transaction(fn).immediate(),
    unadopted: (helper, limit = 50) => unadoptedStmt.all({ $like: helper, $limit: Math.max(1, limit) }).map((r) => ({ watchId: r.id, check: r.check_cmd })),
    adopt: (watchId, kind, subject, at) => adoptStmt.run({ $kind: kind, $watch: watchId, $subject: subject, $at: at }).changes > 0,
    get: (id) => {
      const r = getStmt.get(id);
      return r ? toJob(r) : undefined;
    },
    ofWatch: (watchId) => {
      const r = ofWatchStmt.get(watchId);
      return r ? toJob(r) : undefined;
    },
    active: (limit = 200) => activeStmt.all(Math.max(1, limit)).map(toJob),
    due: (now, limit = 50) => dueStmt.all(now, Math.max(1, limit)).map(toJob),
    owns: (watchId) => (ownsStmt.get(watchId)?.n ?? 0) > 0,
    record: (jobId, ev, to, at) => {
      const run = db.transaction(() => {
        const added = recordStmt.run({ $job: jobId, $key: ev.key, $kind: ev.kind, $body: ev.body, $seen: ev.seenCheck, $at: at }).changes > 0;
        if (added) stepStmt.get({ $id: jobId, $step: to, $next: at, $at: at, $error: null });
        return added;
      });
      return run.immediate();
    },
    pending: (jobId) => pendingStmt.all(jobId).map(toEvent),
    applied: (eventId, at) => void appliedStmt.run({ $id: eventId, $at: at }),
    discard: (eventId) => void discardStmt.run(eventId),
    step,
  };
};
