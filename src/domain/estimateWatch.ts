// @feature worker estimate check | a worker watched with --est is looked at when its estimate runs over, and a dead or stalled one gets a successor | more: docs/agents/worker-and-pr-watches.md | off: only with `watch worker <id> --est` | find: eta, overdue, timeout, slow worker, respawn, progress
/**
 * The estimation watch: a worker is dispatched with an estimate, and a check is armed at estimate + 20%. When it fires the
 * worker is looked at for real - alive, a new commit, new output since the last look - so a task never goes silent until a
 * sweep finds it. `watch worker <id> --est <duration>` carries the state in the check's own arguments (no new table), and
 * `bin/orca-worker-wait.ts` takes the look. Pure: the clock and the snapshot are passed in.
 *
 * - finished: handed back as any finished worker is.
 * - dead: a successor CONTINUES from the old branch and the checkpoint notes, never from scratch.
 * - alive with progress: a new estimate, the watch armed again by the watcher, and nothing said.
 * - alive without progress: stopped (and its death confirmed), then a successor as for dead.
 * At most {@link MAX_RESPAWNS} successors per job; beyond that the job goes to `coordinator blocker`.
 */
import { humanDuration, parseDuration, workerClock } from "./watch.ts";

/** The buffer on top of an estimate before the first real look. */
export const ESTIMATE_BUFFER = 0.2;
/** Successors a job may have; the next death or stall is handed to `coordinator blocker`. */
export const MAX_RESPAWNS = 2;
/** The least a re-armed estimate may be, so a worker making progress is not looked at every few minutes. */
export const MIN_NEXT_ESTIMATE_MS = 10 * 60_000;
/** A worker's estimate may not be longer than this: a longer job is split, or watched without an estimate. */
export const MAX_ESTIMATE_MS = 8 * 3_600_000;
/** Where a worker keeps its notes (done / remaining) for the successor, in its worktree and never committed. */
export const CHECKPOINT_FILE = ".orca-checkpoint.md";

/** The look is due at the estimate plus the buffer. */
export const estimateDueAt = (armedAt: number, estimateMs: number): number => armedAt + Math.ceil(estimateMs * (1 + ESTIMATE_BUFFER));

/** Slack kept after a look is due, so the watch is still alive to act on what the look finds (hand-back, stop, successor). */
export const DEADLINE_MARGIN_MS = 30 * 60_000;

/** The shortest a watch may live with this estimate: the look, plus the margin. */
export const estimateDeadlineMs = (estimateMs: number): number => Math.ceil(estimateMs * (1 + ESTIMATE_BUFFER)) + DEADLINE_MARGIN_MS;

/**
 * The deadline of a watch whose estimate was just renewed: never earlier than it was, at least the next look plus the margin,
 * and never past the 30-day cap counted from the watch's creation (so renewals are bounded, not endless).
 */
export const renewedDeadlineAt = (deadlineAt: number, nextDueAt: number, createdAt: number, maxMs: number): number =>
  Math.min(Math.max(deadlineAt, nextDueAt + DEADLINE_MARGIN_MS), createdAt + maxMs);

/** Half the last estimate, never under {@link MIN_NEXT_ESTIMATE_MS}: what a worker that made progress is given to finish. */
export const nextEstimateMs = (prevMs: number): number => Math.max(MIN_NEXT_ESTIMATE_MS, Math.round(prevMs / 2));

/** What the estimation state of a `watch worker` check is, as its arguments carry it. */
export type EstimateState = {
  /** The estimate this look is for. */
  readonly estimateMs: number;
  /** Epoch ms of the next real look. */
  readonly dueAt: number;
  /** Successors started so far for this job. */
  readonly respawns: number;
  /** Head commit at the last look (empty: none seen), and when the terminal last printed then (0: never). */
  readonly sha: string;
  readonly outputAt: number;
  /** When the last look was taken (0: the worker was never looked at, so it is compared with its start). */
  readonly lookedAt: number;
};

/** What a look found. */
export type Snapshot = { readonly sha: string; readonly outputAt: number };

