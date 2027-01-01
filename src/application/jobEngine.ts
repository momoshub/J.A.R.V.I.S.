/**
 * The durable job engine, step 1 of issue #261: worker completion as an event (`JOB_ENGINE=on`; off by default, and off is
 * exactly the shell-polled `watch worker` of before).
 *
 * A job is a row in `jobs` that stands at one step: `wait-for-event`, `timer` (backing off after failed looks), `run-turn`
 * (an event owes the thread its turn) or `done`. Each tick:
 *
 * 1. adopts every waiting `watch worker` row that has no job yet. That is the one entry path, so every way a row is armed
 *    (set, folded, re-armed, a successor, a row from before the switch) is covered, and turning the flag on mid-wait just
 *    picks the live rows up;
 * 2. ends the jobs whose row stopped waiting (fired, cancelled, expired by anyone);
 * 3. applies the events already recorded (a restart resumes here);
 * 4. looks at each due dispatch ONCE (one `worker-show` for every job on it) and records what it saw as an event, deduped by
 *    key, in the same transaction as the job's next step;
 * 5. applies the new events.
 *
 * Orca has no push for worker state, so the look is still a poll: one in-process read per dispatch instead of one shell per
 * watch. The look itself is the script's (`infrastructure/system/orcaWorkerLook.ts`), so the events, lines and hand-back text
 * are the same. Handlers:
 *
 * - `handed-on`: Orca handed the worker's terminal on to a follow-up dispatch (`followUpOf` names this one). The old one reads
 *   as finished, which used to hand back a false FINISHED. The row's check is swapped to the new dispatch (a compare-and-set
 *   against the check it was seen under, in one transaction with the event marked applied and the job's chain) and the job
 *   keeps waiting. No turn. The old dispatch's end is settled right then (usage kept, tickets revoked, claims released:
 *   `onEarlierEnd`, all idempotent, run before that commit), so however the job ends later nothing of it is left held. What
 *   it printed is kept in the job's chain and named in the final hand-back. A dispatch whose follow-up was read and is NOT a
 *   continuation of it is not followed: its finish is handed back as before. A follow-up that could not be read, or that
 *   does not say yet what it follows, is "could not tell": a failed look (back off, look again, no event), and only after
 *   `MAX_JOB_ERRORS` such looks does the old finish go back as before.
 * - `extended`: the estimate look found the worker moving; the watcher re-arms it silently (`Watcher.deliver`).
 * - `finished` / `died` / `waiting` / `stalled`: `run-turn`. The watcher's own exit-0 path (`Watcher.deliver`) settles the
 *   row through `claim` and hands the thread its turn, so however often the event is delivered there is one turn.
 *
 * Delivery guarantee, stated exactly: an event is recorded before its handler runs, so a crash before the claim replays
 * it (at least once); `claim` makes the replay a no-op once the turn was handed. From the claim to the turn's start it is
 * at most once (a crash there loses the hand-back), the same window as the shell path. A two-phase claim is a follow-up.
 *
 * The deadline of an owned row is judged here, after the look, so a worker that finished just before it hands back
 * "finished", not "expired". The watcher keeps only a backstop (see `OWNED_BACKSTOP_MS`).
 */
import { MAX_JOB_ERRORS, TERMINAL_KINDS, WORKER_JOB, chainOf, chainedOutput, earlierEndOutput, followUpOfShown, handedOnOf, jobBackoffMs, jobEventKey, lookEventOf, withLink, type JobEventKind } from "../domain/jobEngine.ts";
import { withWorkerDispatch, workerCheckOf } from "../domain/watch.ts";
import type { JobRepo, Job } from "../infrastructure/db/jobRepo.ts";
import type { Watch, WatchRepo } from "../infrastructure/db/watchRepo.ts";
import type { WorkerLook, WorkerLookDeps } from "../infrastructure/system/orcaWorkerLook.ts";
import type { Watcher } from "./watcher.ts";
import { logAndIgnore } from "./ignoredError.ts";

/** One whole look at one dispatch (the script's was killed at 30s, `CHECK_TIMEOUT_MS`). */
export const LOOK_TIMEOUT_MS = 30_000;
/** What the adopt scan matches before the exact check: the script, then a quoted dispatch id. */
export const WORKER_CHECK_MARK = "orca-worker-wait.ts' 'ctx_";

