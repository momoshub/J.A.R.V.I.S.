/**
 * One look at an Orca worker: has it finished, died, stopped to wait for input, or (under an estimate) stalled?
 *
 * This is the body of `bin/orca-worker-wait.ts`, moved here so the job engine (`application/jobEngine.ts`) can take the
 * same look in-process, from a `worker-show` it already read once for every watch on that dispatch, instead of one shell
 * per watch. The script is now a thin wrapper that passes the real Orca, git and clock; its lines and exit codes are
 * unchanged (`tests/infrastructure/orcaWorkerWaitScript.test.ts` holds them).
 *
 * The answer is what the script prints and how it exits: `code` 0 = an event (the lines say which, the hand-back reads
 * them), 1 = not yet (running, or Orca could not say), 127 = `orca` could not be run at all.
 */
import { freshAskIn } from "../../domain/orcaQuestions.ts";
import { extendedLine, extended, lookOf, madeProgress, parseEstimateArgs, respawnsLine, stalledDetail } from "../../domain/estimateWatch.ts";
import { orcaWorkerEvent, workerEventLine } from "../../domain/watch.ts";
import { findWorkerReport, workerReportLine } from "../../domain/workerReport.ts";
import { OFFLINE_PRICES, workerUsageLine, type WorkerUsage } from "../../domain/workerUsage.ts";
import { logAndIgnore } from "../../application/ignoredError.ts";
import { measureWorker } from "./workerTranscript.ts";
import { createOrcaCli } from "./orcaTerminal.ts";

/** One `orca` / `git` call. */
export const CALL_TIMEOUT_MS = 15_000;
/** The whole usage step; the watcher kills a check at 30s (`CHECK_TIMEOUT_MS`). */
export const USAGE_BUDGET_MS = 10_000;

export type WorkerLookDeps = {
  /** `orca orchestration worker-show --dispatch <id> --json --full`; a throw means `orca` could not be run (127). */
  readonly show: () => Promise<string>;
  /** `orca orchestration inbox --run <runId> --limit 100 --full --json`. */
  readonly inbox: (runId: string) => Promise<string>;
  /** `git -C <worktree> rev-parse HEAD`. */
  readonly gitHead: (worktree: string) => Promise<string>;
  /** `orca orchestration worker-stop --dispatch <id>`. */
  readonly stop: () => Promise<void>;
  /** What the worker's transcript used; bounded by the caller's budget, undefined when it could not be measured. */
  readonly usage: (shown: string) => Promise<WorkerUsage | undefined>;
  readonly now: () => number;
  /** How `orca` is named in the "could not run" line (the script prints its `ORCA_BIN`). */
  readonly orcaName?: string;
};

export type WorkerLook = { readonly code: number; readonly lines: readonly string[] };

/** The `--past-wait` arm time in the words after the dispatch id: undefined without it, MAX_SAFE_INTEGER for a bare one. */
export const pastWaitOf = (argv: readonly string[]): number | undefined => {
  const arg = argv.find((a) => a === "--past-wait" || a.startsWith("--past-wait="));
  const at = arg?.split("=")[1];
  return arg === undefined ? undefined : at !== undefined && /^\d+$/.test(at) ? Number(at) : Number.MAX_SAFE_INTEGER;
};