export const initialEstimate = (estimateMs: number, armedAt: number, respawns = 0): EstimateState => ({
  estimateMs,
  dueAt: estimateDueAt(armedAt, estimateMs),
  respawns,
  sha: "",
  outputAt: 0,
  lookedAt: armedAt,
});

/** The arguments appended to the worker-wait command. */
export const estimateArgs = (s: EstimateState): string[] => [
  `--est=${s.estimateMs}`,
  `--est-due=${s.dueAt}`,
  `--est-seen=${s.sha || "-"}:${s.outputAt}:${s.lookedAt}`,
  `--respawns=${s.respawns}`,
];

/** Reads {@link estimateArgs} back from argv (the words after the dispatch id); undefined when the watch has no estimate. */
export const parseEstimateArgs = (argv: readonly string[]): EstimateState | undefined => {
  const val = (name: string): string | undefined => argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
  const est = Number(val("est"));
  const due = Number(val("est-due"));
  if (!Number.isInteger(est) || est <= 0 || !Number.isInteger(due) || due <= 0) return undefined;
  const [sha = "-", out = "0", looked = "0"] = (val("est-seen") ?? "-:0:0").split(":");
  const respawns = Number(val("respawns") ?? "0");
  return {
    estimateMs: est,
    dueAt: due,
    respawns: Number.isInteger(respawns) && respawns >= 0 ? respawns : 0,
    sha: sha === "-" ? "" : sha,
    outputAt: Number(out) || 0,
    lookedAt: Number(looked) || 0,
  };
};

/**
 * Progress since the last look: a head commit that moved, or output newer than the last look. The very first look has no
 * baseline sha, so a commit counts only when there is one; output counts when the terminal printed after the last look.
 */
export const madeProgress = (prev: EstimateState, now: Snapshot): boolean =>
  (now.sha !== "" && now.sha !== prev.sha) || now.outputAt > Math.max(prev.outputAt, prev.lookedAt);

/** The state a worker that made progress is watched under next: a new estimate, the baseline moved up to this look. */
export const extended = (prev: EstimateState, now: Snapshot, at: number): EstimateState => {
  const estimateMs = nextEstimateMs(prev.estimateMs);
  return { ...prev, estimateMs, dueAt: estimateDueAt(at, estimateMs), sha: now.sha || prev.sha, outputAt: now.outputAt, lookedAt: at };
};

/** The line the helper prints when the worker is alive and moving; the watcher reads it and arms the watch again, silently. */
export const extendedLine = (dispatchId: string, s: EstimateState, note: string): string =>
  `orca worker ${dispatchId} estimate-extended: ${note} ${estimateArgs(s).join(" ")}`;

const EXTENDED = /^orca worker (ctx_[A-Za-z0-9_-]+) estimate-extended: .*?((?:--est=\d+ .*))$/m;

/** The estimate state a fired check handed on, or undefined for any other output. */
export const extensionOf = (output: string): EstimateState | undefined => {
  const m = output.match(EXTENDED);
  return m?.[2] ? parseEstimateArgs(m[2].split(/\s+/)) : undefined;
};

