/**
 * Waiting for something to finish, without holding a turn open.
 *
 * A turn cannot wait. It ends, and anything it said it would do "once the
 * build is done" simply never happens - the thread is left with "Image build
 * is still running, waiting on it before promoting" and stops there until a
 * person comes back and nudges it. That is the stall: not an error, not a
 * timeout, just a promise nobody is around to keep.
 *
 * The obvious fix - sleep inside the turn - is the wrong one twice over. It
 * burns the turn's wall clock against `CLAUDE_TIMEOUT_MS`, and the thread
 * queue runs one turn at a time, so a turn asleep for twenty minutes is a
 * thread that cannot be talked to for twenty minutes.
 *
 * So a watch is stored, not held: a shell predicate polled on a timer OUTSIDE
 * any turn, and when it finally succeeds the thread is handed a fresh turn
 * that carries on. Polling costs nothing - no model, no session - and the
 * thread stays live the whole time.
 */
import { NO_REPLY } from "./tellPrompt.ts";
import { parseWorkerReportLine, REPORT_LINE_PREFIX, reportSummary } from "./workerReport.ts";
import { estimateArgs, estimateDeadlineMs, initialEstimate, parseEstimate, respawnsOf, successorDirective } from "./estimateWatch.ts";
import { parseWorkerUsageLine, usageSummary, type PriceTable } from "./workerUsage.ts";
import { firedReviewSince } from "./reviewWatch.ts";
import { firedPrWatch, PR_SEEN_RE } from "./prWatch.ts";

/** How often a watch may poll at the fastest. Anything tighter is a spin. */
export const MIN_EVERY_MS = 15_000;
const DAY_MS = 24 * 3_600_000;
/**
 * The longest a watch may live: a month (Kai, 2026-11-20), because 6h made
 * a reply watch get re-armed over and over, each expiry posting a line. The
 * deadline is only ever compared with the clock on the watcher's tick, never
 * handed to `setTimeout` (which overflows past ~24.8 days).
 */
export const MAX_DEADLINE_MS = 30 * DAY_MS;
export const DEFAULT_EVERY_MS = 60_000;
/**
 * How often a `watch reply` polls unless told: it is only the fallback now. The Slack event fires the watch the moment the
 * reply lands (`replyEventHit`); the poll exists for an event Slack never delivered or one missed during a restart.
 */
export const REPLY_EVERY_MS = 5 * 60_000;
export const DEFAULT_DEADLINE_MS = 45 * 60_000;
/**
 * `watch worker` waits on an Orca worker, which runs for tens of minutes to
 * hours, and 45 minutes would give up on one still doing its job. It polls
 * every 30s because that poll is the ONLY signal there is: Orca has no wait,
 * subscribe or webhook a `claude -p` turn could hold, and `worker-show` is one
 * local call (no model, no session, no queue slot). A dead worker used to wait
 * up to 3 minutes for its next look, with the thread silent the whole time;
 * now it is at most 30s (the tick is 10s, so 30s is real) and posts at once.
 */
export const WORKER_EVERY_MS = 30_000;
export const WORKER_DEADLINE_MS = 3 * 60 * 60_000;
/** Consecutive predicate errors (exit 2 and up, 127, a timeout) before a watch gives up and says so. Exit 1 is "not yet" and resets the streak. */
export const MAX_CONSECUTIVE_ERRORS = 10;

export type WatchState = "waiting" | "fired" | "expired" | "cancelled" | "failed";

