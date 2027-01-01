import { OFFLINE_PRICES } from "../../src/domain/workerUsage.ts";
import { beforeEach, describe, expect, test } from "bun:test";
import { openDatabase, type DbClient } from "../../src/infrastructure/db/client.ts";
import { createWatchRepo, type WatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import {
  cancelWatchesOnWorkerStop,
  cancelWorkerWatches,
  createWatcher,
  describeCheck,
  OWNER_DM_TIMEOUT_MS,
  type CheckResult,
  type TurnEnd,
  type Watcher,
} from "../../src/application/watcher.ts";
import { MAX_CONSECUTIVE_ERRORS, MAX_DEADLINE_MS } from "../../src/domain/watch.ts";
import { DEADLINE_MARGIN_MS } from "../../src/domain/estimateWatch.ts";
import { rearmWatch } from "../../src/application/coordinator.ts";
import { createStallGuard } from "../../src/application/stallGuard.ts";
import { NO_ACTS, STALL_MARK } from "../../src/domain/stallGuard.ts";

let db: DbClient;
let watches: WatchRepo;
let now: number;
let turns: { threadTs: string; text: string; slackUserId: string; keepSession?: boolean; unprompted?: boolean; trigger?: string; worker?: boolean }[];
let said: string[];

const EVERY = 60_000;

const build = (check: (cmd: string) => Promise<CheckResult>) => {
  turns = [];
  said = [];
  return createWatcher({
    prices: () => OFFLINE_PRICES,
    watches,
    clock: () => now,
    check: async (cmd) => check(cmd),
    runTurn: async (r) =>
      void turns.push({
        threadTs: r.threadTs,
        text: r.text,
        slackUserId: r.slackUserId,
        keepSession: r.keepSession,
        unprompted: r.unprompted,
        ...(r.trigger ? { trigger: r.trigger } : {}),
        ...(r.worker ? { worker: r.worker } : {}),
      }),
    say: async (_c, text) => void said.push(text),
  });
};

const add = (over: Partial<Parameters<WatchRepo["add"]>[0]> = {}) =>
  watches.add(
    {
      channelId: "C1",
      threadTs: "9.9",
      slackUserId: "U7",
      note: "promote be US then SG",
      check: "gh run view 1 | grep -q completed",
      everyMs: EVERY,
      deadlineAt: now + 10 * EVERY,
      createdAt: now,
      ...over,
    },
    now,
  );

beforeEach(() => {
  db = openDatabase(":memory:");
  watches = createWatchRepo(db);
  now = 1_000_000;
});

describe("what the fired turn's status says started it", () => {
  test("a watch worker row hands back as worker, any other watch as a plain watch", async () => {
    add({ check: "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_abc123'" });
    add({ threadTs: "8.8" });
    const w = build(async (cmd) => ({ code: 0, output: cmd.includes("orca-worker-wait") ? "orca worker ctx_abc123 finished: completed" : "completed" }));
    now += EVERY;
    await w.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(turns.map((t) => [t.threadTs, t.trigger, t.worker ?? false]).sort()).toEqual([
      ["8.8", "watch", false],
      ["9.9", "watch", true],
    ]);
  });
});

describe("watcher", () => {
  test("nothing is checked before its first interval is up", async () => {
    add();
    let calls = 0;
    const w = build(async () => ((calls += 1), { code: 1, output: "" }));
    await w.tick();
    expect(calls).toBe(0); // the thing it watches has only just started
  });

  test("a setter who is no longer allowed has the predicate never run, and the watch ends with a line", async () => {
    add();
    let calls = 0;
    turns = [];
    said = [];
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ((calls += 1), { code: 0, output: "" }),
      runTurn: async (r) => void turns.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId }),
      say: async (_c, text) => void said.push(text),
      mayRun: (id) => id !== "U7",
    });
    now += EVERY;
    await w.tick();
    expect(calls).toBe(0);
    expect(turns).toHaveLength(0);
    expect(said).toEqual(["Stopped waiting: whoever set this watch is no longer allowed to run it."]);
    expect(watches.waiting()).toHaveLength(0);
  });

  test("not ready yet means ask again later, and no turn", async () => {
    add();
    const w = build(async () => ({ code: 1, output: "in_progress" }));
    now += EVERY;
    await w.tick();
    expect(turns).toHaveLength(0);
    expect(watches.waiting()[0]?.attempts).toBe(1);
  });

  test("a non-zero exit never fires, whatever the check printed (bug #49)", async () => {
    const created = add();
    const w = build(async () => ({ code: 1, output: "completed\nin_progress" }));
    for (let i = 0; i < 5; i++) {
      now += EVERY;
      await w.tick();
    }
    expect(turns).toHaveLength(0);
    expect(watches.get(created.id)?.state).toBe("waiting");
    now += 10 * EVERY;
    await w.tick();
    expect(watches.get(created.id)?.state).toBe("expired");
  });

  test("the waited time is counted from this watch's own creation, not from an older watch on the thread (bug #49)", async () => {
    const DAY = 86_400_000;
    // An older watch on the same thread waited two days and fired; a new one is set right after.
    const old = watches.add(
      { channelId: "C1", threadTs: "9.9", slackUserId: "U7", note: "merge", check: "true", everyMs: EVERY, deadlineAt: now + 10 * EVERY, createdAt: now - 2 * DAY },
      now - 2 * DAY,
    );
    expect(watches.get(old.id)?.createdAt).toBe(now - 2 * DAY);
    watches.claim(old.id, now, "");
    const fresh = add();
    const w = build(async () => ({ code: 0, output: "completed" }));
    now += EVERY;
    await w.tick();

    expect(watches.get(fresh.id)?.state).toBe("fired");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("(after 1m,");
    expect(turns[0]?.text).not.toContain("1d");
  });

  test("ready hands the thread a turn that carries on", async () => {
    const created = add();
    const w = build(async () => ({ code: 0, output: "status\ncompleted" }));
    now += EVERY * 3;
    await w.tick();

    expect(turns).toHaveLength(1);
    expect(turns[0]?.threadTs).toBe("9.9");
    expect(turns[0]?.slackUserId).toBe("U7"); // as whoever was waiting
    expect(turns[0]?.text).toContain("promote be US then SG");
    expect(turns[0]?.text).toContain("do not start it over");
    expect(turns[0]?.text).toContain("completed");
    expect(watches.get(created.id)?.state).toBe("fired");
  });

  test("a fired watch hands what it printed to onFired, and a throw there does not stop the hand-back", async () => {
    add();
    const seen: string[] = [];
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ({ code: 0, output: "orca worker ctx_a finished: done" }),
      runTurn: async (r) => void turns.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId }),
      onFired: (watch, out) => {
        seen.push(`${watch.note}|${out}`);
        throw new Error("db locked");
      },
    });
    turns = [];
    now += EVERY;
    await w.tick();
    expect(seen).toEqual(["promote be US then SG|orca worker ctx_a finished: done"]);
    expect(turns).toHaveLength(1);
  });

  test("it fires once, not once per tick", async () => {
    add();
    const w = build(async () => ({ code: 0, output: "" }));
    now += EVERY;
    await w.tick();
    now += EVERY;
    await w.tick();
    expect(turns).toHaveLength(1);
  });

  test("running out of time says so, and says nothing was done", async () => {
    const created = add({ deadlineAt: now + EVERY });
    const w = build(async () => ({ code: 1, output: "" }));
    now += EVERY * 2;
    await w.tick();
    expect(turns[0]?.text).toContain("I have not done it");
    expect(watches.get(created.id)?.state).toBe("expired");
  });

  test("a watch that ran its full 30 days is closed with one last line and nothing re-arms it", async () => {
    const created = add({ deadlineAt: now + MAX_DEADLINE_MS, everyMs: 6 * 3_600_000 });
    const w = build(async () => ({ code: 1, output: "" }));
    // a month of polling by tick, never a timer sized by the deadline
    while (now < created.deadlineAt) {
      now += 6 * 3_600_000;
      await w.tick();
    }
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain(`watch #${created.id} ran its full 30 days with nothing happening, closed`);
    expect(turns[0]?.text).toContain("Do NOT set a new watch");
    expect(watches.get(created.id)?.state).toBe("expired");
    expect(watches.waiting()).toHaveLength(0);
    now += MAX_DEADLINE_MS;
    await w.tick();
    expect(turns).toHaveLength(1);
  });

  describe("an expired watch hands back exactly once (bug #72)", () => {
    const never = async (): Promise<CheckResult> => ({ code: 1, output: "" });
    const expireIt = async (w: Watcher) => {
      now += 11 * EVERY;
      await w.tick();
    };

    test("a plain timer and a predicate watch alike: one turn, the row closed, no new row", async () => {
      add({ check: "" });
      add();
      const w = build(never);
      await expireIt(w);
      expect(turns).toHaveLength(2);
      for (let i = 0; i < 5; i++) {
        now += 13 * 3_600_000;
        await w.tick();
      }
      expect(turns).toHaveLength(2);
      expect(watches.waiting()).toHaveLength(0);
      expect(db.query("SELECT COUNT(*) AS n FROM watches").get()).toEqual({ n: 2 });
    });

    test("a restart re-scans the table: a fresh watcher on the same rows hands nothing back again", async () => {
      add();
      await expireIt(build(never));
      expect(turns).toHaveLength(1);
      const restarted = build(never);
      now += 13 * 3_600_000;
      await restarted.tick();
      await restarted.tick();
      expect(turns).toHaveLength(0);
      expect(watches.waiting()).toHaveLength(0);
    });

    test("a hand-back turn that fails is not queued again and no watch is armed for it", async () => {
      const created = add();
      let runs = 0;
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: never,
        runTurn: async () => {
          runs++;
          throw new Error("slack is down");
        },
        say: async (_c, text) => void (said = [...said, text]),
      });
      said = [];
      await expireIt(w);
      await new Promise((r) => setTimeout(r, 0));
      expect(runs).toBe(1);
      expect(said.some((t) => t.includes("could not pick the thread back up"))).toBe(true);
      for (let i = 0; i < 3; i++) {
        now += 13 * 3_600_000;
        await w.tick();
      }
      expect(runs).toBe(1);
      expect(watches.get(created.id)?.state).toBe("expired");
      expect(watches.waiting()).toHaveLength(0);
      expect(db.query("SELECT COUNT(*) AS n FROM watches").get()).toEqual({ n: 1 });
    });

    test("a tick that throws while the turn is handed back does not leave the row waiting", async () => {
      const created = add();
      const w = build(never);
      await expireIt(w);
      expect(watches.get(created.id)?.state).toBe("expired");
      expect(watches.due(now + 100 * EVERY)).toHaveLength(0);
    });
  });

  test("a check that will not run gives up eventually, rather than retrying forever", async () => {
    const created = add();
    const w = build(async () => ({ code: 0, output: "", error: "command not found: gh" }));
    for (let i = 0; i < MAX_CONSECUTIVE_ERRORS; i++) {
      now += EVERY;
      await w.tick();
    }
    expect(watches.get(created.id)?.state).toBe("failed");
    expect(turns[0]?.text).toContain("kept failing to run");
  });

  test("exit 2 and up is a broken check: ten in a row settle the watch as failed and hand back its first stderr line", async () => {
    const created = add();
    const w = build(async () => ({ code: 2, output: "", error: "exit 2: thread_not_found" }));
    for (let i = 0; i < MAX_CONSECUTIVE_ERRORS - 1; i++) {
      now += EVERY;
      await w.tick();
    }
    expect(watches.get(created.id)?.state).toBe("waiting");
    expect(turns).toHaveLength(0);
    now += EVERY;
    await w.tick();
    expect(watches.get(created.id)?.state).toBe("failed");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("kept failing to run");
    expect(turns[0]?.text).toContain("thread_not_found");
  });

  test("exit 1 is not yet: it resets the error streak, so broken checks only count when consecutive", async () => {
    const created = add({ deadlineAt: now + 100 * EVERY });
    let n = 0;
    const w = build(async () =>
      ++n % 10 === 0 ? { code: 1, output: "" } : { code: 2, output: "", error: "exit 2: broken" },
    );
    for (let i = 0; i < 25; i++) {
      now += EVERY;
      await w.tick();
    }
    expect(watches.get(created.id)?.state).toBe("waiting");
    expect(turns).toHaveLength(0);
  });

  test("a url watch stored before the exit contract is run wrapped, so a refused connection is not broken", async () => {
    add({ check: "curl -sfS --max-time 20 -o /dev/null 'https://api.test/'" });
    const seen: string[] = [];
    const w = build(async (cmd) => (seen.push(cmd), { code: 1, output: "" }));
    now += EVERY;
    await w.tick();
    expect(seen[0]).toContain("exit 1");
    expect(seen[0]).toContain("c=$?");
  });

  test("a check that errors once and then works is not held against it", async () => {
    add();
    let first = true;
    const w = build(async () =>
      first ? ((first = false), { code: 0, output: "", error: "flaky" }) : { code: 0, output: "ok" },
    );
    now += EVERY;
    await w.tick();
    expect(watches.waiting()[0]?.errors).toBe(1);
    now += EVERY;
    await w.tick();
    expect(turns).toHaveLength(1);
  });

  test("a watch with no predicate is a plain timer", async () => {
    const created = add({ check: "", deadlineAt: now + EVERY * 2 });
    const w = build(async () => {
      throw new Error("should never run a check");
    });
    now += EVERY;
    await w.tick();
    expect(turns).toHaveLength(0);
    now += EVERY;
    await w.tick();
    expect(turns).toHaveLength(1);
    expect(watches.get(created.id)?.state).toBe("fired");
  });

  test("one broken watch does not stop the others", async () => {
    add({ threadTs: "1.1" });
    add({ threadTs: "2.2" });
    let n = 0;
    const w = build(async () => {
      n += 1;
      if (n === 1) throw new Error("boom");
      return { code: 0, output: "" };
    });
    now += EVERY;
    await w.tick();
    expect(turns.map((t) => t.threadTs)).toEqual(["2.2"]);
  });

  test("a failed follow-up turn is reported in the thread, not swallowed", async () => {
    add();
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ({ code: 0, output: "" }),
      runTurn: async () => {
        throw new Error("brain is down");
      },
      say: async (_c, text) => void (said ??= []).push(text),
    });
    said = [];
    now += EVERY;
    await w.tick();
    await Bun.sleep(0); // the turn is not awaited by the tick, its failure lands just after
    expect(said[0]).toContain("could not pick the thread back up");
  });

  test("a failed hand-back posts one short line, never the raw CLI error, and logs the full one", async () => {
    add();
    const logged: string[] = [];
    const raw = "claude CLI exited with code 1: Error: No deferred tool marker found in the resumed session.\nat resume (cli.js:1)";
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ({ code: 0, output: "" }),
      runTurn: async () => {
        throw new Error(raw);
      },
      say: async (_c, text) => void (said ??= []).push(text),
      log: (m) => void logged.push(m),
    });
    said = [];
    now += EVERY;
    await w.tick();
    await Bun.sleep(0);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("could not pick the thread back up");
    expect(said[0]).not.toContain("deferred");
    expect(said[0]).not.toContain("\n");
    expect(logged.some((l) => l.includes("No deferred tool marker"))).toBe(true);
  });
  test("a hand-back that never ends does not hold the other watches", async () => {
    // #190 fired a turn that ran for half an hour; the tick awaited it, so #191
    // and every other due watch sat unchecked the whole time.
    add({ threadTs: "1.1", check: "first" });
    add({ threadTs: "2.2", check: "second" });
    const started: string[] = [];
    const checked: string[] = [];
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async (cmd) => (checked.push(cmd), { code: cmd === "first" ? 0 : 1, output: "" }),
      runTurn: (r) => (started.push(r.threadTs), new Promise<void>(() => {})),
    });
    now += EVERY;
    await w.tick();
    expect(started).toEqual(["1.1"]);
    expect(checked).toEqual(["first", "second"]);
    now += EVERY;
    await w.tick(); // a second tick is not locked out by the turn still running
    expect(checked).toEqual(["first", "second", "second"]);
    expect(started).toEqual(["1.1"]); // and the fired one is not fired again
  });
  test("a hand-back resumes the session that set the watch, rules changed or not", async () => {
    add({ check: "true" });
    now += EVERY;
    const w = build(async () => ({ code: 0, output: "" }));
    await w.tick();
    expect(turns[0]?.keepSession).toBe(true);
  });
  test("a hand-back is marked as nobody's message, so it is not read as a person's request", async () => {
    add({ check: "true" });
    now += EVERY;
    const w = build(async () => ({ code: 0, output: "" }));
    await w.tick();
    expect(turns[0]?.unprompted).toBe(true);
  });
});

