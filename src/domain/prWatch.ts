/**
 * `watch pr <pr-url>`: follow a PR until it is merged or closed, handing the thread back on every change that matters.
 *
 * It used to be one shell line that passed only on MERGED, while turns armed it for "CI finished: if green ..., if red ..." and
 * "a review from X or a new push". On one PR, CI sat red for 2.5h and an approval landed, and nothing was handed back either
 * time; the watch armed for the CI run expired with "it never became ready" while CI was green (bug #109).
 *
 * Now it fires when, after `since`, CI came to a result (red as soon as one check fails, even with others still running, or
 * green once all passed; still running is never a fire), a non-author non-bot reviewed or commented, the head moved, or the
 * PR was merged or closed. One state hands back once: `seen` is the head plus a fingerprint of the state the last fire
 * handled (head, CI result and failing checks, the counted review and comment ids), and a state equal to it never fires
 * again - a rerun with the same result, a second check finishing while the same ones are red, a duplicate arm. A fire that
 * is not merged or closed prints the next `--since` / `--seen`, and the watcher arms the follow-up itself (watcher.ts), so
 * the watch keeps following until merged, closed or its deadline.
 *
 * Pure: the snapshot is read by `bin/pr-watch-wait.ts` (`gh pr view --json`) and handed in.
 */
import { createHash } from "node:crypto";
import { ciStatusOf, failedList, type RollupEntry } from "./ciGate.ts";
import { isBotLogin, loginKey } from "./reviewWatch.ts";

/** What `bin/pr-watch-wait.ts` asks `gh pr view --json` for. */
export const PR_WATCH_FIELDS = "state,author,headRefOid,commits,reviews,comments,statusCheckRollup,reviewDecision,mergeStateStatus";

export type PrEvent = { readonly id: string; readonly login: string; readonly at: number; readonly state?: string };

export type PrSnapshot = {
  /** OPEN, MERGED or CLOSED. */
  readonly state: string;
  readonly author: string;
  readonly head: string;
  /** When the head commit was committed (0: unknown). */
  readonly headAt: number;
  readonly reviews: readonly PrEvent[];
  readonly comments: readonly PrEvent[];
  readonly rollup: readonly RollupEntry[];
  /** APPROVED, CHANGES_REQUESTED, REVIEW_REQUIRED or empty. */
  readonly reviewDecision: string;
  /** CLEAN, BLOCKED, BEHIND, DIRTY, UNSTABLE ... or empty. */
  readonly mergeState: string;
};

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const time = (v: unknown): number => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : 0;
};
/**
 * A field GitHub's answer carries that anyone with access writes (a check's name, a status context, a login): printed on one
 * line, never more. The fired output is read back line by line (`firedPrWatch`), so a name with a newline in it could otherwise
 * forge the `pr watch ended: merged` line and hand an open PR back as merged.
 */
const oneLine = (v: unknown, max = 120): string => str(v).replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ").slice(0, max);
const loginOf = (v: unknown): string => (isObj(v) ? oneLine(v.login, 60) : "");
/** The rollup with its printed fields made safe; every other field is only read. */
const safeRollup = (v: unknown): RollupEntry[] =>
  list(v).map((e) => ({ ...e, ...(typeof e.name === "string" ? { name: oneLine(e.name) } : {}), ...(typeof e.context === "string" ? { context: oneLine(e.context) } : {}) }));
const list = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter(isObj) : []);

/** Reads the `gh pr view --json <PR_WATCH_FIELDS>` answer. Undefined when it is not a PR. */
export const parsePrSnapshot = (prJson: string): PrSnapshot | undefined => {
  let pr: unknown;
  try {
    pr = JSON.parse(prJson);
  } catch {
    return undefined;
  }
  if (!isObj(pr) || !str(pr.state)) return undefined;
  // A sha or nothing: it is printed into `seen=`.
  const head = /^[0-9a-f]{7,40}$/.test(str(pr.headRefOid)) ? str(pr.headRefOid) : "";
  const commits = list(pr.commits);
  const headCommit = commits.find((c) => str(c.oid) === head) ?? commits.at(-1);
  return {
    state: oneLine(pr.state, 20).toUpperCase(),
    author: loginOf(pr.author),
    head,
    headAt: headCommit ? time(headCommit.committedDate) : 0,
    reviews: list(pr.reviews).map((r, i) => ({
      id: str(r.id) || `review-${i}`,
      login: loginOf(r.author),
      at: time(r.submittedAt),
      state: str(r.state).toUpperCase(),
    })),
    comments: list(pr.comments).map((c, i) => ({ id: str(c.id) || `comment-${i}`, login: loginOf(c.author), at: time(c.createdAt) })),
    rollup: safeRollup(pr.statusCheckRollup),
    reviewDecision: oneLine(pr.reviewDecision, 40).toUpperCase(),
    mergeState: oneLine(pr.mergeStateStatus, 40).toUpperCase(),
  };
};

