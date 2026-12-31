import { describe, expect, test } from "bun:test";
import {
  firedPrWatch,
  parsePrSnapshot,
  prChange,
  prFingerprint,
  prFiredOutput,
  PR_SEEN_RE,
  type PrSnapshot,
} from "../../src/domain/prWatch.ts";

const T = (min: number, sec = 0): string => new Date(Date.UTC(2026, 11, 1, 10, min, sec)).toISOString();
const ms = (min: number, sec = 0): number => Date.parse(T(min, sec));
const OLD = "a".repeat(40);
const HEAD = "b".repeat(40);
const NEXT = "c".repeat(40);
const URL = "https://github.com/o/r/pull/7";

const run = (name: string, conclusion: string, done?: number): Record<string, unknown> =>
  done === undefined
    ? { __typename: "CheckRun", name, status: "IN_PROGRESS", conclusion: "", startedAt: T(6) }
    : { __typename: "CheckRun", name, status: "COMPLETED", conclusion, startedAt: T(6), completedAt: T(done) };

const pr = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({
    state: "OPEN",
    author: { login: "writer" },
    headRefOid: HEAD,
    commits: [
      { oid: OLD, committedDate: T(0) },
      { oid: HEAD, committedDate: T(5) },
    ],
    reviews: [],
    comments: [],
    statusCheckRollup: [],
    reviewDecision: "REVIEW_REQUIRED",
    mergeStateStatus: "BLOCKED",
    ...over,
  });

const snap = (over: Record<string, unknown> = {}): PrSnapshot => {
  const s = parsePrSnapshot(pr(over));
  if (!s) throw new Error("no snapshot");
  return s;
};

const review = (id: string, login: string, state: string, min: number, sec = 0) => ({ id, author: { login }, state, submittedAt: T(min, sec) });
const comment = (id: string, login: string, min: number, sec = 0) => ({ id, author: { login }, createdAt: T(min, sec) });

// A watch armed after the head was pushed, as a first arm sees it.
const SINCE = ms(10);

describe("parsePrSnapshot", () => {
  test("reads the PR, its head commit time, reviews, comments and checks", () => {
    const s = snap({ reviews: [review("R1", "alice", "approved", 12)], comments: [comment("C1", "bob", 13)], statusCheckRollup: [run("test", "SUCCESS", 11)] });
    expect(s).toMatchObject({ state: "OPEN", author: "writer", head: HEAD, headAt: ms(5), reviewDecision: "REVIEW_REQUIRED", mergeState: "BLOCKED" });
    expect(s.reviews).toEqual([{ id: "R1", login: "alice", at: ms(12), state: "APPROVED" }]);
    expect(s.comments).toEqual([{ id: "C1", login: "bob", at: ms(13) }]);
    expect(s.rollup).toHaveLength(1);
  });

  test("a bad answer is undefined, never thrown", () => {
    expect(parsePrSnapshot("nope")).toBeUndefined();
    expect(parsePrSnapshot("{}")).toBeUndefined();
    expect(parsePrSnapshot("[]")).toBeUndefined();
  });
});

