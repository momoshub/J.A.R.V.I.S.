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
// The look itself lives in src/infrastructure/system/orcaWorkerLook.ts, which the job
// engine (JOB_ENGINE=on) also calls in-process; this script is the shell-check form.
import { lookAtWorker, realWorkerLookDeps } from "../src/infrastructure/system/orcaWorkerLook.ts";

const id = process.argv[2] ?? "";
if (!/^ctx_[A-Za-z0-9_-]+$/.test(id)) {
  console.error("usage: orca-worker-wait.ts <dispatch-id> [--past-wait[=<armed-at-ms>]]");
  process.exit(2);
}
const look = await lookAtWorker(id, process.argv.slice(3), realWorkerLookDeps(id, process.env.ORCA_BIN || "orca"));
for (const line of look.lines) console.log(line);
process.exit(look.code);
