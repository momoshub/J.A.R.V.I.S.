import { describe, expect, test } from "bun:test";
import { OFFLINE_PRICES, workerUsage, workerUsageLine } from "../../src/domain/workerUsage.ts";
import {
  DEFAULT_EVERY_MS,
  capReachedMessage,
  gaveUpMessage,
  hitMaxCap,
  humanDuration,
  MAX_DEADLINE_MS,
  MIN_EVERY_MS,
  parseDuration,
  parseWatchArgs,
  workerClock,
  criticalAlertText,
  criticalRearmEveryMs,
  criticalTimeoutEveryMs,
  isCheckTimeout,
  heldAlert,
  readHeldAlert,
  QUIET_RULES,
  readyMessage,
  builtinCheck,
  criticalNote,
  expiryReason,
  withPrState,
  currentCheck,
  shellQuote,
  orcaWorkerEvent,
  WORKER_IDLE_MS,
  IDLE_DETAIL_PREFIX,
  SHELL_IDLE_MS,
  workerEventLine,
  WORKER_EVERY_MS,
  WORKER_DEADLINE_MS, stoppedDispatchIds, watchesWorker } from "../../src/domain/watch.ts";

describe("parseDuration", () => {
  test("the shapes people type", () => {
    expect(parseDuration("30s")).toBe(30_000);
    expect(parseDuration("2m")).toBe(120_000);
    expect(parseDuration("1h")).toBe(3_600_000);
    expect(parseDuration("5")).toBe(300_000); // a bare number is minutes
    expect(parseDuration("90 sec")).toBe(90_000);
    expect(parseDuration("1d")).toBe(86_400_000);
    expect(parseDuration("30d")).toBe(MAX_DEADLINE_MS);
    expect(parseDuration("2 days")).toBe(172_800_000);
    expect(parseDuration("1.5day")).toBe(129_600_000);
  });

  test("nonsense is nonsense", () => {
    expect(parseDuration("soon")).toBeUndefined();
    expect(parseDuration("0m")).toBeUndefined();
    expect(parseDuration("-5m")).toBeUndefined();
    expect(parseDuration("")).toBeUndefined();
  });
});

describe("parseWatchArgs", () => {
  test("the real case: poll a build, then promote", () => {
    const a = parseWatchArgs(
      "--every 1m --until 45m promote be US then SG -- gh run view 123 --json status -q .status | grep -q completed",
    );
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.everyMs).toBe(60_000);
    expect(a.deadlineMs).toBe(45 * 60_000);
    expect(a.note).toBe("promote be US then SG");
    // the predicate survives its pipes and flags intact
    expect(a.check).toBe("gh run view 123 --json status -q .status | grep -q completed");
  });

  test("no predicate is a plain timer, which is still useful", () => {
    const a = parseWatchArgs("--until 10m check the build again");
    expect(a.ok && a.check).toBe("");
    expect(a.ok && a.note).toBe("check the build again");
  });

  test("defaults are sane when nothing is said", () => {
    const a = parseWatchArgs("promote it");
    expect(a.ok && a.everyMs).toBe(DEFAULT_EVERY_MS);
  });

  test("it refuses to spin", () => {
    const a = parseWatchArgs("--every 1s do it");
    expect(a.ok).toBe(false);
    expect(!a.ok && a.error).toContain("fastest");
  });

  test("it refuses to wait forever", () => {
    const a = parseWatchArgs("--until 31d do it");
    expect(a.ok).toBe(false);
    expect(!a.ok && a.error).toContain("at most");
  });

  test("checking once after giving up is caught", () => {
    const a = parseWatchArgs("--every 30m --until 5m do it");
    expect(a.ok).toBe(false);
    expect(!a.ok && a.error).toContain("already given up");
  });

  test("a watch with nothing to do afterwards is pointless", () => {
    expect(parseWatchArgs("--every 1m").ok).toBe(false);
    expect(parseWatchArgs("-- gh run view 1").ok).toBe(false);
  });

  test("a dangling separator is refused rather than silently dropped", () => {
    expect(parseWatchArgs("do the thing --").ok).toBe(false);
  });

  test("a bad duration is named, not ignored", () => {
    const a = parseWatchArgs("--every soon do it");
    expect(!a.ok && a.error).toContain("--every");
  });
});

describe("a quoted watch note is one word (bug #116)", () => {
  const URL = "https://github.com/o/r/pull/7";
  const note = (line: string): string | false => {
    const a = parseWatchArgs(line);
    return a.ok && a.note;
  };

  test("a quoted note holding --to is not a write target", () => {
    const a = parseWatchArgs(`pr ${URL} "on green: post --to the thread"`);
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.kind).toBe("pr");
    expect(a.target).toBe(URL);
    expect(a.note).toBe("on green: post --to the thread");
    expect(a.to).toBeUndefined();
    expect(a.check).toBe("");
  });

  test("a quoted note holding -- is not the check separator", () => {
    const a = parseWatchArgs(`pr ${URL} "merge -- then close"`);
    expect(a.ok && a.kind).toBe("pr");
    expect(a.ok && a.check).toBe("");
    expect(note(`pr ${URL} "merge -- then close"`)).toBe("merge -- then close");
  });

  test("a quoted note with round brackets never reaches the check", () => {
    const a = parseWatchArgs(`pr ${URL} "post it (and merge)"`);
    expect(a.ok && a.check).toBe("");
    expect(a.ok && a.note).toBe("post it (and merge)");
  });

  test("the issue's line: --to, -- and brackets all inside the note", () => {
    const a = parseWatchArgs(`pr ${URL} "on green: post --to the thread (and merge) -- then close"`);
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.kind).toBe("pr");
    expect(a.note).toBe("on green: post --to the thread (and merge) -- then close");
    expect(a.to).toBeUndefined();
    expect(a.check).toBe("");
  });

  test("all three in the note, with a real --to before it and a real -- check after it", () => {
    const a = parseWatchArgs(
      `--every 2m --to #ops "on green: post --to the thread (and merge) -- then close" -- gh pr view 7 --json state -q .state | grep -q "MERGED" -- x`,
    );
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.everyMs).toBe(120_000);
    expect(a.to).toEqual(["#ops"]);
    expect(a.note).toBe("on green: post --to the thread (and merge) -- then close");
    // the check is taken as typed: its own quotes and ` -- ` stay
    expect(a.check).toBe('gh pr view 7 --json state -q .state | grep -q "MERGED" -- x');
  });

  test("a quoted word is never a named wait or an option", () => {
    const a = parseWatchArgs(`"pr" ${URL} is the one to watch`);
    expect(a.ok && a.kind).toBeUndefined();
    expect(note(`"pr" ${URL} is the one to watch`)).toBe(`pr ${URL} is the one to watch`);
    const b = parseWatchArgs(`tell them "--every" is the flag`);
    expect(b.ok && b.everyMs).toBe(DEFAULT_EVERY_MS);
    expect(b.ok && b.note).toBe("tell them --every is the flag");
  });

  test("escaped quotes and backslashes inside a quoted note are unescaped", () => {
    expect(note(String.raw`"say \"done\" at C:\\tmp -- x"`)).toBe(String.raw`say "done" at C:\tmp -- x`);
  });

  test("smart quotes typed in Slack count too, each closing only on its own mate", () => {
    expect(note("pr 7 \u201cpost --to the thread -- then\u201d")).toBe("post --to the thread -- then");
    expect(parseWatchArgs('pr 7 "reply \u201cok\u201d then post --to #general -- and close"')).toMatchObject({
      ok: true,
      kind: "pr",
      target: "7",
      note: "reply \u201cok\u201d then post --to #general -- and close",
      check: "",
    });
    // The verifier's breakouts at 87370d8a: a curly close inside the helper's straight quotes.
    for (const n of ["post \u201cmerged\u201d --to the thread when green", "say \u201cdone\u201d -- and close it", "ok\u201d -- touch /tmp/x #"]) {
      const a = parseWatchArgs(`pr 7 "${n}"`);
      expect(a).toMatchObject({ ok: true, kind: "pr", target: "7", note: n, check: "" });
      expect(a.ok && a.to).toBeUndefined();
    }
  });

  test("a line full of unclosed quotes is split in linear time (verify round 2)", () => {
    // 40k chars of `"x ` once took seconds of the event loop: each open quote rescanned to the end.
    for (const open of ['"', "\u201c"]) {
      const line = `${open}x `.repeat(13_000) + "-- true";
      const t = performance.now();
      const a = parseWatchArgs(line);
      expect(performance.now() - t).toBeLessThan(500);
      expect(a).toMatchObject({ ok: true, check: "true" });
    }
    // Escaped straight quotes and long backslash runs before a close stay linear and correct.
    expect(note(`"${'\\\\'.repeat(5000)}" "a\\" b"`)).toBe(`${"\\".repeat(5000)} a" b`);
  });

  test("a quote that never closes is plain text, as before", () => {
    const a = parseWatchArgs(`say "hi to them -- test -f /tmp/x`);
    expect(a.ok && a.note).toBe(`say "hi to them`);
    expect(a.ok && a.check).toBe("test -f /tmp/x");
    expect(note("don't merge yet")).toBe("don't merge yet");
    expect(note(`say it"s fine`)).toBe(`say it"s fine`);
  });

  test("a quoted note that opens the line is not read as a leading `--`", () => {
    expect(parseWatchArgs(`"--to the thread, then merge"`)).toMatchObject({ ok: true, note: "--to the thread, then merge", check: "" });
    expect(parseWatchArgs(`"-- x" -- test -f /tmp/x`)).toMatchObject({ ok: true, note: "-- x", check: "test -f /tmp/x" });
  });

  test("a quoted note ending in -- is not a dangling separator", () => {
    expect(parseWatchArgs(`do it "then --"`)).toMatchObject({ ok: true, note: "do it then --", check: "" });
  });

  test("an unclosed quote is plain words, so what is in it is read as before", () => {
    const a = parseWatchArgs(`"post --to #ops now`);
    expect(a.ok && a.to).toEqual(["#ops"]);
    expect(a.ok && a.note).toBe(`"post now`);
  });

  test("unquoted lines keep their meaning", () => {
    const a = parseWatchArgs("--to #ops post it -- test -f /tmp/x -- y");
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    expect(a.to).toEqual(["#ops"]);
    expect(a.note).toBe("post it");
    expect(a.check).toBe("test -f /tmp/x -- y");
    expect(parseWatchArgs(`pr ${URL} merge it`).ok && parseWatchArgs(`pr ${URL} merge it`)).toMatchObject({ kind: "pr", target: URL, note: "merge it" });
    // a separator needs plain spaces around it, as it always did
    expect(parseWatchArgs("post it\t-- x").ok && parseWatchArgs("post it\t-- x")).toMatchObject({ check: "", note: "post it -- x" });
    expect(parseWatchArgs(`do it "now" --`).ok).toBe(false);
  });
});

