/**
 * Bug #120: a review ping from a re-armed `watch pr` turn was refused (`channel_not_allowed`) in the review channel, so it went to
 * `write-target` and the owner had to approve a routine ping. Bug #119 removed the old review-ping default grant, so the only scope
 * a watch has is what its owner named (`--to`). This guards that a `watch pr` re-armed from a watch turn (by the turn itself, or by
 * the watcher's follow-up) keeps exactly the owner watch's `--to` scope: the ping into that channel passes the proxy, and nothing the
 * owner watch did not hold is ever gained.
 */
import { OFFLINE_PRICES } from "../../src/domain/workerUsage.ts";
import { describe, expect, test } from "bun:test";
import { dispatchCommand } from "../../src/application/commands.ts";
import { createWatchRepo, type WatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createWatcher } from "../../src/application/watcher.ts";
import { rearmWatch } from "../../src/application/coordinator.ts";
import { createSlackProxy } from "../../src/application/slackProxy.ts";
import { createSlackTickets, slackTicketContext } from "../../src/application/slackTickets.ts";
import type { WatchGrant } from "../../src/domain/writeTargets.ts";
import { OWNER, actor, build } from "./commandsFixture.ts";

const REVIEW = "C0REVIEW001";
const OTHER = "C0OTHER0001";
const PR = "https://github.com/acme/app/pull/9";
const PING = `<@U0REVIEW0001> review ${PR}`;
const SEEN = `${"c".repeat(40)}:0123456789ab:1`;
const CHANGED = `pr watch ${PR} changed: CI is green\npr watch now: open, CI green\npr watch since=1000500000000 seen=${SEEN}`;

const ownerTurn = { threadTs: "9.9", fromBrainRun: true, ownerTurn: { named: [] } };
const firedTurn = (grant: WatchGrant) => ({ threadTs: "9.9", fromBrainRun: true, firedByWatch: true, watchGrant: grant });

/** The owner's own turn sets `watch pr --to <review channel>`; returns the repo, the row, and a clock. */
const ownerWatch = async () => {
  const watches = createWatchRepo(openDatabase(":memory:"));
  const deps = { ...build(), watches };
  const out = await dispatchCommand(deps, actor(), "C1", `watch --to ${REVIEW} pr ${PR} when CI is green ping a reviewer`, ownerTurn);
  expect(out).toContain("following it until it is merged or closed");
  const [w] = watches.waiting();
  expect(w).toMatchObject({ createdBy: OWNER, writeTargets: [{ channel: REVIEW }] });
  return { watches, deps, parent: w! };
};

/** Fires every due watch once, wired like `watchWiring.ts` (the `watch pr` follow-up through `rearmWatch`); returns the turns' grants. */
const fireAll = async (watches: WatchRepo, at: number) => {
  const grants: (WatchGrant | undefined)[] = [];
  const watcher = createWatcher({
    prices: () => OFFLINE_PRICES,
    watches,
    clock: () => at,
    check: async () => ({ code: 0, output: CHANGED }),
    runTurn: async (r) => void grants.push(r.watchGrant),
    say: async () => {},
    follow: (fw, check) => rearmWatch(watches, fw, at, { check, deadlineAt: fw.deadlineAt }),
  });
  await watcher.tick();
  return grants;
};

/** A proxy with a fake Slack, and a ticket for a watch-fired turn run as the owner holding `grant`. */
const proxyFor = (grant: WatchGrant) => {
  const sent: string[] = [];
  const tickets = createSlackTickets(() => 0);
  const proxy = createSlackProxy({
    tickets,
    botToken: "xoxb-bot",
    log: () => {},
    fetchFn: (async (url: string | URL | Request) => {
      sent.push(String(url));
      return Response.json({ ok: true, ts: "5.5", channel: REVIEW });
    }) as typeof fetch,
  });
  const ticket = tickets.issue(slackTicketContext({ actor: OWNER, kind: "chat", channel: "C1", threadTs: "9.9", watchGrant: grant }, "run-1", OWNER)!);
  const post = async (channel: string) => {
    const res = await proxy.call({ ticket, method: "chat.postMessage", params: { channel, text: PING } });
    return res;
  };
  return { sent, post };
};

