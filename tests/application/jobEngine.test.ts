import { OFFLINE_PRICES } from "../../src/domain/workerUsage.ts";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, type DbClient } from "../../src/infrastructure/db/client.ts";
import { createWatchRepo, type WatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import { createJobRepo, type JobRepo } from "../../src/infrastructure/db/jobRepo.ts";
import { cancelWorkerWatches, createWatcher, OWNED_BACKSTOP_MS, OWNED_RECHECK_MS, type CheckResult, type Watcher } from "../../src/application/watcher.ts";
import { createJobEngine, type JobEngine } from "../../src/application/jobEngine.ts";
import { lookAtWorker, type WorkerLookDeps } from "../../src/infrastructure/system/orcaWorkerLook.ts";
import { MAX_JOB_ERRORS, jobEventKey } from "../../src/domain/jobEngine.ts";
import { workerCheckOf, withWorkerDispatch } from "../../src/domain/watch.ts";

const EVERY = 30_000;
const check = (id: string, ...flags: string[]): string =>
  ["/bin/bun", "/repo/bin/orca-worker-wait.ts", id, ...flags].map((t) => `'${t}'`).join(" ");

const running = { ok: true, result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } } } };
const finished = (extra: Record<string, unknown> = {}) => ({
  ok: true,
  result: { projection: { outcome: "succeeded", liveness: { verdict: "exited" } }, ...extra },
});

let db: DbClient;
let watches: WatchRepo;
let jobs: JobRepo;
let now: number;
let turns: { text: string }[];
let said: string[];
let shown: Map<string, unknown>;
let shows: string[];
let ended: string[];
let head: string;
let stopped: string[];

beforeEach(() => {
  db = openDatabase(":memory:");
  watches = createWatchRepo(db);
  jobs = createJobRepo(db);
  now = 1_000_000;
  turns = [];
  said = [];
  shown = new Map();
  shows = [];
  ended = [];
  head = "";
  stopped = [];
});

const add = (id: string, over: Partial<Parameters<WatchRepo["add"]>[0]> = {}): number =>
  watches.add(
    { channelId: "C1", threadTs: "9.9", slackUserId: "U7", note: "merge the PR it opens", check: check(id), everyMs: EVERY, deadlineAt: now + 100 * EVERY, createdAt: now, ...over },
    now,
  ).id;

const watcherOf = (opts: { owns?: boolean; check?: (cmd: string) => Promise<CheckResult> } = {}): Watcher =>
  createWatcher({
    prices: () => OFFLINE_PRICES,
    watches,
    clock: () => now,
    check: async (cmd) => (opts.check ? opts.check(cmd) : { code: 1, output: "" }),
    runTurn: async (r) => void turns.push({ text: r.text }),
    say: async (_c, text) => void said.push(text),
    ...(opts.owns === false ? {} : { owns: (w: { readonly id: number }) => jobs.owns(w.id) }),
  });

const fakeLookDeps = (id: string): WorkerLookDeps => ({
  show: async () => {
    shows.push(id);
    const v = shown.get(id);
    if (v instanceof Error) throw v;
    if (v === "hang") return new Promise<string>(() => {});
    return JSON.stringify(v ?? { ok: false });
  },
  inbox: async () => "",
  gitHead: async () => head,
  stop: async () => {
    stopped.push(id);
    shown.set(id, { ok: false, error: { code: "dispatch_not_found" } });
  },
  usage: async () => undefined,
  now: () => now,
});

const engineOf = (watcher: Pick<Watcher, "deliver" | "giveUp">, over: { lookTimeoutMs?: number; jobs?: JobRepo } = {}): JobEngine =>
  createJobEngine({
    jobs,
    watches,
    watcher,
    lookDeps: fakeLookDeps,
    look: (id, args, deps, s) => lookAtWorker(id, args, deps, s),
    onEarlierEnd: (_w, output) => void ended.push(output),
    clock: () => now,
    ...over,
  });

/** Let the hand-back's turn (started without await) land. */
const settle = () => new Promise((r) => setTimeout(r, 5));

