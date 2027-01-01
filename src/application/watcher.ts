/**
 * The thing that actually waits.
 *
 * It runs outside every turn and every session: a timer in the bot process
 * that asks each due watch "are you ready yet" by running its shell predicate,
 * and when one finally says yes, hands the thread a fresh turn that carries on
 * from where the last one stopped.
 *
 * Polling here costs nothing - no model, no session, no queue slot - which is
 * the whole reason the waiting does not happen inside the turn. A turn asleep
 * for twenty minutes burns its own timeout AND blocks the thread it is in,
 * because the queue runs one at a time.
 *
 * Every exit tells the thread something. A watch that quietly stopped would
 * reproduce the exact failure it was built to fix, so there are only three
 * ends: it fired, it ran out of time, or its check kept erroring - and all
 * three post. The one quiet end is a cancel: someone (or the bot, stopping
 * the worker it watched) decided the wait was over, so nothing is owed.
 */
import {
  capReachedMessage,
  expiryReason,
  gaveUpMessage,
  hitMaxCap,
  currentCheck,
  firedReplyTs,
  MAX_CONSECUTIVE_ERRORS,
  readyMessage,
  stoppedDispatchIds,
  watchesWorker,
  workerDeath,
  workerDiedNotice,
  criticalAlertText,
  criticalRearmEveryMs,
  criticalTimeoutEveryMs,
  CRITICAL_TIMEOUT_ALERT_AT,
  isCheckTimeout,
  MAX_DEADLINE_MS,
  criticalNote,
  heldAlert,
  readHeldAlert,
  type CriticalLapse,
  type WatchState,
  withPrState,
  workerCheckOf,
} from "../domain/watch.ts";
import { firedPrWatch } from "../domain/prWatch.ts";
import { extensionOf, renewedDeadlineAt, respawnsOf, withEstimate } from "../domain/estimateWatch.ts";
import { decodeGate, type GateSpec } from "../domain/ciGate.ts";
import type { Watch, WatchRepo } from "../infrastructure/db/watchRepo.ts";
import type { InternalKind } from "../domain/internalMessages.ts";
import { languageNote, threadLanguage } from "../domain/threadLanguage.ts";
import { grantNote, type WatchGrant } from "../domain/writeTargets.ts";
import type { PriceTable } from "../domain/workerUsage.ts";
import { extraTargetNote } from "../domain/extraWriteTarget.ts";
import { isDayThread } from "../domain/journey.ts";
import { guardedKind, type TurnActs } from "../domain/stallGuard.ts";
import type { Clock } from "./ports.ts";
import { logAndIgnore } from "./ignoredError.ts";

/** Result of running a watch's predicate. */
export type CheckResult = {
  /** Exit code; 0 means ready, 1 not yet. Anything else is reported through `error`. */
  readonly code: number;
  readonly output: string;
  /** Set when the check is broken: it could not be run, timed out, exited 127, or exited 2 and up (its first stderr line). */
  readonly error?: string;
};

/** How a hand-back turn ended: it failed (why), a restart cut it, or it ran (and what it did, when the turn could say). */
export type TurnEnd = { readonly failed?: string; readonly cut?: boolean; readonly ran?: boolean; readonly acts?: TurnActs };

/** What the turn runner answered with `reportCut`, read loosely: anything else counts as a turn that ran, its acts unknown. */
const turnEndOf = (r: unknown): TurnEnd => {
  if (typeof r !== "object" || r === null) return { ran: true };
  const o = r as { cut?: unknown; ran?: unknown; acts?: unknown };
  if (o.cut === true) return { cut: true };
  const acts = o.acts as Partial<TurnActs> | undefined;
  return {
    ran: o.ran !== false,
    ...(acts && typeof acts === "object" ? { acts: { workerStarted: acts.workerStarted === true, buttons: acts.buttons === true } } : {}),
  };
};

/**
 * The code half of a CI gate. A row whose check is a gate spec (`ci-gate:...`)
 * is not shell and hands back no turn: the gate polls GitHub, acts on the PR
 * itself and says so in the thread. Same timer, same deadline, same durability.
 */
export type WatchGate = {
  step: (spec: GateSpec, w: Watch) => Promise<"pending" | "done">;
  stop: (spec: GateSpec, w: Watch, why: "deadline" | "errors") => Promise<void>;
};

/** How often the watcher looks again at a row the job engine owns: only to hand it back to the shell if the flag goes off. */
export const OWNED_RECHECK_MS = 5 * 60_000;
/** How long past its deadline an owned row may stay waiting before the watcher ends it itself (the engine is not ticking). */
export const OWNED_BACKSTOP_MS = 15 * 60_000;