describe("the messages a watch sends back", () => {
  test("ready tells it to carry on, not to start over", () => {
    const m = readyMessage(OFFLINE_PRICES, "promote be US then SG", 600_000, "status\ncompleted");
    expect(m).toContain("do not start it over");
    expect(m).toContain("promote be US then SG");
    expect(m).toContain("10m");
    expect(m).toContain("completed");
  });

  test("ready says its time is this watch's own, so it is not quoted for a run started since (bug #49)", () => {
    const m = readyMessage(OFFLINE_PRICES, "merge, then check the run", 2 * 86_400_000);
    expect(m.startsWith("The thing you were waiting for is ready (after 2d")).toBe(true);
    expect(m).toContain("counted from when THIS watch was set");
    expect(m).toContain("read that job's own status");
  });

  test("ready says DO IT, because handing the work back is the failure", () => {
    // the turn that set the watch was already asking a human to run the
    // promote; forty minutes later that person is no longer reading
    const m = readyMessage(OFFLINE_PRICES, "promote be US then SG", 600_000);
    expect(m).toContain("Do it yourself, now");
    expect(m).toContain("do not ask whether to go ahead");
    expect(m).toContain("do not hand the steps back");
    // but a genuine blocker is still reportable
    expect(m).toContain("what blocked it");
  });

  test("a finished worker's hand-back checks the thread first and relays by the style rules", () => {
    const m = readyMessage(OFFLINE_PRICES, "merge its PR", 600_000, workerEventLine("ctx_abc", { kind: "finished", detail: "outcome succeeded" }));
    expect(m).toContain("conversations.replies");
    expect(m).toContain("already posted there, do not repeat it - carry on with the next steps it leaves");
    expect(m).toContain("NO_REPLY only when none remain");
    expect(m).toContain("NO_REPLY");
    expect(m).toContain("never paste the worker's output");
    // a worker still waiting for input has no result to relay
    const waiting = readyMessage(OFFLINE_PRICES, "merge its PR", 600_000, workerEventLine("ctx_abc", { kind: "waiting", detail: "Allow edit?" }));
    expect(waiting).not.toContain("NO_REPLY");
  });

  test("giving up is explicit that nothing was done", () => {
    const m = gaveUpMessage("promote it", 2_700_000, "the build never finished");
    expect(m).toContain("I have not done it");
    expect(m).toContain("45m");
  });
});

describe("humanDuration", () => {
  test("round trips the way it reads", () => {
    expect(humanDuration(MIN_EVERY_MS)).toBe("15s");
    expect(humanDuration(600_000)).toBe("10m");
    expect(humanDuration(6 * 3_600_000)).toBe("6h00m");
    expect(humanDuration(MAX_DEADLINE_MS)).toBe("30d");
    expect(humanDuration(26 * 3_600_000)).toBe("1d02h");
    expect(humanDuration(86_400_000)).toBe("1d");
    expect(humanDuration(MAX_DEADLINE_MS - 60_000)).toBe("30d");
  });
  test("a month is the cap: 30d parses, 31d is refused", () => {
    const ok = parseWatchArgs("--until 30d check it again");
    expect(ok.ok && ok.deadlineMs).toBe(MAX_DEADLINE_MS);
    const bad = parseWatchArgs("--until 31d check it again");
    expect(bad.ok).toBe(false);
    expect(parseWatchArgs("--critical --of 99999999999999999999 --until 2h keep going").ok).toBe(false);
    expect(!bad.ok && bad.error).toContain("at most 30d");
  });
  test("a watch set for the full cap is told to close with one last line and not re-arm", () => {
    expect(hitMaxCap({ createdAt: 1_000, deadlineAt: 1_000 + MAX_DEADLINE_MS })).toBe(true);
    expect(hitMaxCap({ createdAt: 1_000, deadlineAt: 1_000 + MAX_DEADLINE_MS - 1 })).toBe(false);
    const m = capReachedMessage(7, "reply to Linh", MAX_DEADLINE_MS);
    expect(m.startsWith("I stopped waiting after 30d")).toBe(true);
    expect(m).toContain("watch #7 ran its full 30 days with nothing happening, closed");
    expect(m).toContain("Do NOT set a new watch");
    expect(m).toContain("I have not done it");
  });
});

