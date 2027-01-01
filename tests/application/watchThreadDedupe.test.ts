import { OFFLINE_PRICES } from "../../src/domain/workerUsage.ts";
import { describe, expect, test } from "bun:test";
import { dispatchCommand, listCommandInfo, type CommandDeps } from "../../src/application/commands.ts";
import { createWatcher } from "../../src/application/watcher.ts";
import { rearmWatch, type Coordinator } from "../../src/application/coordinator.ts";
import { createJourneyRepo } from "../../src/infrastructure/db/journeyRepo.ts";
import { createWatchRepo, type WatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { isDayThread } from "../../src/domain/journey.ts";
import { encodeGate } from "../../src/domain/ciGate.ts";
import { seededBook } from "../../src/domain/roleSeed.ts";
import type { WatchGrant } from "../../src/domain/writeTargets.ts";
import { OWNER, actor, build, db } from "./commandsFixture.ts";

// Bug #105: a watch set from the coordinator's turn sat in its made-up day thread, so the fired turn posted top-level in the
// DM; and one job was armed three times in the same thread.
const DM = "D1";
const DAY_THREAD = "1797811200.000043";
const DIGEST = "1797830000.000100";
const JOURNEY_THREAD = "1797601019.000200";
const PR = "https://github.com/acme/widgets/pull/2180";

/** A coordinator that only answers `dayHome`: the digest for a day thread in the DM, or nothing when there is no home. */
const coordinatorWith = (home: string | undefined): Coordinator => ({
  tick: async () => {},
  blocker: async () => "raised",
  writeTarget: async () => "asked",
  act: async () => {},
  fixed: async () => false,
  stopRearm: () => {},
  status: () => "",
  chat: async () => false,
  dayHome: async (channelId, threadTs) => (channelId === DM && isDayThread(threadTs) ? home : undefined),
});

const setup = (home: string | null = DIGEST) => {
  const base = build();
  const journeys = createJourneyRepo(db);
  const watches = createWatchRepo(db);
  const j = journeys.add(
    { title: "Load test", status: "doing", area: "", channelId: DM, threadTs: JOURNEY_THREAD, permalink: "", prs: [], progress: 0, now: "", next: "", createdBy: OWNER },
    1,
  );
  const deps: CommandDeps = {
    ...base,
    journeys,
    watches,
    orcaWorkerWait: ["bun", "bin/orca-worker-wait.ts"],
    coordinator: coordinatorWith(home ?? undefined),
    roles: seededBook({ commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })) }),
  };
  return { deps, watches, j };
};
const run = (deps: CommandDeps, line: string, threadTs: string, extra: Record<string, unknown> = {}) =>
  dispatchCommand(deps, actor(), DM, line, { fromBrainRun: true, threadTs, ...extra });

/** A watcher whose turns and thread lines are recorded; `home` stands in for `coordinator.dayHome`. */
const watcherOf = (watches: WatchRepo, clock: () => number, home?: string, gate?: Parameters<typeof createWatcher>[0]["gate"]) => {
  const turns: string[] = [];
  const said: string[] = [];
  const logs: string[] = [];
  const watcher = createWatcher({
    prices: () => OFFLINE_PRICES,
    watches,
    clock,
    check: async () => ({ code: 0, output: "" }),
    runTurn: async (r) => void turns.push(r.threadTs),
    say: async (_c, _t, threadTs) => void said.push(threadTs),
    log: (m) => void logs.push(m),
    ...(gate ? { gate } : {}),
    dayHome: async (channelId, threadTs) => (channelId === DM && isDayThread(threadTs) ? home : undefined),
  });
  return { watcher, turns, said, logs };
};
/** The hand-back of a day-thread row waits for its home: let those promises settle. */
const settled = () => new Promise((r) => setTimeout(r, 0));

