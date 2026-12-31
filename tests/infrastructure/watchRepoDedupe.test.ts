import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createWatchRepo, type NewWatch } from "../../src/infrastructure/db/watchRepo.ts";
import { mergeJobCheck, watchJobKey } from "../../src/domain/watch.ts";

// Bug #105: one job armed again and again in the same thread waited as several rows, each firing its own turn.
const OWNER = "U0OWNER0001";
const T0 = 1_000_000_000_000;
const PR_CHECK = "gh pr view 'https://github.com/acme/widgets/pull/2180' --json state -q .state | grep -qx MERGED";
const q = (args: string[]) => args.map((a) => `'${a}'`).join(" ");
const worker = (extra: string[] = []) => q(["bun", "/srv/bot/bin/orca-worker-wait.ts", "ctx_abc123", ...extra]);
const review = (extra: string[] = []) => q(["bun", "/srv/bot/bin/pr-review-wait.ts", "https://github.com/acme/widgets/pull/1", ...extra]);
const prw = (extra: string[] = []) => q(["bun", "/srv/bot/bin/pr-watch-wait.ts", "https://github.com/acme/widgets/pull/1", ...extra]);
const reply = (after: string, from = "U1") => `/srv/bot/bin/slack-wait.sh 'C1' '1700000000.000100' '${after}' '${from}' 'UBOT'`;
const base: NewWatch = { channelId: "D1", threadTs: "1700000000.000100", slackUserId: OWNER, note: "report the merge", check: PR_CHECK, everyMs: 60_000, deadlineAt: T0 + 3_600_000, createdAt: T0 };
const repo = () => createWatchRepo(openDatabase(":memory:"));

describe("watchJobKey: one job, whatever its re-arm-volatile arguments", () => {
  test("a worker watch differing only in its estimate and past-wait state is the same job; another dispatch is not", () => {
    const a = worker(["--est=7200000", "--est-due=1798614919511", "--est-seen=-:0:1798606279511", "--respawns=0"]);
    expect(watchJobKey(a)).toBe(watchJobKey(worker(["--past-wait=1798607285365"])));
    expect(watchJobKey(a)).not.toBe(watchJobKey(worker().replace("ctx_abc123", "ctx_other1")));
  });
  test("a review watch's --since/--seen and a reply watch's after-ts are not part of the job; the reply's --from is", () => {
    expect(watchJobKey(review(["--since=1", "--seen=abc"]))).toBe(watchJobKey(review(["--since=2"])));
    expect(watchJobKey(prw(["--since=1", "--seen=abc1234:0123456789ab"]))).toBe(watchJobKey(prw(["--since=2"])));
    expect(watchJobKey(prw())).not.toBe(watchJobKey(review()));
    expect(watchJobKey(reply("1700000001.000000"))).toBe(watchJobKey(reply("1700000500.000000")));
    expect(watchJobKey(reply("1"))).not.toBe(watchJobKey(reply("1", "U2")));
  });
  test("a raw shell check is its own key verbatim: a hand-written --since is never stripped", () => {
    const raw = (since: string) => `my-script.sh '--since=${since}'`;
    expect(watchJobKey(raw("1"))).not.toBe(watchJobKey(raw("2")));
    const fake = (since: string) => q(["bun", "/tmp/other.ts", `--since=${since}`]);
    expect(watchJobKey(fake("1"))).not.toBe(watchJobKey(fake("2")));
  });
});

describe("mergeJobCheck: the newer arm's check, never a step back", () => {
  test("respawns keep the maximum, whichever copy had it", () => {
    expect(mergeJobCheck(worker(["--respawns=2"]), worker(["--est=1", "--respawns=0"]))).toContain("'--respawns=2'");
    expect(mergeJobCheck(worker(["--respawns=2"]), worker(["--past-wait=5"]))).toContain("'--respawns=2'");
    expect(mergeJobCheck(worker(["--respawns=1"]), worker(["--respawns=3"]))).toContain("'--respawns=3'");
  });
  test("a review keeps the later --since and the known --seen head", () => {
    const merged = mergeJobCheck(review(["--since=50", "--seen=abc"]), review(["--since=10"]));
    expect(merged).toContain("'--since=50'");
    expect(merged).toContain("'--seen=abc'");
    expect(mergeJobCheck(review(["--seen=abc"]), review(["--seen=def"]))).toContain("'--seen=def'");
  });
  test("a pr watch keeps the EARLIER --since with its --seen, so a re-arm never skips what landed in between (bug #109)", () => {
    const followUp = prw(["--since=500", "--seen=abc1234:0123456789ab:1"]);
    expect(mergeJobCheck(followUp, prw(["--since=900"]))).toBe(prw(["--since=500", "--seen=abc1234:0123456789ab:1"]));
    expect(mergeJobCheck(prw(["--since=900"]), followUp)).toBe(followUp);
    expect(mergeJobCheck(prw(["--since=900", "--seen=def5678:ba9876543210"]), followUp)).toBe(followUp);
    expect(mergeJobCheck(prw(["--since=300", "--seen=def5678:ba9876543210"]), followUp)).toBe(prw(["--since=300", "--seen=def5678:ba9876543210"]));
  });
  test("a reply keeps the later after-ts", () => {
    expect(mergeJobCheck(reply("1700000500.000000"), reply("1700000001.000000"))).toBe(reply("1700000500.000000"));
  });
});