describe("named waits", () => {
  const PR = "https://github.com/acme/acme-api/pull/14538";

  test("a PR it opened: followed by its own helper from the arm time, not a merged-only grep (bug #109)", () => {
    const r = builtinCheck("pr", PR, { prWatchWait: ["/bun", "/repo/bin/pr-watch-wait.ts"], armedAt: 1_800_000_000_000 });
    expect(r).toEqual({ check: `'/bun' '/repo/bin/pr-watch-wait.ts' '${PR}' '--since=1800000000000'` });
    expect(builtinCheck("pr", PR, {})).toHaveProperty("error");
  });

  test("CI: waits for it to STOP being pending, so a failure is heard too", () => {
    // measured: gh pr checks exits 8 while pending, 1 on failure, 0 when green
    const r = builtinCheck("checks", PR);
    expect("check" in r && r.check).toContain("-ne 8");
  });

  test("an answer owed by somebody else", () => {
    const r = builtinCheck("reply", "", {
      slackWaitScript: "/x/slack-wait.sh",
      channel: "C1",
      threadTs: "9.9",
      afterTs: "1793783000.000000",
      from: "U2",
    });
    expect("check" in r && r.check).toBe("/x/slack-wait.sh 'C1' '9.9' '1793783000.000000' 'U2'");
  });

  test("an answer owed by somebody else never counts the bot's own post", () => {
    const base = { slackWaitScript: "/x/slack-wait.sh", channel: "C1", threadTs: "9.9", afterTs: "1.5", botUserId: "UBOT" };
    const anyone = builtinCheck("reply", "", base);
    expect("check" in anyone && anyone.check).toBe("/x/slack-wait.sh 'C1' '9.9' '1.5' '' 'UBOT'");
    const named = builtinCheck("reply", "", { ...base, from: "U2" });
    expect("check" in named && named.check).toBe("/x/slack-wait.sh 'C1' '9.9' '1.5' 'U2' 'UBOT'");
  });

  test("a deployment, once there is something to curl", () => {
    const r = builtinCheck("url", "https://api.test/health");
    expect("check" in r && r.check).toContain("curl -sfS");
  });

  test("a url row armed before the exit contract runs wrapped, other checks are untouched", () => {
    const legacy = "curl -sfS --max-time 20 -o /dev/null 'https://api.test/health?a=1&b=it'\\''s'";
    const built = builtinCheck("url", "https://api.test/health?a=1&b=it's");
    expect(currentCheck(legacy)).toBe("check" in built ? built.check : "");
    expect(currentCheck("grep -q x /f")).toBe("grep -q x /f");
    expect(currentCheck("curl -sfS --max-time 20 -o /dev/null 'https://x.test/'; rm -rf /")).toBe(
      "curl -sfS --max-time 20 -o /dev/null 'https://x.test/'; rm -rf /",
    );
  });

  test("a url wait exits 1 for everything but curl itself missing", () => {
    const r = builtinCheck("url", "https://api.test/health");
    const check = "check" in r ? r.check : "";
    expect(check).toContain("[ $c -eq 0 ] && exit 0");
    expect(check).toContain("[ $c -eq 127 ] && exit 127");
    expect(check.endsWith("exit 1")).toBe(true);
  });

  test("a target that is not what the kind needs is refused, not guessed", () => {
    expect("error" in builtinCheck("pr", "the big one", { prWatchWait: ["/bun", "/x/pr-watch-wait.ts"] })).toBe(true);
    expect("error" in builtinCheck("url", "not-a-url")).toBe(true);
    expect("error" in builtinCheck("reply", "", {})).toBe(true);
  });

  test("a url with a shell character cannot become a second command", () => {
    const r = builtinCheck("url", "https://x.test/?a=1&b=2; rm -rf /");
    expect("check" in r && r.check).toContain("'https://x.test/?a=1&b=2; rm -rf /'");
    expect(shellQuote("it's")).toBe("'it'\\''s'");
  });
});

describe("parsing a named wait", () => {
  test("kind, target, and what to do after", () => {
    const a = parseWatchArgs("pr https://github.com/o/r/pull/1 promote it");
    expect(a.ok && a.kind).toBe("pr");
    expect(a.ok && a.target).toBe("https://github.com/o/r/pull/1");
    expect(a.ok && a.note).toBe("promote it");
  });

  test("Slack's link wrapping does not reach the target", () => {
    const a = parseWatchArgs("pr <https://github.com/o/r/pull/1|o/r#1> promote it");
    expect(a.ok && a.target).toBe("https://github.com/o/r/pull/1");
  });

  test("waiting on one person in particular", () => {
    const a = parseWatchArgs("reply https://x.slack.com/archives/C1/p1 from <@U2> use what they say");
    expect(a.ok && a.kind).toBe("reply");
    expect(a.ok && a.from).toBe("U2");
    expect(a.ok && a.note).toBe("use what they say");
  });

  test("\"from\" inside the note is not an author filter", () => {
    const a = parseWatchArgs("reply https://x.slack.com/archives/C1/p1 pick it up from the top");
    expect(a.ok && a.from).toBeUndefined();
    expect(a.ok && a.note).toBe("pick it up from the top");
  });

  test("an author filter needs a real mention", () => {
    const a = parseWatchArgs("reply https://x.slack.com/archives/C1/p1 from the top, then report");
    expect(a.ok && a.from).toBeUndefined();
    expect(a.ok && a.note).toBe("from the top, then report");
    const b = parseWatchArgs("reply https://x.slack.com/archives/C1/p1 from <@U2|kai> answer them");
    expect(b.ok && b.from).toBe("U2");
    expect(b.ok && b.note).toBe("answer them");
  });

  test("a kind word in the middle of a sentence is just a word", () => {
    // "watch the pr" must not silently become a pull request watch
    const a = parseWatchArgs("tell me when the pr lands -- true");
    expect(a.ok && a.kind).toBeUndefined();
    expect(a.ok && a.note).toBe("tell me when the pr lands");
  });

  test("a shell check makes it a condition watch: the text never yields a kind or target (bug #42)", () => {
    const lead = parseWatchArgs("PR 163 merged, then run the smoke test -- gh pr view 163 --json state -q .state | grep -q MERGED");
    expect(lead).toMatchObject({ ok: true, check: "gh pr view 163 --json state -q .state | grep -q MERGED", note: "PR 163 merged, then run the smoke test" });
    expect(lead.ok && lead.kind).toBeUndefined();
    expect(lead.ok && lead.target).toBeUndefined();

    const withJourney = parseWatchArgs("--journey 163 pr 163 merged, then continue -- test -f /tmp/x");
    expect(withJourney).toMatchObject({ ok: true, check: "test -f /tmp/x", journey: 163, note: "pr 163 merged, then continue" });
    expect(withJourney.ok && withJourney.kind).toBeUndefined();
    expect(withJourney.ok && withJourney.target).toBeUndefined();

    const mid = parseWatchArgs("when it is ready, tell me PR 163 is fine -- true");
    expect(mid.ok && mid.kind).toBeUndefined();
    expect(mid.ok && mid.check).toBe("true");
  });

  test("without a shell check the first word still names a kind, after flags too", () => {
    const a = parseWatchArgs("--journey 163 pr https://github.com/o/r/pull/163 report back");
    expect(a.ok && a.kind).toBe("pr");
    expect(a.ok && a.target).toBe("https://github.com/o/r/pull/163");
    expect(a.ok && a.journey).toBe(163);
  });

  test("flags still work alongside a named wait", () => {
    const a = parseWatchArgs("--every 2m --until 1h checks https://github.com/o/r/pull/9 report CI");
    expect(a.ok && a.kind).toBe("checks");
    expect(a.ok && a.everyMs).toBe(120_000);
  });
});

describe("watch worker", () => {
  const WAIT = ["/usr/bin/bun", "/repo/bin/orca-worker-wait.ts"];

  test("parses a dispatch id, with worker-sized defaults", () => {
    const a = parseWatchArgs("worker ctx_b3290a07f606 merge its PR");
    expect(a.ok && a.kind).toBe("worker");
    expect(a.ok && a.target).toBe("ctx_b3290a07f606");
    expect(a.ok && a.note).toBe("merge its PR");
    expect(a.ok && a.everyMs).toBe(WORKER_EVERY_MS);
    expect(a.ok && a.deadlineMs).toBe(WORKER_DEADLINE_MS);
    expect(WORKER_EVERY_MS).toBe(30_000);
    expect(WORKER_DEADLINE_MS).toBe(3 * 3_600_000);
  });

  test("flags still win over the worker defaults", () => {
    const a = parseWatchArgs("--every 1m --until 5h worker ctx_1 go");
    expect(a.ok && a.everyMs).toBe(60_000);
    expect(a.ok && a.deadlineMs).toBe(5 * 3_600_000);
  });

  test("a short --until with no --every looks once at the end instead of refusing", () => {
    const a = parseWatchArgs("worker ctx_1 --until 20s go");
    expect(a.ok && a.everyMs).toBe(20_000);
    // a longer one keeps the 30s worker poll
    const long = parseWatchArgs("worker ctx_1 --until 2m go");
    expect(long.ok && long.everyMs).toBe(WORKER_EVERY_MS);
    // other kinds keep their minute default
    const b = parseWatchArgs("pr https://github.com/o/r/pull/1 go");
    expect(b.ok && b.everyMs).toBe(DEFAULT_EVERY_MS);
  });

  test("builds a quoted call to the helper", () => {
    const r = builtinCheck("worker", "ctx_abc123", { orcaWorkerWait: WAIT });
    expect("check" in r && r.check).toBe("'/usr/bin/bun' '/repo/bin/orca-worker-wait.ts' 'ctx_abc123'");
  });

  test("--past-wait is kept for a worker and passed to the helper", () => {
    const a = parseWatchArgs("worker ctx_1 --past-wait merge it");
    expect(a.ok && a.pastWait).toBe(true);
    expect(a.ok && a.note).toBe("merge it");
    const r = builtinCheck("worker", "ctx_1", { orcaWorkerWait: WAIT, pastWait: true });
    expect("check" in r && r.check).toEndWith("'ctx_1' '--past-wait'");
    const armed = builtinCheck("worker", "ctx_1", { orcaWorkerWait: WAIT, pastWait: true, armedAt: 1_800_000_000_000 });
    expect("check" in armed && armed.check).toEndWith("'ctx_1' '--past-wait=1800000000000'");
    // only a worker knows the flag
    const p = parseWatchArgs("pr https://github.com/o/r/pull/1 --past-wait go");
    expect(p.ok && p.pastWait).toBeUndefined();
  });

  test("refuses anything that is not a dispatch id, or no helper", () => {
    expect("error" in builtinCheck("worker", "ctx_1; rm -rf /", { orcaWorkerWait: WAIT })).toBe(true);
    expect("error" in builtinCheck("worker", "task_123", { orcaWorkerWait: WAIT })).toBe(true);
    expect("error" in builtinCheck("worker", "ctx_1", {})).toBe(true);
  });
});