describe("job engine: worker completion as an event (#261 step 1)", () => {
  test("flag off: no `owns`, the watcher polls the shell check as before and nothing touches the jobs tables", async () => {
    const id = add("ctx_a");
    let ran = "";
    const w = watcherOf({ owns: false, check: async (cmd) => ((ran = cmd), { code: 0, output: "orca worker ctx_a finished: outcome succeeded" }) });
    now += EVERY;
    await w.tick();
    await settle();
    expect(ran).toBe(check("ctx_a"));
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("orca worker ctx_a finished");
    expect(watches.get(id)?.state).toBe("fired");
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM jobs").get()?.n).toBe(0);
  });

  test("adopts a waiting worker watch, looks once per dispatch, and hands back a finish once", async () => {
    const a = add("ctx_a");
    const b = add("ctx_a", { threadTs: "8.8" });
    let shellRuns = 0;
    const w = watcherOf({ check: async () => ((shellRuns += 1), { code: 1, output: "" }) });
    const engine = engineOf(w);
    shown.set("ctx_a", running);
    await engine.tick();
    expect(jobs.owns(a) && jobs.owns(b)).toBe(true);
    expect(shows).toEqual(["ctx_a"]); // one worker-show for both watches
    now += EVERY;
    await w.tick();
    expect(shellRuns).toBe(0); // an owned row's shell check never runs
    shown.set("ctx_a", finished());
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(2); // one per watch
    expect(turns[0]?.text).toContain("orca worker ctx_a finished: outcome succeeded");
    expect(watches.get(a)?.state).toBe("fired");
    expect(jobs.ofWatch(a)?.step).toBe("done");
    now += EVERY;
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(2);
  });

  test("dedupe: the same event key recorded twice is one event", () => {
    const id = add("ctx_a");
    jobs.adopt(id, "worker", "ctx_a", now);
    const job = jobs.ofWatch(id)!;
    const ev = { key: jobEventKey(id, "ctx_a", "finished"), kind: "finished", body: "orca worker ctx_a finished: x", seenCheck: check("ctx_a") };
    expect(jobs.record(job.id, ev, "run-turn", now)).toBe(true);
    expect(jobs.record(job.id, ev, "run-turn", now)).toBe(false);
    expect(jobs.pending(job.id)).toHaveLength(1);
  });

  test("an idempotent handler: re-running an applied terminal event hands back no second turn", async () => {
    const id = add("ctx_a");
    const w = watcherOf();
    const engine = engineOf(w);
    shown.set("ctx_a", finished());
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(1);
    // Replay it, as a crash after the turn and before the job was marked done would.
    db.exec("UPDATE job_events SET applied_at = NULL");
    db.exec("UPDATE jobs SET step = 'run-turn'");
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(1);
    expect(jobs.ofWatch(id)?.step).toBe("done");
  });

  test("restart mid-wait: a new process carries the job on, and an event recorded before a crash is delivered once", async () => {
    const id = add("ctx_a");
    shown.set("ctx_a", running);
    await engineOf(watcherOf()).tick();
    expect(jobs.ofWatch(id)?.step).toBe("wait-for-event");
    // Crash point covered: the event is recorded, the process dies before the claim (deliver throws).
    shown.set("ctx_a", finished());
    const dying = watcherOf();
    const crashing = createJobEngine({
      jobs,
      watches,
      watcher: { deliver: async () => Promise.reject(new Error("process died")), giveUp: dying.giveUp },
      lookDeps: fakeLookDeps,
      look: (i, args, deps, s) => lookAtWorker(i, args, deps, s),
      clock: () => now,
    });
    now += EVERY;
    await crashing.tick();
    // The throw is contained: the job backs off with its event still pending, the row untouched.
    expect(jobs.ofWatch(id)?.step).toBe("timer");
    expect(jobs.pending(jobs.ofWatch(id)!.id)).toHaveLength(1);
    expect(watches.get(id)?.state).toBe("waiting");
    // The next process, once the back-off is up: the recorded event is applied first, before any look.
    now = jobs.ofWatch(id)!.nextAt;
    shows = [];
    await engineOf(watcherOf()).tick();
    await settle();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("finished");
    expect(jobs.ofWatch(id)?.step).toBe("done");
  });

  test("a worker handed on to a follow-up dispatch is followed: no false FINISHED, the new dispatch's end is handed back", async () => {
    const id = add("ctx_old");
    const w = watcherOf();
    const engine = engineOf(w);
    shown.set("ctx_old", finished({ handedOnTo: "ctx_new", dispatch: { followedBy: "ctx_new" } }));
    shown.set("ctx_new", { ok: true, result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, dispatch: { followUpOf: "ctx_old" } } });
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(0);
    expect(watches.get(id)?.check).toBe(check("ctx_new"));
    // The old dispatch is settled when the hand-on is applied, not at the final end.
    expect(ended).toEqual(["orca worker ctx_old finished: handed on to ctx_new"]);
    expect(workerCheckOf(watches.get(id)!.check)?.dispatchId).toBe("ctx_new");
    now += EVERY;
    shown.set("ctx_new", finished({ dispatch: { followUpOf: "ctx_old" } }));
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("orca worker ctx_new finished");
    expect(turns[0]?.text).toContain("earlier: worker ctx_old finished");
    expect(ended).toEqual(["orca worker ctx_old finished: handed on to ctx_new"]);
  });

  test("after a hand-on, stopping the new dispatch cancels the watch; stopping the old one no longer matches it", async () => {
    const id = add("ctx_old");
    shown.set("ctx_old", finished({ handedOnTo: "ctx_new" }));
    shown.set("ctx_new", { ok: true, result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, dispatch: { followUpOf: "ctx_old" } } });
    await engineOf(watcherOf()).tick();
    expect(cancelWorkerWatches(watches, "ctx_old", now)).toEqual([]);
    expect(cancelWorkerWatches(watches, "ctx_new", now)).toEqual([id]);
    await engineOf(watcherOf()).tick();
    expect(jobs.ofWatch(id)?.step).toBe("done");
    // Cancelled with no fired hand-back: the old dispatch's tickets and claims were released anyway, at the hand-on.
    expect(ended).toEqual(["orca worker ctx_old finished: handed on to ctx_new"]);
  });

  test("a hand-on to a dispatch that is not a follow-up of this one is not followed: the old finish is handed back", async () => {
    const id = add("ctx_old");
    const engine = engineOf(watcherOf());
    shown.set("ctx_old", finished({ handedOnTo: "ctx_other" }));
    shown.set("ctx_other", { ok: true, result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, dispatch: { followUpOf: "ctx_elsewhere" } } });
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("orca worker ctx_old finished");
    expect(watches.get(id)?.check).toBe(check("ctx_old"));
  });

  test("a hand-on whose follow-up worker-show fails is 'could not tell': no FINISHED, a failed look, then followed once readable", async () => {
    const id = add("ctx_old");
    const engine = engineOf(watcherOf());
    shown.set("ctx_old", finished({ handedOnTo: "ctx_new" }));
    shown.set("ctx_new", new Error("orca: connection refused"));
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(0);
    expect(watches.get(id)?.check).toBe(check("ctx_old"));
    expect(jobs.ofWatch(id)?.step).toBe("timer");
    expect(jobs.ofWatch(id)?.lastError).toContain("handed on to ctx_new, whose worker-show failed");
    expect(db.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM job_events").get()?.n).toBe(0);
    // Readable on the next look, and a continuation: followed.
    shown.set("ctx_new", { ok: true, result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, dispatch: { followUpOf: "ctx_old" } } });
    now = jobs.ofWatch(id)!.nextAt;
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(0);
    expect(watches.get(id)?.check).toBe(check("ctx_new"));
    expect(ended).toEqual(["orca worker ctx_old finished: handed on to ctx_new"]);
  });

  test("a hand-on whose follow-up never says what it follows is looked at again, and only after MAX_JOB_ERRORS handed back as before", async () => {
    const id = add("ctx_old", { deadlineAt: now + 1000 * EVERY });
    const engine = engineOf(watcherOf());
    shown.set("ctx_old", finished({ handedOnTo: "ctx_new" }));
    shown.set("ctx_new", running);
    for (let i = 0; i < MAX_JOB_ERRORS - 1; i += 1) {
      await engine.tick();
      await settle();
      expect(turns).toHaveLength(0);
      expect(jobs.ofWatch(id)?.step).toBe("timer");
      expect(jobs.ofWatch(id)?.lastError).toContain("does not say yet what it follows");
      now = jobs.ofWatch(id)!.nextAt;
    }
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("orca worker ctx_old finished");
    expect(watches.get(id)?.state).toBe("fired");
  });

  test("the hand-on swap, applied mark and chain land together: a failure part-way leaves the row on the old dispatch", async () => {
    const id = add("ctx_old");
    shown.set("ctx_old", finished({ handedOnTo: "ctx_new" }));
    shown.set("ctx_new", { ok: true, result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, dispatch: { followUpOf: "ctx_old" } } });
    let fail = true;
    const flaky: JobRepo = {
      ...jobs,
      applied: (eventId, at) => {
        if (fail) throw new Error("disk I/O error");
        jobs.applied(eventId, at);
      },
    };
    await engineOf(watcherOf(), { jobs: flaky }).tick();
    expect(watches.get(id)?.check).toBe(check("ctx_old")); // the swap rolled back with the failed mark
    expect(jobs.pending(jobs.ofWatch(id)!.id)).toHaveLength(1);
    fail = false;
    now = jobs.ofWatch(id)!.nextAt;
    await engineOf(watcherOf(), { jobs: flaky }).tick();
    await settle();
    expect(watches.get(id)?.check).toBe(check("ctx_new"));
    expect(turns).toHaveLength(0);
  });

  test("one job whose hand-back throws backs off and never blocks another dispatch's job", async () => {
    const a = add("ctx_a");
    const b = add("ctx_b", { threadTs: "8.8" });
    const real = watcherOf();
    let poisoned = 0;
    const poison: Pick<Watcher, "deliver" | "giveUp"> = {
      deliver: async (w, out) => (w.id === a ? ((poisoned += 1), Promise.reject(new Error("SQLITE_BUSY"))) : real.deliver(w, out)),
      giveUp: real.giveUp,
    };
    const engine = engineOf(poison);
    shown.set("ctx_a", finished());
    shown.set("ctx_b", finished());
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(1);
    expect(watches.get(b)?.state).toBe("fired");
    expect(jobs.ofWatch(a)?.step).toBe("timer");
    expect(jobs.ofWatch(a)?.lastError).toContain("SQLITE_BUSY");
    const tries = poisoned;
    await engine.tick(); // same instant: the poison event waits for its timer
    expect(poisoned).toBe(tries);
    for (let i = 0; i < MAX_JOB_ERRORS && jobs.ofWatch(a)?.step !== "done"; i += 1) {
      now = jobs.ofWatch(a)!.nextAt;
      await engine.tick();
    }
    // Handed back to the watcher, which takes the row on its next tick.
    expect(jobs.ofWatch(a)?.step).toBe("done");
    expect(watches.get(a)?.state).toBe("waiting");
    expect(watches.get(a)?.nextAt).toBeLessThanOrEqual(now);
  });

  test("an estimate watch through the engine: moving re-arms it silently, then not moving is one stalled turn", async () => {
    const id = add("ctx_a", { check: check("ctx_a", "--est=60000", `--est-due=${now}`, "--est-seen=-:0:0", "--respawns=0") });
    const engine = engineOf(watcherOf());
    shown.set("ctx_a", { ok: true, result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, terminal: { worktreePath: "/wt" } } });
    head = "abc1234";
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(0);
    const renewed = watches.get(id)!;
    expect(renewed.state).toBe("waiting");
    expect(renewed.check).toContain("'--est-seen=abc1234:");
    expect(renewed.check).not.toBe(check("ctx_a", "--est=60000", `--est-due=${now}`, "--est-seen=-:0:0", "--respawns=0"));
    const job = jobs.ofWatch(id)!;
    expect(job.step).toBe("wait-for-event");
    expect(job.nextAt).toBe(now + EVERY);
    const [ext] = db.query<{ event_key: string; applied_at: number | null }, []>("SELECT event_key, applied_at FROM job_events").all();
    expect(ext?.event_key).toContain(":extended:");
    expect(ext?.applied_at).not.toBeNull();
    // Past the new estimate with the same head and no output: stopped, and handed back as stalled once.
    const due = Number(/--est-due=(\d+)/.exec(renewed.check)?.[1]);
    now = Math.max(due, job.nextAt);
    await engine.tick();
    await settle();
    expect(stopped).toEqual(["ctx_a"]);
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("stalled");
    expect(watches.get(id)?.state).toBe("fired");
    now += EVERY;
    await engine.tick();
    await settle();
    expect(turns).toHaveLength(1);
  });

  test("the engine judges the deadline after its look: a finish at the deadline is a finish, a running worker expires", async () => {
    const a = add("ctx_a", { deadlineAt: now + EVERY });
    const b = add("ctx_b", { deadlineAt: now + EVERY, threadTs: "8.8" });
    shown.set("ctx_a", finished());
    shown.set("ctx_b", running);
    now += 2 * EVERY;
    await engineOf(watcherOf()).tick();
    await settle();
    expect(watches.get(a)?.state).toBe("fired");
    expect(watches.get(b)?.state).toBe("expired");
    expect(turns).toHaveLength(2);
  });

  test("the watcher never overwrites an engine claim, and only backstops an owned row long past its deadline", async () => {
    const id = add("ctx_a", { deadlineAt: now + 3 * EVERY });
    const w = watcherOf();
    const engine = engineOf(w);
    shown.set("ctx_a", running);
    await engine.tick();
    // The engine fires it; a stale give-up afterwards changes nothing.
    shown.set("ctx_a", finished());
    now += EVERY;
    await engine.tick();
    await settle();
    expect(w.giveUp(watches.get(id)!, "expired", "")).toBe(false);
    expect(watches.get(id)?.state).toBe("fired");
    expect(turns).toHaveLength(1);
    // An owned row with no engine ticking: the watcher waits OWNED_RECHECK_MS between looks and ends it only past the backstop.
    const other = add("ctx_b", { deadlineAt: now + EVERY });
    jobs.adopt(other, "worker", "ctx_b", now);
    now += 2 * EVERY;
    await w.tick();
    expect(watches.get(other)?.state).toBe("waiting");
    expect(watches.get(other)?.nextAt).toBe(Math.min(now + OWNED_RECHECK_MS, watches.get(other)!.deadlineAt + OWNED_BACKSTOP_MS));
    now = watches.get(other)!.deadlineAt + OWNED_BACKSTOP_MS;
    await w.tick();
    await settle();
    expect(watches.get(other)?.state).toBe("expired");
  });

  test("looks that keep failing back off as a timer, then give up as the watcher would", async () => {
    const id = add("ctx_a", { deadlineAt: now + 1000 * EVERY });
    shown.set("ctx_a", new Error("spawn orca ENOENT"));
    const engine = engineOf(watcherOf());
    for (let i = 0; i < MAX_JOB_ERRORS; i += 1) {
      await engine.tick();
      const job = jobs.ofWatch(id)!;
      if (job.step === "done") break;
      expect(job.step).toBe("timer");
      now = job.nextAt;
    }
    await settle();
    expect(watches.get(id)?.state).toBe("failed");
    expect(turns).toHaveLength(1);
    expect(turns[0]?.text).toContain("kept failing");
  });

  test("a hung look times out into the timer step, and a tick while one runs is a no-op", async () => {
    const id = add("ctx_a");
    shown.set("ctx_a", "hang");
    const engine = engineOf(watcherOf(), { lookTimeoutMs: 20 });
    const first = engine.tick();
    await engine.tick(); // overlapping: returns at once
    expect(shows).toEqual(["ctx_a"]);
    await first;
    expect(jobs.ofWatch(id)?.step).toBe("timer");
    expect(jobs.ofWatch(id)?.lastError).toContain("timed out");
  });

  test("an event seen under another check (an arm folded in, or the shell ran while off) is stale: dropped and looked at again", async () => {
    const id = add("ctx_a");
    jobs.adopt(id, "worker", "ctx_a", now);
    const job = jobs.ofWatch(id)!;
    jobs.record(job.id, { key: jobEventKey(id, "ctx_a", "finished"), kind: "finished", body: "orca worker ctx_a finished: x", seenCheck: check("ctx_a", "--past-wait") }, "run-turn", now);
    shown.set("ctx_a", running);
    await engineOf(watcherOf()).tick();
    await settle();
    expect(turns).toHaveLength(0);
    expect(jobs.pending(job.id)).toHaveLength(0);
    expect(jobs.ofWatch(id)?.step).toBe("wait-for-event");
  });

  test("on -> off -> on: the shell takes the row back within OWNED_RECHECK_MS, and the engine picks it up again", async () => {
    const id = add("ctx_a");
    shown.set("ctx_a", running);
    await engineOf(watcherOf()).tick();
    now += EVERY;
    await watcherOf().tick(); // still on: pushed out by OWNED_RECHECK_MS
    // Off: a process with no engine and no `owns` polls the row by its shell check once it is due.
    let ran = 0;
    const off = watcherOf({ owns: false, check: async () => ((ran += 1), { code: 1, output: "" }) });
    now += OWNED_RECHECK_MS;
    await off.tick();
    expect(ran).toBe(1);
    // On again: the job from before is still there and looks on; a finish is handed back once.
    shown.set("ctx_a", finished());
    await engineOf(watcherOf()).tick();
    await settle();
    expect(turns).toHaveLength(1);
    expect(watches.get(id)?.state).toBe("fired");
  });

  test("only an exact `watch worker` check is adopted, never a hand-written shell that mentions the script", async () => {
    const own = add("ctx_a");
    const shell = add("ctx_a", { check: `${check("ctx_a")}; echo done`, threadTs: "7.7" });
    const flags = add("ctx_b", { check: check("ctx_b", "--past-wait=5", "--est=60000", `--est-due=${now + 10 * EVERY}`, "--est-seen=-:0:0", "--respawns=1"), threadTs: "6.6" });
    shown.set("ctx_a", running);
    shown.set("ctx_b", running);
    await engineOf(watcherOf()).tick();
    expect(jobs.owns(own)).toBe(true);
    expect(jobs.owns(shell)).toBe(false);
    expect(jobs.owns(flags)).toBe(true);
    expect(withWorkerDispatch(check("ctx_b", "--past-wait=5"), "ctx_c")).toBe(check("ctx_c", "--past-wait=5"));
  });
});

describe("migration v66", () => {
  let dir = "";
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "jobs-migration-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  test("adds the job tables to a copy of a v65 database, keeps its rows, and runs again harmlessly", () => {
    const path = join(dir, "old.db");
    const first = openDatabase(path);
    createWatchRepo(first).add(
      { channelId: "C1", threadTs: "1.1", slackUserId: "U1", note: "n", check: check("ctx_a"), everyMs: EVERY, deadlineAt: 2, createdAt: 1 },
      1,
    );
    // Make it the older schema: no job tables, version 65.
    first.exec("DROP TABLE jobs; DROP TABLE job_events; PRAGMA user_version = 65;");
    first.close();
    const raw = new Database(path);
    expect(raw.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'jobs'").get()?.n).toBe(0);
    raw.close();

    const migrated = openDatabase(path);
    expect(migrated.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(67);
    expect(createWatchRepo(migrated).waiting()).toHaveLength(1);
    expect(createJobRepo(migrated).unadopted("orca-worker-wait.ts' 'ctx_")).toHaveLength(1);
    migrated.close();
    const again = openDatabase(path);
    expect(again.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version).toBe(67);
    again.close();
  });
});
