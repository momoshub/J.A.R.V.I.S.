#!/usr/bin/env bun
//
// Has this Orca worker finished, died, or stopped to wait for input?
//
//   orca-worker-wait.ts <dispatch-id> [--past-wait[=<armed-at-ms>]]
//
// Exits 0 and prints `orca worker <id> finished|died|waiting: <detail>` the
// moment one of the three is true, and 1 while it is still running or when
// Orca could not say (down, timed out, an answer that is not a worker
// record): both are "not yet", which a watch keeps polling rather than
// reading as a death. A watch counts exit 2 and up as a BROKEN check, so
// only a bad dispatch id (a usage error) exits 2.
// `orca` itself missing or failing to start exits 127, which the watcher
// counts as a broken check and reports, instead of polling it for hours.
// A worker silent at its prompt for 15 minutes with no report counts as
// waiting too (`WORKER_IDLE_MS`); the clock is read here, not in the domain.
// `--past-wait=<ms>` ignores the wait for input it was set for (a worker already
// known to be parked on a person's answer), but not idle: once the worker's
// output has moved past <ms> and then gone silent for `WORKER_IDLE_MS`, it
// still fires. A bare `--past-wait` (watch rows stored before the arm time
// existed) keeps the old behaviour: no output can pass it, so it never fires
// idle. The same rule covers a watch re-armed after an idle hand-back: it stays
// quiet until the worker has produced new output. A question the worker asked
// (`ask`) after the arm time, still unanswered in the Run's mailbox, fires it as
// waiting: --past-wait skips only the wait that existed when it was armed.
// The reading itself is `orcaWorkerEvent` in src/domain/watch.ts; the hand-back
// turn reads the printed line back to say which of the three happened.
// A worker that finished or died and ended with a `worker-report` block also gets
// `orca worker <id> report <json>` (src/domain/workerReport.ts), which the hand-back
// reads as fields. No block: nothing is printed and the hand-back reads the prose.
// A worker that finished or died also gets `orca worker <id> usage <json>`:
// the tokens its Claude transcript used, priced (src/domain/workerUsage.ts),
// which the hand-back names and the watcher stores. Best effort and bounded,
// so a missing transcript never holds up the hand-back.
import { freshAskIn } from "../src/domain/orcaQuestions.ts";
import { orcaWorkerEvent, workerEventLine } from "../src/domain/watch.ts";
import { findWorkerReport, workerReportLine } from "../src/domain/workerReport.ts";
import { workerUsageLine } from "../src/domain/workerUsage.ts";
import { measureWorker } from "../src/infrastructure/system/workerTranscript.ts";
import { createOrcaCli } from "../src/infrastructure/system/orcaTerminal.ts";
import { logAndIgnore } from "../src/application/ignoredError.ts";

const TIMEOUT_MS = 15_000;
/** The whole usage step; the watcher kills a check at 30s (`CHECK_TIMEOUT_MS`). */
const USAGE_BUDGET_MS = 10_000;

const id = process.argv[2] ?? "";
const pastWaitArg = process.argv.slice(3).find((a) => a === "--past-wait" || a.startsWith("--past-wait="));
const armedAt = pastWaitArg?.split("=")[1];
const pastWaitAt = pastWaitArg === undefined ? undefined : armedAt !== undefined && /^\d+$/.test(armedAt) ? Number(armedAt) : Number.MAX_SAFE_INTEGER;
if (!/^ctx_[A-Za-z0-9_-]+$/.test(id)) {
  console.error("usage: orca-worker-wait.ts <dispatch-id> [--past-wait[=<armed-at-ms>]]");
  process.exit(2);
}

const runIdOf = (shown: string): string | undefined => {
  try {
    const r: unknown = JSON.parse(shown);
    const res = typeof r === "object" && r !== null ? (r as { result?: { runId?: unknown; dispatch?: { runId?: unknown } } }).result : undefined;
    const v = res?.runId ?? res?.dispatch?.runId;
    return typeof v === "string" && /^run_[A-Za-z0-9_-]+$/.test(v) ? v : undefined;
  } catch {
    return undefined;
  }
};

const orca = process.env.ORCA_BIN || "orca";
let out = "";
try {
  const proc = Bun.spawn([orca, "orchestration", "worker-show", "--dispatch", id, "--json", "--full"], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
  // `worker-show` exits 1 on `dispatch_not_found` but still prints JSON, so the
  // exit code is not the answer - the record is.
  out = await new Response(proc.stdout).text();
  await proc.exited;
  clearTimeout(timer);
} catch (e) {
  console.log(`could not run ${orca}: ${e instanceof Error ? e.message : String(e)}`);
  process.exit(127);
}

// Under `--past-wait` only the wait that existed at the arm time is skipped: a question
// the worker asked after it (read from the Run's mailbox) still fires.
let freshAsk: string | undefined;
if (pastWaitAt !== undefined && pastWaitAt !== Number.MAX_SAFE_INTEGER) {
  try {
    const runId = runIdOf(out);
    if (runId) {
      const proc = Bun.spawn([orca, "orchestration", "inbox", "--run", runId, "--limit", "100", "--full", "--json"], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "ignore",
      });
      const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
      const box = await new Response(proc.stdout).text();
      await proc.exited;
      clearTimeout(timer);
      freshAsk = freshAskIn(box, id, pastWaitAt);
    }
  } catch (e) {
    logAndIgnore("orca worker fresh ask")(e);
  }
}

const ev = orcaWorkerEvent(out, Date.now(), pastWaitAt, freshAsk);
if (ev.kind === "running") {
  console.log(`orca worker ${id} still running`);
  process.exit(1);
}
if (ev.kind === "unknown") {
  console.log(`orca worker ${id}: could not tell (${ev.detail})`);
  process.exit(1);
}
console.log(workerEventLine(id, ev));
if (ev.kind !== "waiting") {
  // The fenced `worker-report` block the worker ended with, wherever worker-show keeps its report.
  try {
    const found = findWorkerReport(JSON.parse(out));
    if (found.ok) console.log(workerReportLine(id, found.report));
  } catch (e) {
    logAndIgnore("orca worker report")(e);
  }
  const usage = await Promise.race([
    measureWorker(id, { orca: createOrcaCli(orca, USAGE_BUDGET_MS), shown: out }).catch(logAndIgnore("orca worker usage")),
    new Promise<undefined>((r) => setTimeout(() => r(undefined), USAGE_BUDGET_MS)),
  ]);
  if (usage && !("error" in usage)) console.log(workerUsageLine(usage));
}
process.exit(0);