export type WatcherDeps = {
  watches: WatchRepo;
  clock: Clock;
  /** Run a predicate. Bounded by the adapter, never here. */
  check: (cmd: string, timeoutMs: number) => Promise<CheckResult>;
  /** Start the follow-up turn in the watched thread. */
  runTurn: (req: {
    channelId: string;
    threadTs: string;
    slackUserId: string;
    text: string;
    /** Resume the thread's session even if its rules changed since. */
    keepSession?: boolean;
    /** Nobody typed it: the bot started this turn itself. */
    unprompted?: boolean;
    /** What started it, for the reply's footer. */
    trigger?: InternalKind;
    /** A `watch worker` row: the status message says `processing message from worker…`. */
    worker?: boolean;
    /** Answer `{ cut: true }` when a restart cut the turn short (it is run again by the next process). */
    reportCut?: boolean;
    /** The watch was set in the owner's turn with named write targets: the turn may write there, nowhere else outside its thread. */
    watchGrant?: WatchGrant;
  }) => Promise<unknown>;
  /** List prices now, for what a finished worker used. */
  prices: () => PriceTable;
  /** Runs the rows that guard a PR's CI; without it such a row is settled failed. */
  gate?: WatchGate;
  /**
   * Rows something else looks at (the job engine, `JOB_ENGINE=on`, owns `watch worker`): their check is not run here, the
   * engine hands what it saw to {@link Watcher.deliver}. The deadline and the setter's rights are still kept here. Absent: none.
   */
  owns?: (w: Watch) => boolean;
  /**
   * The thread's recent human messages, oldest first, so the hand-back can say
   * what language to answer in. Absent or failing: the turn is only told to
   * match the thread.
   */
  threadTexts?: (channelId: string, threadTs: string) => Promise<readonly string[]>;
  /** How long that read may take before the hand-back goes without it (default {@link THREAD_READ_TIMEOUT_MS}). */
  threadTextsTimeoutMs?: number;
  /** Say something in the thread without spending a turn. */
  say?: (channelId: string, text: string, threadTs: string) => Promise<void>;
  /**
   * Whether whoever set the watch may still have it run. A predicate is a
   * shell command run as the bot, so a person whose role was switched off (or
   * who was removed) must not keep one ticking. Absent means always.
   */
  mayRun?: (slackUserId: string) => boolean;
  log?: (msg: string) => void;
  /**
   * What a check printed when its watch fired, for whoever keeps something from
   * it (`watch worker` prints the worker's usage). Called before the hand-back
   * starts; a throw here is logged and never stops the hand-back.
   */
  onFired?: (watch: Watch, output: string) => void;
  /**
   * A critical watch whose fired turn failed or left no successor is armed again through this (`watchWiring.ts` wires the coordinator's
   * `rearmWatch`, which keeps the write grant inside its limits); returns the new watch's id. Absent: nothing is re-armed, the
   * owner is still told.
   */
  rearm?: (w: Watch, extra: { everyMs: number; critical: true; alerted: true }) => number;
  /**
   * A `watch pr` that fired on a change short of merged or closed is followed by the next one, armed here before its turn starts
   * (bug #109): same job and thread, the SAME deadline (the chain never outlives the watch that was set), the check moved on to
   * the state just handed back. Returns the new id. Absent: the turn is told to arm it itself.
   */
  follow?: (w: Watch, check: string) => number;
  /**
   * The real thread for a row left in the coordinator's made-up day thread (bug #105): today's digest, posted early as an anchor
   * when there is none yet (`coordinator.dayHome`). Such a row is moved there before it says anything or hands a turn back, so its
   * turn is not posted top-level in the DM. Absent, or no answer: the row carries on where it is, as before.
   */
  dayHome?: (channelId: string, threadTs: string) => Promise<string | undefined>;
  /**
   * The stall guard (bug #110, `application/stallGuard.ts`): called when the turn a fired worker, PR, CI or review watch handed
   * back is over, after a critical watch's own guard. Absent: nothing is judged. A throw is logged and goes no further.
   */
  stall?: (w: Watch, end: TurnEnd) => unknown;
  /** DM the owner (tagged). False or a throw means it did not go, and it is tried again on a later tick. */
  tellOwner?: (text: string) => Promise<boolean>;
  /** Whether it is quiet hours for the owner now: the tag (the DM) is held until they end. Absent: never. */
  quiet?: () => boolean;
  /**
   * A tick that cannot even read what is due. Handed over, never thrown: the
   * tick runs on a bare timer, and a rejection there kills the whole process.
   */
  onError?: (e: unknown) => void;
};