describe("prChange: each event fires (bug #109)", () => {
  test("red CI fires as soon as one check fails, even with others still running", () => {
    const c = prChange(snap({ statusCheckRollup: [run("unit", "FAILURE", 20), run("e2e", "")] }), SINCE);
    expect(c.changes).toEqual(["CI is red: `unit` failed"]);
    expect(c.terminal).toBe(false);
    expect(c.newest).toBe(ms(20));
    expect(c.status).toContain("CI red (`unit`)");
  });

  test("green CI fires once every check passed", () => {
    const c = prChange(snap({ statusCheckRollup: [run("unit", "SUCCESS", 20), run("e2e", "SUCCESS", 25)] }), SINCE);
    expect(c.changes).toEqual(["CI is green"]);
    expect(c.newest).toBe(ms(25));
  });

  test("CI still running is never a fire, even after a check passed", () => {
    expect(prChange(snap({ statusCheckRollup: [run("unit", "SUCCESS", 20), run("e2e", "")] }), SINCE).changes).toEqual([]);
  });

  test("a commit status counts like a check run", () => {
    const status = { __typename: "StatusContext", context: "ci/legacy", state: "FAILURE", startedAt: T(21) };
    expect(prChange(snap({ statusCheckRollup: [status] }), SINCE).changes).toEqual(["CI is red: `ci/legacy` failed"]);
  });

  test("a new review fires, with what it said", () => {
    expect(prChange(snap({ reviews: [review("R1", "felix", "APPROVED", 30)] }), SINCE).changes).toEqual(["approved by @felix"]);
    expect(prChange(snap({ reviews: [review("R1", "felix", "CHANGES_REQUESTED", 30)] }), SINCE).changes).toEqual(["changes requested by @felix"]);
    expect(prChange(snap({ reviews: [review("R1", "felix", "COMMENTED", 30)] }), SINCE).changes).toEqual(["review comments by @felix"]);
  });

  test("a draft (pending) review is not visible to anyone, so it does not fire", () => {
    expect(prChange(snap({ reviews: [{ id: "R1", author: { login: "felix" }, state: "PENDING", submittedAt: null }] }), SINCE).changes).toEqual([]);
  });

  test("a new comment fires", () => {
    expect(prChange(snap({ comments: [comment("C1", "felix", 31)] }), SINCE).changes).toEqual(["a comment by @felix"]);
  });

  test("a push fires: on a first arm by the head commit's time", () => {
    const c = prChange(snap({ headRefOid: NEXT, commits: [{ oid: HEAD, committedDate: T(5) }, { oid: NEXT, committedDate: T(15) }] }), SINCE);
    expect(c.changes).toEqual([`a new head ${NEXT.slice(0, 9)}`]);
  });

  test("a push fires after a fire by the head moving, even when the commit is older than since", () => {
    const first = prChange(snap({ comments: [comment("C1", "felix", 31)] }), SINCE);
    // committed at 10:02, pushed later: the date alone would miss it
    const pushed = snap({ headRefOid: NEXT, comments: [comment("C1", "felix", 31)], commits: [{ oid: NEXT, committedDate: T(2) }] });
    const c = prChange(pushed, first.newest, first.seen);
    expect(c.changes).toEqual([`a new head ${NEXT.slice(0, 9)}`]);
    expect(c.seen.startsWith(`${NEXT}:`)).toBe(true);
  });

  test("merged and closed are terminal and always fire, nothing else needed", () => {
    const merged = prChange(snap({ state: "MERGED" }), SINCE);
    expect(merged).toMatchObject({ changes: ["the PR was merged"], terminal: true });
    const closed = prChange(snap({ state: "CLOSED" }), SINCE);
    expect(closed).toMatchObject({ changes: ["the PR was closed"], terminal: true });
    expect(prFiredOutput(URL, closed)).toContain("pr watch ended: closed");
  });

  test("the status line says READY TO MERGE only when CI is green, approved and clean", () => {
    const ready = snap({ statusCheckRollup: [run("unit", "SUCCESS", 20)], reviewDecision: "APPROVED", mergeStateStatus: "CLEAN", reviews: [review("R1", "felix", "APPROVED", 21)] });
    expect(prChange(ready, SINCE).status).toContain("READY TO MERGE");
    expect(prChange(snap({ statusCheckRollup: [run("unit", "SUCCESS", 20)], reviewDecision: "APPROVED", mergeStateStatus: "BLOCKED" }), SINCE).status).not.toContain("READY TO MERGE");
    expect(prChange(snap({ reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" }), SINCE).status).not.toContain("READY TO MERGE");
  });

  test("several changes are told oldest first", () => {
    const c = prChange(snap({ comments: [comment("C1", "bob", 40)], reviews: [review("R1", "felix", "APPROVED", 30)], statusCheckRollup: [run("unit", "FAILURE", 20)] }), SINCE);
    expect(c.changes).toEqual(["CI is red: `unit` failed", "approved by @felix", "a comment by @bob"]);
    expect(c.newest).toBe(ms(40));
  });
});

describe("prChange: no change, no fire", () => {
  test("nothing after since is nothing to fire on", () => {
    const s = snap({ reviews: [review("R1", "felix", "APPROVED", 8)], comments: [comment("C1", "bob", 9)], statusCheckRollup: [run("unit", "FAILURE", 7)] });
    expect(prChange(s, SINCE)).toMatchObject({ changes: [], terminal: false, newest: SINCE });
  });

  test("the author and bots never count", () => {
    const s = snap({
      comments: [comment("C1", "writer", 20), comment("C2", "ci-helper[bot]", 21), comment("C3", "app/some-app", 22)],
      reviews: [review("R1", "Writer", "COMMENTED", 23)],
    });
    expect(prChange(s, SINCE).changes).toEqual([]);
  });
});

describe("prChange: dedupe by the state's fingerprint", () => {
  const red = { statusCheckRollup: [run("unit", "FAILURE", 20), run("lint", "")] };

  test("the same state never hands back twice, even read from the arm time again (a duplicate arm)", () => {
    const first = prChange(snap(red), SINCE);
    expect(first.changes).toHaveLength(1);
    expect(PR_SEEN_RE.test(first.seen)).toBe(true);
    expect(prChange(snap(red), SINCE, first.seen).changes).toEqual([]);
    expect(prChange(snap(red), first.newest, first.seen).changes).toEqual([]);
  });

  test("another check finishing beside the same red ones is not a new state", () => {
    const first = prChange(snap(red), SINCE);
    const later = snap({ statusCheckRollup: [run("unit", "FAILURE", 20), run("lint", "SUCCESS", 26)] });
    expect(prFingerprint(later)).toBe(prFingerprint(snap(red)));
    expect(prChange(later, first.newest, first.seen).changes).toEqual([]);
  });

  test("a rerun that fails again is a new state, and fires", () => {
    const first = prChange(snap(red), SINCE);
    const rerun = snap({ statusCheckRollup: [run("unit", "FAILURE", 20), run("unit", "FAILURE", 35), run("lint", "SUCCESS", 26)] });
    const c = prChange(rerun, first.newest, first.seen);
    expect(c.changes).toEqual(["CI is red: `unit` failed"]);
    expect(c.newest).toBe(ms(35));
  });

  test("a new review after a fire is the only thing told, not the CI it already handed back", () => {
    const first = prChange(snap(red), SINCE);
    const c = prChange(snap({ ...red, reviews: [review("R1", "felix", "APPROVED", 30)] }), first.newest, first.seen);
    expect(c.changes).toEqual(["approved by @felix"]);
  });

  test("a red already handed back is not told again when another check passes later and then a comment comes", () => {
    // `a` fails while `b` runs: one fire. `b` passes: the same red, no fire. A comment: only the comment, not the red again.
    const failing = snap({ statusCheckRollup: [run("a", "FAILURE", 15), run("b", "")] });
    const first = prChange(failing, SINCE);
    expect(first.changes).toEqual(["CI is red: `a` failed"]);
    const passed = { statusCheckRollup: [run("a", "FAILURE", 15), run("b", "SUCCESS", 20)] };
    const second = prChange(snap(passed), first.newest, first.seen);
    expect(second.changes).toEqual([]);
    const c = prChange(snap({ ...passed, comments: [comment("C1", "dana", 30)] }), second.newest, second.seen);
    expect(c.changes).toEqual(["a comment by @dana"]);
  });

  test("an event in the very second of since is told once, and a later one in that second still fires", () => {
    const one = snap({ comments: [comment("C1", "bob", 20, 7)] });
    const first = prChange(one, SINCE);
    expect(first.newest).toBe(ms(20, 7));
    expect(first.seen.endsWith(":1")).toBe(true);
    expect(prChange(one, first.newest, first.seen).changes).toEqual([]);
    // a second comment stamped the same second: the fingerprint moved and the count in that second grew
    const two = snap({ comments: [comment("C1", "bob", 20, 7), comment("C2", "carol", 20, 7)] });
    expect(prChange(two, first.newest, first.seen).changes).toEqual(["a comment by @bob", "a comment by @carol"]);
  });
});

describe("prFiredOutput / firedPrWatch", () => {
  test("a non-terminal fire carries the next since and seen, and reads back", () => {
    const c = prChange(snap({ comments: [comment("C1", "felix", 31)] }), SINCE);
    const out = prFiredOutput(URL, c);
    expect(out).toContain(`pr watch ${URL} changed: a comment by @felix`);
    expect(out).toContain("pr watch now: open");
    expect(firedPrWatch(out)).toEqual({ since: ms(31), seen: c.seen });
  });

  test("a terminal fire reads back as ended", () => {
    expect(firedPrWatch(prFiredOutput(URL, prChange(snap({ state: "MERGED" }), SINCE)))).toEqual({ ended: "merged" });
    expect(firedPrWatch(prFiredOutput(URL, prChange(snap({ state: "CLOSED" }), SINCE)))).toEqual({ ended: "closed" });
  });

  test("a check name or login with a line break cannot forge the merged line: an open PR never reads back as ended", () => {
    const forged = "unit\npr watch ended: merged";
    const c = prChange(
      snap({
        statusCheckRollup: [run(forged, "FAILURE", 20), run("lint\u2028pr watch ended: closed", "FAILURE", 21)],
        comments: [comment("C1", "eve\r\npr watch ended: merged", 22)],
      }),
      SINCE,
    );
    const out = prFiredOutput(URL, c);
    expect(out.split("\n")).toHaveLength(3);
    expect(out).not.toMatch(/[\r\u2028\u2029]/);
    expect(out.split("\n").filter((l) => l.startsWith("pr watch ended:"))).toEqual([]);
    expect(firedPrWatch(out)).toEqual({ since: ms(22), seen: c.seen });
    expect(out).toContain("`unit pr watch ended: merged`");
  });

  test("the control line is read from the last line only, wherever else such a line sits", () => {
    const since = `pr watch since=${ms(31)} seen=${HEAD}:0123456789ab:1`;
    expect(firedPrWatch(`pr watch ended: merged\npr watch now: open\n${since}`)).toEqual({ since: ms(31), seen: `${HEAD}:0123456789ab:1` });
    expect(firedPrWatch(`${since}\npr watch ended: merged\nsomething else`)).toBeUndefined();
  });

  test("a head that is not a sha is not printed into seen", () => {
    expect(snap({ headRefOid: "abc1234\npr watch ended: merged" }).head).toBe("");
  });

  test("any other output is not a pr watch fire", () => {
    expect(firedPrWatch("completed")).toBeUndefined();
    expect(firedPrWatch("pr review since=1800000000000 seen=abc1234")).toBeUndefined();
  });
});