describe("watcher, when the database itself fails", () => {
  // `git stash` on the committed data/jarvis.db swapped the file under the open
  // handle. The tick threw from a bare timer, and the unhandled rejection
  // killed the bot mid-turn.
  test("a failed read of due watches is handed over, not thrown", async () => {
    const swapped = Object.assign(new Error("disk I/O error"), { code: "SQLITE_IOERR_VNODE" });
    const errors: unknown[] = [];
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches: { ...watches, due: () => { throw swapped; } },
      clock: () => now,
      check: async () => ({ code: 0, output: "" }),
      runTurn: async () => {},
      onError: (e) => void errors.push(e),
    });
    await expect(w.tick()).resolves.toBeUndefined();
    expect(errors).toEqual([swapped]);
  });
});

describe("watcher: CI gate rows", () => {
  const gateCheck = 'ci-gate:{"url":"https://github.com/o/r/pull/1","policy":"approve-after"}';

  test("a gate row is stepped by the gate, never run as shell, and hands back no turn", async () => {
    add({ check: gateCheck, note: "CI gate" });
    turns = [];
    let shell = 0;
    const steps: string[] = [];
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ((shell += 1), { code: 0, output: "" }),
      runTurn: async (r) => void turns.push({ ...r }),
      gate: {
        step: async (spec) => (steps.push(spec.url), steps.length < 2 ? "pending" : "done"),
        stop: async () => {},
      },
    });
    now += EVERY;
    await w.tick();
    expect(watches.waiting()).toHaveLength(1);
    now += EVERY;
    await w.tick();
    expect(steps).toHaveLength(2);
    expect(shell).toBe(0);
    expect(turns).toEqual([]);
    expect(watches.waiting()).toHaveLength(0);
    expect(watches.get(1)?.state).toBe("fired");
  });

  test("past its deadline the gate is told why, and the row expires", async () => {
    add({ check: gateCheck, deadlineAt: now + 2 * EVERY });
    const stopped: string[] = [];
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ({ code: 0, output: "" }),
      runTurn: async () => {},
      gate: { step: async () => "pending", stop: async (_s, _w, why) => void stopped.push(why) },
    });
    now += EVERY;
    await w.tick();
    expect(stopped).toEqual([]);
    now += EVERY;
    await w.tick();
    expect(stopped).toEqual(["deadline"]);
    expect(watches.get(1)?.state).toBe("expired");
  });

  test("a gate that keeps throwing is given up on after the same streak as any check", async () => {
    add({ check: gateCheck, deadlineAt: now + 100 * EVERY });
    const stopped: string[] = [];
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ({ code: 0, output: "" }),
      runTurn: async () => {},
      gate: {
        step: async () => {
          throw new Error("gh is down");
        },
        stop: async (_s, _w, why) => void stopped.push(why),
      },
    });
    for (let i = 0; i < MAX_CONSECUTIVE_ERRORS; i++) {
      now += EVERY;
      await w.tick();
    }
    expect(stopped).toEqual(["errors"]);
    expect(watches.get(1)?.state).toBe("failed");
  });

  test("with no gate wired the row is settled failed, not run as a shell command", async () => {
    add({ check: gateCheck });
    let shell = 0;
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ((shell += 1), { code: 0, output: "" }),
      runTurn: async () => {},
    });
    now += EVERY;
    await w.tick();
    expect(shell).toBe(0);
    expect(watches.get(1)?.state).toBe("failed");
  });

  test("an estimation watch that finds its worker moving is armed again with the new estimate, silently", async () => {
    add({ check: "'bun' 'orca-worker-wait.ts' 'ctx_abc123' '--est=1800000' '--est-due=1' '--est-seen=-:0:0' '--respawns=0'" });
    const w = build(async () => ({
      code: 0,
      output: "orca worker ctx_abc123 estimate-extended: alive with progress --est=900000 --est-due=99999999 --est-seen=abc1234:50:10 --respawns=0",
    }));
    now += EVERY;
    await w.tick();
    expect(said).toEqual([]);
    expect(turns).toEqual([]);
    const row = watches.get(1);
    expect(row?.state).toBe("waiting");
    expect(row?.check).toContain("'--est=900000'");
    expect(row?.check).toContain("'ctx_abc123'");
    expect(row?.nextAt).toBe(now + EVERY);
  });

  test("a renewal moves the deadline out past the next look, so the watch outlives it", async () => {
    add({ deadlineAt: now + 3 * EVERY, check: "'bun' 'orca-worker-wait.ts' 'ctx_abc123' '--est=1800000' '--est-due=1' '--est-seen=-:0:0' '--respawns=0'" });
    const dueAt = now + 5 * 3_600_000;
    const w = build(async () => ({
      code: 0,
      output: `orca worker ctx_abc123 estimate-extended: alive with progress --est=900000 --est-due=${dueAt} --est-seen=abc1234:50:10 --respawns=0`,
    }));
    now += EVERY;
    await w.tick();
    expect(watches.get(1)?.deadlineAt).toBe(dueAt + DEADLINE_MARGIN_MS);
    expect(watches.get(1)?.state).toBe("waiting");
  });

  test("a renewal never takes the deadline past the 30-day cap", async () => {
    const row = add({ check: "'bun' 'x' 'ctx_abc123' '--est=1800000' '--est-due=1' '--est-seen=-:0:0' '--respawns=0'" });
    const dueAt = now + 2 * MAX_DEADLINE_MS;
    const w = build(async () => ({
      code: 0,
      output: `orca worker ctx_abc123 estimate-extended: x --est=900000 --est-due=${dueAt} --est-seen=-:0:0 --respawns=0`,
    }));
    now += EVERY;
    await w.tick();
    expect(watches.get(1)?.deadlineAt).toBe(row.createdAt + MAX_DEADLINE_MS);
  });

  test("a death with a respawn count is noted, and the successor's watch inherits it once", async () => {
    add({ check: "bun orca-worker-wait.ts ctx_abc123" });
    const w = build(async () => ({
      code: 0,
      output: "orca worker ctx_abc123 died: stopped\norca worker ctx_abc123 respawns 1 of 2",
    }));
    now += EVERY;
    await w.tick();
    expect(watches.takeRespawn("C1", "9.9", now - 3_600_000)).toBe(2);
    expect(watches.takeRespawn("C1", "9.9", now - 3_600_000)).toBeUndefined();
  });

  test("a death of a worker without an estimate leaves nothing to inherit", async () => {
    add({ check: "bun orca-worker-wait.ts ctx_abc123" });
    const w = build(async () => ({ code: 0, output: "orca worker ctx_abc123 died: stopped" }));
    now += EVERY;
    await w.tick();
    expect(watches.takeRespawn("C1", "9.9", 0)).toBeUndefined();
  });

  test("a stalled worker is announced and handed back once", async () => {
    add({ check: "bun orca-worker-wait.ts ctx_abc123" });
    const w = build(async () => ({
      code: 0,
      output: "orca worker ctx_abc123 stalled: alive but no new commit or output for 40m\norca worker ctx_abc123 respawns 0 of 2",
    }));
    now += EVERY;
    await w.tick();
    expect(said).toHaveLength(1);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("STALLED");
    expect(turns[0]?.text).toContain("--respawns 1");
  });

  test("a worker found dead is told to the thread at once, then handed back once", async () => {
    add({ check: "bun orca-worker-wait.ts ctx_abc123" });
    const w = build(async () => ({ code: 0, output: "orca worker ctx_abc123 died: stopped without worker_done" }));
    now += EVERY;
    await w.tick();
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Orca worker ctx_abc123 died");
    expect(said[0]).toContain("not done");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("DIED");
    // The watch is settled: a second tick neither says nor hands back again.
    now += EVERY;
    await w.tick();
    expect(said).toHaveLength(1);
    expect(turns).toHaveLength(1);
  });

  test("the watch is settled before the death line is posted, so an exit in between cannot refire it", async () => {
    add({ check: "bun orca-worker-wait.ts ctx_abc123" });
    let stateWhenSaid: string | undefined;
    const w = createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ({ code: 0, output: "orca worker ctx_abc123 died: stopped without worker_done" }),
      runTurn: async () => {},
      say: async () => {
        stateWhenSaid = watches.get(1)?.state;
      },
    });
    now += EVERY;
    await w.tick();
    expect(stateWhenSaid).toBe("fired");
  });

  test("a worker that finished or waits is not announced as dead", async () => {
    add({ check: "bun orca-worker-wait.ts ctx_abc123" });
    const w = build(async () => ({ code: 0, output: "orca worker ctx_abc123 finished: completed" }));
    now += EVERY;
    await w.tick();
    expect(said).toEqual([]);
    expect(turns).toHaveLength(1);
  });

  test("a watch cancelled while its check ran says nothing and hands nothing back", async () => {
    const w0 = add({ check: "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_dead1'" });
    const w = build(async () => {
      // the bot stops the worker (and cancels its watch) mid-check
      watches.cancel(w0.id, now);
      return { code: 0, output: "orca worker ctx_dead1 died: stopped without reporting, task left blocked" };
    });
    now += EVERY;
    await w.tick();
    expect(said).toEqual([]);
    expect(turns).toEqual([]);
    expect(watches.get(w0.id)?.state).toBe("cancelled");
  });

  test("cancelWorkerWatches ends only the watches on that dispatch", () => {
    const a = add({ check: "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_abc'" });
    const b = add({ check: "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_abc' '--past-wait=5'", threadTs: "1.1" });
    const c = add({ check: "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_abcd'" });
    const d = add({ check: "echo ctx_abc" });
    expect(cancelWorkerWatches(watches, "ctx_abc", now).sort()).toEqual([a.id, b.id].sort());
    expect(watches.waiting().map((w) => w.id).sort()).toEqual([c.id, d.id].sort());
  });

  test("a turn's worker-stop command cancels that worker's watch, and nothing else", () => {
    const a = add({ check: "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_5b5fa1aae471'" });
    const b = add({ check: "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_other'" });
    const seen = cancelWatchesOnWorkerStop(watches, () => now);
    seen("orca orchestration worker-show --dispatch ctx_other --json");
    seen("orca orchestration worker-stop --dispatch ctx_5b5fa1aae471 --json");
    expect(watches.get(a.id)?.state).toBe("cancelled");
    expect(watches.get(b.id)?.state).toBe("waiting");
  });

  test("a worker that dies on its own still gets the heads-up and the hand-back", async () => {
    add({ check: "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_crash'" });
    const w = build(async () => ({ code: 0, output: "orca worker ctx_crash died: liveness dead, no outcome" }));
    now += EVERY;
    await w.tick();
    expect(said[0]).toContain("died without reporting");
    expect(turns).toHaveLength(1);
  });
});