/** How long the thread read behind a hand-back's language note may take: the read is a nicety, the hand-back is the point. */
export const THREAD_READ_TIMEOUT_MS = 5_000;

/** How long the owner DMs of critical watches may take, all of them together, before the rest are left held for the next tick. */
export const OWNER_DM_TIMEOUT_MS = 15_000;

/** How long one predicate may run before it is treated as an error. */
export const CHECK_TIMEOUT_MS = 30_000;

/**
 * One line per check, enough to debug a watch that never fires: which watch, which program, how it
 * ended and how long it took. Never the arguments (a hand-written predicate can carry a secret) and
 * never the output of an answer - exit 0 prints what was said in a thread. Only a failure to run
 * (exit 2 and up, or an error) shows the first line of what the check printed, which is its reason.
 */
export const describeCheck = (w: { id: number; check: string }, res: CheckResult, ms: number): string => {
  const program = (w.check.trim().split(/\s+/)[0] ?? "").replace(/^'|'$/g, "").split("/").pop() ?? "";
  const head = `watch ${w.id} check ${program || "?"} exit=${res.code} in ${ms}ms`;
  if (res.error) return `${head} error: ${res.error.slice(0, 160)}`;
  if (res.code < 2) return head;
  return `${head} printed: ${res.output.trim().split("\n")[0]?.slice(0, 160) ?? ""}`;
};

export type Watcher = {
  /** Check everything that is due. Safe to call on a timer. */
  tick: () => Promise<void>;
  /**
   * Fire a waiting watch now, because the thing it waits for was seen without a poll (a Slack event). It goes through the same
   * settle as the poll (`claim`), so an event and a poll that both saw the reply hand the thread ONE turn: false when the
   * watch had already ended. `output` is what the check would have printed.
   */
  fireNow: (w: Watch, output: string) => boolean;
  /**
   * What an exit-0 check printed, from whoever looked instead of the poll (the job engine): exactly the poll's own exit-0 path,
   * so an estimate extension re-arms silently and an event settles through `claim` (one hand-back, however often it is
   * delivered). `"fired"` when this call handed the thread its turn, `"extended"` when it re-armed an estimate, `"dropped"`
   * when the row was no longer waiting, had already fired, or its setter may no longer run it.
   */
  deliver: (w: Watch, output: string) => Promise<"fired" | "extended" | "dropped">;
  /**
   * End a waiting row the job engine gave up on, with the poll's own words: `expired` at its deadline, `failed` after its looks
   * kept failing (`reason`). Conditional on the row still waiting, so it never overwrites a claim; true when this call ended it.
   */
  giveUp: (w: Watch, state: "expired" | "failed", reason: string) => boolean;
};

/**
 * End every waiting `watch worker` on this dispatch, whichever thread set it.
 * Called the moment the bot stops the worker itself: a worker stopped on
 * purpose is not a death, and its watch must not post one or start a redo turn.
 */
export const cancelWorkerWatches = (watches: WatchRepo, dispatchId: string, at: number): number[] =>
  watches
    .waiting(500)
    .filter((w) => watchesWorker(w.check, dispatchId))
    .filter((w) => watches.cancel(w.id, at))
    .map((w) => w.id);

/**
 * The observer a turn hands the model run (`onBashCommand`): every
 * `worker-stop` it is about to run cancels that worker's watches first. The
 * command is seen once the model has written it, before the shell runs it.
 */