describe("a watch never fires in the coordinator's day thread", () => {
  test("regression: a worker watch set from the day session carries on in the day's digest thread", async () => {
    const { deps, watches } = setup();
    const out = await run(deps, "watch worker ctx_abc123 relay load test numbers", DAY_THREAD);
    expect(watches.waiting()[0]).toMatchObject({ channelId: DM, threadTs: DIGEST });
    expect(out).toContain("today's digest thread");
  });

  test("--journey still wins in the day session", async () => {
    const { deps, watches, j } = setup();
    await run(deps, `watch worker ctx_abc123 --journey ${j.id} relay`, DAY_THREAD);
    expect(watches.waiting()[0]?.threadTs).toBe(JOURNEY_THREAD);
  });

  test("no home to be had now: never refused, the watch is kept and the watcher moves it when it fires", async () => {
    const { deps, watches } = setup(null);
    const out = await run(deps, "watch worker ctx_abc123 relay", DAY_THREAD);
    expect(out).not.toContain("Nothing was set");
    expect(watches.waiting()[0]?.threadTs).toBe(DAY_THREAD);
  });

  test("a fired watch's turn runs in the watch's own thread", async () => {
    const { deps, watches } = setup();
    await run(deps, "watch --until 1m relay", DAY_THREAD);
    let at = Date.now();
    const { watcher, turns } = watcherOf(watches, () => at, DIGEST);
    at += 2 * 60_000;
    await watcher.tick();
    await settled();
    expect(turns).toEqual([DIGEST]);
  });
});

describe("the watcher moves a row left in a day thread before it says anything", () => {
  const T0 = 1_000_000_000_000;
  const dayRow = (watches: WatchRepo, check: string) =>
    watches.add({ channelId: DM, threadTs: DAY_THREAD, slackUserId: OWNER, note: "n", check, everyMs: 30_000, deadlineAt: T0 + 60_000, createdAt: T0 }, T0);

  test("regression: an old row in a day thread fires in the day's real thread, and the row moves with it", async () => {
    const watches = createWatchRepo(openDatabase(":memory:"));
    const w = dayRow(watches, "true");
    const { watcher, turns } = watcherOf(watches, () => T0 + 40_000, DIGEST);
    await watcher.tick();
    await settled();
    expect(turns).toEqual([DIGEST]);
    expect(watches.get(w.id)?.threadTs).toBe(DIGEST);
  });

  test("a CI gate row in a day thread steps in the real thread", async () => {
    const watches = createWatchRepo(openDatabase(":memory:"));
    dayRow(watches, encodeGate({ url: PR, policy: "approve-after" }));
    const stepped: string[] = [];
    const { watcher } = watcherOf(watches, () => T0 + 40_000, DIGEST, {
      step: async (_spec, w) => (stepped.push(w.threadTs), "pending" as const),
      stop: async () => {},
    });
    await watcher.tick();
    expect(stepped).toEqual([DIGEST]);
  });

  test("no home: it fires where it is, as before, and says so in the log", async () => {
    const watches = createWatchRepo(openDatabase(":memory:"));
    dayRow(watches, "true");
    const { watcher, turns, logs } = watcherOf(watches, () => T0 + 40_000, undefined);
    await watcher.tick();
    await settled();
    expect(turns).toEqual([DAY_THREAD]);
    expect(logs.some((l) => l.includes("no real thread"))).toBe(true);
  });

  test("a re-arm of a day-thread row is never refused, and fires in the real thread", async () => {
    const watches = createWatchRepo(openDatabase(":memory:"));
    const lapsed = dayRow(watches, "true");
    watches.settle(lapsed.id, "expired", T0 + 1);
    const id = rearmWatch(watches, watches.get(lapsed.id)!, T0 + 2);
    expect(id).toBeGreaterThan(0);
    const { watcher, turns } = watcherOf(watches, () => T0 + 40_000, DIGEST);
    await watcher.tick();
    await settled();
    expect(turns).toEqual([DIGEST]);
  });
});

