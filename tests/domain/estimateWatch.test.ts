import { OFFLINE_PRICES } from "../../src/domain/workerUsage.ts";
import { describe, expect, test } from "bun:test";
import {
  CHECKPOINT_FILE,
  MAX_RESPAWNS,
  MIN_NEXT_ESTIMATE_MS,
  estimateArgs,
  estimateDueAt,
  extendedLine,
  extended,
  DEADLINE_MARGIN_MS,
  estimateDeadlineMs,
  extensionOf,
  renewedDeadlineAt,
  initialEstimate,
  lookOf,
  madeProgress,
  nextEstimateMs,
  parseEstimate,
  parseEstimateArgs,
  respawnsLine,
  respawnsOf,
  successorDirective,
  withEstimate,
} from "../../src/domain/estimateWatch.ts";
import { builtinCheck, parseWatchArgs, readyMessage, WORKER_DEADLINE_MS, workerDeath } from "../../src/domain/watch.ts";
import { endedWorkerOf } from "../../src/domain/workerTicket.ts";

const MIN = 60_000;
const wait = ["bun", "/x/orca-worker-wait.ts"];

describe("estimate timing", () => {
  test("the look is due at the estimate plus 20%", () => {
    expect(estimateDueAt(1_000, 30 * MIN)).toBe(1_000 + 36 * MIN);
  });
  test("a renewed estimate is half the last, never under 10 minutes", () => {
    expect(nextEstimateMs(60 * MIN)).toBe(30 * MIN);
    expect(nextEstimateMs(12 * MIN)).toBe(MIN_NEXT_ESTIMATE_MS);
  });
  test("an estimate is a duration of at most 8 hours", () => {
    expect(parseEstimate("45m")).toEqual({ ms: 45 * MIN });
    expect("error" in parseEstimate("soon")).toBe(true);
    expect("error" in parseEstimate("9h")).toBe(true);
  });
});

describe("the state carried in the check's arguments", () => {
  test("round-trips through argv", () => {
    const s = { ...initialEstimate(30 * MIN, 5_000, 1), sha: "abc1234", outputAt: 77, lookedAt: 99 };
    expect(parseEstimateArgs(estimateArgs(s))).toEqual(s);
  });
  test("no estimate arguments means no estimation watch", () => {
    expect(parseEstimateArgs(["--past-wait"])).toBeUndefined();
  });
  test("withEstimate swaps the arguments of a stored, quoted check", () => {
    const first = initialEstimate(30 * MIN, 0);
    const check = builtinCheck("worker", "ctx_a", { orcaWorkerWait: wait, estimateMs: 30 * MIN, armedAt: 0 });
    expect("check" in check && check.check).toContain("'--est=1800000'");
    if (!("check" in check)) throw new Error("no check");
    const next = extended(first, { sha: "d", outputAt: 5 }, 40 * MIN);
    const swapped = withEstimate(check.check, next);
    expect(swapped).toContain(`'--est=${next.estimateMs}'`);
    expect(swapped).not.toContain("'--est=1800000'");
    expect(swapped.match(/--est-due=/g)).toHaveLength(1);
    expect(swapped).toContain("'ctx_a'");
  });
});

describe("progress", () => {
  const prev = { ...initialEstimate(30 * MIN, 0), sha: "aaa1111", outputAt: 100, lookedAt: 1_000 };
  test("a moved head commit is progress", () => expect(madeProgress(prev, { sha: "bbb2222", outputAt: 0 })).toBe(true));
  test("output after the last look is progress", () => expect(madeProgress(prev, { sha: "aaa1111", outputAt: 2_000 })).toBe(true));
  test("same commit and no new output is none", () => expect(madeProgress(prev, { sha: "aaa1111", outputAt: 900 })).toBe(false));
  test("an unreadable commit is not a change", () => expect(madeProgress(prev, { sha: "", outputAt: 0 })).toBe(false));
  test("the renewed state moves the baseline up and keeps the respawn count", () => {
    const n = extended({ ...prev, respawns: 1 }, { sha: "bbb2222", outputAt: 2_000 }, 5_000);
    expect(n).toMatchObject({ sha: "bbb2222", outputAt: 2_000, lookedAt: 5_000, respawns: 1 });
    expect(n.dueAt).toBe(estimateDueAt(5_000, n.estimateMs));
  });
  test("the line the helper prints is read back by the watcher", () => {
    const n = extended(prev, { sha: "bbb2222", outputAt: 2_000 }, 5_000);
    expect(extensionOf(extendedLine("ctx_a", n, "alive with progress"))).toEqual(n);
    expect(extensionOf("orca worker ctx_a finished: done")).toBeUndefined();
  });
});