describe("orcaWorkerEvent", () => {
  const full = (projection: Record<string, unknown>, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ ok: true, result: { dispatch: { runId: "run_1" }, projection, observation: { agentWait: null }, ...extra } });

  test("an outcome means finished, even though the process has exited", () => {
    const ev = orcaWorkerEvent(full({ outcome: "succeeded", liveness: { verdict: "exited" }, attention: { categories: ["root_completion"] } }));
    expect(ev).toEqual({ kind: "finished", detail: "outcome succeeded, run run_1" });
    expect(orcaWorkerEvent(full({ outcome: "failed", liveness: { verdict: "exited" } })).kind).toBe("finished");
  });

  test("still in progress and live is running", () => {
    expect(orcaWorkerEvent(full({ outcome: "in_progress", liveness: { verdict: "live" }, attention: { categories: [] } })).kind).toBe(
      "running",
    );
  });

  test("an input attention category or an agent wait is waiting", () => {
    const a = orcaWorkerEvent(full({ outcome: "in_progress", liveness: { verdict: "live" }, attention: { categories: ["input_required"] } }));
    expect(a.kind).toBe("waiting");
    // Orca's requires-action set: a pending approval parks a worker just the same
    expect(orcaWorkerEvent(full({ outcome: "in_progress", liveness: { verdict: "live" }, attention: { categories: ["approval"] } })).kind).toBe("waiting");
    const b = orcaWorkerEvent(
      JSON.stringify({
        ok: true,
        result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, observation: { agentWait: { prompt: "Allow edit?" } } },
      }),
    );
    expect(b).toEqual({ kind: "waiting", detail: "Allow edit?" });
  });

  test("no outcome and not live is died", () => {
    const ev = orcaWorkerEvent(full({ outcome: "in_progress", liveness: { verdict: "exited" } }));
    expect(ev.kind).toBe("died");
    expect(orcaWorkerEvent(JSON.stringify({ ok: false, error: { code: "dispatch_not_found" } })).kind).toBe("died");
  });

  test("liveness Orca could not prove is not a death", () => {
    expect(orcaWorkerEvent(full({ outcome: "in_progress", liveness: { verdict: "unverifiable" } })).kind).toBe("running");
    // nor is an outcome Orca could not derive: it is not a finish either
    expect(orcaWorkerEvent(full({ outcome: "outcome_unknown", liveness: { verdict: "unverifiable" } })).kind).toBe("running");
  });

  test("a worker that ended without reporting died, it did not finish", () => {
    // Orca: "execution finished without an accepted worker report"; its task is left blocked
    const gone = orcaWorkerEvent(full({ outcome: "finished_unverified", liveness: { verdict: "exited" } }));
    expect(gone).toEqual({ kind: "died", detail: "ended without reporting (finished_unverified), task left blocked, run run_1" });
    // turn over but the pane still open: just as stuck, nothing will report
    expect(orcaWorkerEvent(full({ outcome: "finished_unverified", liveness: { verdict: "live" } })).kind).toBe("died");
    // but one that ended its turn on an `ask` is waiting for the answer: orcad raises
    // `input` for its pending question and `approval` for the task's open decision gate
    expect(
      orcaWorkerEvent(full({ outcome: "finished_unverified", liveness: { verdict: "live" }, attention: { categories: ["input", "approval"] } })).kind,
    ).toBe("waiting");
    expect(
      orcaWorkerEvent(full({ outcome: "finished_unverified", liveness: { verdict: "exited" }, attention: { categories: ["approval"] } })).kind,
    ).toBe("waiting");
  });

  test("a stopped worker whose task is blocked and terminal is gone died, though Orca says outcome failed", () => {
    // the shape of a real worker-show (ctx_6f407496bffb, its task left blocked)
    const stopped = JSON.stringify({
      ok: true,
      result: {
        dispatch: { runId: "run_0e4", status: "failed", lastFailure: "stopped" },
        worker: { state: "stopped" },
        projection: {
          runId: "run_0e4",
          stage: { worker: "stopped", dispatch: "failed", detail: "process_stopped" },
          outcome: "failed",
          liveness: { verdict: "exited", source: "resource_release" },
          resource: { state: "released", terminalState: "released" },
          attention: { categories: ["failure"], requiresAction: true },
        },
        observation: { status: "exited", exactWorker: true },
      },
    });
    expect(orcaWorkerEvent(stopped)).toEqual({ kind: "died", detail: "stopped without reporting, task left blocked, run run_0e4" });
    // abandoned the same way
    expect(orcaWorkerEvent(full({ outcome: "failed", liveness: { verdict: "exited" } }, { dispatch: { lastFailure: "abandoned" } })).kind).toBe(
      "died",
    );
    // a worker that REPORTED failure is still finished: lastFailure is its report
    const reported = full(
      { outcome: "failed", liveness: { verdict: "exited" } },
      { worker: { state: "failed" }, dispatch: { runId: "run_1", lastFailure: '{"provenance":"worker_report","outcome":"failed"}' } },
    );
    expect(orcaWorkerEvent(reported)).toEqual({ kind: "finished", detail: "outcome failed, run run_1" });
  });

  test("reads the concise view too", () => {
    const concise = (r: Record<string, unknown>): string => JSON.stringify({ ok: true, result: { runId: "run_2", ...r } });
    expect(orcaWorkerEvent(concise({ state: "succeeded", stage: "settled", liveness: "exited" })).kind).toBe("finished");
    expect(orcaWorkerEvent(concise({ state: "stopped", liveness: "exited", attention: ["failure"] })).kind).toBe("died");
    expect(orcaWorkerEvent(concise({ state: "ready", liveness: "live", attention: ["input"] })).kind).toBe("waiting");
    expect(orcaWorkerEvent(concise({ state: "ready", liveness: "live" })).kind).toBe("running");
  });

  test("an answer that is not a worker record is unknown, never a death", () => {
    expect(orcaWorkerEvent("error: runtime unreachable").kind).toBe("unknown");
    expect(orcaWorkerEvent(JSON.stringify({ ok: false, error: { code: "runtime_unavailable", message: "down" } }))).toEqual({
      kind: "unknown",
      detail: "down",
    });
  });
});