/** Activity that is not the author's own and not a bot's (an App's included): who the PR waits on. */
const counts = (snap: PrSnapshot, login: string): boolean => !!login && !isBotLogin(login) && loginKey(login) !== loginKey(snap.author);

/** A draft review (PENDING) is not visible to anyone yet. */
const countedReviews = (snap: PrSnapshot): PrEvent[] => snap.reviews.filter((r) => r.state !== "PENDING" && counts(snap, r.login));
const countedComments = (snap: PrSnapshot): PrEvent[] => snap.comments.filter((c) => counts(snap, c.login));

/** When one rollup entry came to its result: a check run's completedAt, a commit status's own time once it is not pending. */
const resultAt = (e: RollupEntry): number => {
  const completed = time(e.completedAt);
  if (completed) return completed;
  const state = str(e.state).toUpperCase();
  return state && state !== "PENDING" && state !== "EXPECTED" ? time(e.startedAt) : 0;
};

const entryName = (e: RollupEntry): string => str(e.name) || str(e.context) || "check";

/** When the named check came to its (latest) result. */
const resultOf = (snap: PrSnapshot, name: string): number => Math.max(0, ...snap.rollup.filter((e) => entryName(e) === name).map(resultAt));

/**
 * The state one fire hands back, as a short fingerprint: equal fingerprints are the same state, which fires once. A failing
 * check counts with the time it failed, so a rerun that fails again is a new state (the turn that reran it waits on that
 * answer), while another check finishing beside the same red ones is not.
 */
export const prFingerprint = (snap: PrSnapshot): string => {
  const ci = ciStatusOf(snap.rollup);
  const canon = JSON.stringify([
    snap.state,
    snap.head,
    ci.verdict,
    ci.failed.map((n) => `${n}@${resultOf(snap, n)}`).sort(),
    countedReviews(snap).map((r) => r.id).sort(),
    countedComments(snap).map((c) => c.id).sort(),
  ]);
  return createHash("sha256").update(canon).digest("hex").slice(0, 12);
};

/**
 * A `--seen` value: `<head sha>:<fingerprint>[:<n>]`, the state the last fire handed back, and how many of the events it read sat
 * in the very second of its `--since` (GitHub stamps whole seconds, see {@link prChange}).
 */
export const PR_SEEN_RE = /^([0-9a-f]{7,40}):([0-9a-f]{12})(?::(\d{1,4}))?$/;

export type PrChange = {
  /** What happened, one short phrase each, oldest first; empty means nothing to fire on. */
  readonly changes: readonly string[];
  /** Merged or closed: the watch is done, nothing follows it. */
  readonly terminal: boolean;
  /** The newest event time the changes were read up to: the next watch's `--since`. */
  readonly newest: number;
  /** The state this fire handled: the next watch's `--seen`. */
  readonly seen: string;
  /** One line on where the PR stands now, for the hand-back. */
  readonly status: string;
};

const reviewWhat = (r: PrEvent): string =>
  r.state === "APPROVED"
    ? `approved by @${r.login}`
    : r.state === "CHANGES_REQUESTED"
      ? `changes requested by @${r.login}`
      : r.state === "DISMISSED"
        ? `a review by @${r.login} was dismissed`
        : `review comments by @${r.login}`;

/** Where the PR stands, one line: state, head, CI, review decision, merge state, and whether it is ready to merge. */
export const prStatusLine = (snap: PrSnapshot): string => {
  const ci = ciStatusOf(snap.rollup);
  const ciText = snap.rollup.length === 0 ? "no checks" : ci.verdict === "red" ? `CI red (${failedList(ci.failed)})` : ci.verdict === "green" ? "CI green" : "CI running";
  const ready = snap.state === "OPEN" && snap.rollup.length > 0 && ci.verdict === "green" && snap.reviewDecision === "APPROVED" && snap.mergeState === "CLEAN";
  return [
    snap.state.toLowerCase(),
    `head ${snap.head.slice(0, 9)}`,
    ciText,
    snap.reviewDecision ? `review ${snap.reviewDecision.toLowerCase().replaceAll("_", " ")}` : "",
    snap.mergeState ? `merge state ${snap.mergeState.toLowerCase()}` : "",
    ready ? "READY TO MERGE" : "",
  ]
    .filter(Boolean)
    .join(", ");
};

