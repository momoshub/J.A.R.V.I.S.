import { describe, expect, test } from "bun:test";
import { guardedKind, hasKitElement, NO_ACTS, STALL_MARK, stallNote, stallVerdict, startsWorker, type StallInput } from "../../src/domain/stallGuard.ts";
import { builtinCheck } from "../../src/domain/watch.ts";

const PR = "https://github.com/acme/app/pull/12";
const checkOf = (r: { check: string } | { error: string }): string => ("check" in r ? r.check : `error: ${r.error}`);

describe("guardedKind", () => {
  test("reads the kinds builtinCheck writes", () => {
    expect(guardedKind(checkOf(builtinCheck("worker", "ctx_abc123", { orcaWorkerWait: ["bun", "/x/bin/orca-worker-wait.ts"], estimateMs: 600_000, armedAt: 1 })))).toBe("worker");
    expect(guardedKind(checkOf(builtinCheck("review", PR, { prReviewWait: ["bun", "/x/bin/pr-review-wait.ts"], armedAt: 1 })))).toBe("review");
    expect(guardedKind(checkOf(builtinCheck("pr", PR, { prWatchWait: ["bun", "/x/bin/pr-watch-wait.ts"], armedAt: 1 })))).toBe("pr");
    // a row stored before bug #109 keeps its merged-only check, still guarded
    expect(guardedKind(`gh pr view '${PR}' --json state -q .state | grep -qx MERGED`)).toBe("pr");
    expect(guardedKind(checkOf(builtinCheck("checks", PR)))).toBe("checks");
  });

  test("a timer, a url, a reply or a hand-written check is not guarded", () => {
    expect(guardedKind("")).toBeUndefined();
    expect(guardedKind(checkOf(builtinCheck("url", "https://example.com")))).toBeUndefined();
    expect(guardedKind(checkOf(builtinCheck("reply", "", { slackWaitScript: "/x/bin/slack-wait.sh", channel: "C1", threadTs: "1.1" })))).toBeUndefined();
    expect(guardedKind("gh run view 1 | grep -q completed")).toBeUndefined();
  });
});

describe("stallVerdict", () => {
  const base: StallInput = { kind: "worker", ran: true, journeyOpen: true, waitingWatches: 0, acts: NO_ACTS };

  test("a guarded hand-back that ran, with the journey open and nothing armed, stalled", () => {
    expect(stallVerdict(base)).toBe("stalled");
    for (const kind of ["pr", "checks", "review"] as const) expect(stallVerdict({ ...base, kind })).toBe("stalled");
  });

  test("not when the turn started a worker, posted a jv: question or left a watch waiting", () => {
    expect(stallVerdict({ ...base, acts: { workerStarted: true, buttons: false } })).toBe("worker-started");
    expect(stallVerdict({ ...base, acts: { workerStarted: false, buttons: true } })).toBe("buttons");
    expect(stallVerdict({ ...base, waitingWatches: 1 })).toBe("watch-waiting");
  });

  test("a journey closed (done, dropped or none) is never a stall", () => {
    expect(stallVerdict({ ...base, journeyOpen: false })).toBe("no-open-journey");
  });

  test("cut, failed, never ran, acts unknown or an unguarded kind: not judged", () => {
    expect(stallVerdict({ ...base, cut: true })).toBe("cut");
    expect(stallVerdict({ ...base, failed: true })).toBe("failed");
    expect(stallVerdict({ ...base, ran: false })).toBe("not-run");
    expect(stallVerdict({ ...base, acts: undefined })).toBe("unknown-acts");
    expect(stallVerdict({ ...base, kind: undefined })).toBe("not-guarded");
  });
});

describe("stallNote", () => {
  test("names the prefix's coordinator blocker and starts with the mark", () => {
    const note = stallNote("//bot", "worker");
    expect(note.startsWith(STALL_MARK)).toBe(true);
    expect(note).toContain("`//bot coordinator blocker`");
    expect(note).toContain("jv: buttons");
  });
});

describe("hasKitElement / startsWorker", () => {
  test("a jv: element anywhere in the blocks counts; plain text or another id does not", () => {
    const blocks = [{ type: "section", text: { type: "mrkdwn", text: "Run staging dryRun?" } }, { type: "actions", elements: [{ type: "button", action_id: "jv:dryrun-yes", value: "yes" }] }];
    expect(hasKitElement(JSON.stringify(blocks))).toBe(true);
    expect(hasKitElement(JSON.stringify([{ type: "section", text: { type: "mrkdwn", text: "jv: nothing here" } }]))).toBe(false);
    expect(hasKitElement(JSON.stringify([{ type: "actions", elements: [{ type: "button", action_id: "other" }] }]))).toBe(false);
    expect(hasKitElement("not json")).toBe(false);
    expect(hasKitElement(undefined)).toBe(false);
  });

  test("only worker-start starts a worker", () => {
    expect(startsWorker("orca orchestration worker-start --run r --spec-file b.md --json")).toBe(true);
    expect(startsWorker("orca orchestration worker-stop --dispatch ctx_1")).toBe(false);
    expect(startsWorker("orca orchestration worker-show --dispatch ctx_1 --json")).toBe(false);
  });
});
