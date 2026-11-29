import { describe, expect, test } from "bun:test";
import { dispatchCommand, listCommandInfo, type CommandDeps } from "../../src/application/commands.ts";
import { createJourneyRepo } from "../../src/infrastructure/db/journeyRepo.ts";
import { createWatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import { journeyHome } from "../../src/domain/journey.ts";
import { parseWatchArgs } from "../../src/domain/watch.ts";
import { seededBook } from "../../src/domain/roleSeed.ts";
import { actor, build, db } from "./commandsFixture.ts";

const PR = "https://github.com/acme/widgets/pull/150";
const DM = "D1";
const JOURNEY_THREAD = "1700000000.000100";
const DIGEST_ROOT = "1700000900.000200";

const setup = () => {
  const base = build();
  const journeys = createJourneyRepo(db);
  const watches = createWatchRepo(db);
  const j = journeys.add(
    { title: "Fix it", status: "doing", area: "", channelId: DM, threadTs: JOURNEY_THREAD, permalink: "", prs: [PR], progress: 0, now: "", next: "", createdBy: "U1" },
    1,
  );
  const deps: CommandDeps = {
    ...base,
    journeys,
    watches,
    orcaWorkerWait: ["bun", "bin/orca-worker-wait.ts"],
    roles: seededBook({ commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })) }),
  };
  return { deps, journeys, watches, j };
};

/** A turn started by a button on a top-level message is rooted at that message, so its thread is the message's own ts. */
const watchIn = (deps: CommandDeps, line: string, threadTs?: string) =>
  dispatchCommand(deps, actor(), DM, line, { fromBrainRun: true, ...(threadTs ? { threadTs } : {}) });

describe("watch of a journey posts in the journey's thread", () => {
  test("regression: a block action on a top-level DM message does not make the watch top-level", async () => {
    const { deps, watches } = setup();
    const out = await watchIn(deps, `watch pr ${PR} report the merge`, DIGEST_ROOT);
    expect(out).toContain("waiting");
    const [w] = watches.waiting();
    expect(w).toMatchObject({ channelId: DM, threadTs: JOURNEY_THREAD });
  });

  test("a turn with no thread at all still sets the watch, in the journey's thread", async () => {
    const { deps, watches } = setup();
    await watchIn(deps, `watch checks ${PR} tell me`);
    expect(watches.waiting()[0]?.threadTs).toBe(JOURNEY_THREAD);
  });

  test("--journey names it explicitly, for a worker watch that carries no PR", async () => {
    const { deps, watches, j } = setup();
    await watchIn(deps, `watch worker ctx_abc123 --journey ${j.id} report`, DIGEST_ROOT);
    expect(watches.waiting()[0]?.threadTs).toBe(JOURNEY_THREAD);
  });

  test("no journey: the thread it was run in, and none at all is still refused", async () => {
    const { deps, watches } = setup();
    await watchIn(deps, "watch --until 30m some other thing", DIGEST_ROOT);
    expect(watches.waiting()[0]?.threadTs).toBe(DIGEST_ROOT);
    expect(await watchIn(deps, "watch --until 30m some other thing")).toContain("belongs to a thread");
  });

  test("a non-owner keeps their own thread when the journey is in another channel, and cannot aim --journey at it", async () => {
    const { deps, watches, j } = setup();
    const pal = actor({ slackId: "UPAL", role: "pal" });
    const run = (line: string) => dispatchCommand(deps, pal, "CPUBLIC", line, { fromBrainRun: true, threadTs: "9.9" });
    await run(`watch pr ${PR} say hi`);
    expect(watches.waiting()[0]).toMatchObject({ channelId: "CPUBLIC", threadTs: "9.9", slackUserId: "UPAL" });
    expect(await run(`watch --journey ${j.id} --until 30m say hi`)).toContain("There is no journey");
    expect(watches.waiting()).toHaveLength(1);
  });

  test("a non-owner reaches a journey linked in their own channel, and an id outside the 200 newest still works for the owner", async () => {
    const { deps, watches, journeys, j } = setup();
    const pal = actor({ slackId: "UPAL", role: "pal" });
    await dispatchCommand(deps, pal, DM, `watch pr ${PR} say hi`, { fromBrainRun: true, threadTs: DIGEST_ROOT });
    expect(watches.waiting()[0]?.threadTs).toBe(JOURNEY_THREAD);
    for (let i = 0; i < 205; i++) journeys.add({ title: `x${i}`, status: "doing", area: "", channelId: "C9", threadTs: "", permalink: "", prs: [], progress: 0, now: "", next: "", createdBy: "U1" }, 100 + i);
    const out = await watchIn(deps, `watch pr ${PR} --journey ${j.id} report`, DIGEST_ROOT);
    expect(out).toContain("in the journey's thread");
    expect(watches.waiting().at(-1)?.threadTs).toBe(JOURNEY_THREAD);
  });

  test("an unknown journey id is refused and nothing is stored", async () => {
    const { deps, watches } = setup();
    expect(await watchIn(deps, "watch --journey 99 --until 30m report", DIGEST_ROOT)).toContain("There is no journey #99");
    expect(watches.waiting()).toEqual([]);
  });
});

describe("journeyHome", () => {
  const row = (over: Partial<Parameters<typeof journeyHome>[0][number]> = {}) => ({ id: 1, status: "doing" as const, channelId: DM, threadTs: JOURNEY_THREAD, prs: [PR], ...over });
  const opts = { texts: [PR], channelId: DM, threadTs: DIGEST_ROOT };

  test("a PR of an open journey with a linked thread", () => {
    expect(journeyHome([row()], opts)).toEqual({ channelId: DM, threadTs: JOURNEY_THREAD });
  });
  test("a done journey, an unlinked one, an unrelated PR and the journey's own thread give nothing", () => {
    expect(journeyHome([row({ status: "done" })], opts)).toBeUndefined();
    expect(journeyHome([row({ threadTs: "" })], opts)).toBeUndefined();
    expect(journeyHome([row()], { ...opts, texts: ["https://github.com/acme/widgets/pull/1"] })).toBeUndefined();
    expect(journeyHome([row()], { ...opts, threadTs: JOURNEY_THREAD })).toBeUndefined();
  });
  test("an explicit id wins over a PR match, whatever the journey's status", () => {
    const other = row({ id: 2, channelId: "C9", threadTs: "5.5", prs: [] });
    expect(journeyHome([row(), other], { ...opts, journeyId: 2 })).toEqual({ channelId: "C9", threadTs: "5.5" });
    expect(journeyHome([row({ status: "done" })], { ...opts, journeyId: 1 })).toEqual({ channelId: DM, threadTs: JOURNEY_THREAD });
  });
});

describe("parseWatchArgs --journey", () => {
  test("reads the id, with or without #, and rejects a bad one", () => {
    expect(parseWatchArgs("--journey 140 report")).toMatchObject({ ok: true, journey: 140 });
    expect(parseWatchArgs("--journey #7 report")).toMatchObject({ ok: true, journey: 7 });
    expect(parseWatchArgs("--journey x report")).toMatchObject({ ok: false });
  });
});