/**
 * What changed on the PR after `since` (epoch ms), as a fired `watch pr` reports it. `seen` is what the last fire printed (empty
 * on a first arm). Its head makes a push seen by the head moving, even when the new commit is older than `since` (made before,
 * pushed after); a state whose fingerprint equals its own is not handed back again. GitHub stamps whole seconds and `since` is
 * the newest stamp the last fire read, so an event in that same second is not dropped by the clock: `seen` says how many such
 * events it handed back, and the second counts again (all of it) only when more events sit in it now.
 */
export const prChange = (snap: PrSnapshot, since: number, seen = ""): PrChange => {
  const m = PR_SEEN_RE.exec(seen);
  const seenHead = m?.[1] ?? "";
  const seenAtSince = Number(m?.[3] ?? 0);
  const fingerprint = prFingerprint(snap);
  const status = prStatusLine(snap);
  if (m && m[2] === fingerprint) return { changes: [], terminal: false, newest: since, seen, status };
  // Everything with a time, read against `since`. A push is one of them only on a first arm: after a fire, the head it saw decides.
  const timed: { at: number; what: string }[] = [];
  if (!m && snap.headAt > 0) timed.push({ at: snap.headAt, what: `a new head ${snap.head.slice(0, 9)}` });
  const ci = ciStatusOf(snap.rollup);
  // A red CI is as new as its newest failure: another check passing beside the same red ones later must not date it anew, or a
  // later comment would hand the already-told red back with it.
  const ciAt = ci.verdict === "red" ? Math.max(0, ...ci.failed.map((n) => resultOf(snap, n))) : Math.max(0, ...snap.rollup.map(resultAt));
  // Red as soon as one check failed, even with others running; green once all passed; still running is never a fire.
  if (ciAt > 0 && ci.verdict !== "running") timed.push({ at: ciAt, what: ci.verdict === "red" ? `CI is red: ${failedList(ci.failed)} failed` : "CI is green" });
  for (const r of countedReviews(snap)) timed.push({ at: r.at, what: reviewWhat(r) });
  for (const c of countedComments(snap)) timed.push({ at: c.at, what: `a comment by @${c.login}` });
  const inSinceSecond = timed.filter((t) => t.at === since).length;
  const found = timed.filter((t) => t.at > since || (t.at === since && inSinceSecond > seenAtSince));
  const moved = seenHead !== "" && snap.head !== "" && !snap.head.startsWith(seenHead) && !seenHead.startsWith(snap.head);
  if (moved) found.push({ at: Math.max(since, snap.headAt), what: `a new head ${snap.head.slice(0, 9)}` });
  const newest = Math.max(since, ...found.map((f) => f.at));
  const terminal = snap.state === "MERGED" || snap.state === "CLOSED";
  found.sort((a, b) => a.at - b.at);
  const changes = [...found.map((f) => f.what), ...(terminal ? [snap.state === "MERGED" ? "the PR was merged" : "the PR was closed"] : [])];
  return { changes, terminal, newest, seen: `${snap.head}:${fingerprint}:${timed.filter((t) => t.at === newest).length}`, status };
};

export const PR_WATCH_SINCE_PREFIX = "pr watch since=";
export const PR_WATCH_ENDED_PREFIX = "pr watch ended: ";

/** The lines a fired `watch pr` prints: what changed, where the PR stands, then the next `--since`/`--seen` or that it ended. */
export const prFiredOutput = (url: string, change: PrChange): string =>
  [
    // One line each, whatever the snapshot held, and short enough that the watcher's output cap never cuts the control line.
    `pr watch ${url} changed: ${oneLine(change.changes.join("; "), 1500)}`,
    `pr watch now: ${oneLine(change.status, 600)}`,
    change.terminal
      ? `${PR_WATCH_ENDED_PREFIX}${change.changes.at(-1) === "the PR was closed" ? "closed" : "merged"}`
      : `${PR_WATCH_SINCE_PREFIX}${change.newest} seen=${change.seen}`,
  ].join("\n");

/** What a fired `watch pr` printed: the next state to follow from, or that the PR is done. Undefined for any other output. */
export const firedPrWatch = (
  output: string,
): { readonly ended: "merged" | "closed" } | { readonly since: number; readonly seen: string } | undefined => {
  // Only the last line is the control line: a line anywhere above it is data, however it reads.
  const last = output.trimEnd().split("\n").at(-1) ?? "";
  const ended = /^pr watch ended: (merged|closed)$/.exec(last);
  if (ended?.[1] === "merged" || ended?.[1] === "closed") return { ended: ended[1] };
  const m = /^pr watch since=(\d{10,16}) seen=([0-9a-f]{7,40}:[0-9a-f]{12}(?::\d{1,4})?)$/.exec(last);
  return m?.[1] && m[2] ? { since: Number(m[1]), seen: m[2] } : undefined;
};