/** `90s`, `5m`, `2h`, `30d`. A bare number is minutes, which is what people mean. */
export const parseDuration = (token: string): number | undefined => {
  const t = token.trim().toLowerCase();
  const m = t.match(/^(\d+(?:\.\d+)?)\s*(s|sec|secs|m|min|mins|h|hr|hrs|d|day|days)?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = (m[2] ?? "m")[0];
  return n * (unit === "s" ? 1_000 : unit === "h" ? 3_600_000 : unit === "d" ? DAY_MS : 60_000);
};

/** `4m` from 240000, `30d` or `1d02h` from a day up, for reading back. */
export const humanDuration = (ms: number): string => {
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  const mins = Math.round(ms / 60_000);
  if (mins >= 1440) {
    const hours = Math.round(mins / 60);
    const days = Math.floor(hours / 24);
    return hours % 24 === 0 ? `${days}d` : `${days}d${String(hours % 24).padStart(2, "0")}h`;
  }
  return mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h${String(mins % 60).padStart(2, "0")}m`;
};

/**
 * The things it actually ends up waiting for.
 *
 * Every one of these was reachable before with a hand-written `-- <shell>`,
 * and that is exactly the problem: the turn had to invent a predicate under
 * pressure, at the moment it was already trying to wind down. A named kind is
 * one word, and it is the same command every time, so it either works for
 * everyone or is broken for everyone rather than being a coin toss per turn.
 *
 * `pr` and `checks` cover the work it CREATED - the PR it opened, the CI it
 * triggered. `pr` follows the PR until it is merged or closed and hands back on
 * every change on the way: a CI result, a review, a comment, a push
 * (src/domain/prWatch.ts, bug #109). `reply` covers the answer it is owed by somebody else, whether
 * that is a person, another agent, or a build bot posting back. `url` covers
 * a deployment, once there is something to curl. `worker` covers an Orca
 * worker the turn started: it comes back when the worker finishes, dies or
 * stands waiting for input, whichever is first. `review` covers a PR's review
 * on GitHub itself: a decision, comments, a dismissal, a new head, a merge
 * (src/domain/reviewWatch.ts) - none of which a Slack `reply` watch ever sees.
 */
export type BuiltinKind = "pr" | "checks" | "reply" | "url" | "worker" | "review";

export const BUILTIN_KINDS: readonly BuiltinKind[] = ["pr", "checks", "reply", "url", "worker", "review"];

export const asBuiltinKind = (word: string): BuiltinKind | undefined => {
  const w = word.toLowerCase();
  if (w === "pr" || w === "merged") return "pr";
  if (w === "checks" || w === "ci" || w === "build") return "checks";
  if (w === "reply" || w === "answer" || w === "thread") return "reply";
  if (w === "url" || w === "http" || w === "deploy") return "url";
  if (w === "worker" || w === "dispatch") return "worker";
  if (w === "review" || w === "approval") return "review";
  return undefined;
};

export type BuiltinOptions = {
  /** `reply` only: where to look, and from when. */
  readonly channel?: string;
  readonly threadTs?: string;
  readonly afterTs?: string;
  /** `reply` only: wait for this person (or bot) specifically. */
  readonly from?: string;
  /** `reply` only: the bot's own user id, so the helper never counts the bot's own post as the answer. */
  readonly botUserId?: string;
  /** Absolute path of the Slack wait helper, for `reply`. */
  readonly slackWaitScript?: string;
  /** `worker` only: the command that runs `bin/orca-worker-wait.ts` (bun + script path). */
  readonly orcaWorkerWait?: readonly string[];
  /** `worker` only: fire on finished or died, never on waiting for input. */
  readonly pastWait?: boolean;
  /** `worker` with `pastWait`: epoch ms the watch was armed; only output after it can make the worker idle. */
  readonly armedAt?: number;
  /** `worker` only: the estimate (ms) the worker was dispatched with; a real look is armed at estimate + 20%. */
  readonly estimateMs?: number;
  /** `worker` with `estimateMs`: successors already started for this job. */
  readonly respawns?: number;
  /** `review` only: the command that runs `bin/pr-review-wait.ts` (bun + script path). */
  readonly prReviewWait?: readonly string[];
  /** `pr` only: the command that runs `bin/pr-watch-wait.ts` (bun + script path). */
  readonly prWatchWait?: readonly string[];
  /** `review` and `pr`: epoch ms after which a change counts (`--since`, else the arm time). */
  readonly since?: number;
  /** `review`: the head the last fire already handled; `pr`: `<head>:<fingerprint>` of the state it handed back (`--seen`). */
  readonly seen?: string;
};

/** An Orca dispatch id as `worker-start` prints it. */
const DISPATCH_ID = /^ctx_[A-Za-z0-9_-]+$/;

/** `worker-stop ... --dispatch <id>` in a shell line, quoted or not, `=` or a space. */
const WORKER_STOP = /worker-stop\b[^\n;&|]*?--dispatch[= ]+['"]?(ctx_[A-Za-z0-9_-]+)/g;

/**
 * The dispatch ids a shell command stops with `orca orchestration worker-stop`.
 * A worker stopped on purpose is not a death: its watches are cancelled the
 * moment the command is seen, before it runs, so the watch cannot fire first.
 */
export const stoppedDispatchIds = (command: string): string[] => [
  ...new Set([...command.matchAll(WORKER_STOP)].map((m) => m[1] ?? "").filter(Boolean)),
];

/** Whether a watch's check is a `watch worker` on this dispatch (`bin/orca-worker-wait.ts '<id>'`). */
export const watchesWorker = (check: string, dispatchId: string): boolean =>
  check.includes("orca-worker-wait") && new RegExp(`'${dispatchId}'(\\s|$)`).test(check);

/** Single-quote for `sh -c`, so a url with an `&` cannot become two commands. */
export const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/** The url check as watches armed before the exit contract stored it: bare curl, whose exit 7 or 28 is "not up yet". */
const LEGACY_URL_CHECK = /^curl -sfS --max-time 20 -o \/dev\/null ('(?:[^']|'\\'')*')$/;

/** The curl wrapper of the `url` kind for an already-quoted target. */
const urlCheck = (quotedTarget: string): string =>
  `curl -sfS --max-time 20 -o /dev/null ${quotedTarget} 2>/dev/null; c=$?; [ $c -eq 0 ] && exit 0; [ $c -eq 127 ] && exit 127; exit 1`;

/**
 * A stored check as it should run now. A `url` row armed before the exit contract holds bare curl, which would count a
 * refused connection as broken and fail the watch after ten ticks; it runs wrapped instead, with no migration of the row.
 */
export const currentCheck = (check: string): string => {
  const m = LEGACY_URL_CHECK.exec(check.trim());
  return m?.[1] ? urlCheck(m[1]) : check;
};

/**
 * The shell predicate behind a named kind. Exit 0 means ready, 1 not yet; 2 and up is a broken check (see `MAX_CONSECUTIVE_ERRORS`),
 * so no kind may use it for a state that is only "not yet".
 *
 * `gh pr checks` exit codes are measured, not guessed: 0 when every check
 * passed, 8 while any is still running, 1 when one failed. Waiting for CI
 * means waiting for it to STOP being 8 - a failed build is an answer, and a
 * watch that only fired on success would sit there until its deadline on the
 * exact day somebody most needs to hear about it.
 */
export const builtinCheck = (
  kind: BuiltinKind,
  target: string,
  opts: BuiltinOptions = {},
): { readonly check: string } | { readonly error: string } => {
  if (kind === "pr") {
    // A tab of the PR (`/files`, `/checks`, an anchor) is the same PR: the helper is handed the PR url itself.
    const url = /^(https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+)(?:\/[\w/-]*)?(?:#[\w-]*)?$/.exec(target)?.[1];
    if (!url) return { error: "`watch pr` needs a GitHub pull request url" };
    if (!opts.prWatchWait?.length) return { error: "I have no way to watch a PR here" };
    // Not the merged-only `gh pr view ... | grep -qx MERGED` it once was: that never fired on red CI or a review (bug #109).
    const since = Math.floor(opts.since ?? opts.armedAt ?? Date.now());
    const args = [...opts.prWatchWait, url, `--since=${since}`, ...(opts.seen ? [`--seen=${opts.seen}`] : [])];
    return { check: args.map(shellQuote).join(" ") };
  }
  if (kind === "checks") {
    if (!/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/.test(target)) {
      return { error: "`watch checks` needs a GitHub pull request url" };
    }
    return {
      check: `gh pr checks ${shellQuote(target)} >/dev/null 2>&1; [ $? -ne 8 ]`,
    };
  }
  if (kind === "worker") {
    if (!DISPATCH_ID.test(target)) {
      return { error: "`watch worker` needs the dispatch id `worker-start` printed (`ctx_...`)" };
    }
    if (!opts.orcaWorkerWait?.length) return { error: "I have no way to watch an Orca worker here" };
    const estimate = opts.estimateMs !== undefined ? estimateArgs(initialEstimate(opts.estimateMs, opts.armedAt ?? Date.now(), opts.respawns ?? 0)) : [];
    const args = [...opts.orcaWorkerWait, target, ...(opts.pastWait ? [opts.armedAt !== undefined ? `--past-wait=${Math.floor(opts.armedAt)}` : "--past-wait"] : []), ...estimate];
    return { check: args.map(shellQuote).join(" ") };
  }
  if (kind === "review") {
    if (!/^https?:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+\/?$/.test(target)) return { error: "`watch review` needs a GitHub pull request url" };
    if (!opts.prReviewWait?.length) return { error: "I have no way to watch a PR's review here" };
    const since = Math.floor(opts.since ?? opts.armedAt ?? Date.now());
    const args = [...opts.prReviewWait, target, `--since=${since}`, ...(opts.seen ? [`--seen=${opts.seen}`] : [])];
    return { check: args.map(shellQuote).join(" ") };
  }
  if (kind === "url") {
    if (!/^https?:\/\//i.test(target)) return { error: "`watch url` needs an http url" };
    // Only curl missing (127) is broken. Refused, reset, DNS, timeout and HTTP errors are a deploy that is not up yet: exit 1.
    return { check: urlCheck(shellQuote(target)) };
  }
  // reply
  if (!opts.slackWaitScript) return { error: "I have no way to watch a Slack thread here" };
  if (!opts.channel || !opts.threadTs) return { error: "`watch reply` needs a link to the thread" };
  const args = [opts.channel, opts.threadTs, opts.afterTs ?? "0"];
  if (opts.from || opts.botUserId) args.push(opts.from ?? "");
  if (opts.botUserId) args.push(opts.botUserId);
  return { check: `${opts.slackWaitScript} ${args.map(shellQuote).join(" ")}` };
};

/**
 * A reply watch's check with its after-ts (the third argument, as `builtinCheck` wrote it) replaced, so a watch armed again
 * starts after the message that fired the last one instead of at the moment it was set. Anything that is not such a check is
 * returned as it was.
 */
export const withAfterTs = (check: string, afterTs: string): string => {
  const quoted = [...check.matchAll(/'(?:[^']|'\\'')*'/g)];
  const third = quoted[2];
  if (!afterTs || !/^\d+(\.\d+)?$/.test(afterTs) || third?.index === undefined) return check;
  return `${check.slice(0, third.index)}${shellQuote(afterTs)}${check.slice(third.index + third[0].length)}`;
};

/**
 * One job, whatever a re-arm moved on (bug #105): the check with its volatile arguments taken out, so two arms of the same job in
 * one thread can be told to be one. Only the helpers this file builds have volatile arguments, and only a check that STARTS with
 * one of them is normalised: `watch worker` (`--est*`, `--past-wait`, `--respawns`), `watch review` and `watch pr` (`--since`, `--seen`) and
 * `watch reply` (its after-ts; the thread and `--from` stay). Any other check, a raw `-- <shell>` one included, is its own key
 * verbatim, so a hand-written `--since` is never stripped. A plain timer (no check) has no key: two reminders are two jobs. A
 * duplicate written differently (other quoting, a trailing `/`) is not caught; that only keeps the old behaviour.
 */
export const watchJobKey = (check: string): string => {
  const h = helperOf(check);
  if (!h) return check;
  if (h.kind === "reply") return replaceQuoted(check, 2, "''");
  return h.tokens.filter((t) => !VOLATILE[h.kind].test(t)).join(" ");
};

const QUOTED = /'(?:[^']|'\\'')*'/g;
const VOLATILE = {
  worker: /^'--(?:est(?:-[\w]+)?|past-wait|respawns)(?:=[^']*)?'$/,
  review: /^'--(?:since|seen)(?:=[^']*)?'$/,
  pr: /^'--(?:since|seen)(?:=[^']*)?'$/,
} as const;
type Helper = { readonly kind: "worker" | "review" | "pr"; readonly tokens: readonly string[] } | { readonly kind: "reply" };

/** Which of this file's helpers a check runs, read off how {@link builtinCheck} writes them; undefined for anything else. */
const helperOf = (check: string): Helper | undefined => {
  const tokens = check.split(" ");
  // `[bun, script, ...]` fully quoted, as `args.map(shellQuote).join(" ")` writes it: every word must be one quoted token.
  if (tokens.length >= 2 && tokens.every((t) => /^'(?:[^']|'\\'')*'$/.test(t))) {
    const script = tokens[1]!.slice(1, -1);
    const name = script.split("/").at(-1);
    if (name === "orca-worker-wait.ts") return { kind: "worker", tokens };
    if (name === "pr-review-wait.ts") return { kind: "review", tokens };
    if (name === "pr-watch-wait.ts") return { kind: "pr", tokens };
  }
  // `<script> 'channel' 'thread' 'after' ['from' ['bot']]`: the script path bare, then quoted words only.
  const [script, ...rest] = tokens;
  if (script?.split("/").at(-1) === "slack-wait.sh" && rest.length >= 3 && rest.every((t) => /^'(?:[^']|'\\'')*'$/.test(t))) return { kind: "reply" };
  return undefined;
};

const unquote = (token: string): string => token.slice(1, -1).replaceAll(`'\\''`, "'");
const WORKER_FLAG = /^--(?:past-wait(?:=\d*)?|est(?:-[a-z]+)?=[^\s]*|respawns=\d+)$/;

/**
 * The dispatch and flags of a `watch worker` check, read exactly as {@link builtinCheck} writes one (the same matcher
 * {@link watchJobKey} folds by): undefined for anything else, a hand-written shell that mentions the script included.
 */
export const workerCheckOf = (check: string): { readonly dispatchId: string; readonly args: readonly string[] } | undefined => {
  const h = helperOf(check);
  if (h?.kind !== "worker") return undefined;
  const [, , id, ...rest] = h.tokens.map(unquote);
  if (!id || !/^ctx_[A-Za-z0-9_-]+$/.test(id) || !rest.every((a) => WORKER_FLAG.test(a))) return undefined;
  return { dispatchId: id, args: rest };
};

/** The same `watch worker` check pointed at another dispatch (a hand-on followed), its flags kept; undefined when it is not one. */
export const withWorkerDispatch = (check: string, dispatchId: string): string | undefined => {
  if (!workerCheckOf(check) || !/^ctx_[A-Za-z0-9_-]+$/.test(dispatchId)) return undefined;
  const tokens = check.split(" ");
  return [...tokens.slice(0, 2), shellQuote(dispatchId), ...tokens.slice(3)].join(" ");
};

const replaceQuoted = (check: string, index: number, value: string): string => {
  const quoted = [...check.matchAll(QUOTED)];
  const hit = quoted[index];
  if (hit?.index === undefined) return check;
  return `${check.slice(0, hit.index)}${value}${check.slice(hit.index + hit[0].length)}`;
};

const flagOf = (tokens: readonly string[], name: string): string | undefined =>
  tokens.find((t) => t.startsWith(`'--${name}=`))?.slice(name.length + 4, -1);
const setFlag = (tokens: readonly string[], name: string, value: string): string[] => {
  const next = tokens.filter((t) => !t.startsWith(`'--${name}=`));
  return [...next, shellQuote(`--${name}=${value}`)];
};
const maxNum = (a: string | undefined, b: string | undefined): string | undefined => {
  const nums = [a, b].filter((v): v is string => v !== undefined && /^\d+(\.\d+)?$/.test(v));
  return nums.length ? nums.reduce((x, y) => (Number(y) > Number(x) ? y : x)) : undefined;
};

/**
 * A `watch pr` check moved on to the state a fire handed back (`--since`, `--seen`): the follow-up the watcher arms. Undefined
 * for any other check, so nothing but the pr helper is ever rewritten.
 */
export const withPrState = (check: string, since: number, seen: string): string | undefined => {
  const h = helperOf(check);
  if (h?.kind !== "pr" || !PR_SEEN_RE.test(seen) || !Number.isInteger(since) || since <= 0) return undefined;
  return setFlag(setFlag(h.tokens, "since", String(since)), "seen", seen).join(" ");
};

/**
 * The check a merged duplicate keeps (bug #105): the newer arm's, which carries the freshest estimate state, but never a step back
 * from what the waiting copy already knew - the higher `--respawns` (the job's respawn cap is not reset by a re-arm), the later
 * review `--since` (a pr watch keeps the earlier one, see below), the `--seen` head when the newer arm names none, and the later after-ts of a reply watch. Anything that is not one of
 * the helpers is returned as the newer arm wrote it (the two are equal: they share a key).
 */
export const mergeJobCheck = (waiting: string, next: string): string => {
  const h = helperOf(next);
  if (!h || helperOf(waiting)?.kind !== h.kind) return next;
  if (h.kind === "reply") {
    const after = maxNum([...waiting.matchAll(QUOTED)][2]?.[0].slice(1, -1), [...next.matchAll(QUOTED)][2]?.[0].slice(1, -1));
    return after === undefined ? next : replaceQuoted(next, 2, shellQuote(after));
  }
  const old = waiting.split(" ");
  let tokens = [...h.tokens];
  if (h.kind === "worker") {
    const respawns = maxNum(flagOf(old, "respawns"), flagOf(tokens, "respawns"));
    if (respawns !== undefined && flagOf(tokens, "respawns") !== respawns) tokens = setFlag(tokens, "respawns", respawns);
  } else if (h.kind === "pr") {
    // The EARLIER `--since` wins, the opposite of a review watch: the follow-up the watcher armed carries GitHub's own newest event
    // time, and a turn that arms `watch pr` again without `--since` (its arm time) folded into it must not skip what landed in
    // between. Its `--seen` goes with it (else the other one's): a state already handed back still does not fire twice.
    const oldSince = Number(flagOf(old, "since") ?? 0);
    const newSince = Number(flagOf(tokens, "since") ?? 0);
    const oldSeen = flagOf(old, "seen");
    const newSeen = flagOf(tokens, "seen");
    if (oldSince > 0 && (newSince === 0 || oldSince < newSince)) tokens = setFlag(tokens, "since", String(oldSince));
    const seen = oldSince > 0 && oldSince <= newSince ? (oldSeen ?? newSeen) : (newSeen ?? oldSeen);
    if (seen && seen !== newSeen) tokens = setFlag(tokens, "seen", seen);
  } else {
    const since = maxNum(flagOf(old, "since"), flagOf(tokens, "since"));
    if (since !== undefined && flagOf(tokens, "since") !== since) tokens = setFlag(tokens, "since", since);
    const seen = flagOf(old, "seen");
    if (seen && !flagOf(tokens, "seen")) tokens = setFlag(tokens, "seen", seen);
  }
  return tokens.join(" ");
};

/** What Slack's `message` event carries that decides a reply watch. */
export type ReplyEvent = {
  readonly user?: string;
  readonly bot_id?: string;
  readonly subtype?: string;
  readonly ts: string;
  readonly thread_ts?: string;
  readonly text?: string;
};

/**
 * Whether a message event is the answer a waiting reply watch is owed: a reply in its thread (never the root), newer than what it
 * has already seen, said by the person or bot it asked for (anyone when it named none) and never by the bot itself - its own
 * post in the thread it waits on is not an answer (27 of 82 fires were exactly that). An edit, a join or any other
 * subtype is nobody talking.
 */
export const replyEventHit = (
  w: { readonly replyRoot: string; readonly replyFrom: string; readonly replyAfter: string },
  m: ReplyEvent,
  /** The bot's own ids: its user id and, when known, its `bot_id`. */
  own: readonly (string | undefined)[],
): boolean => {
  if (m.subtype && m.subtype !== "file_share" && m.subtype !== "bot_message" && m.subtype !== "thread_broadcast") return false;
  if (!m.thread_ts || m.thread_ts !== w.replyRoot || m.ts === w.replyRoot) return false;
  if (!(Number(m.ts) > Number(w.replyAfter || 0))) return false;
  if (own.some((id) => id && (m.user === id || m.bot_id === id))) return false;
  if (w.replyFrom && m.user !== w.replyFrom && m.bot_id !== w.replyFrom) return false;
  return true;
};

/** The first line a fired reply watch prints, in the one shape the poll and the event share: the ts of the message, then what it said. */
export const replyFiredOutput = (m: Pick<ReplyEvent, "ts" | "text">): string =>
  `ts=${m.ts} ${(m.text ?? "").slice(0, 300).replace(/\n/g, " ")}`;

/** The ts a fired reply watch printed (`replyFiredOutput`), or undefined for any other output. */
export const firedReplyTs = (output: string): string | undefined => /^ts=(\d+\.\d+)(?: |$)/.exec(output.trim())?.[1];

export type WatchArgs =
  | {
      readonly ok: true;
      /** Shell predicate; exit 0 means ready, 1 not yet, anything else a broken check. Empty means a plain timer. */
      readonly check: string;
      readonly everyMs: number;
      readonly deadlineMs: number;
      /** What to do once it is ready. Becomes the follow-up turn's request. */
      readonly note: string;
      /** A named wait, when one was asked for instead of a raw predicate. */
      readonly kind?: BuiltinKind;
      readonly target?: string;
      /** `reply` only: the person or bot whose answer is being waited for. */
      readonly from?: string;
      /** `reply` only: `--after <ts>`, the ts of the message that fired the watch this one follows; only newer replies count. */
      readonly after?: string;
      /** `worker` only: a worker already known to wait on a person; only its end counts. */
      readonly pastWait?: boolean;
      /** `worker` only: `--est <duration>`, what the worker was given; the watch looks at it for real at that + 20%. */
      readonly estimateMs?: number;
      /** `worker` with `--est`: `--respawns <n>`, successors this job already had (a successor's watch carries it on). */
      readonly respawns?: number;
      /** `review` and `pr`: `--since <ms>`, the newest event the last fire acted on; only later changes count. */
      readonly since?: number;
      /** `review`: `--seen <sha>`, the head the last fire handled (no second re-request on it); `pr`: `--seen <head>:<fingerprint>`. */
      readonly seen?: string;
      /** Each `--to <thread-link|#channel>`, as typed: where the fired turn may write (owner's turn only; the command resolves them). */
      readonly to?: readonly string[];
      /** `--journey <id>`: the journey this watch belongs to, so it carries on in that journey's linked thread. */
      readonly journey?: number;
      /** `--critical`: the watch may not stop without a successor, and the owner is told once when it does. */
      readonly critical?: boolean;
      /** `--of <id>` with `--critical`: the fired critical watch this one is the successor of. */
      readonly of?: number;
    }
  | { readonly ok: false; readonly error: string };

/** One word of a watch line before its check; `quoted` = it was written in double quotes. */
export type WatchToken = { readonly text: string; readonly quoted: boolean };

/** The quote that closes each opening one: a straight quote only by a straight one, a curly only by its curly mate, so a `”` inside a helper-quoted note does not end it. */
const QUOTE_PAIRS: Readonly<Record<string, string>> = { '"': '"', "\u201c": "\u201d" };

/**
 * Splits a watch line into the words before its check and the check itself (bug #116).
 *
 * A double-quoted part (`"..."`, or curly `“...”`: each closes only on its own mate) is ONE word, never an option, never a named wait and never the
 * check separator: `"post --to the thread (and merge) -- then close"` is a note. A quote
 * opens only at the start of a word and closes only at a quote that ends a word, with
 * `\"` and `\\` unescaped inside (the run helper quotes that way); one that never closes
 * is plain text, so `don't` or a lone `"` read as before. The check is the raw text after
 * the FIRST unquoted ` -- ` (spaces on both sides, as it always was): never tokenized,
 * and its own ` -- `, quotes and brackets stay untouched. Without quotes the words are
 * the whitespace split they always were.
 */
export const splitWatchLine = (line: string): { readonly words: readonly WatchToken[]; readonly check: string; readonly dangling: boolean } => {
  const s = line.trim();
  const words: WatchToken[] = [];
  // A close is valid where its quote is followed by whitespace or the end and is not escaped
  // (an odd run of backslashes before a straight quote). That does not depend on where the scan
  // started, so the next valid close is remembered per quote kind: a line full of unclosed
  // quotes is scanned once, not once per quote (verify round 2: a 40k line took seconds).
  const isClose = (k: number, close: string): boolean => {
    if (s[k] !== close) return false;
    const next = s[k + 1] ?? "";
    if (next !== "" && !/\s/.test(next)) return false;
    if (close !== '"') return true;
    let b = 0;
    while (s[k - 1 - b] === "\\") b++;
    return b % 2 === 0;
  };
  const found = new Map<string, number>();
  const nextClose = (close: string, from: number): number => {
    const known = found.get(close);
    if (known !== undefined && (known === -1 || known >= from)) return known;
    let k = from;
    while (k < s.length && !isClose(k, close)) k++;
    const at = k < s.length ? k : -1;
    found.set(close, at);
    return at;
  };
  let i = 0;
  while (i < s.length) {
    if (/\s/.test(s[i] ?? "")) {
      i++;
      continue;
    }
    const close = QUOTE_PAIRS[s[i] ?? ""];
    if (close) {
      const k = nextClose(close, i + 1);
      if (k !== -1) {
        words.push({ text: s.slice(i + 1, k).replace(/\\(["\\])/g, "$1"), quoted: true });
        i = k + 1;
        continue;
      }
    }
    let j = i;
    while (j < s.length && !/\s/.test(s[j] ?? "")) j++;
    const text = s.slice(i, j);
    // The separator: a bare `--` with a plain space before it and a space (or the end) after.
    if (text === "--" && s[i - 1] === " ") {
      if (j >= s.length) return { words, check: "", dangling: true };
      if (s[j] === " ") return { words, check: s.slice(j + 1).trim(), dangling: false };
    }
    words.push({ text, quoted: false });
    i = j;
  }
  return { words, check: "", dangling: false };
};

/**
 * `watch [--every 1m] [--until 45m] [--journey <id>] [--to <thread-link|#channel>]... "<what to do next>" [-- <shell predicate>]`
 *
 * The predicate is separated by `--` because it is a whole command line, quotes
 * and pipes and all, and anything else would mangle it. The note may be written
 * in double quotes, and then nothing in it is an option or the separator.
 */
export const parseWatchArgs = (rest: string): WatchArgs => {
  let everyMs: number | undefined;
  let deadlineMs: number | undefined;
  let deadlineGiven = false;

  const head = rest.trim();
  // A leading `--` means the predicate was given and the follow-up was not,
  // which is a watch with nothing to do when it comes good.
  if (head.startsWith("--") && !/^--(every|interval|until|for|timeout|to|journey|critical|of|after)\b/i.test(head)) {
    return { ok: false, error: "say what to do once it is ready" };
  }
  const split = splitWatchLine(head);
  if (split.dangling) return { ok: false, error: "nothing to check after `--`" };
  const check = split.check;
  const tokens = split.words;
  const words = tokens.map((t) => t.text);
  const kept: string[] = [];
  let kind: BuiltinKind | undefined;
  let target: string | undefined;
  let from: string | undefined;
  let pastWait = false;
  let after: string | undefined;
  const to: string[] = [];
  let journey: number | undefined;
  let critical = false;
  let of: number | undefined;
  let estimateMs: number | undefined;
  let respawns: number | undefined;
  let since: number | undefined;
  let seen: string | undefined;
  for (let i = 0; i < words.length; i++) {
    // A quoted word is the note's, whatever it says (bug #116).
    if (tokens[i]?.quoted) {
      if (words[i]) kept.push(words[i] ?? "");
      continue;
    }
    const w = (words[i] ?? "").toLowerCase();
    // A named wait is the FIRST word, and takes the next one as its target.
    // Anywhere else it is just a word in the note - "watch the pr" should not
    // quietly become a pull request watch. And with a shell check given it is
    // a condition watch whatever the text says: "PR 163 merged, then ... -- <check>"
    // is a note, not `watch pr 163` (bug #42).
    if (!check && kept.length === 0 && kind === undefined && asBuiltinKind(w) && words[i + 1]) {
      kind = asBuiltinKind(w);
      target = (words[++i] ?? "").replace(/^<|>$/g, "").split("|")[0];
      continue;
    }
    // A re-armed watch on a worker parked on a person's answer: firing again
    // on the same question every few minutes would just ask them again.
    if (kind === "worker" && w === "--past-wait") {
      pastWait = true;
      continue;
    }
    if (kind === "worker" && w === "--est") {
      const e = parseEstimate(words[++i] ?? "");
      if ("error" in e) return { ok: false, error: e.error };
      estimateMs = e.ms;
      continue;
    }
    if (kind === "worker" && w === "--respawns") {
      const n = /^(\d{1,2})$/.exec(words[++i] ?? "")?.[1];
      if (n === undefined) return { ok: false, error: "`--respawns` needs the number of successors the job already had" };
      respawns = Number(n);
      continue;
    }
    // `from <@U…>` only counts straight after the thread link and only with a
    // real mention: "reply <link> ask from the top" once made "the" the author,
    // and that watch could never fire.
    const mention = /^<@([UW][A-Z0-9]+)(?:\|[^>]*)?>$/.exec(words[i + 1] ?? "");
    if (kind === "reply" && from === undefined && kept.length === 0 && w === "from" && mention) {
      from = mention[1];
      i++;
      continue;
    }
    if ((kind === "review" || kind === "pr") && w === "--since") {
      const ms = /^(\d{12,14})$/.exec(words[++i] ?? "")?.[1];
      if (!ms) return { ok: false, error: `\`--since\` needs the epoch ms a fired ${kind} watch printed (\`${kind === "pr" ? "pr watch" : "pr review"} since=...\`)` };
      since = Number(ms);
      continue;
    }
    if (kind === "pr" && w === "--seen") {
      const v = words[++i] ?? "";
      if (!PR_SEEN_RE.test(v)) return { ok: false, error: "`--seen` needs the `<head>:<fingerprint>` a fired pr watch printed (`seen=...`)" };
      seen = v;
      continue;
    }
    if (kind === "review" && w === "--seen") {
      const sha = /^([0-9a-f]{7,40})$/.exec(words[++i] ?? "")?.[1];
      if (!sha) return { ok: false, error: "`--seen` needs the head sha a fired review watch printed (`seen=...`)" };
      seen = sha;
      continue;
    }
    if (kind === "reply" && w === "--after") {
      const ts = /^(\d{9,11}\.\d{1,6})$/.exec(words[++i] ?? "")?.[1];
      if (!ts) return { ok: false, error: "`--after` needs the ts a fired reply watch printed (`ts=1234567890.123456`)" };
      after = ts;
      continue;
    }
    if (w === "--critical") {
      critical = true;
      continue;
    }
    if (w === "--of") {
      const id = /^#?(\d{1,9})$/.exec(words[++i] ?? "")?.[1];
      if (!id) return { ok: false, error: "`--of` needs the number of the critical watch that fired" };
      of = Number(id);
      continue;
    }
    if (w === "--to") {
      const target = words[++i] ?? "";
      if (!target || target.startsWith("--")) return { ok: false, error: "`--to` needs a thread link or a channel (`#name`, `<#C123>` or its id)" };
      to.push(target);
      continue;
    }
    if (w === "--journey") {
      const id = /^#?(\d+)$/.exec(words[++i] ?? "");
      if (!id) return { ok: false, error: "`--journey` needs a journey id (`journey list` prints them)" };
      journey = Number(id[1]);
      continue;
    }
    if (w === "--every" || w === "--interval") {
      const d = parseDuration(words[++i] ?? "");
      if (d === undefined) return { ok: false, error: "`--every` needs a duration like `30s` or `2m`" };
      everyMs = d;
      continue;
    }
    if (w === "--until" || w === "--for" || w === "--timeout") {
      const d = parseDuration(words[++i] ?? "");
      if (d === undefined) return { ok: false, error: "`--until` needs a duration like `45m`, `2h` or `30d`" };
      deadlineMs = d;
      deadlineGiven = true;
      continue;
    }
    kept.push(words[i] ?? "");
  }

  // Defaults depend on what is watched, so they land after every word is read.
  deadlineMs ??= kind === "worker" ? WORKER_DEADLINE_MS : DEFAULT_DEADLINE_MS;
  // The watch must outlive the look it arms (estimate + 20% + a margin), or it gives up with no look, stop or successor.
  if (estimateMs !== undefined) {
    const need = estimateDeadlineMs(estimateMs);
    if (deadlineMs < need) {
      if (deadlineGiven) return { ok: false, error: `\`--until\` is shorter than the look this estimate arms: it needs at least ${humanDuration(need)}` };
      deadlineMs = need;
    }
  }
  // A short `--until` with no `--every` means "look once at the end", not an error.
  everyMs ??= Math.min(kind === "worker" ? WORKER_EVERY_MS : kind === "reply" ? REPLY_EVERY_MS : DEFAULT_EVERY_MS, deadlineMs);
  if (everyMs < MIN_EVERY_MS) {
    return { ok: false, error: `the fastest I will poll is every ${humanDuration(MIN_EVERY_MS)}` };
  }
  if (deadlineMs > MAX_DEADLINE_MS) {
    return { ok: false, error: `a watch can last at most ${humanDuration(MAX_DEADLINE_MS)}` };
  }
  if (everyMs > deadlineMs) {
    return { ok: false, error: "it would check once, after it had already given up" };
  }
  if (respawns !== undefined && estimateMs === undefined) return { ok: false, error: "`--respawns` goes with `--est`" };
  const note = kept.join(" ").trim();
  if (!note) return { ok: false, error: "say what to do once it is ready" };
  return {
    ok: true,
    check,
    everyMs,
    deadlineMs,
    note,
    ...(kind ? { kind } : {}),
    ...(target ? { target } : {}),
    ...(from ? { from } : {}),
    ...(after ? { after } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(seen ? { seen } : {}),
    ...(pastWait ? { pastWait } : {}),
    ...(estimateMs !== undefined ? { estimateMs, ...(respawns !== undefined ? { respawns } : {}) } : {}),
    ...(to.length ? { to } : {}),
    ...(journey !== undefined ? { journey } : {}),
    ...(critical ? { critical } : {}),
    ...(critical && of ? { of } : {}),
  };
};

/**
 * What an Orca worker is doing, as far as `watch worker` cares: it finished
 * (it reported an outcome), it died (Orca sees no live process and no report,
 * or it was stopped or abandoned - its task is left `blocked`), it stands
 * waiting for input (parked on a prompt only a human can answer), or it is
 * still running. `unknown` is an answer Orca could not give - never
 * read as dead, so a slow or restarting Orca does not fire a false alarm.
 */
export type WorkerEvent =
  | { readonly kind: "finished" | "died" | "stalled" | "waiting"; readonly detail: string }
  | { readonly kind: "running" }
  | { readonly kind: "unknown"; readonly detail: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

/**
 * An outcome that says the worker has not ended yet, or that Orca cannot see
 * either way (`outcome_unknown`: liveness unverifiable). Anything else is "set".
 */
const OPEN_OUTCOMES = new Set(["in_progress", "pending", "unknown", "none", "outcome_unknown"]);
/**
 * Orca's outcome for a worker whose turn or process ended with no accepted
 * `worker_done` ("execution finished without an accepted worker report"). Its
 * task stays `blocked`: not finished, whatever it did before it stopped.
 */
const UNREPORTED_OUTCOMES = new Set(["finished_unverified"]);
/**
 * A worker state or dispatch failure that means it was stopped or abandoned
 * rather than reporting. Orca projects that as outcome `failed`, the same as a
 * worker that reported failure, and leaves the task `blocked`.
 */
const STOPPED = new Set(["stopped", "abandoned"]);
/** Liveness Orca could not establish. Orca's own rule: it never proves exit. */
const UNSURE_LIVENESS = new Set(["unverifiable", "unknown"]);
/**
 * How long a worker's terminal may stay silent before it counts as idle. A
 * working Claude TUI repaints its spinner constantly, so `terminal.lastOutputAt`
 * stays fresh; one that ended its turn at the `❯` prompt without `worker_done`
 * stops updating, while Orca still reports it `live`, `in_progress`, no attention.
 */
export const WORKER_IDLE_MS = 15 * 60_000;
/**
 * A background shell defers idle, but only this far: a dev server or `tail -f`
 * never exits, so without a limit a worker that left one running and ended its
 * turn without `worker_done` would never be caught.
 */
export const SHELL_IDLE_MS = 4 * WORKER_IDLE_MS;
/** Opens the detail of a `waiting` that is an idle worker, not a prompt; `workerLead` keys on it. */
export const IDLE_DETAIL_PREFIX = "idle at its prompt";
/**
 * The footer of a Claude TUI with a background shell running (`· 1 shell ·`):
 * idle on purpose, the shell may wake it, so silence is not a stall - for
 * `SHELL_IDLE_MS`, and never against Orca's own `stale` mark.
 */
const BACKGROUND_SHELL = /·\s*\d+\s+(?:background\s+)?(?:shells?|tasks?)\b/i;
/** The concise view has no outcome; a terminal `state` stands in for it. */
const SETTLED_STATES = new Set(["succeeded", "failed", "cancelled", "canceled"]);

/**
 * Reads `orca orchestration worker-show --dispatch <id> --json [--full]`.
 *
 * The full view carries `projection.outcome`, `projection.liveness.verdict`,
 * `projection.attention.categories` and `observation.agentWait`; the concise
 * one `state`, `liveness` and `attention` as plain values. Both are read, so a
 * change of view or an older Orca still answers. Order matters: a finished
 * worker has exited too, and that is "finished", not "died"; a worker parked
 * on a question has often ended its turn, and that is "waiting", not "died".
 *
 * A worker with no outcome, wait or death that has been silent for
 * `WORKER_IDLE_MS` (or that Orca marks `stale`) is "waiting" too: it ended its
 * turn without `worker_done` and nothing will wake it - unless its footer shows
 * a background shell, which will. `now` (epoch ms) is passed in so this stays
 * pure; without it only the `stale` mark is read. A shell defers the silence
 * rule up to `SHELL_IDLE_MS`; the `stale` mark is never deferred.
 *
 * `pastWaitAt` (epoch ms, from `--past-wait`) is for a watch set after a wait
 * for input: that wait is no longer reported, but the worker still fires as
 * idle once its output has moved past `pastWaitAt` and then gone quiet, so a
 * worker a person unblocked that ends its turn without reporting is caught.
 * The same rule holds on the idle path, so a watch re-armed after an idle
 * hand-back stays quiet until the worker has produced new output. A
 * `pastWaitAt` no output can pass (`Number.MAX_SAFE_INTEGER`, a bare
 * `--past-wait`) never fires idle.
 *
 * `freshAsk` (the text of a question the worker put to its coordinator AFTER
 * `pastWaitAt`, still unanswered; `freshAskIn` in orcaQuestions.ts) fires
 * WAITING even under `--past-wait`: that flag skips only the wait that existed
 * when it was armed, never a new one.
 */
export const orcaWorkerEvent = (stdout: string, now?: number, pastWaitAt?: number, freshAsk?: string): WorkerEvent => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { kind: "unknown", detail: stdout.trim().split("\n")[0]?.slice(0, 200) || "no output" };
  }
  if (!isObj(parsed)) return { kind: "unknown", detail: "not a worker record" };
  if (parsed.ok !== true) {
    const err = isObj(parsed.error) ? parsed.error : {};
    if (err.code === "dispatch_not_found") return { kind: "died", detail: "Orca no longer knows this dispatch" };
    return { kind: "unknown", detail: str(err.message) ?? str(err.code) ?? "worker-show failed" };
  }
  const r = isObj(parsed.result) ? parsed.result : {};
  const projection = isObj(r.projection) ? r.projection : {};
  const observation = isObj(r.observation) ? r.observation : {};
  const runId = str(r.runId) ?? (isObj(r.dispatch) ? str(r.dispatch.runId) : undefined);
  const inRun = runId ? `, run ${runId}` : "";

  const state = str(r.state) ?? (isObj(r.worker) ? str(r.worker.state) : undefined);
  const lastFailure = isObj(r.dispatch) ? str(r.dispatch.lastFailure) : undefined;
  const stopped = [state, lastFailure].find((s) => s !== undefined && STOPPED.has(s));
  const outcome = str(projection.outcome) ?? (state && SETTLED_STATES.has(state) ? state : undefined);
  if (outcome && !stopped && !OPEN_OUTCOMES.has(outcome) && !UNREPORTED_OUTCOMES.has(outcome)) {
    return { kind: "finished", detail: `outcome ${outcome}${inRun}` };
  }

  const goneLiveness = (isObj(projection.liveness) ? str(projection.liveness.verdict) : undefined) ?? str(r.liveness);
  const dead = stopped !== undefined || (goneLiveness !== undefined && goneLiveness !== "live" && !UNSURE_LIVENESS.has(goneLiveness));
  if (pastWaitAt !== undefined && freshAsk !== undefined && !dead) {
    return { kind: "waiting", detail: `asked a new question: ${freshAsk.slice(0, 200)}${inRun}` };
  }

  const attention = [
    ...strings(isObj(projection.attention) ? projection.attention.categories : undefined),
    ...strings(r.attention),
  ];
  const wait = observation.agentWait ?? (isObj(r.terminal) ? r.terminal.agentWait : undefined);
  // Orca's own requires-action set: a worker parked on input, an approval or a
  // request for guidance is waiting on someone either way.
  if (attention.some((a) => /input|approval|guidance/i.test(a)) || (wait !== undefined && wait !== null)) {
    if (pastWaitAt !== undefined) return idleSincePastWait(workerClock(r), now, inRun, pastWaitAt) ?? { kind: "running" };
    const why = isObj(wait) ? (str(wait.prompt) ?? str(wait.evidence) ?? str(wait.kind)) : undefined;
    return { kind: "waiting", detail: `${why ? why.slice(0, 200) : `attention ${attention.join(", ") || "agent wait"}`}${inRun}` };
  }

  // After the wait check: a worker that ended its turn on an `ask` is
  // `finished_unverified` too, and that one is waiting, not dead.
  if (stopped) return { kind: "died", detail: `${stopped} without reporting, task left blocked${inRun}` };
  if (outcome && UNREPORTED_OUTCOMES.has(outcome)) {
    return { kind: "died", detail: `ended without reporting (${outcome}), task left blocked${inRun}` };
  }

  const liveness = (isObj(projection.liveness) ? str(projection.liveness.verdict) : undefined) ?? str(r.liveness);
  if (liveness && liveness !== "live" && !UNSURE_LIVENESS.has(liveness)) {
    return { kind: "died", detail: `liveness ${liveness}, no outcome${state ? `, state ${state}` : ""}${inRun}` };
  }

  // Last: still `live` with no report, but nothing is being painted (or, for a structured worker, its turn ended).
  const clock = workerClock(r);
  if (pastWaitAt !== undefined) return idleSincePastWait(clock, now, inRun, pastWaitAt) ?? { kind: "running" };
  return idleEvent(clock, attention, now, inRun) ?? { kind: "running" };
};

/**
 * When a worker last did something, and what excuses its silence, from either record shape Orca hands back.
 *
 * A TUI worker has a `terminal` with `lastOutputAt` (a working Claude TUI repaints its spinner, so the time stays fresh)
 * and a footer `preview` that shows a background shell. A structured-session worker - Orca's default now - has
 * `terminal: null`: watch #4711 waited 3h on one that ended its turn and sat at its prompt, and with no `lastOutputAt`
 * there was no clock to compare, so it read as running until the watch expired. Its clock is
 * `projection.stage.activity` (`working` while a turn runs, `done` once it ended), `projection.stage.backgroundWait`
 * while a background shell runs, and `projection.evidence.lastObservedAt`: when that activity last changed, not a poll
 * heartbeat. The background wait is read FIRST: Orca reports `working` with `backgroundWait` for a turn that ended on a shell.
 *
 * - `at`: epoch ms of the last output or activity change; undefined when there is none to read.
 * - `shell`: a background shell runs, so silence is excused up to `SHELL_IDLE_MS`.
 * - `working`: a structured turn is running right now (no background wait): never idle, and progress for an estimate look.
 */
export type WorkerClock = { readonly at?: number; readonly shell: boolean; readonly working: boolean };

/** {@link WorkerClock} of a `worker-show --json --full` result (the `result` object). */
export const workerClock = (record: Record<string, unknown>): WorkerClock => {
  const terminal = isObj(record.terminal) ? record.terminal : {};
  if (typeof terminal.lastOutputAt === "number") {
    const preview = typeof terminal.preview === "string" ? terminal.preview : "";
    return { at: terminal.lastOutputAt, shell: BACKGROUND_SHELL.test(preview), working: false };
  }
  const projection = isObj(record.projection) ? record.projection : {};
  const stage = isObj(projection.stage) ? projection.stage : {};
  const evidence = isObj(projection.evidence) ? projection.evidence : {};
  const observed = typeof evidence.lastObservedAt === "number" ? evidence.lastObservedAt : undefined;
  if (isObj(stage.backgroundWait)) {
    const at = observed ?? (typeof stage.backgroundWait.since === "number" ? stage.backgroundWait.since : undefined);
    return { ...(at !== undefined ? { at } : {}), shell: true, working: false };
  }
  if (stage.activity === "working") return { ...(observed !== undefined ? { at: observed } : {}), shell: false, working: true };
  if (stage.activity === "done" && observed !== undefined) return { at: observed, shell: false, working: false };
  return { shell: false, working: false };
};

/**
 * The idle `waiting` under `--past-wait`: output after the arm time means the
 * wait (or the earlier idle hand-back) was answered; the stale mark and the old
 * silence belong to it, so only fresh silence after that output counts.
 */
const idleSincePastWait = (clock: WorkerClock, now: number | undefined, inRun: string, pastWaitAt: number): WorkerEvent | undefined =>
  clock.at !== undefined && clock.at > pastWaitAt ? idleEvent(clock, [], now, inRun) : undefined;

/** The idle `waiting`, or undefined while the worker works, its output is fresh or a shell still excuses its silence. */
const idleEvent = (clock: WorkerClock, attention: readonly string[], now: number | undefined, inRun: string): WorkerEvent | undefined => {
  const silent = now !== undefined && clock.at !== undefined ? now - clock.at : undefined;
  const limit = clock.shell ? SHELL_IDLE_MS : WORKER_IDLE_MS;
  const stale = attention.some((a) => /stale/i.test(a));
  if (!stale && (clock.working || silent === undefined || silent < limit)) return undefined;
  const for_ = silent !== undefined ? ` for ${humanDuration(Math.max(silent, 0))}` : "";
  return { kind: "waiting", detail: `${IDLE_DETAIL_PREFIX}${for_} with no report${inRun}` };
};

/** The line `bin/orca-worker-wait.ts` prints, which `readyMessage` reads back. */
export const workerEventLine = (dispatchId: string, ev: { readonly kind: string; readonly detail: string }): string =>
  `orca worker ${dispatchId} ${ev.kind}: ${ev.detail}`;

const USAGE_PREFIX = /^orca worker ctx_[A-Za-z0-9_-]+ usage \{/;

const WORKER_LINE = /^orca worker (ctx_[A-Za-z0-9_-]+) (finished|died|stalled|waiting): (.*)$/m;

/** The worker a fired `watch worker` found dead, or undefined for any other outcome. */
export const workerDeath = (output: string): { readonly id: string; readonly detail: string } | undefined => {
  const m = output.match(WORKER_LINE);
  return m && (m[2] === "died" || m[2] === "stalled") ? { id: m[1] ?? "", detail: m[3] ?? "" } : undefined;
};

/** The one line the thread gets the moment a watched worker is found dead, before its hand-back turn queues. */
export const workerDiedNotice = (death: { readonly id: string; readonly detail: string }): string =>
  `_heads up: Orca worker ${death.id} died without reporting (${death.detail.slice(0, 160)}). Its work is not done. I am picking it up in a new turn now._`;

/** The hand-back's opening, naming which of the three happened. */
const workerLead = (output: string, waited: number): { readonly lead: string; readonly waiting: boolean } | undefined => {
  const m = output.match(WORKER_LINE);
  if (!m) return undefined;
  const [, id, kind, detail] = m;
  // The concise view carries no prompt; the full one has `observation.agentWait`.
  const show = `\`orca orchestration worker-show --dispatch ${id} --json --full\``;
  if (kind === "finished") {
    return { waiting: false, lead: `Orca worker ${id} FINISHED after ${humanDuration(waited)} (${detail}). Read what it reported, then carry on with exactly this, and do not start it over:` };
  }
  if (kind === "stalled") {
    return { waiting: false, lead: `Orca worker ${id} STALLED after ${humanDuration(waited)} (${detail}). Its estimate ran out and the estimation watch found it alive with no new commit and no new output, so it was stopped and its death confirmed. Its work is not done; see what it left with ${show} and in its worktree, then carry on with this:\n${successorDirective(id ?? "", respawnsOf(output) ?? 0)}\nWhat you planned for when it is done:` };
  }
  if (kind === "died") {
    return { waiting: false, lead: `Orca worker ${id} DIED after ${humanDuration(waited)} without reporting (${detail}). Never assume its job is done, whatever it got to: see what it left with ${show} and its messages in \`orca orchestration inbox\`, check the work itself (commits, PR, files), then carry on with this, redoing or finishing the part it did not:${respawnsOf(output) === undefined ? "" : `\n${successorDirective(id ?? "", respawnsOf(output) ?? 0)}\nWhat you planned for when it is done:`}` };
  }
  if (detail?.startsWith(IDLE_DETAIL_PREFIX)) {
    return { waiting: true, lead: `Orca worker ${id} is IDLE after ${humanDuration(waited)} (${detail}) - it has not reported, so it has not finished: it ended its turn without \`worker_done\` and nothing will wake it. Read its terminal first (its handle and last output are in ${show}) to see where it stopped. If its work is done or nearly, finish the job yourself (commit, push, open the PR - whatever it could not) or steer it through its terminal, then set a new \`watch worker ${id}\` if it is still going. If only a person can unblock it, ask them here once and set \`watch worker ${id} --past-wait\`. What you planned for when it is done:` };
  }
  return { waiting: true, lead: `Orca worker ${id} is WAITING FOR INPUT after ${humanDuration(waited)} (${detail}) - it has not finished. See what it is asking with ${show} (or its \`ask\` in \`orca orchestration inbox\`). If you can answer or unblock it yourself, do, then set a new \`watch worker ${id}\` for the rest. If only a person can answer, ask them here once, set \`watch reply\` on this thread to unblock it when they answer, and set \`watch worker ${id} --past-wait\` so this same question does not hand the thread back again - it then fires when the worker finishes or dies, or goes idle at its prompt after the person has unblocked it. What you planned for when it is done:` };
};

/**
 * What a turn handed a finished (or dead) worker does with its result. A
 * thread that asked for no spam ("do it in the background, only post the
 * result here") got the verdict twice: the worker's own post, then a raw
 * relay of its output - cost line included - from this hand-back.
 */
const RELAY_RULES = `The worker's result may already be in this thread (it posts its own, or an earlier turn did). Before you say anything, read the thread (\`"$BOT_SLACK_CALL" conversations.replies\`) and check: if the verdict or result is already posted there, do not repeat it - carry on with the next steps it leaves, and end the turn with the single word ${NO_REPLY} only when none remain. If it is not, relay it by the normal style rules - summarise in your own voice, short, never paste the worker's output - and leave out anything the thread did not ask for.`;

/**
 * How loud a hand-back turn may be. A watch that fires into a long thread
 * posted two full English reports into a Vietnamese one, and the owner read
 * them as spam: a tick that changes nothing is one line (or nothing), and
 * only a new result, a failure or the thing being done earns more.
 */
export const QUIET_RULES = `Whatever you post, keep it short (this limits the message, never the job above): ONE line, unless the state actually changed (a new result, a failure, or the job is done) - then say just that, still brief, never a full report. If nothing changed since the last thing already said in this thread, post one short line or end the turn with the single word ${NO_REPLY}.`;

/** A task row the batch check prints: `task_<id> <status>`. */
const BLOCKED_TASK = /^(task_[A-Za-z0-9_-]+) blocked$/gm;

/**
 * Tasks the batch check (`ORCA_BATCH_CHECK`) saw as `blocked`: Orca leaves a
 * task there when its worker exits or is stopped without marking it completed,
 * or while it waits on an `ask`. Either way it is not done, and the hand-back
 * has to say so before "carry on".
 */
const blockedTasks = (output: string): string[] => [...output.matchAll(BLOCKED_TASK)].map((m) => m[1] ?? "");

const blockedLead = (tasks: readonly string[]): string =>
  `Orca shows ${tasks.join(", ")} as BLOCKED: that worker either stopped without reporting or is parked on an \`ask\`. It is NOT done, never count it as a success. For each, read \`orca orchestration worker-show --dispatch <its dispatchId> --json --full\` (\`orca orchestration worker-list --run <runId> --json\` maps a task to its dispatch) and its messages in \`orca orchestration inbox\`. If it is WAITING on an answer (an input/approval attention or a pending question): answer it, or ask the person, then wait again - re-run the batch check, or set \`watch worker <its dispatchId>\` - and do NOT redo its work or carry on with the rest of this until it has finished; it resumes once answered. Only if it STOPPED (stopped, abandoned or ended with nothing pending): check the work itself (commits, PR, files) and redo or finish what is missing, then carry on.`;

/**
 * The line the thread gets when a watch comes good.
 *
 * It has to say DO IT, in those words. The turn that set the watch was already
 * trying to hand the work back - "anh promote giúp em", "tell me the right
 * command and I'll run it" - and a hand-back after a forty minute wait is
 * worse than one before it, because the person has stopped watching the thread
 * by then. The escape hatch is kept deliberately narrow: name the obstacle, do
 * not ask for permission you were already given.
 */
export const readyMessage = (prices: PriceTable, note: string, waited: number, output?: string, followId?: number, critical = false): string => {
  const usage = parseWorkerUsageLine(output ?? "", prices);
  // The usage line is JSON for the watcher to store; the turn gets it as a sentence.
  const report = parseWorkerReportLine(output ?? "", (output ?? "").match(WORKER_LINE)?.[1]);
  const lines = (output ?? "")
    .trim()
    .split("\n")
    .filter((l) => !(usage && USAGE_PREFIX.test(l)) && !(report && REPORT_LINE_PREFIX.test(l)));
  const tail = lines.slice(-3).join("\n").slice(0, 400);
  const worker = workerLead(output ?? "", waited);
  const reviewSince = firedReviewSince(output ?? "");
  const pr = worker ? undefined : prLead(output ?? "", waited, followId, critical);
  const blocked = worker ? [] : blockedTasks(output ?? "");
  return [
    blocked.length ? blockedLead(blocked) : "",
    worker?.lead ??
      pr?.lead ??
      `The thing you were waiting for is ready (after ${humanDuration(waited)}, counted from when THIS watch was set - it says nothing about how long any job or run started since has been going; read that job's own status before you quote a time for it). Carry on with exactly this, and do not start it over:`,
    note,
    "",
    pr?.after ??
    (worker?.waiting
      ? "Unblock it or finish its job yourself, now, when you can answer it from what you know or can look up; only when the question is genuinely a person's to answer, ask them here in one line. Do not do the planned part above until the worker has finished."
      : "Do it yourself, now, with the commands and tools you already have. This was agreed before the wait - you are finishing a job, not proposing one, so do not ask whether to go ahead and do not hand the steps back for someone else to type. If something genuinely stops you, say in one line what you tried and what blocked it."),
    worker && !worker.waiting ? `\n${RELAY_RULES}` : "",
    // A waiting worker's question for a person is the one thing that must not be cut to NO_REPLY.
    worker?.waiting ? "" : `\n${QUIET_RULES}`,
    report
      ? `\nThe worker's structured report (its claim, not a fact: check the PR's current head against head_sha and the verdict on the PR itself before you act on it): ${reportSummary(report)}.`
      : "",
    usage
      ? `\nThe worker used ${usageSummary(usage)} (Claude session ${usage.sessionId}). Leave this out of your reply unless someone asked what it cost; \`worker-cost\` has it stored.`
      : "",
    firedReplyTs(output ?? "")
      ? `\nIf you wait for the next reply in this thread, set \`watch reply <link> --after ${firedReplyTs(output ?? "")} ...\`, so nothing said after this message is missed.`
      : "",
    reviewSince
      ? `\nIf you keep waiting on this PR's review, set \`watch review <pr-url> --since ${reviewSince.since}${reviewSince.seen ? ` --seen ${reviewSince.seen}` : ""} ...\`, so nothing that happens on the PR after this fire is missed and nobody is asked twice for the same head.`
      : "",
    tail ? `\nWhat the check last printed:\n${tail}` : "",
  ]
    .join("\n")
    .trim();
};

/**
 * The hand-back of a fired `watch pr`, replacing the "it is ready, do it now" text: what changed, and - unless it was merged -
 * that the PR is NOT done, so a step the job planned for after the merge (promote, deploy, back-merge) must not run on it. A
 * `watch merged ... then promote` set before bug #109 now fires on CI and reviews too, and "ready, do it yourself" would have
 * pushed that turn to promote an open PR. The watcher has already armed the follow-up (`followId`): no second one.
 */
const prLead = (output: string, waited: number, followId?: number, critical = false): { readonly lead: string; readonly after: string } | undefined => {
  const fired = firedPrWatch(output);
  if (!fired) return undefined;
  // Read by position, like the control line: the helper prints exactly these three lines, last.
  const [changedLine = "", nowLine = ""] = output.trimEnd().split("\n").slice(-3);
  const what = /^pr watch \S+ changed: (.*)$/.exec(changedLine)?.[1] ?? "it changed";
  const now = /^pr watch now: (.*)$/.exec(nowLine)?.[1];
  const head = `The PR you are watching changed after ${humanDuration(waited)}: ${what}.${now ? ` Where it stands now: ${now}.` : ""}`;
  if ("ended" in fired && fired.ended === "merged") {
    return {
      lead: `${head} It is MERGED, so this watch is done and nothing follows it. Carry on with exactly this, and do not start it over:`,
      after: "Do it yourself, now, with the commands and tools you already have: it was agreed before the wait. If something genuinely stops you, say in one line what you tried and what blocked it.",
    };
  }
  if ("ended" in fired) {
    return {
      lead: `${head} It was CLOSED WITHOUT A MERGE, so this watch is done and nothing follows it. What the watch was for:`,
      after: "Do NOT run anything the job planned for after a merge (promote, deploy, back-merge, close the ticket): it never merged. Say in one line that it was closed, by whom if you can see it, and ask what to do instead.",
    };
  }
  const follow =
    followId !== undefined
      ? `I already armed the follow-up as watch #${followId} (same job, same deadline): do NOT set another \`watch pr\` on this PR; ${
          // A critical chain is ended with `watch done`, never by cancelling the follow-up alone: that leaves this watch without a
          // successor, and its guard would arm the stale check again and DM the owner.
          critical ? "once the job is finished, end it as the CRITICAL note below says." : `\`watch cancel ${followId}\` once the job is finished.`
        }`
      : "No follow-up was armed (this watch's time is up, or arming it failed): do NOT set another `watch pr` by yourself; if the job is not finished, say in one line that the watch stopped and ask whether to keep watching.";
  return {
    lead: `${head} The PR is STILL OPEN: this is a change on the way, not the end. ${follow} What the watch is for:`,
    after:
      "Do only what that job says for THIS kind of change: a red CI is news to relay now (read the failing log first; fix or rerun only if the job says so), a review or a comment is news to relay now (fix only if the job says so), a push or a green CI usually needs one short line or nothing. Never run a step the job planned for after the merge (promote, deploy, back-merge) while the PR is open, and never merge it unless the job says to and its own gate allows.",
  };
};

/** Why a watch gave up at its deadline, by kind: a `watch pr` is not "ready" or not, it follows the PR. */
export const expiryReason = (check: string): string =>
  helperOf(check)?.kind === "pr" ? "the PR was not merged or closed, and nothing else changed on it since the last hand-back" : "it never became ready";

/** Whether a watch was set for the longest a watch may last, so its expiry is the end of the line. */
export const hitMaxCap = (w: { readonly createdAt: number; readonly deadlineAt: number }): boolean =>
  w.deadlineAt - w.createdAt >= MAX_DEADLINE_MS;

/**
 * The line the thread gets when a watch ran its whole maximum. It keeps the
 * `I stopped waiting after ` opening (the console classifies hand-backs by it),
 * and tells the turn to say goodbye once and NOT re-arm: re-arming 6h watches
 * on every expiry is what this cap was raised to stop.
 */
export const capReachedMessage = (id: number, note: string, waited: number): string => {
  const days = Math.round(MAX_DEADLINE_MS / DAY_MS);
  return `I stopped waiting after ${humanDuration(waited)} - watch #${id} used the longest a watch may last (${days} days) and nothing happened. It is closed. Post ONE last message in this thread, in your own words, saying: watch #${id} ran its full ${days} days with nothing happening, closed. Do NOT set a new watch (or a remind or loop) for it, and do not start the work. What I was waiting to do: ${note}. I have not done it.`;
};

/** The line the thread gets when it never came good. */
export const gaveUpMessage = (note: string, waited: number, why: string): string =>
  `I stopped waiting after ${humanDuration(waited)} - ${why}. What I was waiting to do: ${note}. Say what you want instead; I have not done it.`;

// ---------------------------------------------------------------- critical watches

/** A critical watch whose fired turn failed or ended without a successor is armed again no sooner than this. */
export const CRITICAL_REARM_MIN_EVERY_MS = 5 * 60_000;
/** ... and each further re-arm of the same chain doubles the wait, up to this: a check that fires at once (a dead network) must not spin turns. */
export const CRITICAL_REARM_MAX_EVERY_MS = 60 * 60_000;

/** Why the owner is told: the fired turn errored, it ended and left no critical watch behind (both re-armed), or the watch itself gave up (expired, hit the cap, check kept failing: not re-armed). */
export type CriticalLapse = "turn-failed" | "no-successor" | "gave-up" | "check-stalled" | "check-recovered";

/** The error a check that overran its timeout reports (`shellCheck`); a critical watch tells it apart from a broken check by this prefix. */
export const CHECK_TIMED_OUT = "check timed out";
export const isCheckTimeout = (error: string | undefined): boolean => error?.startsWith(CHECK_TIMED_OUT) === true;

/** The owner is told once when a critical watch's checks have timed out this many times in a row (bug #70). */
export const CRITICAL_TIMEOUT_ALERT_AT = 3;

/**
 * The wait before the next check of a critical watch while its checks keep timing out: the interval doubled per timeout, floor 5 min, cap 1 h.
 * Never counted as an error, so a host or network stall cannot end the watch; the first answer puts the normal interval back.
 */
export const criticalTimeoutEveryMs = (everyMs: number, streak: number): number =>
  Math.min(CRITICAL_REARM_MAX_EVERY_MS, Math.max(CRITICAL_REARM_MIN_EVERY_MS, everyMs * 2 ** Math.min(Math.max(streak, 1), 12)));

/** How often the re-armed copy of a critical watch polls: slower than the one that just fired, never faster than the floor, never slower than the cap. */
export const criticalRearmEveryMs = (everyMs: number): number =>
  Math.min(CRITICAL_REARM_MAX_EVERY_MS, Math.max(CRITICAL_REARM_MIN_EVERY_MS, everyMs * 2));

/** What the turn a critical watch fires is told on top of the hand-back: the rule it will be held to. */
export const criticalNote = (id: number, followId?: number): string =>
  followId === undefined
    ? `This watch (#${id}) is CRITICAL: it must never stop silently. Before you end, set the next one with \`watch --critical --of ${id} ...\` in this thread (the \`--of ${id}\` is how the bot knows it follows this watch). If the job is truly finished and nothing more needs watching, say so with \`watch done ${id}\`. A turn that fails or ends with neither is re-armed by the bot and the owner is told once. (This is what the watch fired for: the guard does not cover a watch that expired or whose check kept failing.)`
    : `This watch (#${id}) is CRITICAL: it must never stop silently. Its successor is already armed as watch #${followId} (critical, \`--of ${id}\`), so do NOT set another one. If the job is truly finished and nothing more needs watching, end the chain with \`watch done ${id}\` and then \`watch cancel ${followId}\` (never the cancel alone: this watch would be left without a successor and armed again). A turn that fails is re-armed by the bot and the owner is told once.`;

/** The owner's one DM when a critical watch stopped without a successor (the tag is added by whoever sends it). */
export const criticalAlertText = (w: { readonly id: number; readonly note: string; readonly timeouts?: number }, lapse: CriticalLapse, rearmed: boolean): string => {
  const what = w.note.replace(/\s+/g, " ").trim().slice(0, 140);
  if (lapse === "check-stalled") {
    return `watch critical #${w.id} không nhận được kết quả check ${w.timeouts ?? CRITICAL_TIMEOUT_ALERT_AT} lần liên tiếp (check quá hạn), có thể host hoặc mạng đang bị đứng. mình vẫn giữ watch và hỏi lại thưa dần cho tới khi check trả lời. task: ${what}`;
  }
  if (lapse === "check-recovered") {
    return `watch critical #${w.id} đã nhận được kết quả check trở lại, hết bị đứng, quay về nhịp hỏi bình thường. task: ${what}`;
  }
  const why =
    lapse === "turn-failed"
      ? "the turn it fired could not finish (the host may be offline)"
      : lapse === "gave-up"
        ? "it gave up waiting (it ran out of time, or its check kept failing to run)"
        : "the turn it fired ended without setting the next watch";
  const after = rearmed ? "I armed it again and it checks more slowly." : lapse === "gave-up" ? "It is not armed again." : "I could not arm it again.";
  return `Critical watch #${w.id} stopped: ${why}. ${after} Task: ${what}`;
};

/** What `watches.alert` holds while that DM waits for quiet hours to end, and what it is read back as. */
export const heldAlert = (lapse: CriticalLapse, rearmed: boolean): string => `held:${lapse}${rearmed ? "" : ":bare"}`;
export const readHeldAlert = (alert: string): { readonly lapse: CriticalLapse; readonly rearmed: boolean } | undefined => {
  const m = /^held:(turn-failed|no-successor|gave-up|check-stalled|check-recovered)(:bare)?$/.exec(alert);
  return m ? { lapse: m[1] as CriticalLapse, rearmed: !m[2] } : undefined;
};
