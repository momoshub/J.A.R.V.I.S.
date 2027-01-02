// @feature stuck work sweep | every 15 minutes finds worker tasks nobody is working on and quiet PRs of the bot, and DMs the owner | more: docs/agents/coordinator-journeys.md | find: forgotten, abandoned, stale pr, dead worker, reminder, mindful
/**
 * Stuck work: Orca tasks nobody is working any more, and PRs on the bot's own
 * repo that went quiet.
 *
 * Both fail silently. A task stays `dispatched` after its worker's terminal
 * died or the worker settled without reporting, and the Run that owns it waits
 * for a `worker_done` that will never come. A PR the bot opened sits with no
 * commit or comment because the turn that was driving it - waiting on a
 * reviewer, on CI, on a fix round - ended or was cut by a restart. Nothing in
 * either case posts anything, so they were found only when someone went
 * looking.
 *
 * The sweeper (application/stuckSweeper.ts) asks every 15 minutes, outside any
 * turn, and DMs the owner what it found, naming the Slack thread that started
 * each one. `mindful` shows the same two lists on demand. Everything here is
 * pure: parsing what `orca` and `gh` print, deciding what is stuck, and what
 * was already said recently.
 */
import { stuckWorkLines } from "./mindful.ts";

/** The Slack thread whose turns started something. */
export type OwnerThread = { readonly channelId: string; readonly threadTs: string };

export type StuckTask = {
  readonly taskId: string;
  readonly runId: string;
  readonly title: string;
  readonly dispatchId?: string;
  /** Why the worker is not live, in a few words. */
  readonly why: string;
  readonly owner?: OwnerThread;
};

export type QuietPr = {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  /** Newest commit, comment or review, or when it was opened. */
  readonly lastActivityAt: number;
  readonly owner?: OwnerThread;
};

export type StuckWork = {
  readonly tasks: readonly StuckTask[];
  readonly prs: readonly QuietPr[];
  /** What could not be checked (Orca down, `gh` failed), so "nothing" is not claimed. */
  readonly problems: readonly string[];
  /** Tasks this scan closed because their thread already had the report (see `reportedAfter`). */
  readonly autoClosed?: number;
};

export const NO_STUCK_WORK: StuckWork = { tasks: [], prs: [], problems: [] };

/** How often the sweeper looks. */
export const SWEEP_TICK_MS = 15 * 60_000;
/** A PR with no commit, comment or review for this long is quiet. */
export const PR_QUIET_MS = 30 * 60_000;
/**
 * Runs older than this are not looked into: every Run costs an `orca` call per
 * sweep and they pile up by the dozen a day, while a task stuck in one this
 * old has been reported for days already.
 */
export const RUN_WINDOW_MS = 3 * 24 * 60 * 60_000;
/** The same item is not reported again for this long. */
export const REPEAT_AFTER_MS = 4 * 60 * 60_000;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

const time = (v: unknown): number => {
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  return Number.isFinite(t) ? t : 0;
};

const parseJson = (stdout: string): unknown => {
  try {
    return JSON.parse(stdout);
  } catch {
    return undefined;
  }
};

/**
 * `orca orchestration run-list --json --full`: each run with when it was
 * created (when Orca says), and the next page's cursor. Undefined when it is
 * not that shape.
 */
export const parseRunPage = (
  stdout: string,
): { runs: { id: string; createdAt?: number }[]; next?: string } | undefined => {
  const r = parseJson(stdout);
  if (!isRecord(r) || r.ok !== true || !isRecord(r.result) || !Array.isArray(r.result.runs)) return undefined;
  const runs = r.result.runs.filter(isRecord).flatMap((x) => {
    const id = str(x.id);
    if (!id) return [];
    const created = time(x.created_at);
    return [created ? { id, createdAt: created } : { id }];
  });
  const next = str(r.result.nextCursor);
  return next ? { runs, next } : { runs };
};

export type DispatchedTask = {
  readonly taskId: string;
  readonly title: string;
  readonly dispatchId?: string;
  readonly assignee?: string;
};