/** `check` with its estimate arguments swapped for `s`'s: the stored command of the same watch, armed again. */
export const withEstimate = (check: string, s: EstimateState): string => {
  const kept = check.split(" ").filter((w) => !/^'--(?:est|est-due|est-seen|respawns)=/.test(w));
  return [...kept, ...estimateArgs(s).map((a) => `'${a}'`)].join(" ");
};

/** The detail of a worker found stalled (alive, nothing new) and then stopped. */
export const stalledDetail = (sinceMs: number): string =>
  `alive but no new commit or output for ${humanDuration(sinceMs)}; stopped by the estimation watch and confirmed gone`;

/** The line after a death or a stall that names how many successors the job has had. */
export const respawnsLine = (dispatchId: string, respawns: number): string => `orca worker ${dispatchId} respawns ${respawns} of ${MAX_RESPAWNS}`;

const RESPAWNS = /^orca worker ctx_[A-Za-z0-9_-]+ respawns (\d+) of \d+$/m;

/** Successors already started for the job a fired check printed; undefined when it printed none. */
export const respawnsOf = (output: string): number | undefined => {
  const n = output.match(RESPAWNS)?.[1];
  return n === undefined ? undefined : Number(n);
};

/** The `--est` value of `watch worker`: a duration of at most {@link MAX_ESTIMATE_MS}. */
export const parseEstimate = (token: string): { readonly ms: number } | { readonly error: string } => {
  const ms = parseDuration(token);
  if (ms === undefined) return { error: "`--est` needs a duration like `30m` or `2h`" };
  if (ms > MAX_ESTIMATE_MS) return { error: `an estimate is at most ${humanDuration(MAX_ESTIMATE_MS)}: split a longer job, or watch it without \`--est\`` };
  return { ms };
};

/**
 * What the dead (or stalled-and-stopped) worker's successor is told, appended to the hand-back. The old worker is gone for
 * certain by now, but the one-writer rule is the claim's: the successor takes it again before it writes.
 */
export const successorDirective = (id: string, respawns: number): string => {
  if (respawns >= MAX_RESPAWNS) {
    return `This job has already been picked up ${respawns} times (the limit is ${MAX_RESPAWNS}), so do NOT start another worker: hand it to the owner with \`coordinator blocker <key> --kind repeat-failure "<what it is, what was tried, where the branch and notes are>"\`, say so in the thread once, and stop.`;
  }
  return [
    `Replace it with ONE successor that CONTINUES - never restart from scratch:`,
    `- Find the old worker's branch and worktree (${"`orca orchestration worker-show --dispatch " + id + " --json --full`"}, its claim in \`claim\`), and read ${CHECKPOINT_FILE} in that worktree (done / remaining) plus \`git log\` and \`git status\` there. Start the successor in that same worktree on that same branch (\`worker-start --worktree <path>\`), with a brief that quotes the checkpoint and says: finish what remains, do not redo what is done.`,
    `- One writer per branch: the old worker's claim was released when it ended; take it again with \`claim take\` before \`worker-start\` and \`claim bind\` after. If \`claim take\` refuses, someone else holds it: stop and say so, never start a second writer.`,
    `- Arm \`watch worker <new dispatchId> --est <minutes for what remains> --respawns ${respawns + 1}\` (and give the new worker the same instruction to keep ${CHECKPOINT_FILE} up to date).`,
    `- Say one line in the thread that it was respawned and from where. That, done, gave up: only those are worth a post.`,
  ].join("\n");
};

/** What a worker is told at dispatch when the job is watched by estimate: the notes the successor will read. */
export const checkpointInstruction = (): string =>
  `Keep ${CHECKPOINT_FILE} in your worktree root (never commit it): two short lists, "Done" and "Remaining", and update it after every meaningful step. If you die or stall, the next worker continues from it.`;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * What a `worker-show --json --full` says of the worker for a look: when it last printed or changed activity, and where its
 * worktree is (`terminal.worktreePath`, as {@link workerPlace} reads it), so the helper can read the head commit there.
 *
 * The time is the one `workerClock` reads for idle, so both judge a record the same way. A structured-session worker has no
 * terminal: a turn running right now counts as output at `now` (its activity clock only moves when the turn starts or ends,
 * so a worker busy for an hour would otherwise read as no progress and be stopped), and it has no worktree path to read a
 * commit from (its Orca workspace is the role's worker home, not the git worktree it writes in).
 */
export const lookOf = (shown: string, now = 0): { readonly outputAt: number; readonly worktree: string } => {
  try {
    const parsed: unknown = JSON.parse(shown);
    const r = isObj(parsed) && isObj(parsed.result) ? parsed.result : {};
    const terminal = isObj(r.terminal) ? r.terminal : {};
    const path = terminal.worktreePath;
    const clock = workerClock(r);
    return { outputAt: clock.working ? now : (clock.at ?? 0), worktree: typeof path === "string" ? path : "" };
  } catch {
    return { outputAt: 0, worktree: "" };
  }
};