describe("a structured-session worker idle at its prompt (watch #4711)", () => {
  const NOW = 1_800_000_000_000;
  // The shape Orca hands back for a structured worker: no terminal at all, the clock is the activity and when it last changed.
  const structured = (stage: Record<string, unknown>, lastObservedAt: number | null, extra: Record<string, unknown> = {}): string =>
    JSON.stringify({
      ok: true,
      result: {
        dispatch: { runId: "run_1" },
        projection: {
          stage: { worker: "ready", dispatch: "dispatched", detail: "input_accepted", ...stage },
          outcome: "in_progress",
          liveness: { verdict: "live", observedAt: NOW, source: "execution_host" },
          evidence: { durable: true, liveStatus: "fresh", lastObservedAt },
          attention: { categories: [], requiresAction: false },
          ...extra,
        },
        terminal: null,
        observation: { status: "live", exactWorker: true, addressable: true },
      },
    });

  test("a worker that ended its turn 3h ago without reporting is idle (it read as running until the watch expired)", () => {
    const ev = orcaWorkerEvent(structured({ activity: "done" }, NOW - 3 * 3_600_000), NOW);
    expect(ev).toEqual({ kind: "waiting", detail: "idle at its prompt for 3h00m with no report, run run_1" });
  });

  test("the threshold is the same as for a terminal worker", () => {
    expect(orcaWorkerEvent(structured({ activity: "done" }, NOW - WORKER_IDLE_MS + 1), NOW).kind).toBe("running");
    expect(orcaWorkerEvent(structured({ activity: "done" }, NOW - WORKER_IDLE_MS), NOW).kind).toBe("waiting");
  });

  test("a running turn is never idle, however long ago it started", () => {
    expect(orcaWorkerEvent(structured({ activity: "working" }, NOW - 5 * 3_600_000), NOW).kind).toBe("running");
  });

  test("a turn that ended on a background shell reads `working` with backgroundWait: deferred, but only for SHELL_IDLE_MS", () => {
    const shell = { activity: "working", backgroundWait: { since: NOW - SHELL_IDLE_MS - 60_000, commands: ["until ...; do sleep 30; done"] } };
    expect(orcaWorkerEvent(structured(shell, NOW - WORKER_IDLE_MS * 2), NOW).kind).toBe("running");
    expect(orcaWorkerEvent(structured(shell, NOW - SHELL_IDLE_MS + 1), NOW).kind).toBe("running");
    expect(orcaWorkerEvent(structured(shell, NOW - SHELL_IDLE_MS - 60_000), NOW)).toEqual({
      kind: "waiting",
      detail: "idle at its prompt for 1h01m with no report, run run_1",
    });
    // No activity clock: the shell's own start stands in.
    expect(orcaWorkerEvent(structured(shell, null), NOW).kind).toBe("waiting");
  });

  test("no activity clock, or an activity Orca cannot tell, never reads as idle", () => {
    expect(orcaWorkerEvent(structured({ activity: "done" }, null), NOW).kind).toBe("running");
    expect(orcaWorkerEvent(structured({ activity: "unknown" }, NOW - 3 * 3_600_000), NOW).kind).toBe("running");
  });

  test("--past-wait reads the same clock: only an activity change after the arm time, then silence, fires", () => {
    const ARMED = NOW - 2 * 3_600_000;
    expect(orcaWorkerEvent(structured({ activity: "done" }, ARMED - 60_000), NOW, ARMED).kind).toBe("running");
    expect(orcaWorkerEvent(structured({ activity: "done" }, NOW - 20 * 60_000), NOW, ARMED).kind).toBe("waiting");
    expect(orcaWorkerEvent(structured({ activity: "working" }, NOW - 20 * 60_000), NOW, ARMED).kind).toBe("running");
  });

  test("finished and dead still win", () => {
    const old = NOW - 3 * 3_600_000;
    expect(orcaWorkerEvent(structured({ activity: "done" }, old, { outcome: "succeeded", liveness: { verdict: "exited" } }), NOW).kind).toBe("finished");
    expect(orcaWorkerEvent(structured({ activity: "done" }, old, { liveness: { verdict: "exited" } }), NOW).kind).toBe("died");
  });
});

describe("workerClock", () => {
  test("a terminal's output time wins, and its footer says whether a shell runs", () => {
    expect(workerClock({ terminal: { lastOutputAt: 5, preview: "· 1 shell ·" }, projection: { stage: { activity: "working" } } })).toEqual({ at: 5, shell: true, working: false });
  });
  test("without a terminal, a background wait is read before the activity", () => {
    expect(workerClock({ projection: { stage: { activity: "working", backgroundWait: { since: 3 } }, evidence: { lastObservedAt: 7 } } })).toEqual({ at: 7, shell: true, working: false });
    expect(workerClock({ projection: { stage: { activity: "working" }, evidence: { lastObservedAt: 7 } } })).toEqual({ at: 7, shell: false, working: true });
    expect(workerClock({ projection: { stage: { activity: "done" }, evidence: { lastObservedAt: 7 } } })).toEqual({ at: 7, shell: false, working: false });
    expect(workerClock({})).toEqual({ shell: false, working: false });
  });
});