/** `orca orchestration task-list --status dispatched --json`: the dispatched tasks, or undefined. */
export const parseDispatchedTasks = (stdout: string): DispatchedTask[] | undefined => {
  const r = parseJson(stdout);
  if (!isRecord(r) || r.ok !== true || !isRecord(r.result) || !Array.isArray(r.result.tasks)) return undefined;
  return r.result.tasks.filter(isRecord).flatMap((t) => {
    const taskId = str(t.id);
    // The filter is asked for, but a row that says otherwise is not ours to report.
    if (!taskId || (t.status !== undefined && t.status !== "dispatched")) return [];
    const dispatchId = str(t.dispatchId);
    const assignee = str(t.assignee);
    return [{ taskId, title: str(t.title) ?? "", ...(dispatchId ? { dispatchId } : {}), ...(assignee ? { assignee } : {}) }];
  });
};

/**
 * Whether `worker-show --json` says the worker finished successfully: state
 * `succeeded`, nothing else. Died, failed, cancelled, stopped, waiting on an
 * `ask`, unreadable - none of those is a success, so none is auto-closed.
 */
export const workerSucceeded = (workerShowStdout: string): boolean => {
  const r = parseJson(workerShowStdout);
  return isRecord(r) && r.ok === true && isRecord(r.result) && r.result.state === "succeeded";
};

/** Orca writes `2026-11-14 17:31:57` (UTC, no zone) beside ISO strings: both are read as UTC. */
const utcTime = (v: unknown): number => {
  if (typeof v !== "string") return 0;
  const t = Date.parse(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(v) ? `${v.replace(" ", "T")}Z` : v);
  return Number.isFinite(t) ? t : 0;
};

/**
 * When the worker ended, from `worker-show --json --full`: the dispatch's
 * `completedAt`, else the worker's last update, in ms. Undefined when the
 * state is not `succeeded` or no time is given - without an end there is
 * nothing to compare a report against, so the task stays flagged.
 */
export const workerEndedAt = (fullStdout: string): number | undefined => {
  const r = parseJson(fullStdout);
  if (!isRecord(r) || r.ok !== true || !isRecord(r.result)) return undefined;
  const { dispatch, worker } = r.result;
  if (!isRecord(worker) || worker.state !== "succeeded") return undefined;
  const at = utcTime(isRecord(dispatch) ? dispatch.completedAt : undefined) || utcTime(worker.updatedAt);
  return at > 0 ? at : undefined;
};

/** One message of a Slack thread, as far as the sweep cares. */
export type ThreadPost = { readonly ts: string; /** Posted by the bot's own user. */ readonly own: boolean };

/**
 * Whether the bot itself posted in the thread after the worker ended: the
 * report. A person's message never counts (they may be asking where the
 * report is), nor does a bot post from before the end. Slack's `ts` is
 * seconds with a fraction while Orca's end time is whole seconds, so a post
 * must land in a later second than the end - closing a task early is worse
 * than flagging one for one more sweep.
 */
export const reportedAfter = (posts: readonly ThreadPost[], endedAt: number): boolean =>
  posts.some((p) => p.own && Number(p.ts) * 1000 >= endedAt + 1000);

/** The `--result` an auto-closed task carries. */
export const AUTO_CLOSE_RESULT = "auto-closed: worker succeeded and the thread has a report after it ended";

const FINAL_STATES = new Set(["succeeded", "failed", "cancelled", "stopped"]);

/**
 * Why a dispatched task's worker is not live, from `worker-show --json`, or
 * undefined when it is - or might be. Only proof counts: the dispatch is
 * unknown to Orca, its process exited, or it reached a final state without the
 * task moving on. A `settled` stage alone is NOT dead: a worker parked on
 * `orchestration ask` waits for an answer, Orca calls a waiting worker healthy,
 * and `liveness` may be `unverifiable` (identity unproven, a probe that did not
 * answer - after an Orca restart, say) or missing. Only `exited` proves it, and
 * that is caught first. An unanswered or unreadable check is never dead.
 */
export const deadWorkerReason = (workerShowStdout: string): string | undefined => {
  const r = parseJson(workerShowStdout);
  if (!isRecord(r)) return undefined;
  if (r.ok !== true) return isRecord(r.error) && r.error.code === "dispatch_not_found" ? "dispatch not found" : undefined;
  if (!isRecord(r.result)) return undefined;
  const { state, liveness } = r.result;
  if (liveness === "exited") return "worker exited";
  if (typeof state === "string" && FINAL_STATES.has(state)) return `worker ${state}, never reported`;
  return undefined;
};

