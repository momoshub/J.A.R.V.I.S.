import { beforeEach, describe, expect, test } from "bun:test";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createWatchRepo, type Watch, type WatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import { createStallGuard, type StallGuard } from "../../src/application/stallGuard.ts";
import { NO_ACTS, STALL_DELAY_MS, STALL_MARK } from "../../src/domain/stallGuard.ts";

const PR = "https://github.com/acme/app/pull/12";
const WORKER = "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_abc123' '--past-wait=1'";

let watches: WatchRepo;
let now: number;
let open: boolean;
let guard: StallGuard;

/** A guarded watch that fired: the watcher settles it before the turn starts, so it no longer counts as waiting. */
const fired = (check = WORKER): Watch => {
  const w = watches.add({ channelId: "C1", threadTs: "9.9", slackUserId: "U7", note: "ship it", check, everyMs: 60_000, deadlineAt: now + 600_000, createdAt: now }, now);
  watches.settle(w.id, "fired", now);
  return { ...w, state: "fired" };
};

beforeEach(() => {
  watches = createWatchRepo(openDatabase(":memory:"));
  now = 1_000_000;
  open = true;
  guard = createStallGuard({ watches, journeyOpenAt: (c, t) => open && c === "C1" && t === "9.9", clock: () => now, prefix: "//bot" });
});

describe("stall guard", () => {
  test("a stalled hand-back arms one plain timer in the thread, 30 minutes out, marked stalled", () => {
    const w = fired();
    const r = guard(w, { ran: true, acts: NO_ACTS });
    expect(r.verdict).toBe("stalled");
    const timer = watches.get(r.armed!);
    expect(timer).toMatchObject({ channelId: "C1", threadTs: "9.9", slackUserId: "U7", check: "", state: "waiting", deadlineAt: now + STALL_DELAY_MS });
    expect(timer?.note.startsWith(STALL_MARK)).toBe(true);
    expect(timer?.note).toContain("//bot coordinator blocker");
  });

  test("no double-arm: a second hand-back ending while the timer waits arms nothing", () => {
    expect(guard(fired(), { ran: true, acts: NO_ACTS }).armed).toBeDefined();
    const again = guard(fired(`gh pr view '${PR}' --json state -q .state | grep -qx MERGED`), { ran: true, acts: NO_ACTS });
    expect(again).toEqual({ verdict: "watch-waiting" });
    expect(watches.waitingAt("C1", "9.9")).toBe(1);
  });

  test("a watch the turn set, a worker it started or a jv: question it posted: nothing armed", () => {
    const w = fired();
    watches.add({ channelId: "C1", threadTs: "9.9", slackUserId: "U7", note: "next", check: WORKER.replace("abc123", "def456"), everyMs: 60_000, deadlineAt: now + 600_000, createdAt: now }, now);
    expect(guard(w, { ran: true, acts: NO_ACTS }).verdict).toBe("watch-waiting");
    watches.cancelThread("C1", "9.9", now);
    expect(guard(w, { ran: true, acts: { workerStarted: true, buttons: false } }).verdict).toBe("worker-started");
    expect(guard(w, { ran: true, acts: { workerStarted: false, buttons: true } }).verdict).toBe("buttons");
    expect(watches.waitingAt("C1", "9.9")).toBe(0);
  });

  test("the journey closed: nothing armed", () => {
    open = false;
    expect(guard(fired(), { ran: true, acts: NO_ACTS })).toEqual({ verdict: "no-open-journey" });
    expect(watches.waitingAt("C1", "9.9")).toBe(0);
  });

  test("a cut, failed or ignored turn, unknown acts, or an unguarded watch: nothing armed", () => {
    const w = fired();
    expect(guard(w, { cut: true }).verdict).toBe("cut");
    expect(guard(w, { failed: "boom" }).verdict).toBe("failed");
    expect(guard(w, { ran: false }).verdict).toBe("not-run");
    expect(guard(w, { ran: true }).verdict).toBe("unknown-acts");
    expect(guard(fired(""), { ran: true, acts: NO_ACTS }).verdict).toBe("not-guarded");
    expect(watches.waitingAt("C1", "9.9")).toBe(0);
  });
});