describe("WatchRepo.arm: one job in one thread waits once", () => {
  test("regression: three arms of one PR job in one thread leave one waiting row, updated in place", () => {
    const w = repo();
    const a = w.arm(base, T0);
    const b = w.arm({ ...base, deadlineAt: T0 + 8 * 3_600_000 }, T0 + 1_000);
    const c = w.arm({ ...base, deadlineAt: T0 + 3_600_000 }, T0 + 2_000);
    expect([b.merged, c.merged]).toEqual([true, true]);
    expect(w.waiting().map((x) => x.id)).toEqual([a.watch.id]);
    // The later deadline and the sooner next check win: re-arming never pushes the check out.
    expect(w.get(a.watch.id)).toMatchObject({ deadlineAt: T0 + 8 * 3_600_000, nextAt: T0 + 60_000 });
  });

  test("a re-armed worker watch folds into the earlier copy, its respawn count never going down", () => {
    const w = repo();
    const first = w.arm({ ...base, check: worker(["--est=7200000", "--respawns=2"]) }, T0);
    const next = w.arm({ ...base, check: worker(["--past-wait=123"]), parentWatchId: 9, createdBy: "" }, T0 + 60_000);
    expect(next).toMatchObject({ merged: true, watch: { id: first.watch.id } });
    expect(w.get(first.watch.id)!.check).toContain("'--past-wait=123'");
    expect(w.get(first.watch.id)!.check).toContain("'--respawns=2'");
  });

  test("the same check with another note is another job: both wait", () => {
    const w = repo();
    w.arm(base, T0);
    w.arm({ ...base, note: "ping Bob" }, T0);
    expect(w.waiting()).toHaveLength(2);
  });

  test("another thread, channel, setter, creator or job is not a duplicate", () => {
    const w = repo();
    w.arm(base, T0);
    w.arm({ ...base, threadTs: "1700000000.000200" }, T0);
    w.arm({ ...base, channelId: "C2" }, T0);
    w.arm({ ...base, slackUserId: "U0PAL000001" }, T0);
    w.arm({ ...base, createdBy: OWNER }, T0);
    w.arm({ ...base, check: PR_CHECK.replace("2180", "2181") }, T0);
    expect(w.waiting()).toHaveLength(6);
  });

  test("a watch with no grant never touches the owner's granted one", () => {
    const w = repo();
    const granted = w.arm({ ...base, createdBy: OWNER, writeTargets: [{ channel: "C0TEAM00001" }], parentWatchId: 3 }, T0);
    w.arm(base, T0 + 1_000);
    expect(w.waiting()).toHaveLength(2);
    expect(w.get(granted.watch.id)).toMatchObject({ createdBy: OWNER, parentWatchId: 3, writeTargets: [{ channel: "C0TEAM00001" }] });
  });

  test("folding never narrows a grant, and keeps the chain parent, counters and owner-DM state", () => {
    const w = repo();
    const first = w.arm({ ...base, createdBy: OWNER, writeTargets: [{ channel: "C0TEAM00001" }], parentWatchId: 3, alerted: true }, T0);
    w.reschedule(first.watch.id, T0 + 120_000, T0 + 60_000, "boom");
    w.arm({ ...base, createdBy: OWNER, writeTargets: [{ channel: "C0TEAM00002" }], parentWatchId: 7 }, T0 + 90_000);
    const kept = w.get(first.watch.id)!;
    expect(kept.writeTargets).toEqual([{ channel: "C0TEAM00001" }, { channel: "C0TEAM00002" }]);
    expect(kept).toMatchObject({ parentWatchId: 3, attempts: 1, errors: 1, alert: "sent" });
    expect(w.waiting()).toHaveLength(1);
  });

  test("an alerted re-arm marks the twin's owner DM as sent, and never drops one still owed", () => {
    const w = repo();
    const plain = w.arm(base, T0).watch;
    w.arm({ ...base, alerted: true }, T0 + 1);
    expect(w.get(plain.id)?.alert).toBe("sent");
    const other = w.arm({ ...base, note: "another job" }, T0).watch;
    w.setAlert(other.id, "held:turn-failed");
    w.arm({ ...base, note: "another job", alerted: true }, T0 + 1);
    expect(w.get(other.id)?.alert).toBe("held:turn-failed");
  });

  test("a critical successor is never lost to a plain duplicate, and the newer --of wins", () => {
    const w = repo();
    const crit = w.arm({ ...base, createdBy: OWNER, critical: true, successorOf: 41 }, T0);
    w.arm({ ...base, createdBy: OWNER }, T0 + 1_000);
    expect(w.get(crit.watch.id)).toMatchObject({ critical: true, successorOf: 41 });
    expect(w.hasCriticalSuccessor(41)).toBe(true);
    w.arm({ ...base, createdBy: OWNER, critical: true, successorOf: 42 }, T0 + 2_000);
    expect(w.hasCriticalSuccessor(42)).toBe(true);
    expect(w.waiting()).toHaveLength(1);
  });

  test("plain timers are never folded: two reminders in one thread are two jobs", () => {
    const w = repo();
    w.arm({ ...base, check: "" }, T0);
    w.arm({ ...base, check: "" }, T0);
    expect(w.waiting()).toHaveLength(2);
  });

  test("a row that already ended is not a twin", () => {
    const w = repo();
    const a = w.arm(base, T0);
    w.settle(a.watch.id, "fired", T0 + 1);
    expect(w.arm(base, T0 + 2).merged).toBe(false);
  });

  test("two connections arming the same job one after the other still leave one row (no check-then-act gap)", () => {
    const dir = mkdtempSync(join(tmpdir(), "watch-dedupe-"));
    try {
      const path = join(dir, "bot.db");
      const one = createWatchRepo(openDatabase(path));
      const two = createWatchRepo(openDatabase(path));
      one.arm(base, T0);
      two.arm(base, T0 + 1);
      one.arm(base, T0 + 2);
      expect(two.waiting()).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