/**
 * Whether `orca terminal show --json` proves a terminal gone: Orca answered
 * and does not know the handle (stale or not found), or it is orphaned or
 * another terminal. Any other error - a runtime not ready, a timeout, a code
 * added later - is no proof, so the task is not reported.
 */
export const terminalGone = (stdout: string, handle: string): boolean => {
  const r = parseJson(stdout);
  if (!isRecord(r) || typeof r.ok !== "boolean") return false;
  if (!r.ok) return isRecord(r.error) && (r.error.code === "terminal_handle_stale" || r.error.code === "terminal_not_found");
  const t = isRecord(r.result) && isRecord(r.result.terminal) ? r.result.terminal : undefined;
  return !!t && (t.handle !== handle || t.orphaned === true);
};

const newest = (rows: unknown, field: string): number =>
  Array.isArray(rows) ? rows.filter(isRecord).reduce((m, x) => Math.max(m, time(x[field])), 0) : 0;

export type OpenPr = {
  readonly number: number;
  readonly title: string;
  readonly url: string;
  readonly lastActivityAt: number;
  /** The ball is in a human's court (see `awaitingHuman`); such a PR is never "quiet". */
  readonly awaitingHuman: boolean;
};

type ChecksState = "green" | "failing" | "pending" | "none";

/**
 * `statusCheckRollup` as `gh` prints it: check runs (`status`/`conclusion`) and
 * commit statuses (`state`). Green only when there is at least one check and
 * every one finished without failing; anything failing wins over pending.
 */