describe("a re-armed watch pr keeps the owner watch's --to scope (bug #120)", () => {
  test("the watcher's follow-up: its fired turn posts the review ping into the --to channel, no channel_not_allowed", async () => {
    const { watches, parent } = await ownerWatch();
    const first = await fireAll(watches, parent.nextAt);
    expect(first).toEqual([{ watchId: parent.id, createdBy: OWNER, targets: [{ channel: REVIEW }] }]);
    const [follow] = watches.waiting();
    expect(follow).toMatchObject({ createdBy: OWNER, writeTargets: [{ channel: REVIEW }], parentWatchId: parent.id });

    const second = await fireAll(watches, follow!.nextAt);
    expect(second).toEqual([{ watchId: follow!.id, createdBy: OWNER, targets: [{ channel: REVIEW }] }]);
    const { sent, post } = proxyFor(second[0]!);
    const res = await post(REVIEW);
    expect(res.status).toBe(200);
    expect(res.body).not.toContain("channel_not_allowed");
    expect(sent).toEqual(["https://slack.com/api/chat.postMessage"]);
  });

  test("the turn's own re-arm: `watch pr` inside the fired turn inherits the same scope, and its fire may ping", async () => {
    const { watches, deps, parent } = await ownerWatch();
    const [grant] = await fireAll(watches, parent.nextAt);
    const out = await dispatchCommand(deps, actor(), "C1", `watch pr ${PR} keep following, ping a reviewer when green`, firedTurn(grant!));
    expect(out).toContain(`inherited from watch #${parent.id}`);
    const rows = watches.waiting();
    expect(rows.length).toBeGreaterThan(0);
    for (const w of rows) expect(w).toMatchObject({ createdBy: OWNER, writeTargets: [{ channel: REVIEW }] });

    const last = rows.at(-1)!;
    const { sent, post } = proxyFor({ watchId: last.id, createdBy: last.createdBy, targets: last.writeTargets });
    expect((await post(REVIEW)).status).toBe(200);
    expect(sent).toHaveLength(1);
  });

  test("a re-arm gains no channel the owner watch did not have: --to elsewhere is refused, and a post there is channel_not_allowed", async () => {
    const { watches, deps, parent } = await ownerWatch();
    const [grant] = await fireAll(watches, parent.nextAt);
    const before = watches.waiting().map((w) => w.id);
    const out = await dispatchCommand(deps, actor(), "C1", `watch --to ${OTHER} pr ${PR} ping over there`, firedTurn(grant!));
    expect(out).toContain("can only narrow");
    expect(watches.waiting().map((w) => w.id)).toEqual(before);
    // links named in the turn's text add nothing either
    await dispatchCommand(deps, actor(), "C1", `watch pr ${PR} and post in <#${OTHER}|other>`, firedTurn(grant!));
    for (const w of watches.waiting()) expect(w.writeTargets).toEqual([{ channel: REVIEW }]);

    const [follow] = watches.waiting();
    const { sent, post } = proxyFor({ watchId: follow!.id, createdBy: follow!.createdBy, targets: follow!.writeTargets });
    const res = await post(OTHER);
    expect(res.status).toBe(403);
    expect(res.body).toContain("channel_not_allowed");
    expect(sent).toEqual([]);
  });

  test("an owner watch with no --to re-arms with no targets: the review ping is refused, as bug #119 chose", async () => {
    const watches = createWatchRepo(openDatabase(":memory:"));
    const deps = { ...build(), watches };
    await dispatchCommand(deps, actor(), "C1", `watch pr ${PR} ping a reviewer when green`, ownerTurn);
    const [parent] = watches.waiting();
    await fireAll(watches, parent!.nextAt);
    const [follow] = watches.waiting();
    expect(follow).toMatchObject({ createdBy: OWNER, writeTargets: [], parentWatchId: parent!.id });
    const { sent, post } = proxyFor({ watchId: follow!.id, createdBy: OWNER, targets: [] });
    expect((await post(REVIEW)).status).toBe(403);
    expect(sent).toEqual([]);
  });
});