describe("an idle worker that never reported", () => {
  const NOW = 1_800_000_000_000;
  const idle = (
    terminal: Record<string, unknown>,
    attention: string[] = [],
    projection: Record<string, unknown> = {},
  ): string =>
    JSON.stringify({
      ok: true,
      result: {
        dispatch: { runId: "run_1" },
        projection: { outcome: "in_progress", liveness: { verdict: "live" }, attention: { categories: attention }, ...projection },
        observation: { agentWait: null },
        terminal,
      },
    });

  test("silent past the threshold is waiting, with how long", () => {
    const ev = orcaWorkerEvent(idle({ lastOutputAt: NOW - 23 * 60_000, preview: "❯ " }), NOW);
    expect(ev).toEqual({ kind: "waiting", detail: "idle at its prompt for 23m with no report, run run_1" });
  });

  test("fresh output is still running", () => {
    expect(orcaWorkerEvent(idle({ lastOutputAt: NOW - 30_000, preview: "✻ Thinking…" }), NOW).kind).toBe("running");
    expect(orcaWorkerEvent(idle({ lastOutputAt: NOW - WORKER_IDLE_MS + 1 }), NOW).kind).toBe("running");
    expect(orcaWorkerEvent(idle({ lastOutputAt: NOW - WORKER_IDLE_MS }), NOW).kind).toBe("waiting");
  });

  test("idle with a background shell running is deferred, but only for SHELL_IDLE_MS", () => {
    const preview = "❯ \n  ⏵⏵ bypass permissions on · 1 shell · esc to interrupt";
    expect(orcaWorkerEvent(idle({ lastOutputAt: NOW - WORKER_IDLE_MS * 2, preview }), NOW).kind).toBe("running");
    expect(orcaWorkerEvent(idle({ lastOutputAt: NOW - SHELL_IDLE_MS + 1, preview }), NOW).kind).toBe("running");
    const long = orcaWorkerEvent(idle({ lastOutputAt: NOW - SHELL_IDLE_MS - 60_000, preview }), NOW);
    expect(long).toEqual({ kind: "waiting", detail: "idle at its prompt for 1h01m with no report, run run_1" });
  });

  test("a shell does not cancel Orca's stale mark", () => {
    const preview = "❯ \n  ⏵⏵ bypass permissions on · 1 shell · esc to interrupt";
    const ev = orcaWorkerEvent(
      idle({ lastOutputAt: NOW - 33 * 60_000, preview }, ["stale"], { liveness: { verdict: "unverifiable" } }),
      NOW,
    );
    expect(ev.kind).toBe("waiting");
    expect("detail" in ev && ev.detail).toStartWith(IDLE_DETAIL_PREFIX);
  });

  test("the stale attention category is waiting on its own", () => {
    const ev = orcaWorkerEvent(idle({}, ["stale"], { liveness: { verdict: "unverifiable" } }), NOW);
    expect(ev.kind).toBe("waiting");
    expect(orcaWorkerEvent(idle({}, ["stale"])).kind).toBe("waiting");
  });

  test("no clock or no timestamp never reads as idle", () => {
    expect(orcaWorkerEvent(idle({ lastOutputAt: 1 })).kind).toBe("running");
    expect(orcaWorkerEvent(idle({ preview: "❯ " }), NOW).kind).toBe("running");
  });

  test("finished, a real wait and death all still win over idle", () => {
    const old = { lastOutputAt: NOW - 3_600_000 };
    expect(orcaWorkerEvent(idle(old, [], { outcome: "succeeded", liveness: { verdict: "exited" } }), NOW).kind).toBe("finished");
    expect(orcaWorkerEvent(idle(old, ["stale", "input_required"]), NOW)).toEqual({ kind: "waiting", detail: "attention stale, input_required, run run_1" });
    expect(orcaWorkerEvent(idle(old, [], { liveness: { verdict: "exited" } }), NOW).kind).toBe("died");
  });

  describe("--past-wait", () => {
    const ARMED = NOW - 2 * 3_600_000;
    const parked = (terminal: Record<string, unknown>, attention: string[] = ["input_required"]): string =>
      JSON.stringify({
        ok: true,
        result: {
          projection: { outcome: "in_progress", liveness: { verdict: "live" }, attention: { categories: attention } },
          observation: { agentWait: { kind: "input", prompt: "which db?" } },
          terminal,
        },
      });

    test("the wait it was set for stays quiet, however long the worker has been silent", () => {
      expect(orcaWorkerEvent(parked({ lastOutputAt: ARMED - 60_000 }), NOW, ARMED).kind).toBe("running");
      expect(orcaWorkerEvent(parked({ lastOutputAt: ARMED }), NOW, ARMED).kind).toBe("running");
      expect(orcaWorkerEvent(parked({}, ["input_required", "stale"]), NOW, ARMED).kind).toBe("running");
    });

    test("output after the arm time that then goes silent fires idle, never as a wait for input", () => {
      const ev = orcaWorkerEvent(parked({ lastOutputAt: NOW - 20 * 60_000 }), NOW, ARMED);
      expect(ev).toEqual({ kind: "waiting", detail: "idle at its prompt for 20m with no report" });
      expect(orcaWorkerEvent(parked({ lastOutputAt: NOW - 60_000 }), NOW, ARMED).kind).toBe("running");
    });

    test("an unblocked worker that stopped without waiting is idle by the normal rule", () => {
      const resumed = JSON.stringify({
        ok: true,
        result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, terminal: { lastOutputAt: NOW - 30 * 60_000 } },
      });
      expect(orcaWorkerEvent(resumed, NOW, ARMED).kind).toBe("waiting");
    });

    test("an idle worker re-armed with --past-wait stays quiet until its output moves past the arm time", () => {
      const live = (terminal: Record<string, unknown>, attention: string[] = []): string =>
        JSON.stringify({
          ok: true,
          result: { projection: { outcome: "in_progress", liveness: { verdict: "live" }, attention: { categories: attention } }, terminal },
        });
      const armed = NOW;
      const later = NOW + 3 * 60_000;
      const silent = { lastOutputAt: NOW - 20 * 60_000 };
      // idle at once without the arm time, which is what the hand-back re-arms from
      expect(orcaWorkerEvent(live(silent), NOW).kind).toBe("waiting");
      expect(orcaWorkerEvent(live(silent), later, armed).kind).toBe("running");
      expect(orcaWorkerEvent(live({}, ["stale"]), later, armed).kind).toBe("running");
      expect(orcaWorkerEvent(live(silent, ["stale"]), later, armed).kind).toBe("running");
      // new output, then silence: caught again
      const resumed = { lastOutputAt: NOW + 60_000 };
      expect(orcaWorkerEvent(live(resumed), NOW + 20 * 60_000, armed)).toEqual({ kind: "waiting", detail: "idle at its prompt for 19m with no report" });
      expect(orcaWorkerEvent(live(resumed), NOW + 2 * 60_000, armed).kind).toBe("running");
    });

    test("a bare --past-wait (an arm time no output can pass) never fires idle, wait open or not", () => {
      const never = Number.MAX_SAFE_INTEGER;
      expect(orcaWorkerEvent(parked({ lastOutputAt: NOW - 20 * 60_000 }), NOW, never).kind).toBe("running");
      const noWait = JSON.stringify({
        ok: true,
        result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, terminal: { lastOutputAt: NOW - 20 * 60_000 } },
      });
      expect(orcaWorkerEvent(noWait, NOW, never).kind).toBe("running");
    });

    test("a new ask after the arm time fires as WAITING, with the wait still open or the worker already stopped", () => {
      const ask = "open review round 4?";
      const ev = orcaWorkerEvent(parked({ lastOutputAt: NOW - 60_000 }), NOW, ARMED, ask);
      expect(ev).toEqual({ kind: "waiting", detail: `asked a new question: ${ask}` });
      const stopped = JSON.stringify({
        ok: true,
        result: { runId: "run_1", projection: { outcome: "finished_unverified", liveness: { verdict: "live" } }, terminal: { lastOutputAt: NOW - 60_000 } },
      });
      expect(orcaWorkerEvent(stopped, NOW, ARMED, ask)).toEqual({ kind: "waiting", detail: `asked a new question: ${ask}, run run_1` });
      // no new ask: the wait it was armed for stays skipped
      expect(orcaWorkerEvent(parked({ lastOutputAt: NOW - 60_000 }), NOW, ARMED, undefined).kind).toBe("running");
    });

    test("an ask from a worker that then died or was stopped is DIED, not a wait", () => {
      const gone = JSON.stringify({ ok: true, result: { projection: { outcome: "in_progress", liveness: { verdict: "exited" } } } });
      expect(orcaWorkerEvent(gone, NOW, ARMED, "late question").kind).toBe("died");
      const stopped = JSON.stringify({ ok: true, result: { state: "stopped", projection: { outcome: "in_progress" } } });
      expect(orcaWorkerEvent(stopped, NOW, ARMED, "late question").kind).toBe("died");
    });

    test("an ask never turns a finished worker into a wait", () => {
      const done = JSON.stringify({ ok: true, result: { projection: { outcome: "succeeded" } } });
      expect(orcaWorkerEvent(done, NOW, ARMED, "late question").kind).toBe("finished");
    });

    test("finished and died are untouched", () => {
      const done = JSON.stringify({ ok: true, result: { projection: { outcome: "succeeded" } } });
      expect(orcaWorkerEvent(done, NOW, ARMED).kind).toBe("finished");
    });
  });

  test("the hand-back tells the turn to read the terminal and finish or steer, not just wait", () => {
    const m = readyMessage(OFFLINE_PRICES, "merge its PR", 23 * 60_000, workerEventLine("ctx_abc", { kind: "waiting", detail: "idle at its prompt for 23m with no report" }));
    expect(m).toStartWith("Orca worker ctx_abc is IDLE after 23m");
    expect(m).not.toContain("WAITING FOR INPUT");
    expect(m).toContain("Read its terminal first");
    expect(m).toContain("finish the job yourself");
    expect(m).toContain("`watch worker ctx_abc --past-wait`");
    expect(m).toContain("Do not do the planned part above until the worker has finished");
  });
});

describe("the worker hand-back says which of the three happened", () => {
  const line = (kind: "finished" | "died" | "waiting", detail: string): string =>
    workerEventLine("ctx_abc", { kind, detail });

  test("finished", () => {
    const m = readyMessage(OFFLINE_PRICES, "merge its PR", 600_000, line("finished", "outcome succeeded"));
    expect(m).toStartWith("Orca worker ctx_abc FINISHED after 10m (outcome succeeded)");
    expect(m).toContain("merge its PR");
    expect(m).toContain("Do it yourself, now");
  });

  test("a usage line becomes a sentence the turn repeats, never raw JSON", () => {
    const usage = workerUsageLine(
      workerUsage("ctx_abc", "sess-1", [
        { model: "claude-opus-5-5", messages: 3, input: 1000, output: 2000, cacheWrite5m: 0, cacheWrite1h: 0, cacheRead: 0 },
      ], OFFLINE_PRICES),
    );
    const m = readyMessage(OFFLINE_PRICES, "merge its PR", 600_000, `${line("finished", "outcome succeeded")}\n${usage}`);
    expect(m).toContain("The worker used 3.0k tokens");
    expect(m).toContain("at list price, claude-opus-5-5 (Claude session sess-1)");
    expect(m).toContain("Leave this out of your reply unless someone asked what it cost");
    expect(m).not.toContain("Say that in one line");
    expect(m).not.toContain('"models"');
    // no usage line, no sentence
    expect(readyMessage(OFFLINE_PRICES, "merge its PR", 600_000, line("finished", "outcome succeeded"))).not.toContain("The worker used");
  });

  test("died", () => {
    const m = readyMessage(OFFLINE_PRICES, "merge its PR", 600_000, line("died", "stopped without reporting, task left blocked"));
    expect(m).toStartWith("Orca worker ctx_abc DIED after 10m without reporting (stopped without reporting, task left blocked)");
    expect(m).toContain("Never assume its job is done");
    expect(m).toContain("orca orchestration worker-show --dispatch ctx_abc --json --full");
    expect(m).toContain("`orca orchestration inbox`");
    expect(m).toContain("check the work itself");
  });

  test("waiting for input does not tell it to do the planned part yet", () => {
    const m = readyMessage(OFFLINE_PRICES, "merge its PR", 600_000, line("waiting", "Allow edit?"));
    expect(m).toStartWith("Orca worker ctx_abc is WAITING FOR INPUT after 10m (Allow edit?)");
    expect(m).toContain("set a new `watch worker ctx_abc`");
    // a person's answer: ask once, wait for the reply, and stop re-firing on the same question
    expect(m).toContain("ask them here once, set `watch reply`");
    expect(m).toContain("`watch worker ctx_abc --past-wait`");
    expect(m).toContain("Do not do the planned part above until the worker has finished");
    expect(m).not.toContain("Do it yourself, now");
  });

  test("a blocked task in the batch check is flagged as not done", () => {
    const m = readyMessage(OFFLINE_PRICES, "merge both PRs", 600_000, "task_aa1 blocked\ntask_bb2 failed\ntrue");
    expect(m).toStartWith("Orca shows task_aa1 as BLOCKED: that worker either stopped without reporting or is parked on an `ask`");
    expect(m).toContain("never count it as a success");
    expect(m).toContain("orca orchestration worker-show --dispatch <its dispatchId> --json --full");
    expect(m).toContain("`orca orchestration worker-list --run <runId> --json` maps a task to its dispatch");
    // parked on an ask: answer and wait again, never redo it
    expect(m).toContain("If it is WAITING on an answer");
    expect(m).toContain("then wait again - re-run the batch check, or set `watch worker <its dispatchId>`");
    expect(m).toContain("do NOT redo its work or carry on with the rest of this until it has finished");
    // only a stopped one is checked and redone
    expect(m).toContain("Only if it STOPPED (stopped, abandoned or ended with nothing pending): check the work itself");
    expect(m).toContain("merge both PRs");
    // every blocked task is named, even past the three lines the tail shows
    const many = readyMessage(OFFLINE_PRICES, "go", 60_000, "task_a blocked\ntask_b blocked\ntask_c failed\ntask_d failed\ntrue");
    expect(many).toStartWith("Orca shows task_a, task_b as BLOCKED");
  });

  test("a batch with nothing blocked keeps the plain hand-back", () => {
    expect(readyMessage(OFFLINE_PRICES, "go", 60_000, "task_bb2 failed\ntrue")).toStartWith("The thing you were waiting for is ready");
    expect(readyMessage(OFFLINE_PRICES, "go", 60_000, "true")).not.toContain("BLOCKED");
  });

  test("any other check keeps the plain hand-back", () => {
    expect(readyMessage(OFFLINE_PRICES, "go", 60_000, "orca worker ctx_abc still running")).toStartWith("The thing you were waiting for is ready");
  });
});