export type JobEngineDeps = {
  readonly jobs: JobRepo;
  readonly watches: Pick<WatchRepo, "get" | "swapCheck" | "reschedule">;
  readonly watcher: Pick<Watcher, "deliver" | "giveUp">;
  /** The real Orca, git and clock for one dispatch (`realWorkerLookDeps`); fakes in tests. */
  readonly lookDeps: (dispatchId: string) => WorkerLookDeps;
  /** The look (`lookAtWorker`), given the `worker-show` already read for the dispatch. */
  readonly look: (dispatchId: string, args: readonly string[], deps: WorkerLookDeps, shown: string) => Promise<WorkerLook>;
  /** The watcher's end-of-worker side effects (usage kept, tickets revoked, claims released), for a dispatch followed past; run when the hand-on is applied, may run again on a replay. */
  readonly onEarlierEnd?: (w: Watch, output: string) => void;
  readonly clock: () => number;
  readonly log?: (msg: string) => void;
  readonly lookTimeoutMs?: number;
};

export type JobEngine = {
  /** One pass; a tick while one runs is a no-op. Safe on a timer. */
  readonly tick: () => Promise<void>;
};

const timed = <T>(p: Promise<T>, ms: number, what: string): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${Math.round(ms / 1000)}s`)), ms);
  });
  return Promise.race([p, late]).finally(() => clearTimeout(timer));
};

const message = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export const createJobEngine = (deps: JobEngineDeps): JobEngine => {
  const log = deps.log ?? (() => {});
  const lookTimeoutMs = deps.lookTimeoutMs ?? LOOK_TIMEOUT_MS;
  let running = false;
  /** Dispatches whose look is still running (a timed-out look keeps running): never looked at twice at once (a stall look stops the worker). */
  const inFlight = new Set<string>();

  const live = (job: Job): Watch | undefined => {
    const w = deps.watches.get(job.watchId);
    return w?.state === "waiting" ? w : undefined;
  };

  const done = (job: Job, why: string): void => {
    deps.jobs.step(job.id, "done", 0, deps.clock());
    log(`job ${job.id} (watch ${job.watchId}) done: ${why}`);
  };

  /** Give the row back to the shell path (the engine could not hand it on): the watcher looks at it on its next tick. */
  const handOver = (job: Job, w: Watch, why: string): void => {
    done(job, `handed back to the watcher: ${why}`);
    deps.watches.reschedule(w.id, deps.clock(), deps.clock());
  };

  const adopt = (): void => {
    for (const r of deps.jobs.unadopted(WORKER_CHECK_MARK)) {
      const parsed = workerCheckOf(r.check);
      if (parsed && deps.jobs.adopt(r.watchId, WORKER_JOB, parsed.dispatchId, deps.clock())) {
        log(`job for watch ${r.watchId} adopted (worker ${parsed.dispatchId})`);
      }
    }
  };

  const reap = (): void => {
    for (const job of deps.jobs.active()) if (!live(job)) done(job, "its watch is no longer waiting");
  };

  /** Apply what is recorded for this job, oldest first. Every handler is safe to run again. */
  const apply = async (jobId: number): Promise<void> => {
    for (const ev of deps.jobs.pending(jobId)) {
      const job = deps.jobs.get(jobId);
      if (!job || job.step === "done") return;
      const w = live(job);
      if (!w) {
        done(job, "its watch is no longer waiting");
        return;
      }
      const now = deps.clock();
      // Seen under another check (an arm folded in, or the shell path ran while the flag was off): look again instead.
      if (ev.seenCheck !== w.check) {
        deps.jobs.discard(ev.id);
        deps.jobs.step(job.id, "wait-for-event", now, now);
        log(`job ${job.id}: ${ev.kind} event is stale (the watch changed since); looking again`);
        continue;
      }
      const kind = ev.kind as JobEventKind;
      if (kind === "handed-on") {
        let body: { to?: unknown; lines?: unknown } = {};
        try {
          body = JSON.parse(ev.body) as typeof body;
        } catch (e) {
          logAndIgnore("job handed-on body")(e);
        }
        const from = workerCheckOf(w.check)?.dispatchId;
        const to = typeof body.to === "string" ? body.to : "";
        const next = withWorkerDispatch(w.check, to);
        const lines = Array.isArray(body.lines) ? body.lines.filter((l): l is string => typeof l === "string") : [];
        const link = from ? { from, to, lines, at: now } : undefined;
        // The old dispatch is over whatever this row does next: settle it first (idempotent, so a replay only repeats it).
        if (link && next) {
          try {
            deps.onEarlierEnd?.(w, earlierEndOutput(link));
          } catch (e) {
            logAndIgnore("job earlier dispatch end")(e);
          }
        }
        // Swap, mark applied and keep the chain together: a crash cannot leave a swapped row with its link lost.
        const swapped =
          link && next
            ? deps.jobs.atomically(() => {
                if (!deps.watches.swapCheck(w.id, w.check, next, now)) return false;
                deps.jobs.applied(ev.id, now);
                deps.jobs.step(job.id, "wait-for-event", now, now, { subject: to, payload: withLink(job.payload, link) });
                return true;
              })
            : false;
        if (swapped) log(`job ${job.id}: worker ${from} was handed on to ${to}; following it`);
        else {
          deps.jobs.discard(ev.id);
          deps.jobs.step(job.id, "wait-for-event", now, now);
          log(`job ${job.id}: hand-on to ${to || "?"} not applied (the watch changed); looking again`);
        }
        continue;
      }
      if (kind === "extended") {
        const r = await deps.watcher.deliver(w, ev.body);
        deps.jobs.applied(ev.id, deps.clock());
        if (r === "dropped" && live(job)) {
          handOver(job, w, "the extension was not taken");
          return;
        }
        deps.jobs.step(job.id, "wait-for-event", deps.clock() + w.everyMs, deps.clock());
        continue;
      }
      if (TERMINAL_KINDS.has(kind)) {
        const chain = chainOf(job.payload);
        const r = await deps.watcher.deliver(w, chainedOutput(ev.body, chain));
        deps.jobs.applied(ev.id, deps.clock());
        if (r === "fired") done(job, `${kind} handed back`);
        else if (live(job)) handOver(job, w, `the ${kind} event was not taken`);
        else done(job, `${kind}: the watch had already ended`);
        return;
      }
      // An event kind this engine does not know (a newer process wrote it): leave it to the watcher.
      deps.jobs.applied(ev.id, now);
      handOver(job, w, `unknown event ${ev.kind}`);
      return;
    }
  };

  /** A look failed (Orca not runnable, timed out): back off; give up as the watcher would after MAX_JOB_ERRORS. */
  const failed = (job: Job, w: Watch, error: string): void => {
    const now = deps.clock();
    const errors = deps.jobs.step(job.id, "timer", now + jobBackoffMs(job.errors + 1), now, { error });
    log(`job ${job.id}: look failed (${errors} in a row): ${error}`);
    if (now >= w.deadlineAt) {
      deps.watcher.giveUp(w, "expired", error);
      done(job, "deadline passed");
    } else if (errors >= MAX_JOB_ERRORS) {
      deps.watcher.giveUp(w, "failed", error);
      done(job, "its looks kept failing");
    }
  };

  /**
   * A handler or a look threw (a DB error, a throwing hand-back): this job backs off so it neither blocks the others nor
   * retries every tick, and after MAX_JOB_ERRORS it goes back to the watcher.
   */
  const stumbled = (jobId: number, what: string, e: unknown): void => {
    log(`job ${jobId}: ${what} failed: ${message(e)}`);
    try {
      const job = deps.jobs.get(jobId);
      if (!job || job.step === "done") return;
      const now = deps.clock();
      const errors = deps.jobs.step(job.id, "timer", now + jobBackoffMs(job.errors + 1), now, { error: `${what}: ${message(e)}` });
      if (errors < MAX_JOB_ERRORS) return;
      const w = live(job);
      if (w) handOver(job, w, `${what} kept failing`);
      else done(job, "its watch is no longer waiting");
    } catch (again) {
      logAndIgnore("job back-off after a failure")(again);
    }
  };

  const applySafely = async (jobId: number): Promise<void> => {
    try {
      await apply(jobId);
    } catch (e) {
      stumbled(jobId, "applying its event", e);
    }
  };

  /** One `worker-show` for every due job on this dispatch, then each job's own look with its own flags. */
  const lookAt = async (dispatchId: string, group: readonly Job[]): Promise<void> => {
    const inbox = new Map<string, Promise<string>>();
    const base = deps.lookDeps(dispatchId);
    // One mailbox read per Run per look, however many watches share it.
    const lookDeps: WorkerLookDeps = {
      ...base,
      inbox: (runId) => {
        const hit = inbox.get(runId) ?? base.inbox(runId);
        inbox.set(runId, hit);
        return hit;
      },
    };
    let shown: string;
    try {
      shown = await timed(base.show(), lookTimeoutMs, `worker-show ${dispatchId}`);
    } catch (e) {
      for (const job of group) {
        const w = live(job);
        if (w) failed(job, w, `could not run orca: ${message(e)}`);
      }
      return;
    }

    let rest: readonly Job[] = group;
    const to = handedOnOf(shown);
    if (to && to !== dispatchId) {
      let next: string | undefined;
      let unsure = "";
      try {
        next = await timed(deps.lookDeps(to).show(), lookTimeoutMs, `worker-show ${to}`);
      } catch (e) {
        unsure = `handed on to ${to}, whose worker-show failed: ${message(e)}`;
      }
      const follows = next === undefined ? undefined : followUpOfShown(next);
      if (next !== undefined && follows === undefined) unsure = `handed on to ${to}, which does not say yet what it follows`;
      // Could not tell whether the new dispatch continues this one: never a FINISHED on that. Look again (a failed look),
      // and only when that has kept happening does the old finish go back as before.
      if (unsure) {
        rest = group.filter((job) => {
          const w = live(job);
          if (!w) return false;
          if (job.errors + 1 < MAX_JOB_ERRORS) {
            failed(job, w, unsure);
            return false;
          }
          log(`job ${job.id}: ${unsure}; still unsure after ${job.errors} looks, handing back the old end as before`);
          return true;
        });
      }
      // Followed only when the new dispatch was read and continues this one; one that continues another ends this as before.
      if (follows === dispatchId) {
        let lines: readonly string[] = [];
        for (const job of group) {
          const w = live(job);
          const parsed = w ? workerCheckOf(w.check) : undefined;
          if (!w || parsed?.dispatchId !== dispatchId) continue;
          if (!lines.length) {
            try {
              lines = (await timed(deps.look(dispatchId, parsed.args, lookDeps, shown), lookTimeoutMs, `look ${dispatchId}`)).lines;
            } catch (e) {
              logAndIgnore("job hand-on last look")(e);
            }
          }
          const key = jobEventKey(w.id, dispatchId, "handed-on", to);
          deps.jobs.record(job.id, { key, kind: "handed-on", body: JSON.stringify({ to, lines }), seenCheck: w.check }, "wait-for-event", deps.clock());
        }
        return;
      }
    }

    for (const job of rest) {
      try {
        await lookOne(job, dispatchId, lookDeps, shown);
      } catch (e) {
        stumbled(job.id, "its look", e);
      }
    }
  };

  /** This job's own look (its own flags) at a dispatch already shown, recorded as an event or a next step. */
  const lookOne = async (job: Job, dispatchId: string, lookDeps: WorkerLookDeps, shown: string): Promise<void> => {
    const w = live(job);
    const parsed = w ? workerCheckOf(w.check) : undefined;
    if (!w || !parsed) return;
    if (parsed.dispatchId !== dispatchId) return; // swapped since the due list was read: the next tick looks at it
    let res: WorkerLook;
    try {
      res = await timed(deps.look(dispatchId, parsed.args, lookDeps, shown), lookTimeoutMs, `look ${dispatchId}`);
    } catch (e) {
      failed(job, w, message(e));
      return;
    }
    const now = deps.clock();
    if (res.code === 0) {
      const output = res.lines.join("\n");
      const ev = lookEventOf(output);
      if (ev) {
        const key = jobEventKey(w.id, dispatchId, ev.kind, ev.extra);
        const step = TERMINAL_KINDS.has(ev.kind) ? "run-turn" : "wait-for-event";
        if (!deps.jobs.record(job.id, { key, kind: ev.kind, body: output, seenCheck: w.check }, step, now)) {
          log(`job ${job.id}: ${ev.kind} seen again (event ${key} already recorded)`);
          deps.jobs.step(job.id, "wait-for-event", now + w.everyMs, now);
        }
        return;
      }
    }
    if (res.code === 0 || res.code === 1) {
      if (now >= w.deadlineAt) {
        deps.watcher.giveUp(w, "expired", "");
        done(job, "deadline passed");
      } else deps.jobs.step(job.id, "wait-for-event", now + w.everyMs, now, { subject: dispatchId });
      return;
    }
    failed(job, w, res.lines.join(" ").slice(0, 300) || `exit ${res.code}`);
  };

  const pass = async (): Promise<void> => {
    adopt();
    reap();
    // A job backing off after a failed apply waits for its timer like any other (a poison event never spins every tick).
    for (const job of deps.jobs.active()) {
      if (job.step === "timer" && job.nextAt > deps.clock()) continue;
      if (deps.jobs.pending(job.id).length) await applySafely(job.id);
    }

    const groups = new Map<string, Job[]>();
    for (const job of deps.jobs.due(deps.clock())) {
      const w = live(job);
      const id = w ? workerCheckOf(w.check)?.dispatchId : undefined;
      if (!w) {
        done(job, "its watch is no longer waiting");
        continue;
      }
      if (!id) {
        handOver(job, w, "its check is no longer a worker check");
        continue;
      }
      groups.set(id, [...(groups.get(id) ?? []), job]);
    }
    for (const [id, group] of groups) {
      if (inFlight.has(id)) continue;
      inFlight.add(id);
      const look = lookAt(id, group);
      void look.catch(logAndIgnore("job look")).finally(() => inFlight.delete(id));
      try {
        await timed(look, lookTimeoutMs * 2, `jobs on ${id}`);
      } catch (e) {
        log(`jobs on ${id}: ${message(e)}`);
      }
      for (const job of group) if (deps.jobs.pending(job.id).length) await applySafely(job.id);
    }
  };

  return {
    tick: async () => {
      if (running) return;
      running = true;
      try {
        await pass();
      } finally {
        running = false;
      }
    },
  };
};