describe("what a look reads from worker-show", () => {
  test("terminal output time and the worktree", () => {
    const shown = JSON.stringify({ ok: true, result: { terminal: { lastOutputAt: 42, worktreePath: "/wt/a" } } });
    expect(lookOf(shown)).toEqual({ outputAt: 42, worktree: "/wt/a" });
  });
  test("only terminal.worktreePath is the worktree: a cwd is not one", () => {
    const shown = JSON.stringify({ result: { terminal: { lastOutputAt: 1, cwd: "/main" }, worktree: { path: "/x" }, cwd: "/y" } });
    expect(lookOf(shown)).toEqual({ outputAt: 1, worktree: "" });
  });
  test("garbage reads as nothing", () => expect(lookOf("nope")).toEqual({ outputAt: 0, worktree: "" }));
  test("a structured worker with a turn running counts as output now, so a busy worker past its estimate is renewed, not stopped", () => {
    const shown = JSON.stringify({ ok: true, result: { terminal: null, projection: { stage: { activity: "working" }, evidence: { lastObservedAt: 10 } } } });
    const look = lookOf(shown, 9_000);
    expect(look).toEqual({ outputAt: 9_000, worktree: "" });
    const prev = { ...initialEstimate(30 * MIN, 0), lookedAt: 5_000 };
    expect(madeProgress(prev, { sha: "", outputAt: look.outputAt })).toBe(true);
  });
  test("a structured worker whose turn ended reads its activity clock, so one that has done nothing since the last look is not progress", () => {
    const shown = JSON.stringify({ ok: true, result: { terminal: null, projection: { stage: { activity: "done" }, evidence: { lastObservedAt: 4_000 } } } });
    expect(lookOf(shown, 9_000)).toEqual({ outputAt: 4_000, worktree: "" });
    expect(madeProgress({ ...initialEstimate(30 * MIN, 0), lookedAt: 5_000 }, { sha: "", outputAt: 4_000 })).toBe(false);
  });
});

describe("watch worker --est", () => {
  test("parses the estimate and the respawn count", () => {
    const p = parseWatchArgs("worker ctx_a --est 30m --respawns 1 ship it");
    expect(p).toMatchObject({ ok: true, kind: "worker", estimateMs: 30 * MIN, respawns: 1, note: "ship it" });
  });
  test("without --est there is no estimation", () => {
    const p = parseWatchArgs("worker ctx_a ship it");
    expect(p.ok && p.estimateMs).toBeFalsy();
  });
  test("the default deadline outlives the look: --est 3h is not cut off at 3h", () => {
    const p = parseWatchArgs("worker ctx_a --est 3h ship it");
    expect(p.ok && p.deadlineMs).toBe(estimateDeadlineMs(3 * 60 * MIN));
    expect(p.ok && p.deadlineMs).toBeGreaterThan(Math.ceil(3 * 60 * MIN * 1.2));
  });
  test("a short estimate keeps the usual worker deadline", () => {
    const p = parseWatchArgs("worker ctx_a --est 30m ship it");
    expect(p.ok && p.deadlineMs).toBe(WORKER_DEADLINE_MS);
  });
  test("an explicit --until shorter than the look is refused, a long enough one kept", () => {
    expect(parseWatchArgs("worker ctx_a --est 3h --until 3h ship it").ok).toBe(false);
    const ok = parseWatchArgs("worker ctx_a --est 3h --until 5h ship it");
    expect(ok.ok && ok.deadlineMs).toBe(5 * 60 * MIN);
  });
  test("the respawn count is left to the command to default", () => {
    const p = parseWatchArgs("worker ctx_a --est 30m ship it");
    expect(p.ok && p.respawns).toBeUndefined();
  });
  test("a renewal moves the deadline out to cover the next look, within the cap", () => {
    const cap = 30 * 24 * 60 * MIN;
    expect(renewedDeadlineAt(1000, 5000 + 0, 0, cap)).toBe(5000 + DEADLINE_MARGIN_MS);
    expect(renewedDeadlineAt(10 ** 9, 5000, 0, cap)).toBe(10 ** 9);
    expect(renewedDeadlineAt(1000, cap * 2, 100, cap)).toBe(100 + cap);
  });
  test("--respawns alone and a bad estimate are refused", () => {
    expect(parseWatchArgs("worker ctx_a --respawns 1 x").ok).toBe(false);
    expect(parseWatchArgs("worker ctx_a --est soon x").ok).toBe(false);
  });
});

describe("stalled and dead hand-backs", () => {
  const stalled = `orca worker ctx_a stalled: alive but no new commit or output for 40m\n${respawnsLine("ctx_a", 0)}`;
  test("a stalled worker counts as ended and as dead", () => {
    expect(endedWorkerOf(stalled)).toBe("ctx_a");
    expect(workerDeath(stalled)?.id).toBe("ctx_a");
  });
  test("the hand-back tells the turn to continue, claim again, and carry the count", () => {
    const text = readyMessage(OFFLINE_PRICES, "finish it", 40 * MIN, stalled);
    expect(text).toContain("STALLED");
    expect(text).toContain(CHECKPOINT_FILE);
    expect(text).toContain("claim take");
    expect(text).toContain("--respawns 1");
    expect(text).toContain("never restart from scratch");
  });
  test("after the cap the job goes to coordinator blocker, not another worker", () => {
    const out = `orca worker ctx_a died: stopped\n${respawnsLine("ctx_a", MAX_RESPAWNS)}`;
    expect(respawnsOf(out)).toBe(MAX_RESPAWNS);
    const text = readyMessage(OFFLINE_PRICES, "finish it", 40 * MIN, out);
    expect(text).toContain("coordinator blocker");
    expect(text).toContain("do NOT start another worker");
    expect(successorDirective("ctx_a", 1)).toContain("--respawns 2");
  });
  test("a worker watched without an estimate is handed back as before", () => {
    const text = readyMessage(OFFLINE_PRICES, "finish it", 40 * MIN, "orca worker ctx_a died: stopped");
    expect(text).toContain("DIED");
    expect(text).not.toContain("successor");
  });
});