/** The Run a `worker-show` answer belongs to, for the mailbox read. */
export const runIdOf = (shown: string): string | undefined => {
  try {
    const r: unknown = JSON.parse(shown);
    const res = typeof r === "object" && r !== null ? (r as { result?: { runId?: unknown; dispatch?: { runId?: unknown } } }).result : undefined;
    const v = res?.runId ?? res?.dispatch?.runId;
    return typeof v === "string" && /^run_[A-Za-z0-9_-]+$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
};

/**
 * Look at worker `id` once. `argv` is the words after the dispatch id (`--past-wait[=ms]`, the `--est*` state). `shown`
 * is a `worker-show` answer already read (the engine reads one per dispatch); without it the look reads its own.
 */
export const lookAtWorker = async (id: string, argv: readonly string[], deps: WorkerLookDeps, shown?: string): Promise<WorkerLook> => {
  const lines: string[] = [];
  let out = shown ?? "";
  if (shown === undefined) {
    try {
      out = await deps.show();
    } catch (e) {
      return { code: 127, lines: [`could not run ${deps.orcaName ?? "orca"}: ${e instanceof Error ? e.message : String(e)}`] };
    }
  }
  const pastWaitAt = pastWaitOf(argv);

  // Under `--past-wait` only the wait that existed at the arm time is skipped: a question
  // the worker asked after it (read from the Run's mailbox) still fires.
  let freshAsk: string | undefined;
  if (pastWaitAt !== undefined && pastWaitAt !== Number.MAX_SAFE_INTEGER) {
    try {
      const runId = runIdOf(out);
      if (runId) freshAsk = freshAskIn(await deps.inbox(runId), id, pastWaitAt);
    } catch (e) {
      logAndIgnore("orca worker fresh ask")(e);
    }
  }

  let ev = orcaWorkerEvent(out, deps.now(), pastWaitAt, freshAsk);
  let respawnsLineOut = "";
  // The estimation watch: past estimate + 20% a worker that is still running is looked at for real. Moving (a new commit or new
  // output since the last look): a new estimate, printed for the watcher to arm again silently. Not moving: stopped, and only
  // once Orca confirms it gone is it reported, so a successor never starts beside a live writer.
  const est = parseEstimateArgs(argv);
  if (est && ev.kind === "running" && deps.now() >= est.dueAt) {
    const look = lookOf(out, deps.now());
    let sha = "";
    if (look.worktree) {
      try {
        sha = (await deps.gitHead(look.worktree)).trim();
      } catch (e) {
        logAndIgnore("orca worker head commit")(e);
      }
    }
    const snap = { sha: /^[0-9a-f]{7,40}$/.test(sha) ? sha : "", outputAt: look.outputAt };
    const now = deps.now();
    if (madeProgress(est, snap)) return { code: 0, lines: [extendedLine(id, extended(est, snap, now), "alive with progress")] };
    try {
      await deps.stop();
      out = await deps.show();
    } catch (e) {
      logAndIgnore("orca worker stall stop")(e);
    }
    const after = orcaWorkerEvent(out, deps.now());
    if (after.kind === "running" || after.kind === "unknown") {
      return { code: 1, lines: [`orca worker ${id}: stalled but not yet confirmed stopped, no successor until it is`] };
    }
    ev = after.kind === "died" ? { kind: "stalled", detail: stalledDetail(now - Math.max(est.lookedAt, est.outputAt)) } : after;
    respawnsLineOut = respawnsLine(id, est.respawns);
  } else if (est && (ev.kind === "died" || ev.kind === "finished")) {
    respawnsLineOut = ev.kind === "died" ? respawnsLine(id, est.respawns) : "";
  }
  if (ev.kind === "running") return { code: 1, lines: [`orca worker ${id} still running`] };
  if (ev.kind === "unknown") return { code: 1, lines: [`orca worker ${id}: could not tell (${ev.detail})`] };
  lines.push(workerEventLine(id, ev));
  if (respawnsLineOut) lines.push(respawnsLineOut);
  if (ev.kind !== "waiting") {
    // The fenced `worker-report` block the worker ended with, wherever worker-show keeps its report.
    try {
      const found = findWorkerReport(JSON.parse(out));
      if (found.ok) lines.push(workerReportLine(id, found.report));
    } catch (e) {
      logAndIgnore("orca worker report")(e);
    }
    const usage = await deps.usage(out).catch(logAndIgnore("orca worker usage"));
    if (usage) lines.push(workerUsageLine(usage));
  }
  return { code: 0, lines };
};

/** Run a command and return what it printed; killed at `CALL_TIMEOUT_MS`. Spawn failure throws (127 for `show`). */
const runText = async (argv: readonly string[]): Promise<string> => {
  const proc = Bun.spawn([...argv], { stdin: "ignore", stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => proc.kill(), CALL_TIMEOUT_MS);
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  clearTimeout(timer);
  return text;
};

/** The real Orca, git and clock for worker `id`. `worker-show` exits 1 on `dispatch_not_found` but still prints JSON, so the record is the answer, not the exit code. */
export const realWorkerLookDeps = (id: string, orca: string): WorkerLookDeps => ({
  show: () => runText([orca, "orchestration", "worker-show", "--dispatch", id, "--json", "--full"]),
  inbox: (runId) => runText([orca, "orchestration", "inbox", "--run", runId, "--limit", "100", "--full", "--json"]),
  gitHead: (worktree) => runText(["git", "-C", worktree, "rev-parse", "HEAD"]),
  stop: async () => {
    await runText([orca, "orchestration", "worker-stop", "--dispatch", id]);
  },
  usage: async (shown) => {
    const usage = await Promise.race([
      measureWorker(id, { orca: createOrcaCli(orca, USAGE_BUDGET_MS), shown, prices: OFFLINE_PRICES }).catch(logAndIgnore("orca worker usage")),
      new Promise<undefined>((r) => setTimeout(() => r(undefined), USAGE_BUDGET_MS)),
    ]);
    return usage && !("error" in usage) ? usage : undefined;
  },
  now: () => Date.now(),
  orcaName: orca,
});