export const cancelWatchesOnWorkerStop =
  (watches: WatchRepo, clock: Clock, log: (msg: string) => void = () => {}) =>
  (command: string): void => {
    for (const id of stoppedDispatchIds(command)) {
      try {
        const ended = cancelWorkerWatches(watches, id, clock());
        if (ended.length > 0) log(`worker-stop ${id}: cancelled watch ${ended.map((n) => `#${n}`).join(", ")}`);
      } catch (e) {
        log(`worker-stop ${id}: could not cancel its watches: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
  };

export const createWatcher = (deps: WatcherDeps): Watcher => {
  const log = deps.log ?? (() => {});
  // A tick that overruns its interval must not have a second one land on top
  // of it: two ticks would run the same due watch twice and fire it twice.
  let running = false;

  // The row is settled before the turn starts, so the turn itself is never
  // awaited: a hand-back can run for half an hour, and a tick held on it left
  // every other due watch unchecked for just as long (#190 held #191 that way).
  // A day thread is a session key, not a Slack message: a row still in one (set before #105, or by a path with no home then, such as
  // a CI gate or a re-arm) is moved to the day's real thread first, with every other waiting row there. Never throws.
  const homed = async (w: Watch): Promise<Watch> => {
    if (!deps.dayHome || !isDayThread(w.threadTs)) return w;
    try {
      const ts = await deps.dayHome(w.channelId, w.threadTs);
      if (!ts) {
        log(`watch ${w.id} is in a day thread with no real thread to move to; it stays there`);
        return w;
      }
      deps.watches.rebind(w.channelId, w.threadTs, ts);
      log(`watch ${w.id}: moved out of the day thread into ${ts}`);
      return { ...w, threadTs: ts };
    } catch (e) {
      log(`watch ${w.id}: could not find its day's thread: ${e instanceof Error ? e.message : String(e)}`);
      return w;
    }
  };

  // `followId`: the successor the watcher armed itself (a `watch pr` follow-up), which the critical note must name instead of asking for one.
  const handBack = (w: Watch, text: string, onEnd?: (end: TurnEnd) => void, followId?: number): void =>
    // Only a day-thread row waits for its home; any other starts at once, as before.
    deps.dayHome && isDayThread(w.threadTs) ? void homed(w).then((h) => handBackIn(h, text, onEnd, followId)) : handBackIn(w, text, onEnd, followId);

  const handBackIn = (w: Watch, text: string, onEnd?: (end: TurnEnd) => void, followId?: number): void => {
    // The turn is the point of the watch, so losing it is worth a word in
    // the thread rather than only a line in the log.
    const lost = (e: unknown): Promise<void> => {
      const msg = e instanceof Error ? e.message : String(e);
      // The full error (a CLI's stderr, a stack) stays in the log; the thread gets one short line.
      log(`watch ${w.id} could not start its turn: ${msg}`);
      return (
        deps.say?.(w.channelId, "I finished waiting but could not pick the thread back up. It is in my log; ask me to try again.", w.threadTs) ??
        Promise.resolve()
      )
        .catch(logAndIgnore("watch resume-failed notice"))
        .finally(() => onEnd?.({ failed: msg || "turn failed" }));
    };
    // Only a watch the owner created in their own turn. With no targets it opens nothing in the Slack proxy (`slackTicketContext`
    // needs one); it lets the turn ask for one extra place (`write-target`, bug #100), and a re-arm from it keeps the creator
    // with no targets, so the next turn can still ask (bug #103).
    const grant: WatchGrant | undefined = w.createdBy ? { watchId: w.id, createdBy: w.createdBy, targets: w.writeTargets } : undefined;
    const handNote = grant ? `${grant.targets.length > 0 ? `\n\n${grantNote(w.id, grant.targets)}` : ""}\n\n${extraTargetNote(w.id)}` : "";
    const start = (note: string): void => {
      try {
        void deps
          .runTurn({
            channelId: w.channelId,
            threadTs: w.threadTs,
            slackUserId: w.slackUserId,
            text: `${text}${handNote}${onEnd && w.critical ? `\n\n${criticalNote(w.id, followId)}` : ""}\n\n${note}`,
            ...(grant ? { watchGrant: grant } : {}),
            // The session that set the watch holds the job; a restart in between
            // (shipping a feature, say) must not hand it to a cold turn.
            keepSession: true,
            // The bot's own note to itself, not a message anyone sent.
            unprompted: true,
            trigger: "watch",
            ...(workerCheckOf(w.check) ? { worker: true } : {}),
            ...(onEnd ? { reportCut: true } : {}),
          })
          .then((r) => onEnd?.(turnEndOf(r)), lost);
      } catch (e) {
        void lost(e);
      }
    };
    // The thread's language is read in code; a read that fails costs only the specific note.
    if (!deps.threadTexts) return start(languageNote(undefined));
    // The row is already settled, so a read that hangs (a rate-limit sleep, a stalled request) must
    // not hold the turn back, or lose it if the process restarts meanwhile: past the limit it goes without.
    const limit = deps.threadTextsTimeoutMs ?? THREAD_READ_TIMEOUT_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const slow = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => resolve(undefined), limit);
    });
    void Promise.race([
      deps.threadTexts(w.channelId, w.threadTs).then((texts) => threadLanguage(texts)),
      slow,
    ])
      .catch((e: unknown) => {
        log(`watch ${w.id} could not read its thread's language: ${e instanceof Error ? e.message : String(e)}`);
        return undefined;
      })
      .then((lang) => {
        clearTimeout(timer);
        start(languageNote(lang));
      });
  };

  /** Tell the owner, once per chain, that a critical watch stopped; held while it is quiet hours for them. False when it did not go. */
  const alertOwner = async (w: Watch, lapse: CriticalLapse, rearmed: boolean): Promise<boolean> => {
    if (!deps.tellOwner) return false;
    try {
      // A black-holed network must not hold the tick (and every other due watch) for the OS's TCP timeout.
      let timer: ReturnType<typeof setTimeout> | undefined;
      const slow = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), OWNER_DM_TIMEOUT_MS);
      });
      return await Promise.race([deps.tellOwner(criticalAlertText(w, lapse, rearmed)), slow]).finally(() => clearTimeout(timer));
    } catch (e) {
      log(`watch ${w.id}: could not tell the owner: ${e instanceof Error ? e.message : String(e)}`);
      return false;
    }
  };

  /**
   * The dead-man check of a critical watch that FIRED, run when the turn it started is over: that turn failed (`failed` is why),
   * or it ended without a critical watch set to follow it (`watch --critical --of <id>`) and without `watch done`. Either way the
   * watch is armed again (slower each time, so a check that passes at once on a dead network cannot spin turns) and the owner
   * is told ONCE for the chain: a re-armed watch starts `sent`, so its own failures say nothing more. The DM itself is only
   * recorded here (`alert` = `held:...`) and sent by the next tick, which also holds it through quiet hours and retries it.
   * A turn a restart cut is run again by the next process, so it is not judged here. A watch that expired, or whose check kept
   * failing, is not guarded: re-arming those would loop a broken or never-ready watch forever (the hand-back turn reports them).
   */
  const guardCritical = (w: Watch, end: TurnEnd): void => {
    try {
      if (end.cut) return;
      const row = deps.watches.get(w.id);
      if (!row?.critical) return; // `watch done`: the job is finished
      if (!end.failed && deps.watches.hasCriticalSuccessor(w.id)) return;
      const lapse: CriticalLapse = end.failed ? "turn-failed" : "no-successor";
      let rearmed = false;
      try {
        const id = deps.rearm?.(row, { everyMs: criticalRearmEveryMs(row.everyMs), critical: true, alerted: true });
        rearmed = id !== undefined;
        log(`watch ${w.id} (critical) ${lapse}${end.failed ? `: ${end.failed}` : ""}; ${id !== undefined ? `armed again as #${id}` : "not re-armed"}`);
      } catch (e) {
        log(`watch ${w.id} (critical): could not re-arm: ${e instanceof Error ? e.message : String(e)}`);
      }
      // Told once per chain: a watch re-armed from one already alerted carries `sent`.
      if (row.alert === "" && deps.tellOwner) deps.watches.setAlert(w.id, heldAlert(lapse, rearmed));
    } catch (e) {
      log(`watch ${w.id} (critical): guard failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /** Owed alerts go out once it is not quiet hours; `sent` is written only after the DM went, so a crash in between sends it again. */
  const sendHeldAlerts = async (): Promise<void> => {
    if (!deps.tellOwner || deps.quiet?.()) return;
    // One budget for the whole pass, not per alert: on a black-holed network three owed alerts must not hold every due watch for three timeouts.
    const started = Date.now();
    for (const w of deps.watches.alertsHeld()) {
      if (Date.now() - started >= OWNER_DM_TIMEOUT_MS) break;
      const held = readHeldAlert(w.alert);
      if (held && (await alertOwner(w, held.lapse, held.rearmed))) deps.watches.setAlert(w.id, "sent");
    }
  };

  /**
   * The first answer after a timeout streak that told the owner: a recovery DM, held like the others. If the streak's own DM is
   * still owed (quiet hours) the owner never heard of it, so both cancel out.
   */
  const clearTimeoutStreak = (w: Watch): void => {
    if (!deps.tellOwner) return;
    const alert = deps.watches.get(w.id)?.alert ?? "";
    if (readHeldAlert(alert)?.lapse === "check-stalled") deps.watches.setAlert(w.id, "sent");
    else if (!alert.startsWith("held:")) deps.watches.setAlert(w.id, heldAlert("check-recovered", true));
  };

  /** The stall guard, which never throws into the turn's promise chain. */
  const guardStall = (w: Watch, end: TurnEnd): void => {
    try {
      deps.stall?.(w, end);
    } catch (e) {
      log(`watch ${w.id}: stall guard failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  };

  /**
   * What a hand-back reports to when its turn is over: a critical watch's dead-man check, then the stall guard for a worker,
   * PR, CI or review watch. Undefined when neither applies, so the turn is started exactly as before.
   */
  const onTurnEnd = (w: Watch): ((end: TurnEnd) => void) | undefined => {
    const stall = deps.stall && guardedKind(w.check) ? true : false;
    if (!w.critical && !stall) return undefined;
    return (end) => {
      if (w.critical) guardCritical(w, end);
      if (stall) guardStall(w, end);
    };
  };

  /** Settle and hand back; `onlyIfWaiting` settles only a row still waiting (false, and nothing said, when it had ended). */
  const finish = (w: Watch, state: WatchState, text: string, error?: string, onlyIfWaiting = false): boolean => {
    if (onlyIfWaiting) {
      if (!deps.watches.settleWaiting(w.id, state, deps.clock(), error)) {
        log(`watch ${w.id} had already ended; not settling it ${state}`);
        return false;
      }
    } else deps.watches.settle(w.id, state, deps.clock(), error);
    // A critical watch that stops here (expired, the 30-day cap, a check that kept failing) is not re-armed - that would loop a
    // broken or never-ready watch - but it must not vanish: the hand-back turn and its thread line need the very network that may
    // be down, so the owner is owed one DM, sent by the next tick (held for quiet hours, retried until it goes). A re-armed copy owes it too:
    // the chain's earlier "armed again" notice (the copy starts `sent`) does not stand in for its ending, a terminal event that happens once per watch.
    if (state !== "fired" && w.critical && deps.tellOwner) deps.watches.setAlert(w.id, heldAlert("gave-up", false));
    // A plain timer is the one watch `finish` settles as fired: its deadline IS the event, so its turn is guarded like any fired watch's.
    handBack(w, text, state === "fired" ? onTurnEnd(w) : undefined);
    return true;
  };

  /**
   * The one way a predicate-backed watch is settled as fired, whether the poll or an event saw it. The row is settled FIRST and by
   * `claim`, which only one caller can win: a process that exits mid-way must not find the watch still waiting, and an event
   * racing a poll must not fire it twice. False when it had already ended (nothing is handed back then).
   */
  const settleFired = (w: Watch, output: string): boolean => {
    if (!deps.watches.claim(w.id, deps.clock(), firedReplyTs(output))) {
      log(`watch ${w.id} had already fired; dropping the second sighting`);
      return false;
    }
    try {
      deps.onFired?.(w, output);
    } catch (e) {
      log(`watch ${w.id}: keeping what it printed failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    return true;
  };

  /**
   * The follow-up of a `watch pr` that fired on a change short of merged or closed, armed before the turn starts so the turn is
   * told its id; undefined when the PR ended, the deadline is spent, or nothing could be armed.
   */
  const followPr = (w: Watch, output: string, now: number): number | undefined => {
    const fired = firedPrWatch(output);
    if (!fired || "ended" in fired || !deps.follow || now >= w.deadlineAt) return undefined;
    const check = withPrState(w.check, fired.since, fired.seen);
    if (!check) return undefined;
    try {
      const id = deps.follow(w, check);
      log(`watch ${w.id} (pr) fired on a change; following as #${id}`);
      return id;
    } catch (e) {
      log(`watch ${w.id} (pr): could not arm its follow-up: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  };

  /** The poll's exit-0 path, shared with {@link Watcher.deliver}: an estimate extension re-arms, anything else settles and hands back. */
  const exitZero = async (w: Watch, output: string, now: number): Promise<"fired" | "extended" | "dropped"> => {
    const waited = now - w.createdAt;
    // An estimation watch that found its worker alive and moving is armed again with the new estimate, and says nothing:
    // only a change of state (dead, respawned, done, gave up) is worth the thread's attention.
    const next = extensionOf(output);
    if (next) {
      // The look after this one must find the watch alive: the deadline moves out with it, bounded by the 30-day cap.
      deps.watches.setCheck(w.id, withEstimate(w.check, next), now + w.everyMs, renewedDeadlineAt(w.deadlineAt, next.dueAt, w.createdAt, MAX_DEADLINE_MS), now);
      log(`watch ${w.id}: worker alive with progress, estimate renewed to ${Math.round(next.estimateMs / 60_000)}m`);
      return "extended";
    }
    // Lost to an event that fired it first: that one handed the thread its turn, this sighting says nothing.
    if (!settleFired(w, output)) return "dropped";
    // A dead worker is said at once, in one line: its hand-back turn queues
    // behind whatever the thread is doing and may be a long way off.
    const death = workerDeath(output);
    // The successor's watch inherits the job's respawn count from here, so the cap never rests on the model passing it.
    const done = respawnsOf(output);
    if (death && done !== undefined) deps.watches.noteRespawn(w.id, done + 1, now);
    if (death && deps.say) {
      await deps.say(w.channelId, workerDiedNotice(death), w.threadTs).catch(logAndIgnore("worker death notice"));
    }
    const followId = followPr(w, output, now);
    handBack(w, readyMessage(deps.prices(), w.note, waited, output, followId, w.critical), onTurnEnd(w), followId);
    return "fired";
  };

  const one = async (row: Watch): Promise<void> => {
    const w = await homed(row);
    const now = deps.clock();
    const waited = now - w.createdAt;

    // Checked before the predicate runs, never after: the predicate is the
    // authority. Settled quietly with one line - no hand-back turn, which the
    // same person could not run anyway.
    if (deps.mayRun && !deps.mayRun(w.slackUserId)) {
      deps.watches.settle(w.id, "failed", now, "setter no longer allowed");
      log(`watch ${w.id} stopped: ${w.slackUserId} is no longer allowed to run it`);
      await (
        deps.say?.(w.channelId, `Stopped waiting: whoever set this watch is no longer allowed to run it.`, w.threadTs) ??
        Promise.resolve()
      ).catch(logAndIgnore("watch stopped notice"));
      return;
    }

    const spec = decodeGate(w.check);
    if (spec) {
      if (!deps.gate) {
        deps.watches.settle(w.id, "failed", now, "no CI gate wired");
        return;
      }
      try {
        if ((await deps.gate.step(spec, w)) === "done") {
          deps.watches.settle(w.id, "fired", deps.clock());
          return;
        }
        deps.watches.reschedule(w.id, now + w.everyMs, now);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        log(`ci gate ${w.id}: ${msg}`);
        deps.watches.reschedule(w.id, now + w.everyMs, now, msg);
        if (w.errors + 1 >= MAX_CONSECUTIVE_ERRORS) {
          deps.watches.settle(w.id, "failed", now, msg);
          await deps.gate.stop(spec, w, "errors").catch(logAndIgnore("ci gate stop"));
          return;
        }
      }
      if (now >= w.deadlineAt) {
        deps.watches.settle(w.id, "expired", now);
        await deps.gate.stop(spec, w, "deadline").catch(logAndIgnore("ci gate stop"));
      }
      return;
    }

    // A watch with no predicate is a plain timer: the deadline IS the event.
    if (!w.check.trim()) {
      if (now >= w.deadlineAt) finish(w, "fired", readyMessage(deps.prices(), w.note, waited));
      else deps.watches.reschedule(w.id, Math.min(now + w.everyMs, w.deadlineAt), now);
      return;
    }

    // Owned by the job engine (JOB_ENGINE=on): it looks, delivers and judges the deadline after its own look, so here the
    // row is only looked at again every OWNED_RECHECK_MS (taking no poll slot meanwhile, and picked up by the shell within
    // that if the flag is turned off). A backstop past the deadline ends it in case the engine is not ticking; that settle
    // is conditional, so it can never overwrite an engine claim.
    if (deps.owns?.(w)) {
      if (now >= w.deadlineAt + OWNED_BACKSTOP_MS) {
        finish(w, "expired", hitMaxCap(w) ? capReachedMessage(w.id, w.note, waited) : gaveUpMessage(w.note, waited, expiryReason(w.check)), undefined, true);
        return;
      }
      deps.watches.reschedule(w.id, Math.min(now + OWNED_RECHECK_MS, w.deadlineAt + OWNED_BACKSTOP_MS), now);
      return;
    }

    const startedAt = deps.clock();
    const res = await deps.check(currentCheck(w.check), CHECK_TIMEOUT_MS);
    log(describeCheck(w, res, deps.clock() - startedAt));
    // The check can take seconds, and the watch may have been cancelled while
    // it ran - by `watch cancel`, or because the bot stopped that very worker on
    // purpose. A cancelled watch says nothing and hands nothing back.
    if (deps.watches.get(w.id)?.state !== "waiting") {
      log(`watch ${w.id} ended while its check ran; dropping the result`);
      return;
    }

    // A critical watch whose check merely TIMED OUT (a host or network stall) must not die of it: the timeout stays out of the
    // give-up streak (`errors`), the check is asked again with a growing wait, and the owner is told once when the streak starts
    // and once when it clears. Any other error (exit 2 and up, 127) keeps counting toward giving up. Bug #70.
    if (w.critical && isCheckTimeout(res.error)) {
      const streak = deps.watches.rescheduleTimeout(w.id, Math.min(now + criticalTimeoutEveryMs(w.everyMs, w.timeouts + 1), w.deadlineAt), now, res.error ?? "");
      if (now >= w.deadlineAt) {
        finish(
          w,
          "expired",
          hitMaxCap(w) ? capReachedMessage(w.id, w.note, waited) : gaveUpMessage(w.note, waited, "its check kept timing out until the deadline"),
        );
        return;
      }
      // Held, not sent here: the next tick sends it (quiet hours, retries). One per streak: only the timeout that reaches the threshold asks.
      if (streak === CRITICAL_TIMEOUT_ALERT_AT && deps.tellOwner) {
        const alert = deps.watches.get(w.id)?.alert ?? "";
        // A recovery still held (quiet hours) from the streak before is withdrawn: the owner's last word stays "stalled", which is true again.
        if (readHeldAlert(alert)?.lapse === "check-recovered") deps.watches.setAlert(w.id, "sent");
        else if (!alert.startsWith("held:")) deps.watches.setAlert(w.id, heldAlert("check-stalled", true));
      }
      return;
    }
    if (w.critical && w.timeouts >= CRITICAL_TIMEOUT_ALERT_AT) clearTimeoutStreak(w);

    if (res.error) {
      const errors = w.errors + 1;
      deps.watches.reschedule(w.id, now + w.everyMs, now, res.error);
      if (errors >= MAX_CONSECUTIVE_ERRORS) {
        finish(
          w,
          "failed",
          gaveUpMessage(w.note, waited, `the check kept failing to run (${res.error})`),
          res.error,
        );
      }
      return;
    }

    if (res.code === 0) {
      await exitZero(w, res.output, now);
      return;
    }

    if (now >= w.deadlineAt) {
      // A watch that ran its full maximum is closed with one last line and is
      // NOT re-armed: the message says so, and nothing here sets another.
      finish(
        w,
        "expired",
        hitMaxCap(w) ? capReachedMessage(w.id, w.note, waited) : gaveUpMessage(w.note, waited, expiryReason(w.check)),
      );
      return;
    }
    // Not ready, not out of time: ask again later. Exit 1 is the normal "not yet"
    // (2 and up arrives as `res.error` above), so it clears the error streak.
    deps.watches.reschedule(w.id, now + w.everyMs, now);
  };

  return {
    fireNow: (w, output) => {
      // The poll stops a watch whose setter is no longer allowed; the event must not hand it a turn either (the poll settles it).
      if (deps.mayRun && !deps.mayRun(w.slackUserId)) return false;
      if (!settleFired(w, output)) return false;
      handBack(w, readyMessage(deps.prices(), w.note, deps.clock() - w.createdAt, output), onTurnEnd(w));
      return true;
    },
    giveUp: (row, state, reason) => {
      const live = deps.watches.get(row.id);
      if (live?.state !== "waiting") return false;
      const waited = deps.clock() - live.createdAt;
      const text =
        state === "expired"
          ? hitMaxCap(live)
            ? capReachedMessage(live.id, live.note, waited)
            : gaveUpMessage(live.note, waited, expiryReason(live.check))
          : gaveUpMessage(live.note, waited, `the check kept failing to run (${reason})`);
      return finish(live, state, text, state === "failed" ? reason : undefined, true);
    },
    deliver: async (row, output) => {
      const live = deps.watches.get(row.id);
      if (live?.state !== "waiting") return "dropped";
      if (deps.mayRun && !deps.mayRun(live.slackUserId)) return "dropped";
      const w = await homed(live);
      if (deps.watches.get(w.id)?.state !== "waiting") return "dropped";
      return exitZero(w, output, deps.clock());
    },
    tick: async () => {
      if (running) return;
      running = true;
      try {
        await sendHeldAlerts().catch(logAndIgnore("critical watch held alert"));
        let due: Watch[];
        try {
          due = deps.watches.due(deps.clock());
        } catch (e) {
          log(`could not read due watches: ${e instanceof Error ? e.message : String(e)}`);
          deps.onError?.(e);
          return;
        }
        for (const w of due) {
          try {
            await one(w);
          } catch (e) {
            // One bad watch must never stop the others being checked.
            log(`watch ${w.id} failed: ${e instanceof Error ? e.message : String(e)}`);
            deps.watches.reschedule(w.id, deps.clock() + w.everyMs, deps.clock(), "tick failed");
          }
        }
      } finally {
        running = false;
      }
    },
  };
};