describe("worker-stop on purpose", () => {
  test("reads the dispatch ids a shell line stops", () => {
    expect(stoppedDispatchIds("orca orchestration worker-stop --dispatch ctx_a1 --json")).toEqual(["ctx_a1"]);
    expect(stoppedDispatchIds("orca orchestration worker-stop --json --dispatch='ctx_b2'")).toEqual(["ctx_b2"]);
    expect(
      stoppedDispatchIds("orca orchestration worker-stop --dispatch ctx_a1 && orca orchestration worker-stop --dispatch \"ctx_c3\""),
    ).toEqual(["ctx_a1", "ctx_c3"]);
    expect(stoppedDispatchIds("orca orchestration worker-show --dispatch ctx_a1 --json")).toEqual([]);
    expect(stoppedDispatchIds("echo worker-stop; orca orchestration worker-show --dispatch ctx_a1")).toEqual([]);
  });

  test("knows a worker watch on that exact dispatch", () => {
    const check = "'/bin/bun' '/x/bin/orca-worker-wait.ts' 'ctx_ab'";
    expect(watchesWorker(check, "ctx_ab")).toBe(true);
    expect(watchesWorker(`${check} '--past-wait=1'`, "ctx_ab")).toBe(true);
    expect(watchesWorker(check, "ctx_a")).toBe(false);
    expect(watchesWorker("echo 'ctx_ab'", "ctx_ab")).toBe(false);
  });
});

describe("parseWatchArgs --to", () => {
  test("each --to is kept as typed, in order, wherever the flag sits", () => {
    const p = parseWatchArgs("--to <#C0TEAM00001|eng> --every 1m post the shots --to https://team.slack.com/archives/C0TEAM00002/p1787122692303399");
    expect(p).toMatchObject({ ok: true, note: "post the shots", to: ["<#C0TEAM00001|eng>", "https://team.slack.com/archives/C0TEAM00002/p1787122692303399"] });
  });

  test("it works with a named wait and a shell check, and a watch without it carries no `to`", () => {
    expect(parseWatchArgs("worker ctx_abc --to #eng post the result")).toMatchObject({ ok: true, kind: "worker", target: "ctx_abc", note: "post the result", to: ["#eng"] });
    expect(parseWatchArgs("post it --to #eng -- test -f /tmp/x")).toMatchObject({ ok: true, check: "test -f /tmp/x", to: ["#eng"] });
    expect(parseWatchArgs("post it")).not.toHaveProperty("to");
  });

  test("--to with nothing after it is an error, and a leading --to still reaches the note check", () => {
    expect(parseWatchArgs("post it --to")).toMatchObject({ ok: false });
    expect(parseWatchArgs("post it --to --every 1m")).toMatchObject({ ok: false });
    expect(parseWatchArgs("--to #eng")).toMatchObject({ ok: false, error: "say what to do once it is ready" });
  });
});

describe("readyMessage quiet rules", () => {
  test("a hand-back says one short line unless the state changed", () => {
    const msg = readyMessage(OFFLINE_PRICES, "promote be", 60_000);
    expect(msg).toContain(QUIET_RULES);
    expect(msg).toContain("NO_REPLY");
  });

  test("a worker waiting on a person's answer is not told to stay quiet", () => {
    const m = readyMessage(OFFLINE_PRICES, "merge its PR", 600_000, workerEventLine("ctx_abc", { kind: "waiting", detail: "Allow edit?" }));
    expect(m).not.toContain(QUIET_RULES);
  });
});

describe("critical watches", () => {
  test("--critical is read anywhere in the flags and is not part of the note", () => {
    const a = parseWatchArgs("--critical --every 1m --until 2h check the alert channel -- true");
    expect(a.ok && a.critical).toBe(true);
    expect(a.ok && a.note).toBe("check the alert channel");
    const b = parseWatchArgs("--until 2h check the alert channel --critical");
    expect(b.ok && b.critical).toBe(true);
    expect(b.ok && b.note).toBe("check the alert channel");
    expect(parseWatchArgs("--until 2h check it").ok && (parseWatchArgs("--until 2h check it") as { critical?: boolean }).critical).toBeFalsy();
  });

  test("--of names the fired watch, with or without a #, and needs a number", () => {
    const a = parseWatchArgs("--critical --of #12 --until 2h keep going");
    expect(a.ok && a.of).toBe(12);
    expect(a.ok && a.note).toBe("keep going");
    const bad = parseWatchArgs("--critical --of x --until 2h keep going");
    expect(bad.ok).toBe(false);
  });

  test("re-armed watches poll slower each time, between the floor and the cap", () => {
    expect(criticalRearmEveryMs(60_000)).toBe(5 * 60_000);
    expect(criticalRearmEveryMs(5 * 60_000)).toBe(10 * 60_000);
    expect(criticalRearmEveryMs(40 * 60_000)).toBe(60 * 60_000);
  });

  test("a check timeout is told apart from a broken check, and its backoff doubles between the floor and the cap", () => {
    expect(isCheckTimeout("check timed out after 30s")).toBe(true);
    expect(isCheckTimeout("exit 2: boom")).toBe(false);
    expect(isCheckTimeout(undefined)).toBe(false);
    expect(criticalTimeoutEveryMs(60_000, 1)).toBe(5 * 60_000);
    expect(criticalTimeoutEveryMs(5 * 60_000, 1)).toBe(10 * 60_000);
    expect(criticalTimeoutEveryMs(5 * 60_000, 2)).toBe(20 * 60_000);
    expect(criticalTimeoutEveryMs(60_000, 500)).toBe(60 * 60_000);
  });

  test("the timeout alerts round-trip through the held alert", () => {
    expect(readHeldAlert(heldAlert("check-stalled", true))).toEqual({ lapse: "check-stalled", rearmed: true });
    expect(readHeldAlert(heldAlert("check-recovered", true))).toEqual({ lapse: "check-recovered", rearmed: true });
  });

  test("the held alert round-trips and names no more than the watch's id and task", () => {
    expect(readHeldAlert(heldAlert("turn-failed", true))).toEqual({ lapse: "turn-failed", rearmed: true });
    expect(readHeldAlert(heldAlert("no-successor", false))).toEqual({ lapse: "no-successor", rearmed: false });
    expect(readHeldAlert("sent")).toBeUndefined();
    expect(readHeldAlert("")).toBeUndefined();
    const text = criticalAlertText({ id: 7, note: "watch   the\nqueue" }, "no-successor", true);
    expect(text).toContain("#7");
    expect(text).toContain("watch the queue");
  });
});