describe("a re-arm stays in its parent's thread and folds into a waiting copy", () => {
  const fired = (grant: WatchGrant) => ({ firedByWatch: true, watchGrant: grant });

  test("a fired turn's re-arm takes the parent watch's thread, not the turn's", async () => {
    const { deps, watches } = setup();
    const parent = watches.add({ channelId: DM, threadTs: JOURNEY_THREAD, slackUserId: OWNER, note: "n", check: "", everyMs: 60_000, deadlineAt: Date.now() + 60_000, createdAt: Date.now(), createdBy: OWNER }, Date.now());
    watches.settle(parent.id, "fired", Date.now());
    await run(deps, "watch --until 30m keep following", "1797999999.000300", fired({ watchId: parent.id, createdBy: OWNER, targets: [] }));
    expect(watches.waiting()[0]).toMatchObject({ threadTs: JOURNEY_THREAD, parentWatchId: parent.id });
  });

  test("a parent in a day thread: the re-arm goes to the day's real thread, never the made-up one", async () => {
    const { deps, watches } = setup();
    const parent = watches.add({ channelId: DM, threadTs: DAY_THREAD, slackUserId: OWNER, note: "n", check: "", everyMs: 60_000, deadlineAt: Date.now() + 60_000, createdAt: Date.now(), createdBy: OWNER }, Date.now());
    watches.settle(parent.id, "fired", Date.now());
    const out = await run(deps, "watch --until 30m keep following", DAY_THREAD, fired({ watchId: parent.id, createdBy: OWNER, targets: [] }));
    expect(watches.waiting()[0]?.threadTs, out).toBe(DIGEST);
  });

  test("regression: the same PR watch armed three times in one thread leaves one waiting", async () => {
    const { deps, watches } = setup();
    await run(deps, `watch pr ${PR} tell Kai`, JOURNEY_THREAD);
    await run(deps, `watch pr ${PR} --until 8h tell Kai`, JOURNEY_THREAD);
    const out = await run(deps, `watch pr ${PR} --until 3d tell Kai`, JOURNEY_THREAD);
    expect(watches.waiting()).toHaveLength(1);
    expect(out).toContain("already waiting");
  });

  test("the same PR with a different job keeps both", async () => {
    const { deps, watches } = setup();
    await run(deps, `watch pr ${PR} deploy it`, JOURNEY_THREAD);
    await run(deps, `watch pr ${PR} tell Kai`, JOURNEY_THREAD);
    expect(watches.waiting()).toHaveLength(2);
  });

  test("`watch show <id>` reads one watch and arms nothing", async () => {
    const { deps, watches } = setup();
    await run(deps, `watch pr ${PR} tell Kai`, JOURNEY_THREAD);
    const id = watches.waiting()[0]!.id;
    const out = await run(deps, `watch show ${id}`, JOURNEY_THREAD);
    expect(out).toContain(`#${id}`);
    expect(out).toContain("tell Kai");
    expect(watches.waiting()).toHaveLength(1);
    expect(await run(deps, "watch show 999", JOURNEY_THREAD)).toContain("no watch #999");
    expect(watches.waiting()).toHaveLength(1);
  });
});

describe("rearmWatch keeps one copy of the job", () => {
  const T0 = 1_000_000_000_000;
  const check = "'bun' 'bin/orca-worker-wait.ts' 'ctx_abc123'";

  test("a lapsed worker watch re-armed while a copy of the job waits folds into it", () => {
    const watches = createWatchRepo(openDatabase(":memory:"));
    const lapsed = watches.add({ channelId: DM, threadTs: JOURNEY_THREAD, slackUserId: OWNER, note: "n", check, everyMs: 30_000, deadlineAt: T0 + 1, createdAt: T0 }, T0);
    watches.settle(lapsed.id, "expired", T0 + 1);
    const copy = watches.add({ channelId: DM, threadTs: JOURNEY_THREAD, slackUserId: OWNER, note: "n", check: `${check} '--past-wait=1'`, everyMs: 30_000, deadlineAt: T0 + 10, createdAt: T0 + 2 }, T0 + 2);
    expect(rearmWatch(watches, watches.get(lapsed.id)!, T0 + 3)).toBe(copy.id);
    expect(watches.waiting()).toHaveLength(1);
  });
});
