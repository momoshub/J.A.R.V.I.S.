// @feature stall guard | when a finished watch hands work back and the turn ends with steps still open and nothing waiting, sends the thread on again | more: docs/agents/watches-loops-reminders.md | find: stuck, unfinished, next step, handoff, continue, stopped
/**
 * The stall guard: a hand-back turn that ended with the work still open and nothing set to pick it back up (bug #110).
 *
 * A worker finished, its watch handed the thread back, and the turn posted a report and ended - while two of its three
 * next steps were not blocked at all. Only the third waited on an owner decision; the turn treated the list as one block,
 * and the thread sat until the owner prodded it eight hours later. The waiting guide now says to split the steps (dispatch
 * the unblocked ones, ask the blocked ones with `jv:` buttons); this is the backstop for a turn that still does not.
 *
 * It judges a turn a watch of a guarded kind handed back (worker, PR merged, CI, PR review): when the thread's journey is
 * still open and the turn left nothing that wakes the thread again - no worker started, no watch waiting there, no `jv:`
 * question posted - a plain timer watch is armed in the thread, and its hand-back says it stalled. The timer itself is not
 * a guarded kind, so a nudge that stalls again is not nudged again: it says so and stops.
 *
 * A NO_REPLY ending is not an exemption: the hand-back's own rules license NO_REPLY when the worker posted its result
 * itself, and a turn that posted its report through the Slack proxy closes silent too - both are exactly the stall. A
 * thread with no open journey is the purely informational case, and is never nudged.
 *
 * Pure: no I/O. The record of what a turn did is `application/turnActs.ts`, the arming `application/stallGuard.ts`.
 */

/** Hand-backs whose turn owes a next step: a worker ended, a PR merged, CI stopped, a PR got a review. */
export type GuardedKind = "worker" | "pr" | "checks" | "review";

/** How long a stalled thread waits before the timer hands it back. */
export const STALL_DELAY_MS = 30 * 60_000;

/** The first words of the timer's note, so a stall nudge can be told apart in a list of watches and in the log. */
export const STALL_MARK = "stalled:";

/**
 * Which guarded kind a watch's check is, read off how `builtinCheck` (`domain/watch.ts`) writes it; undefined for a timer,
 * a url, a reply or a hand-written shell check.
 */
export const guardedKind = (check: string): GuardedKind | undefined => {
  const c = check.trim();
  if (!c) return undefined;
  if (/orca-worker-wait\.ts'?\s/.test(c)) return "worker";
  if (/pr-review-wait\.ts'?\s/.test(c)) return "review";
  if (/^gh pr checks '/.test(c)) return "checks";
  // `watch pr` (bug #109): its helper; a row stored before keeps the merged-only check. A still-open hand-back is never
  // judged stalled, because the follow-up the watcher armed waits in the same thread.
  if (/pr-watch-wait\.ts'?\s/.test(c)) return "pr";
  if (/^gh pr view '.*grep -qx MERGED$/.test(c)) return "pr";
  return undefined;
};

/** What a turn did that picks the thread back up later. */
export type TurnActs = {
  /** It ran `orca orchestration worker-start`. */
  readonly workerStarted: boolean;
  /** It posted a message into its own thread (`chat.postMessage` with that `thread_ts`) with a `jv:` element: a question a press answers. */
  readonly buttons: boolean;
};

export const NO_ACTS: TurnActs = { workerStarted: false, buttons: false };

/** How the hand-back turn ended, as the watcher saw it. */
export type StallInput = {
  readonly kind: GuardedKind | undefined;
  /** A restart cut it: the next process runs it again. */
  readonly cut?: boolean;
  /** It failed: a failed turn is reported by its own path, not nudged. */
  readonly failed?: boolean;
  /** It never ran (ignored, folded into another turn): nothing to judge. */
  readonly ran: boolean;
  /** A journey with status planned, doing or blocked lives in this thread. */
  readonly journeyOpen: boolean;
  /** Watches still waiting in this thread (the one that fired is settled already): any one of them wakes it. */
  readonly waitingWatches: number;
  /** What the turn did; undefined when it could not be read (no run ticket), which is never judged a stall. */
  readonly acts: TurnActs | undefined;
};

export type StallVerdict =
  | "stalled"
  | "not-guarded"
  | "cut"
  | "failed"
  | "not-run"
  | "no-open-journey"
  | "watch-waiting"
  | "unknown-acts"
  | "worker-started"
  | "buttons";

/** Whether the turn stalled, or the first reason it did not. */
export const stallVerdict = (i: StallInput): StallVerdict => {
  if (!i.kind) return "not-guarded";
  if (i.cut) return "cut";
  if (i.failed) return "failed";
  if (!i.ran) return "not-run";
  if (!i.journeyOpen) return "no-open-journey";
  // Covers a watch the turn set, a worker still running under an earlier watch, and a stall timer already armed (no double-arm).
  if (i.waitingWatches > 0) return "watch-waiting";
  if (!i.acts) return "unknown-acts";
  if (i.acts.workerStarted) return "worker-started";
  if (i.acts.buttons) return "buttons";
  return "stalled";
};

/** The stall timer's note: what its hand-back turn is told to do. */
export const stallNote = (prefix: string, kind: GuardedKind): string =>
  `${STALL_MARK} the last ${kind} hand-back turn in this thread ended with its journey still open and nothing set to pick it back up (no worker started, no watch, no jv: question). Continue the unblocked next steps now (start their workers with a \`watch worker\` each, or do them inline), ask each blocked one with jv: buttons naming the exact action, or, when nothing can move, raise it with \`${prefix} coordinator blocker\`. If the journey is in fact finished, close it with \`${prefix} journey done <id>\`.`;

/** True when a Block Kit `blocks` JSON string holds an element whose action_id starts `jv:`. Unreadable is false. */
export const hasKitElement = (blocks: string | undefined): boolean => {
  if (!blocks) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(blocks);
  } catch {
    return false;
  }
  const seen = (v: unknown, depth: number): boolean => {
    if (depth > 12 || v === null || typeof v !== "object") return false;
    if (Array.isArray(v)) return v.some((x) => seen(x, depth + 1));
    const o = v as Record<string, unknown>;
    if (typeof o.action_id === "string" && o.action_id.startsWith("jv:")) return true;
    return Object.values(o).some((x) => seen(x, depth + 1));
  };
  return seen(parsed, 0);
};

/** Whether a shell command starts an Orca worker. */
export const startsWorker = (command: string): boolean => /\borchestration\s+worker-start\b/.test(command);