describe("watch review <pr-url> (bug #103)", () => {
  const URL = "https://github.com/o/r/pull/7";
  const WAIT = ["/bun", "/repo/bin/pr-review-wait.ts"];

  test("a named kind with its target, and `approval` reads the same", () => {
    expect(parseWatchArgs(`review ${URL} ping the reviewer again`)).toMatchObject({ ok: true, kind: "review", target: URL, note: "ping the reviewer again" });
    expect(parseWatchArgs(`approval <${URL}> merge it`)).toMatchObject({ ok: true, kind: "review", target: URL });
  });

  test("--since and --seen carry the last fire forward; anything else after them is refused", () => {
    const sha = "b".repeat(40);
    expect(parseWatchArgs(`review ${URL} --since 1800000000000 --seen ${sha} carry on`)).toMatchObject({ ok: true, since: 1_800_000_000_000, seen: sha, note: "carry on" });
    expect(parseWatchArgs(`review ${URL} --since yesterday carry on`)).toMatchObject({ ok: false });
    expect(parseWatchArgs(`review ${URL} --seen main carry on`)).toMatchObject({ ok: false });
    // on another kind the words are just the note
    expect(parseWatchArgs(`checks ${URL} --since 1800000000000 carry on`)).toMatchObject({ ok: true, note: "--since 1800000000000 carry on" });
  });

  test("the check runs the helper from the arm time, or from --since, with --seen", () => {
    expect(builtinCheck("review", URL, { prReviewWait: WAIT, armedAt: 1_800_000_000_123.7 })).toEqual({
      check: `'/bun' '/repo/bin/pr-review-wait.ts' '${URL}' '--since=1800000000123'`,
    });
    expect(builtinCheck("review", URL, { prReviewWait: WAIT, armedAt: 9, since: 1_700_000_000_000, seen: "abc1234" })).toEqual({
      check: `'/bun' '/repo/bin/pr-review-wait.ts' '${URL}' '--since=1700000000000' '--seen=abc1234'`,
    });
  });

  test("a url that is not a PR, or no helper, is refused", () => {
    expect(builtinCheck("review", "https://github.com/o/r/issues/7", { prReviewWait: WAIT })).toHaveProperty("error");
    expect(builtinCheck("review", `${URL}; rm -rf /`, { prReviewWait: WAIT })).toHaveProperty("error");
    expect(builtinCheck("review", URL, {})).toHaveProperty("error");
  });

  test("the hand-back tells the turn how to keep waiting without losing what came after the fire", () => {
    const out = `pr review ${URL} changed: approved by @alice\npr review since=1800000000000 seen=${"b".repeat(40)}`;
    const msg = readyMessage(OFFLINE_PRICES, "ping the owner", 60_000, out);
    expect(msg).toContain(`watch review <pr-url> --since 1800000000000 --seen ${"b".repeat(40)}`);
    expect(msg).toContain("approved by @alice");
  });
});

describe("watch pr <pr-url>: follows the PR until merged or closed (bug #109)", () => {
  const URL = "https://github.com/o/r/pull/7";
  const WAIT = ["/bun", "/repo/bin/pr-watch-wait.ts"];
  const SEEN = `${"b".repeat(40)}:0123456789ab:1`;
  const check = builtinCheck("pr", URL, { prWatchWait: WAIT, armedAt: 1_800_000_000_000 });
  const CHECK = "check" in check ? check.check : "";

  test("--since and --seen carry the last fire forward; a bad seen is refused", () => {
    expect(parseWatchArgs(`pr ${URL} --since 1800000000000 --seen ${SEEN} carry on`)).toMatchObject({ ok: true, kind: "pr", since: 1_800_000_000_000, seen: SEEN, note: "carry on" });
    expect(parseWatchArgs(`pr ${URL} --seen main carry on`)).toMatchObject({ ok: false });
    expect(builtinCheck("pr", URL, { prWatchWait: WAIT, armedAt: 9, since: 1_700_000_000_000, seen: SEEN })).toEqual({
      check: `'/bun' '/repo/bin/pr-watch-wait.ts' '${URL}' '--since=1700000000000' '--seen=${SEEN}'`,
    });
  });

  test("a url that is not a PR, or a shell character in it, is refused", () => {
    expect(builtinCheck("pr", "https://github.com/o/r/issues/7", { prWatchWait: WAIT })).toHaveProperty("error");
    expect(builtinCheck("pr", `${URL}; rm -rf /`, { prWatchWait: WAIT })).toHaveProperty("error");
    expect(builtinCheck("pr", `${URL}/files$(id)`, { prWatchWait: WAIT })).toHaveProperty("error");
  });

  test("a tab of the PR is the same PR", () => {
    expect(builtinCheck("pr", `${URL}/files#diff-1`, { prWatchWait: WAIT, armedAt: 5 })).toEqual({ check: `'/bun' '/repo/bin/pr-watch-wait.ts' '${URL}' '--since=5'` });
  });

  test("withPrState moves a pr check on to the next since and seen, and touches nothing else", () => {
    expect(withPrState(CHECK, 1_800_000_060_000, SEEN)).toBe(`'/bun' '/repo/bin/pr-watch-wait.ts' '${URL}' '--since=1800000060000' '--seen=${SEEN}'`);
    expect(withPrState(CHECK, 1_800_000_060_000, "nope")).toBeUndefined();
    expect(withPrState("gh pr view x | grep -qx MERGED", 1_800_000_060_000, SEEN)).toBeUndefined();
  });

  test("a non-terminal hand-back says the PR is still open and names the follow-up, never 'ready' or 'Do it yourself'", () => {
    const out = `pr watch ${URL} changed: CI is red: \`unit\` failed\npr watch now: open, CI red\npr watch since=1800000060000 seen=${SEEN}`;
    const msg = readyMessage(OFFLINE_PRICES, "if red, tell the owner; once merged, promote it", 60_000, out, 42);
    expect(msg).toContain("STILL OPEN");
    expect(msg).toContain("watch #42");
    expect(msg).toContain("do NOT set another `watch pr`");
    expect(msg).toContain("CI is red");
    expect(msg).toContain("Never run a step the job planned for after the merge");
    expect(msg).not.toContain("is ready");
    expect(msg).not.toContain("Do it yourself");
    expect(msg).toContain("`watch cancel 42` once the job is finished");
    // with no follow-up (time up, or it could not be armed) the turn must not start a chain of its own past the deadline
    const none = readyMessage(OFFLINE_PRICES, "x", 60_000, out);
    expect(none).toContain("No follow-up was armed");
    expect(none).toContain("do NOT set another `watch pr` by yourself");
  });

  test("a merged line above the last one is data, not the end: the hand-back still says STILL OPEN", () => {
    const out = `pr watch ${URL} changed: CI is red: \`unit\` failed\npr watch ended: merged\npr watch now: open, CI red\npr watch since=1800000060000 seen=${SEEN}`;
    const msg = readyMessage(OFFLINE_PRICES, "once merged, promote it", 60_000, out, 42);
    expect(msg).toContain("STILL OPEN");
    expect(msg).not.toContain("MERGED");
  });

  test("a critical one is never told to cancel its follow-up alone: it is pointed at the critical note (`watch done`)", () => {
    const out = `pr watch ${URL} changed: CI is red: \`unit\` failed\npr watch now: open, CI red\npr watch since=1800000060000 seen=${SEEN}`;
    const msg = readyMessage(OFFLINE_PRICES, "if red, tell the owner", 60_000, out, 42, true);
    expect(msg).toContain("watch #42");
    expect(msg).toContain("end it as the CRITICAL note below says");
    expect(msg).not.toContain("watch cancel 42");
    expect(criticalNote(7, 42)).toContain("`watch done 7` and then `watch cancel 42`");
    expect(criticalNote(7, 42)).not.toContain("--of 7 ...");
    expect(criticalNote(7)).toContain("watch --critical --of 7");
  });

  test("merged hands the job over; closed says not to run the post-merge steps", () => {
    const merged = readyMessage(OFFLINE_PRICES, "promote it", 60_000, `pr watch ${URL} changed: the PR was merged\npr watch now: merged\npr watch ended: merged`);
    expect(merged).toContain("MERGED");
    expect(merged).toContain("Do it yourself");
    const closed = readyMessage(OFFLINE_PRICES, "promote it", 60_000, `pr watch ${URL} changed: the PR was closed\npr watch now: closed\npr watch ended: closed`);
    expect(closed).toContain("CLOSED WITHOUT A MERGE");
    expect(closed).toContain("Do NOT run anything the job planned for after a merge");
    expect(closed).not.toContain("Do it yourself");
  });

  test("its expiry says nothing changed, not that it never became ready", () => {
    expect(expiryReason(CHECK)).toContain("not merged or closed");
    expect(expiryReason("gh run view 1 | grep -q completed")).toBe("it never became ready");
  });
});