describe("describeCheck: one debuggable line per check", () => {
  const w = { id: 7, check: "/x/bin/slack-wait.sh 'C1' '9.9' '1.0' 'U2'" };

  test("names the program and the exit code, never the arguments", () => {
    const line = describeCheck(w, { code: 1, output: "" }, 420);
    expect(line).toBe("watch 7 check slack-wait.sh exit=1 in 420ms");
    expect(line).not.toContain("C1");
  });

  test("an answer's text (exit 0) is not logged", () => {
    expect(describeCheck(w, { code: 0, output: "private words" }, 5)).not.toContain("private");
  });

  test("a failure to read shows its reason", () => {
    expect(describeCheck(w, { code: 2, output: "Slack said: ratelimited\n" }, 5)).toContain("printed: Slack said: ratelimited");
    expect(describeCheck(w, { code: 143, output: "", error: "check timed out after 30s" }, 30_000)).toContain("error: check timed out");
  });

  describe("hand-back language", () => {
    const fireOnce = async (threadTexts?: (c: string, t: string) => Promise<readonly string[]>, threadTextsTimeoutMs?: number) => {
      turns = [];
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 0, output: "" }),
        runTurn: async (r) => void turns.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId }),
        ...(threadTexts ? { threadTexts } : {}),
        ...(threadTextsTimeoutMs !== undefined ? { threadTextsTimeoutMs } : {}),
      });
      add();
      now += EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 0));
    };

    test("a Vietnamese thread tells the turn to answer in Vietnamese", async () => {
      await fireOnce(async () => ["Anh ơi, em cần deploy bản mới lên production", "Được rồi, em chờ nhé"]);
      expect(turns).toHaveLength(1);
      expect(turns[0]?.text).toContain("written in Vietnamese");
    });

    test("an English thread gets the match-the-thread rule", async () => {
      await fireOnce(async () => ["Please promote it", "Thanks"]);
      expect(turns[0]?.text).toContain("language of the thread");
      expect(turns[0]?.text).not.toContain("written in Vietnamese");
    });

    test("a thread that cannot be read still hands back, with the generic rule", async () => {
      await fireOnce(async () => {
        throw new Error("slack down");
      });
      expect(turns).toHaveLength(1);
      expect(turns[0]?.text).toContain("language of the thread");
    });

    test("a thread read that never answers does not hold the hand-back", async () => {
      await fireOnce(() => new Promise<readonly string[]>(() => {}), 20);
      await new Promise((r) => setTimeout(r, 60));
      expect(turns).toHaveLength(1);
      expect(turns[0]?.text).toContain("language of the thread");
    });

    test("the read is asked for the watched thread", async () => {
      const asked: string[] = [];
      await fireOnce(async (c, t) => (asked.push(`${c}/${t}`), []));
      expect(asked).toEqual(["C1/9.9"]);
    });

    test("every hand-back carries the one-line rule", async () => {
      await fireOnce();
      expect(turns[0]?.text).toContain("ONE line");
    });
  });

  describe("critical watches", () => {
    let told: string[];
    let rearmed: { id: number; everyMs: number }[];
    let quiet: boolean;
    let turnResult: "ok" | "fail" | "cut";

    /** Fires the critical watch once; `during` runs inside the fired turn (it may set a successor, say). */
    const run = async (during: () => void = () => {}) => {
      told = [];
      rearmed = [];
      turns = [];
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 0, output: "ready" }),
        runTurn: async (r) => {
          turns.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId });
          during();
          if (turnResult === "fail") throw new Error("slack unreachable");
          if (turnResult === "cut") return { text: "", cut: true };
        },
        say: async () => {},
        rearm: (row, extra) => {
          const c = watches.add({ ...row, everyMs: extra.everyMs, deadlineAt: now + 10 * EVERY, createdAt: now, critical: true, alerted: true }, now);
          rearmed.push({ id: c.id, everyMs: extra.everyMs });
          return c.id;
        },
        tellOwner: async (text) => (told.push(text), true),
        quiet: () => quiet,
      });
      now += EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      // the guard only records the DM as owed; the next tick sends it (or holds it for quiet hours)
      await w.tick();
      return w;
    };

    beforeEach(() => {
      quiet = false;
      turnResult = "ok";
    });

    test("a turn that fails re-arms the watch and tells the owner once, tagged", async () => {
      add({ critical: true });
      turnResult = "fail";
      await run();
      expect(rearmed).toHaveLength(1);
      expect(rearmed[0]?.everyMs).toBe(5 * 60_000);
      const child = watches.get(rearmed[0]!.id);
      expect(child?.critical).toBe(true);
      expect(child?.state).toBe("waiting");
      expect(child?.alert).toBe("sent");
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("Critical watch #1 stopped");
      expect(told[0]).toContain("could not finish");
    });

    test("a turn that ends with no successor is re-armed and told about", async () => {
      add({ critical: true });
      await run();
      expect(rearmed).toHaveLength(1);
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("without setting the next watch");
    });

    test("a successor set in the turn means nothing is re-armed and nobody is told", async () => {
      add({ critical: true });
      await run(() => void add({ critical: true, successorOf: 1 }));
      expect(rearmed).toHaveLength(0);
      expect(told).toHaveLength(0);
    });

    test("a plain (non-critical) successor does not count", async () => {
      add({ critical: true });
      await run(() => void add({ successorOf: 1 }));
      expect(rearmed).toHaveLength(1);
    });

    test("`watch done` before the turn ends settles the job: no re-arm, no DM", async () => {
      add({ critical: true });
      await run(() => void watches.setCritical(1, false));
      expect(rearmed).toHaveLength(0);
      expect(told).toHaveLength(0);
    });

    test("a plain watch is never guarded", async () => {
      add();
      turnResult = "fail";
      await run();
      expect(rearmed).toHaveLength(0);
      expect(told).toHaveLength(0);
    });

    test("the fired turn is told the rule", async () => {
      add({ critical: true });
      await run(() => void add({ critical: true, successorOf: 1 }));
      expect(turns[0]?.text).toContain("CRITICAL");
      expect(turns[0]?.text).toContain("watch done 1");
      expect(turns[0]?.text).toContain("--of 1");
    });

    test("the owner is told once for a whole chain: the re-armed copy failing again stays quiet", async () => {
      add({ critical: true });
      await run();
      expect(told).toHaveLength(1);
      // the copy fires and fails too
      turnResult = "fail";
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 0, output: "ready" }),
        runTurn: async () => {
          throw new Error("slack unreachable");
        },
        say: async () => {},
        rearm: (row, extra) => watches.add({ ...row, everyMs: extra.everyMs, deadlineAt: now + 10 * EVERY, createdAt: now, critical: true, alerted: true }, now).id,
        tellOwner: async (text) => (told.push(text), true),
        quiet: () => false,
      });
      now += 10 * 60_000;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      await w.tick();
      expect(told).toHaveLength(1);
      expect(watches.waiting().length).toBe(1);
      // and each re-arm polls slower than the last, up to the cap
      expect(watches.waiting()[0]?.everyMs).toBe(10 * 60_000);
    });

    test("quiet hours hold the tag: nothing goes until they end, then it goes once", async () => {
      add({ critical: true });
      quiet = true;
      turnResult = "fail";
      const w = await run();
      expect(rearmed).toHaveLength(1);
      expect(told).toHaveLength(0);
      expect(watches.get(1)?.alert).toBe("held:turn-failed");
      await w.tick();
      expect(told).toHaveLength(0);
      quiet = false;
      await w.tick();
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("Critical watch #1 stopped");
      expect(watches.get(1)?.alert).toBe("sent");
      await w.tick();
      expect(told).toHaveLength(1);
    });

    test("a DM that did not go is kept and tried again", async () => {
      add({ critical: true });
      let up = false;
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 0, output: "ready" }),
        runTurn: async () => {},
        say: async () => {},
        rearm: () => 99,
        tellOwner: async (text) => (up ? (told = [text], true) : false),
        quiet: () => false,
      });
      told = [];
      now += EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      await w.tick();
      expect(watches.get(1)?.alert).toBe("held:no-successor");
      up = true;
      await w.tick();
      expect(told).toHaveLength(1);
      expect(watches.get(1)?.alert).toBe("sent");
    });
    test("two critical watches fired in one thread: one's successor is not the other's", async () => {
      // Two jobs: one job set twice would fold into one row (bug #105).
      add({ critical: true });
      add({ critical: true, note: "promote be EU" });
      told = [];
      rearmed = [];
      let n = 0;
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 0, output: "ready" }),
        runTurn: async () => {
          // only the first turn sets its successor, and says whose
          if (n++ === 0) add({ critical: true, successorOf: 1 });
        },
        say: async () => {},
        rearm: (row, extra) => {
          const c = watches.add({ ...row, everyMs: extra.everyMs, deadlineAt: now + 10 * EVERY, createdAt: now, critical: true, alerted: true }, now);
          rearmed.push({ id: c.id, everyMs: extra.everyMs });
          return c.id;
        },
        tellOwner: async (text) => (told.push(text), true),
        quiet: () => false,
      });
      now += EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      await w.tick();
      expect(rearmed).toHaveLength(1);
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("#2");
    });

    test("a turn a restart cut is not judged: no re-arm, no DM", async () => {
      add({ critical: true });
      turnResult = "cut";
      await run();
      expect(rearmed).toHaveLength(0);
      expect(told).toHaveLength(0);
    });

    test("a critical watch that expires or whose check keeps failing is handed back but never re-armed", async () => {
      add({ critical: true, deadlineAt: now + 2 * EVERY });
      told = [];
      rearmed = [];
      turns = [];
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 1, output: "" }),
        runTurn: async (r) => void turns.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId }),
        say: async () => {},
        rearm: () => (rearmed.push({ id: 0, everyMs: 0 }), 0),
        tellOwner: async (text) => (told.push(text), true),
        quiet: () => false,
      });
      now += 3 * EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      await w.tick();
      expect(turns).toHaveLength(1);
      expect(turns[0]?.text).not.toContain("CRITICAL");
      expect(rearmed).toHaveLength(0);
      // not re-armed, but the owner is told once that it gave up
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("gave up");
      expect(told[0]).toContain("not armed again");
      expect(watches.get(1)?.alert).toBe("sent");

      add({ critical: true, deadlineAt: now + 100 * 60 * EVERY });
      const broken = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 127, output: "", error: "command not found" }),
        runTurn: async () => {},
        say: async () => {},
        rearm: () => (rearmed.push({ id: 0, everyMs: 0 }), 0),
        tellOwner: async (text) => (told.push(text), true),
        quiet: () => false,
      });
      for (let i = 0; i < MAX_CONSECUTIVE_ERRORS + 1; i++) {
        now += 2 * EVERY;
        await broken.tick();
      }
      await new Promise((r) => setTimeout(r, 20));
      await broken.tick();
      expect(rearmed).toHaveLength(0);
      expect(told).toHaveLength(2);
      expect(told[1]).toContain("#2");
    });

    test("a critical watch that gave up while the hand-back and the DM both failed is held and told once Slack is back", async () => {
      add({ critical: true, deadlineAt: now + 2 * EVERY });
      told = [];
      let up = false;
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 1, output: "" }),
        runTurn: async () => {
          throw new Error("api unreachable");
        },
        say: async () => {
          throw new Error("slack unreachable");
        },
        tellOwner: async (text) => (up ? (told.push(text), true) : false),
        quiet: () => false,
      });
      now += 3 * EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      await w.tick();
      expect(told).toHaveLength(0);
      expect(watches.get(1)?.alert).toBe("held:gave-up:bare");
      up = true;
      await w.tick();
      await w.tick();
      expect(told).toHaveLength(1);
      expect(watches.get(1)?.alert).toBe("sent");
    });

    test("a re-armed copy that then gives up tells the owner once more: the chain ending is a terminal event", async () => {
      add({ critical: true });
      turnResult = "fail";
      await run();
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("armed it again");
      const copy = watches.get(rearmed[0]!.id);
      expect(copy?.alert).toBe("sent");
      // the outage goes on: the copy's check never answers until its own deadline
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 1, output: "" }),
        runTurn: async () => {
          throw new Error("api unreachable");
        },
        say: async () => {
          throw new Error("slack unreachable");
        },
        tellOwner: async (text) => (told.push(text), true),
        quiet: () => false,
      });
      now = copy!.deadlineAt + 1;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      await w.tick();
      expect(told).toHaveLength(2);
      expect(told[1]).toContain("gave up");
      expect(told[1]).toContain(`#${copy!.id}`);
      await w.tick();
      expect(told).toHaveLength(2);
    });

    test("a critical plain timer that fires at its deadline is not a give-up, and its turn is guarded", async () => {
      add({ critical: true, check: "", deadlineAt: now + 2 * EVERY });
      told = [];
      rearmed = [];
      let fail = false;
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 1, output: "" }),
        runTurn: async () => {
          if (fail) throw new Error("slack unreachable");
        },
        say: async () => {},
        rearm: (row, extra) => {
          const c = watches.add({ ...row, everyMs: extra.everyMs, deadlineAt: now + 10 * EVERY, createdAt: now, critical: true, alerted: true }, now);
          rearmed.push({ id: c.id, everyMs: extra.everyMs });
          return c.id;
        },
        tellOwner: async (text) => (told.push(text), true),
        quiet: () => false,
      });
      now += 3 * EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      await w.tick();
      expect(watches.get(1)?.state).toBe("fired");
      // its turn ended without a successor: re-armed and told, but never "gave up"
      expect(rearmed).toHaveLength(1);
      expect(told).toHaveLength(1);
      expect(told[0]).toContain("without setting the next watch");
      expect(told[0]).not.toContain("gave up");
      fail = true;
    });

    test("owed alerts share one budget per pass: the rest wait for the next tick", async () => {
      for (const n of [1, 2, 3]) {
        add({ critical: true, note: `job ${n}` });
        watches.setAlert(n, "held:turn-failed");
      }
      told = [];
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 1, output: "" }),
        runTurn: async () => {},
        // each DM takes just over the whole budget, as on a black-holed network
        tellOwner: async (text) => (await new Promise((r) => setTimeout(r, 30)), told.push(text), true),
        quiet: () => false,
      });
      const realNow = Date.now;
      let t = 0;
      Date.now = () => (t += OWNER_DM_TIMEOUT_MS);
      try {
        await w.tick();
      } finally {
        Date.now = realNow;
      }
      expect(told.length).toBeLessThan(3);
      expect(watches.alertsHeld().length).toBeGreaterThan(0);
      await w.tick();
      await w.tick();
      await w.tick();
      expect(told).toHaveLength(3);
    });

    test("a plain watch that gives up never alerts the owner", async () => {
      add({ deadlineAt: now + 2 * EVERY });
      told = [];
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 1, output: "" }),
        runTurn: async () => {},
        say: async () => {},
        tellOwner: async (text) => (told.push(text), true),
        quiet: () => false,
      });
      now += 3 * EVERY;
      await w.tick();
      await w.tick();
      expect(told).toHaveLength(0);
    });
  });

  describe("check timeouts (bug #70)", () => {
    const TIMEOUT: CheckResult = { code: 0, output: "", error: "check timed out after 30s" };
    let owner: string[];
    let answer: CheckResult;

    const timeoutWatcher = () => {
      owner = [];
      turns = [];
      return createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => answer,
        runTurn: async (r) => void turns.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId }),
        say: async () => {},
        tellOwner: async (text) => (owner.push(text), true),
        quiet: () => false,
      });
    };
    /** Runs one due check: jumps to the row's next check and ticks twice (the second sends what the first held). */
    const lap = async (w: ReturnType<typeof createWatcher>, id = 1) => {
      now = watches.get(id)!.nextAt;
      await w.tick();
      await w.tick();
    };

    test("a critical watch survives 10+ timeouts, polls slower each time and never feeds the give-up streak", async () => {
      add({ critical: true, deadlineAt: now + 365 * 24 * 60 * EVERY });
      answer = TIMEOUT;
      const w = timeoutWatcher();
      const waits: number[] = [];
      for (let i = 0; i < MAX_CONSECUTIVE_ERRORS + 3; i++) {
        await lap(w);
        const row = watches.get(1)!;
        expect(row.state).toBe("waiting");
        expect(row.errors).toBe(0);
        waits.push(row.nextAt - now);
      }
      expect(watches.get(1)?.timeouts).toBe(MAX_CONSECUTIVE_ERRORS + 3);
      expect(turns).toHaveLength(0);
      expect(waits[0]).toBeGreaterThanOrEqual(5 * 60_000);
      expect(waits[3]!).toBeGreaterThan(waits[0]!);
      expect(Math.max(...waits)).toBe(60 * 60_000);
      expect(waits.at(-1)).toBe(60 * 60_000);
    });

    test("the owner is told once when the streak starts and once when it clears, in Vietnamese", async () => {
      add({ critical: true, deadlineAt: now + 365 * 24 * 60 * EVERY });
      answer = TIMEOUT;
      const w = timeoutWatcher();
      for (let i = 0; i < 2; i++) await lap(w);
      expect(owner).toHaveLength(0);
      for (let i = 0; i < 6; i++) await lap(w);
      expect(owner).toHaveLength(1);
      expect(owner[0]).toContain("#1");
      expect(owner[0]).toContain("check");
      expect(owner[0]).toMatch(/^watch critical/);
      expect(owner[0]).not.toContain("—");
      expect(owner[0]).not.toMatch(/\.$/);
      answer = { code: 1, output: "" };
      await lap(w);
      expect(owner).toHaveLength(2);
      expect(owner[1]).toContain("trở lại");
      expect(owner[1]).not.toMatch(/\.$/);
      await lap(w);
      expect(owner).toHaveLength(2);
    });

    test("a clean answer resets the streak and the interval", async () => {
      add({ critical: true, deadlineAt: now + 365 * 24 * 60 * EVERY });
      answer = TIMEOUT;
      const w = timeoutWatcher();
      for (let i = 0; i < 5; i++) await lap(w);
      expect(watches.get(1)?.timeouts).toBe(5);
      answer = { code: 1, output: "" };
      now = watches.get(1)!.nextAt;
      await w.tick();
      const row = watches.get(1)!;
      expect(row.timeouts).toBe(0);
      expect(row.nextAt - now).toBe(EVERY);
      // a later streak starts from zero and alerts again
      answer = TIMEOUT;
      for (let i = 0; i < 3; i++) await lap(w);
      expect(owner.filter((t) => t.includes("không nhận được"))).toHaveLength(2);
    });

    test("a stalled streak that clears while its alert is still held (quiet hours) tells nobody", async () => {
      add({ critical: true, deadlineAt: now + 365 * 24 * 60 * EVERY });
      answer = TIMEOUT;
      owner = [];
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => answer,
        runTurn: async () => {},
        say: async () => {},
        tellOwner: async (text) => (owner.push(text), true),
        quiet: () => true,
      });
      for (let i = 0; i < 4; i++) await lap(w);
      expect(watches.get(1)?.alert).toBe("held:check-stalled");
      answer = { code: 1, output: "" };
      await lap(w);
      expect(owner).toHaveLength(0);
      expect(watches.alertsHeld()).toHaveLength(0);
    });

    test("stall, DM, recover and stall again inside quiet hours: no false \"recovered\" goes out in the morning", async () => {
      add({ critical: true, deadlineAt: now + 365 * 24 * 60 * EVERY });
      answer = TIMEOUT;
      owner = [];
      let quiet = false;
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => answer,
        runTurn: async () => {},
        say: async () => {},
        tellOwner: async (text) => (owner.push(text), true),
        quiet: () => quiet,
      });
      for (let i = 0; i < 3; i++) await lap(w);
      expect(owner).toHaveLength(1);
      quiet = true;
      answer = { code: 1, output: "" };
      await lap(w);
      expect(watches.get(1)?.alert).toBe("held:check-recovered");
      answer = TIMEOUT;
      for (let i = 0; i < 3; i++) await lap(w);
      quiet = false;
      await w.tick();
      expect(owner).toHaveLength(1);
      expect(watches.get(1)?.alert).toBe("sent");
    });

    test("a critical watch whose checks only time out still ends at its deadline, with the give-up DM", async () => {
      add({ critical: true, deadlineAt: now + 20 * 60_000 });
      answer = TIMEOUT;
      const w = timeoutWatcher();
      for (let i = 0; i < 5; i++) await lap(w);
      expect(watches.get(1)?.state).toBe("expired");
      expect(owner.some((t) => t.includes("gave up"))).toBe(true);
    });

    test("a non-timeout error on a critical watch still fails after ten", async () => {
      add({ critical: true });
      answer = { code: 2, output: "", error: "exit 2: thread_not_found" };
      const w = timeoutWatcher();
      for (let i = 0; i < MAX_CONSECUTIVE_ERRORS; i++) await lap(w);
      expect(watches.get(1)?.state).toBe("failed");
      expect(owner.some((t) => t.includes("gave up"))).toBe(true);
    });

    test("a plain watch still fails after ten timeouts and says nothing to the owner", async () => {
      add({ deadlineAt: now + 365 * 24 * 60 * EVERY });
      answer = TIMEOUT;
      const w = timeoutWatcher();
      for (let i = 0; i < MAX_CONSECUTIVE_ERRORS; i++) await lap(w);
      expect(watches.get(1)?.state).toBe("failed");
      expect(owner).toHaveLength(0);
    });
  });

  describe("stall guard", () => {
    const PR_CHECK = "gh pr view 'https://github.com/acme/app/pull/12' --json state -q .state | grep -qx MERGED";

    /** Fires the due watch once with `stall` wired; answers what the guard was called with. */
    const fire = async (answer: unknown) => {
      const calls: { id: number; end: TurnEnd }[] = [];
      const reportCut: (boolean | undefined)[] = [];
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 0, output: "MERGED" }),
        runTurn: async (r) => (reportCut.push(r.reportCut), answer as undefined),
        say: async () => {},
        stall: (row, end) => void calls.push({ id: row.id, end }),
      });
      now += EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      return { calls, reportCut };
    };

    test("a guarded hand-back asks for the turn's end and hands it to the guard", async () => {
      add({ check: PR_CHECK });
      const { calls, reportCut } = await fire({ text: "", ran: true, acts: { workerStarted: false, buttons: true } });
      expect(reportCut).toEqual([true]);
      expect(calls).toEqual([{ id: 1, end: { ran: true, acts: { workerStarted: false, buttons: true } } }]);
    });

    test("a cut or ignored turn reaches the guard as such", async () => {
      add({ check: PR_CHECK });
      expect((await fire({ text: "", cut: true })).calls[0]?.end).toEqual({ cut: true });
      add({ check: PR_CHECK });
      expect((await fire({ text: "", ran: false })).calls[0]?.end).toEqual({ ran: false });
    });

    test("an unguarded watch (a hand-written check) never calls the guard", async () => {
      add();
      const { calls, reportCut } = await fire({ text: "", ran: true });
      expect(calls).toHaveLength(0);
      expect(reportCut).toEqual([undefined]);
    });
  });
});

