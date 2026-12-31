/**
 * Arms the stall timer when a hand-back turn ended with its journey open and nothing set to pick the thread back up
 * (bug #110; the rule is `domain/stallGuard.ts`). Called by the watcher once the turn a guarded watch handed back is over.
 *
 * Fully synchronous on purpose: the read of the thread's waiting watches and the `add` of the timer have no await between
 * them (bun:sqlite is synchronous), so two hand-backs of one thread ending together cannot both see it bare and both arm.
 */
import { guardedKind, STALL_DELAY_MS, stallNote, stallVerdict, type StallVerdict, type TurnActs } from "../domain/stallGuard.ts";
import { DEFAULT_EVERY_MS } from "../domain/watch.ts";
import type { Watch, WatchRepo } from "../infrastructure/db/watchRepo.ts";
import type { Clock } from "./ports.ts";

/** How a hand-back turn ended, as the turn runner reported it. */
export type HandBackEnd = {
  readonly failed?: string;
  readonly cut?: boolean;
  /** The turn really ran (not ignored or folded into another). */
  readonly ran?: boolean;
  /** What the turn did; absent when it had no run ticket to read it by. */
  readonly acts?: TurnActs;
};

export type StallGuardDeps = {
  watches: Pick<WatchRepo, "waitingAt" | "add">;
  /** Whether a journey with status planned, doing or blocked lives in this thread. */
  journeyOpenAt: (channelId: string, threadTs: string) => boolean;
  clock: Clock;
  /** The command prefix, for the note's `coordinator blocker`. */
  prefix: string;
  log?: (msg: string) => void;
};

/** The guard the watcher calls; answers the verdict and, when it stalled, the id of the timer it armed. */
export type StallGuard = (w: Watch, end: HandBackEnd) => { readonly verdict: StallVerdict; readonly armed?: number };

export const createStallGuard = (deps: StallGuardDeps): StallGuard => {
  const log = deps.log ?? (() => {});
  return (w, end) => {
    const kind = guardedKind(w.check);
    const verdict = stallVerdict({
      kind,
      cut: end.cut,
      failed: !!end.failed,
      ran: end.ran === true,
      journeyOpen: kind ? deps.journeyOpenAt(w.channelId, w.threadTs) : false,
      waitingWatches: kind ? deps.watches.waitingAt(w.channelId, w.threadTs) : 0,
      acts: end.acts,
    });
    if (verdict !== "stalled" || !kind) {
      if (kind) log(`watch ${w.id} (${kind}) hand-back: not stalled (${verdict})`);
      return { verdict };
    }
    const now = deps.clock();
    const timer = deps.watches.add(
      {
        channelId: w.channelId,
        threadTs: w.threadTs,
        slackUserId: w.slackUserId,
        note: stallNote(deps.prefix, kind),
        // a plain timer: the deadline is the event, and a timer is not a guarded kind, so it is never nudged in turn
        check: "",
        everyMs: DEFAULT_EVERY_MS,
        deadlineAt: now + STALL_DELAY_MS,
        createdAt: now,
      },
      now,
    );
    log(`watch ${w.id} (${kind}) hand-back stalled: journey open, nothing armed; stall timer #${timer.id} in ${Math.round(STALL_DELAY_MS / 60_000)}m`);
    return { verdict, armed: timer.id };
  };
};