const checksState = (rollup: unknown): ChecksState => {
  // CI cancels a superseded run (`cancel-in-progress`), so one check name can
  // hold a CANCELLED run beside the run that replaced it: judge only the newest
  // run of each check, by when it started.
  const newestRun = new Map<string, Record<string, unknown>>();
  (Array.isArray(rollup) ? rollup.filter(isRecord) : []).forEach((c, i) => {
    const key = String(c.name ?? c.context ?? `#${i}`);
    const seen = newestRun.get(key);
    if (!seen || time(c.startedAt ?? c.completedAt) >= time(seen.startedAt ?? seen.completedAt)) newestRun.set(key, c);
  });
  const rows = [...newestRun.values()];
  if (rows.length === 0) return "none";
  let pending = false;
  for (const c of rows) {
    const verdict = String(c.conclusion || c.state || "").toUpperCase();
    if (!verdict || ["PENDING", "EXPECTED", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED"].includes(verdict)) pending = true;
    else if (!["SUCCESS", "NEUTRAL", "SKIPPED"].includes(verdict)) return "failing";
  }
  return pending ? "pending" : "green";
};

// `gh` names an app author `app/<slug>` on the PR and `<slug>` (or `<slug>[bot]`) on its comments: one login either way.
const login = (row: unknown): string =>
  isRecord(row) && isRecord(row.author)
    ? String(row.author.login ?? "").toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "")
    : "";

/**
 * Whether an open PR is waiting on a person rather than stuck. Quiet means
 * nobody is driving it - but a PR whose code is done, whose checks are green
 * and that nobody asked changes of is waiting for its reviewer to review,
 * approve or merge, and nothing the bot does moves it. The signals `gh pr list`
 * gives for free, most reliable first:
 *  - `APPROVED`: only a merge is left, and that is a human's.
 *  - `CHANGES_REQUESTED`: the author owes a fix, so NOT waiting on a human.
 *  - a draft is the author's to finish, so not waiting either.
 *  - checks failing or still running: the author's (or CI's) ball.
 *  - checks green, ready for review, no changes requested: waiting on review.
 *  - no checks to read (none configured): only the PR author's own last
 *    comment, newer than the last commit, says it asked someone something.
 * The originating thread's last message is deliberately not used: it needs a
 * Slack read per PR per sweep, and the PR's own state already says it.
 */
export const awaitingHuman = (p: Record<string, unknown>): boolean => {
  if (p.isDraft === true) return false;
  const decision = String(p.reviewDecision ?? "").toUpperCase();
  if (decision === "APPROVED") return true;
  if (decision === "CHANGES_REQUESTED") return false;
  const checks = checksState(p.statusCheckRollup);
  if (checks === "green") return true;
  if (checks !== "none") return false;
  const lastComment = Array.isArray(p.comments) ? p.comments.filter(isRecord).sort((a, b) => time(b.createdAt) - time(a.createdAt))[0] : undefined;
  return (
    !!lastComment &&
    login(lastComment) !== "" &&
    login(lastComment) === login(p) &&
    time(lastComment.createdAt) > newest(p.commits, "committedDate")
  );
};

/**
 * `gh pr list --json number,title,url,createdAt,commits,comments,reviews,author,
 * isDraft,reviewDecision,statusCheckRollup`: each open PR with its newest
 * commit, comment or review, and whether it waits on a person. Undefined when
 * it is not that shape.
 */
export const parseOpenPrs = (stdout: string): OpenPr[] | undefined => {
  const r = parseJson(stdout);
  if (!Array.isArray(r)) return undefined;
  return r.filter(isRecord).flatMap((p) => {
    const url = str(p.url);
    if (typeof p.number !== "number" || !url) return [];
    const lastActivityAt = Math.max(
      time(p.createdAt),
      newest(p.commits, "committedDate"),
      newest(p.comments, "createdAt"),
      newest(p.reviews, "submittedAt"),
    );
    return [{ number: p.number, title: str(p.title) ?? "", url, lastActivityAt, awaitingHuman: awaitingHuman(p) }];
  });
};

/** The open PRs nobody is driving: nothing new for `quietMs` or longer and not waiting on a person, quietest first. */
export const quietPrs = (prs: readonly OpenPr[], now: number, quietMs = PR_QUIET_MS): OpenPr[] =>
  prs.filter((p) => !p.awaitingHuman && now - p.lastActivityAt >= quietMs).sort((a, b) => a.lastActivityAt - b.lastActivityAt);

/** `owner/repo#n`, lowercased, so one PR written two ways is one key. */
export const prRef = (url: string): string => {
  const m = url.match(/github\.com\/([\w.-]+)\/([\w.-]+)\/pull\/(\d+)/i);
  return m ? `${m[1]}/${m[2]}#${m[3]}`.toLowerCase() : url.trim().toLowerCase();
};

const bashCommand = (name: unknown, input: unknown): string => {
  if (name !== "Bash" || typeof input !== "string") return "";
  const parsed = parseJson(input);
  return isRecord(parsed) && typeof parsed.command === "string" ? parsed.command : "";
};

const WORKER_START = /\borca\s+orchestration\s+worker-start\b/;
// `gh pr create` by hand, or the app's helper (`bin/github-app.sh pr-create`),
// which is how the bot opens every PR in its own org.
const PR_CREATE = /\bgh\s+pr\s+create\b|\bgithub-app\.sh\s+pr-create\b/;
const DISPATCH_ID = /"dispatchId"\s*:\s*"(ctx_[0-9a-f]{6,})"|\bdispatch(?:Id)?[\s=:]+(ctx_[0-9a-f]{6,})\b/g;
const PR_URL = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/g;

/**
 * What a thread's trace shows it started: the Orca dispatches its
 * `worker-start` calls printed and the PRs its `gh pr create` or `github-app.sh pr-create` calls printed.
 * `dispatches` is for naming an owner in a report - unlike `backgroundLaunches`,
 * which decides what `stop` may end, a loose match there costs a wrong link at
 * worst, so a brief written with `cat > f; orca ... worker-start` in one call
 * still counts, and so does any other `ctx_` id that call printed.
 * `created` is the strict subset that may gate a WRITE (the auto-close): a
 * `worker-start` call whose output carries exactly one dispatch id, which can
 * only be the one it created. Never throws.
 */
export const traceStarts = (traceText: string): { dispatches: string[]; created: string[]; prs: string[] } => {
  const calls = new Map<string, string>();
  const dispatches = new Set<string>();
  const created = new Set<string>();
  const prs = new Set<string>();
  for (const line of traceText.split("\n")) {
    if (!line.trim()) continue;
    const row = parseJson(line);
    if (!isRecord(row) || typeof row.id !== "string") continue;
    if (row.kind === "call") {
      const command = bashCommand(row.name, row.input);
      if (WORKER_START.test(command) || PR_CREATE.test(command)) calls.set(row.id, command);
      continue;
    }
    const command = row.kind === "result" && typeof row.output === "string" ? calls.get(row.id) : undefined;
    if (!command || typeof row.output !== "string") continue;
    if (WORKER_START.test(command)) {
      const ids = new Set([...row.output.matchAll(DISPATCH_ID)].map((m) => m[1] ?? m[2] ?? "").filter(Boolean));
      for (const id of ids) dispatches.add(id);
      if (ids.size === 1) for (const id of ids) created.add(id);
    }
    if (PR_CREATE.test(command)) {
      for (const m of row.output.matchAll(PR_URL)) prs.add(prRef(m[0]));
    }
  }
  return { dispatches: [...dispatches], created: [...created], prs: [...prs] };
};

/** How many PR -> thread records are kept; the oldest go first. */
export const PR_THREADS_MAX = 200;

/** PR -> thread records from the stored JSON (`{ "owner/repo#n": "channel/threadTs" }`). Anything malformed is forgotten. */
export const parsePrThreads = (json: string | undefined): Record<string, string> => {
  const r = json ? parseJson(json) : undefined;
  if (!isRecord(r)) return {};
  return Object.fromEntries(Object.entries(r).filter((e): e is [string, string] => typeof e[1] === "string" && e[1].includes("/")));
};

/**
 * The record with a PR opened from a thread added. The exact answer to "which
 * thread started this PR", written when the bot opens it, so it needs no trace
 * to be readable later and works for a worker's PR (whose own terminal is not in
 * any thread's trace).
 */
export const recordPrThread = (
  json: string | undefined,
  url: string,
  owner: OwnerThread,
): string => {
  const kept = parsePrThreads(json);
  const key = prRef(url);
  delete kept[key];
  const entries = [...Object.entries(kept), [key, `${owner.channelId}/${owner.threadTs}`] as const];
  return JSON.stringify(Object.fromEntries(entries.slice(-PR_THREADS_MAX)));
};

/** The recorded PR -> thread map as owners. */
export const recordedOwners = (json: string | undefined): Map<string, OwnerThread> =>
  new Map(
    Object.entries(parsePrThreads(json)).flatMap(([ref, v]): [string, OwnerThread][] => {
      const i = v.indexOf("/");
      return i > 0 && i < v.length - 1 ? [[ref, { channelId: v.slice(0, i), threadTs: v.slice(i + 1) }]] : [];
    }),
  );

/** The key an item is remembered by, so it is not reported twice in a row. */
export const taskKey = (t: StuckTask): string => `task:${t.taskId}`;
export const prKeyOf = (p: QuietPr): string => `pr:${prRef(p.url)}`;

/** When each item was last reported, from the stored JSON. Anything malformed is forgotten. */
export const parseSeen = (json: string | undefined): Record<string, number> => {
  const r = json ? parseJson(json) : undefined;
  if (!isRecord(r)) return {};
  return Object.fromEntries(Object.entries(r).filter((e): e is [string, number] => typeof e[1] === "number"));
};

/**
 * What to report now - the items not reported in the last `repeatMs` - and
 * the record to keep: those items stamped `now`, and anything older than
 * `repeatMs` dropped so the record does not grow forever.
 */
export const toReport = (
  work: StuckWork,
  seen: Record<string, number>,
  now: number,
  repeatMs = REPEAT_AFTER_MS,
): { fresh: StuckWork; seen: Record<string, number> } => {
  const recent = (key: string): boolean => {
    const at = seen[key];
    return at !== undefined && now - at < repeatMs;
  };
  const tasks = work.tasks.filter((t) => !recent(taskKey(t)));
  const prs = work.prs.filter((p) => !recent(prKeyOf(p)));
  const kept = Object.fromEntries(Object.entries(seen).filter(([, at]) => now - at < repeatMs));
  for (const t of tasks) kept[taskKey(t)] = now;
  for (const p of prs) kept[prKeyOf(p)] = now;
  // The auto-closed count is for `mindful` only: a DM about work that needs nobody is noise.
  return { fresh: { tasks, prs, problems: work.problems }, seen: kept };
};

/**
 * The owner's DM: one short message, or undefined when there is nothing new.
 * What could not be checked rides along only next to a real item - on its own
 * it would be a DM every 15 minutes for as long as Orca is closed.
 */
export const stuckDm = (fresh: StuckWork, now: number, prefix: string, team?: string): string | undefined => {
  if (fresh.tasks.length === 0 && fresh.prs.length === 0) return undefined;
  return [
    "🧹 stuck work nobody is moving:",
    ...stuckWorkLines(fresh, now, team),
    "",
    `_\`${prefix} mindful\` shows it all again_`,
  ].join("\n");
};