describe("watch pr follows the PR on (bug #109)", () => {
  const URL = "https://github.com/o/r/pull/7";
  const PR_CHECK = `'/bun' '/repo/bin/pr-watch-wait.ts' '${URL}' '--since=900000'`;
  const SEEN = `${"b".repeat(40)}:0123456789ab:1`;
  const changed = `pr watch ${URL} changed: CI is red: \`unit\` failed\npr watch now: open, CI red (\`unit\`)\npr watch since=1000500000000 seen=${SEEN}`;
  let followed: { id: number; check: string }[];

  const buildPr = (output: string, follow = true) => {
    turns = [];
    said = [];
    followed = [];
    return createWatcher({
      prices: () => OFFLINE_PRICES,
      watches,
      clock: () => now,
      check: async () => ({ code: 0, output }),
      runTurn: async (r) => void turns.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId }),
      say: async (_c, text) => void said.push(text),
      ...(follow
        ? {
            follow: (w, check) => {
              followed.push({ id: w.id, check });
              return rearmWatch(watches, w, now, { check, deadlineAt: w.deadlineAt });
            },
          }
        : {}),
    });
  };

  test("a change short of merged arms one follow-up with the same deadline and the next since/seen, and names it", async () => {
    const created = add({ check: PR_CHECK, note: "if red tell the owner; once merged promote it" });
    const w = buildPr(changed);
    now += EVERY;
    await w.tick();
    expect(watches.get(created.id)?.state).toBe("fired");
    expect(followed).toEqual([{ id: created.id, check: `'/bun' '/repo/bin/pr-watch-wait.ts' '${URL}' '--since=1000500000000' '--seen=${SEEN}'` }]);
    const next = watches.waiting();
    expect(next).toHaveLength(1);
    expect(next[0]).toMatchObject({ check: followed[0]?.check, deadlineAt: created.deadlineAt, note: created.note, threadTs: created.threadTs });
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain(`watch #${next[0]?.id}`);
    expect(turns[0]?.text).toContain("STILL OPEN");
    expect(turns[0]?.text).not.toContain("is ready");
    expect(turns[0]?.text).not.toContain("Do it yourself");
  });

  test("merged or closed arms nothing", async () => {
    add({ check: PR_CHECK });
    const w = buildPr(`pr watch ${URL} changed: the PR was merged\npr watch now: merged\npr watch ended: merged`);
    now += EVERY;
    await w.tick();
    expect(followed).toEqual([]);
    expect(watches.waiting()).toEqual([]);
    expect(turns[0]?.text).toContain("MERGED");
  });

  test("a fire found at or past the deadline arms nothing", async () => {
    add({ check: PR_CHECK, deadlineAt: now + EVERY });
    const w = buildPr(changed);
    now += EVERY;
    await w.tick();
    expect(followed).toEqual([]);
    expect(watches.waiting()).toEqual([]);
  });

  describe("with the stall guard (bug #110)", () => {
    /** Fires a pr watch with the thread's journey open and a turn that does nothing: what the guard leaves waiting. */
    const fireQuiet = async (output: string) => {
      turns = [];
      add({ check: PR_CHECK });
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 0, output }),
        runTurn: async (r) => {
          turns.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId });
          return { ran: true, acts: NO_ACTS };
        },
        say: async () => {},
        follow: (fw, check) => rearmWatch(watches, fw, now, { check, deadlineAt: fw.deadlineAt }),
        stall: createStallGuard({ watches, journeyOpenAt: () => true, clock: () => now, prefix: "//bot" }),
      });
      now += EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      return watches.waiting();
    };

    test("a still-open hand-back that ends quietly is not nudged: its follow-up waits in the thread", async () => {
      const waiting = await fireQuiet(changed);
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.check).toContain("pr-watch-wait.ts");
      expect(waiting.some((x) => x.note.startsWith(STALL_MARK))).toBe(false);
    });

    test("a merged hand-back that ends quietly with the journey open is nudged, as the merged-only watch was", async () => {
      const waiting = await fireQuiet(`pr watch ${URL} changed: the PR was merged\npr watch now: merged\npr watch ended: merged`);
      expect(waiting).toHaveLength(1);
      expect(waiting[0]?.note.startsWith(STALL_MARK)).toBe(true);
    });
  });

  describe("a critical pr watch: its follow-up is its successor", () => {
    let rearmed: number[];
    let told: string[];
    /** Fires a critical pr watch wired like watchWiring (follow-up critical, `--of` the fired one); `during` runs inside its turn. */
    const fire = async (during: (id: number, followId: number | undefined) => void = () => {}) => {
      turns = [];
      rearmed = [];
      told = [];
      const created = add({ check: PR_CHECK, critical: true });
      const w = createWatcher({
        prices: () => OFFLINE_PRICES,
        watches,
        clock: () => now,
        check: async () => ({ code: 0, output: changed }),
        runTurn: async (r) => {
          turns.push({ threadTs: r.threadTs, text: r.text, slackUserId: r.slackUserId });
          during(created.id, watches.waiting().find((x) => x.id !== created.id)?.id);
        },
        say: async () => {},
        follow: (fw, check) => rearmWatch(watches, fw, now, { check, deadlineAt: fw.deadlineAt, critical: true, successorOf: fw.id }),
        rearm: (row, extra) => {
          const c = watches.add({ ...row, everyMs: extra.everyMs, deadlineAt: now + 10 * EVERY, createdAt: now, critical: true, alerted: true }, now);
          rearmed.push(c.id);
          return c.id;
        },
        tellOwner: async (text) => (told.push(text), true),
      });
      now += EVERY;
      await w.tick();
      await new Promise((r) => setTimeout(r, 20));
      await w.tick();
      return created;
    };

    test("its turn ends without setting anything: not re-armed, nobody told, and the note names the follow-up instead of asking for one", async () => {
      const created = await fire();
      expect(rearmed).toEqual([]);
      expect(told).toEqual([]);
      const follow = watches.waiting();
      expect(follow).toHaveLength(1);
      expect(follow[0]).toMatchObject({ critical: true, check: expect.stringContaining("--since=1000500000000") });
      const text = turns[0]?.text ?? "";
      expect(text).toContain(`watch done ${created.id}`);
      expect(text).toContain(`watch cancel ${follow[0]?.id}`);
      expect(text).toContain("do NOT set another one");
      expect(text).not.toContain(`set the next one with \`watch --critical --of ${created.id}`);
      expect(text).not.toContain(`\`watch cancel ${follow[0]?.id}\` once the job is finished`);
    });

    test("finishing the job the way the note says re-arms nothing: the stale check is not armed again", async () => {
      await fire((id, followId) => {
        watches.setCritical(id, false); // `watch done <id>`
        if (followId !== undefined) watches.cancel(followId, now); // `watch cancel <follow-up>`
      });
      expect(rearmed).toEqual([]);
      expect(told).toEqual([]);
      expect(watches.waiting()).toEqual([]);
    });
  });

  test("with nothing wired to follow, the turn is told to arm it itself", async () => {
    add({ check: PR_CHECK });
    const w = buildPr(changed, false);
    now += EVERY;
    await w.tick();
    expect(turns[0]?.text).toContain("No follow-up was armed");
  });

  test("its expiry says nothing changed, not that it never became ready", async () => {
    const created = add({ check: PR_CHECK, deadlineAt: now + EVERY });
    const w = build(async () => ({ code: 1, output: "pr watch: nothing new" }));
    now += EVERY * 2;
    await w.tick();
    expect(watches.get(created.id)?.state).toBe("expired");
    expect(turns[0]?.text).toContain("the PR was not merged or closed");
    expect(turns[0]?.text).not.toContain("never became ready");
  });

  test("GitHub that cannot be read is a broken check, so the watch says so instead of sitting silent to its deadline", async () => {
    const created = add({ check: PR_CHECK, deadlineAt: now + 100 * EVERY });
    const w = build(async () => ({ code: 3, output: "", error: "pr watch: could not read it (HTTP 502)" }));
    for (let i = 0; i < MAX_CONSECUTIVE_ERRORS; i++) {
      now += EVERY;
      await w.tick();
    }
    expect(watches.get(created.id)?.state).toBe("failed");
    expect(turns[0]?.text).toContain("could not read it");
  });
});
