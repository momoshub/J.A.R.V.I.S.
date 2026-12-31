import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { parseWatchArgs } from "../../src/domain/watch.ts";

const SCRIPT = join(import.meta.dir, "..", "..", "bin", "jarvis-run.sh");
const TICKET = "a".repeat(32);

/** Run the helper against a throwaway endpoint, returning what it did. */
const run = async (args: string[], env: Record<string, string> = {}) => {
  // The endpoint is a local server that echoes the payload back, so the test
  // sees exactly what the bot would have received.
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => new Response(await req.text(), { headers: { "content-type": "text/plain" } }),
  });
  try {
    const proc = Bun.spawn({
      cmd: ["bash", SCRIPT, `http://127.0.0.1:${server.port}/run`, ...args],
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, ...env },
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, code };
  } finally {
    server.stop(true);
  }
};

describe("jarvis-run.sh", () => {
  test("takes the ticket from the environment, never from the arguments", async () => {
    const { stdout, code } = await run(["ticket", "the", "webhook", "drops"], { JARVIS_RUN_TICKET: TICKET });
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ticket: TICKET, line: "ticket the webhook drops" });
  });

  test("an old habit of passing one does not become part of the command", async () => {
    // a resumed session remembers the signature that took a ticket second, and
    // the ticket it remembers is dead - so it is dropped, not sent
    const stale = "b".repeat(32);
    const { stdout, code } = await run([stale, "ticket", "something"], { JARVIS_RUN_TICKET: TICKET });
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ticket: TICKET, line: "ticket something" });
  });

  test("a word that merely looks like an argument is left alone", async () => {
    const { stdout } = await run(["bomb", "money", "9", "<link>"], { JARVIS_RUN_TICKET: TICKET });
    expect(JSON.parse(stdout).line).toBe("bomb money 9 <link>");
  });

  test("--show is sent as show: true and is not part of the command", async () => {
    const { stdout, code } = await run(["--show", "review", "that"], { JARVIS_RUN_TICKET: TICKET });
    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ ticket: TICKET, line: "review that", show: true });
  });

  test("no --show leaves show out of the payload", async () => {
    const { stdout } = await run(["mindful"], { JARVIS_RUN_TICKET: TICKET });
    expect(JSON.parse(stdout)).not.toHaveProperty("show");
  });

  test("an old ticket is dropped on either side of --show", async () => {
    const stale = "b".repeat(32);
    for (const args of [[stale, "--show", "ticket", "x"], ["--show", stale, "ticket", "x"]]) {
      const { stdout } = await run(args, { JARVIS_RUN_TICKET: TICKET });
      expect(JSON.parse(stdout)).toEqual({ ticket: TICKET, line: "ticket x", show: true });
    }
  });

  test("--show with no command is a usage error", async () => {
    const { code } = await run(["--show"], { JARVIS_RUN_TICKET: TICKET });
    expect(code).toBe(2);
  });

  test("no ticket in the environment is refused, loudly", async () => {
    const { code, stderr } = await run(["ticket", "x"], { JARVIS_RUN_TICKET: "" });
    expect(code).toBe(3);
    expect(stderr).toContain("no ticket in this turn's environment");
  });

  describe("a watch note passed as one argument stays one note (bug #116)", () => {
    const URL = "https://github.com/o/r/pull/7";
    const NOTE = "on green: post --to the thread (and merge) -- then close";

    test("the note goes back in quotes and parses as a note, not options or a check", async () => {
      const { stdout, code } = await run(["watch", "pr", URL, NOTE], { JARVIS_RUN_TICKET: TICKET });
      expect(code).toBe(0);
      const line: string = JSON.parse(stdout).line;
      expect(line).toBe(`watch pr ${URL} "${NOTE}"`);
      const a = parseWatchArgs(line.slice("watch ".length));
      expect(a).toMatchObject({ ok: true, kind: "pr", target: URL, note: NOTE, check: "" });
      expect(a.ok && a.to).toBeUndefined();
    });

    test("a real --to before and a real check after the -- argument are kept as such", async () => {
      const check = `gh pr view 7 --json state -q .state | grep -q "MERGED"`;
      const { stdout } = await run(["watch", "--to", "#ops", NOTE, "--", check], { JARVIS_RUN_TICKET: TICKET });
      const line: string = JSON.parse(stdout).line;
      expect(line).toBe(`watch --to #ops "${NOTE}" -- ${check}`);
      const a = parseWatchArgs(line.slice("watch ".length));
      expect(a).toMatchObject({ ok: true, to: ["#ops"], note: NOTE, check });
    });

    test("quotes and backslashes in the note survive the round trip", async () => {
      const tricky = String.raw`say "done" at C:	mp -- x`;
      const { stdout } = await run(["Watch", tricky], { JARVIS_RUN_TICKET: TICKET });
      const line: string = JSON.parse(stdout).line;
      expect(parseWatchArgs(line.slice("watch ".length))).toMatchObject({ ok: true, note: tricky, check: "" });
    });

    test("a check inside the note's quotes stays in the note: `--` must be its own argument", async () => {
      const { stdout } = await run(["watch", "re-arm it -- gh pr checks 12 | grep -q pass"], { JARVIS_RUN_TICKET: TICKET });
      const line: string = JSON.parse(stdout).line;
      expect(line).toBe(`watch "re-arm it -- gh pr checks 12 | grep -q pass"`);
      expect(parseWatchArgs(line.slice("watch ".length))).toMatchObject({ ok: true, check: "", note: "re-arm it -- gh pr checks 12 | grep -q pass" });
    });

    test("an option given with its value, and a named wait given with its target, are not quoted", async () => {
      const { stdout } = await run(["watch", "pr " + URL, "--every 5m", "merge it now"], { JARVIS_RUN_TICKET: TICKET });
      const line: string = JSON.parse(stdout).line;
      expect(line).toBe(`watch pr ${URL} --every 5m "merge it now"`);
      expect(parseWatchArgs(line.slice("watch ".length))).toMatchObject({ ok: true, kind: "pr", target: URL, everyMs: 300_000, note: "merge it now" });
      // a later argument that opens with a keyword is a note like any other
      const late = await run(["watch", "--until", "1h", "pr 7 merged: deploy"], { JARVIS_RUN_TICKET: TICKET });
      expect(JSON.parse(late.stdout).line).toBe(`watch --until 1h "pr 7 merged: deploy"`);
    });

    test("a first-argument note that only starts with a named-wait word is quoted (review round 1)", async () => {
      for (const n of ["reply to the thread --to #ops once done", "review the diff -- then merge", "PR 42 is green: merge and post --to the thread"]) {
        const { stdout } = await run(["watch", n], { JARVIS_RUN_TICKET: TICKET });
        const line: string = JSON.parse(stdout).line;
        expect(line).toBe(`watch "${n}"`);
        const a = parseWatchArgs(line.slice("watch ".length));
        expect(a).toMatchObject({ ok: true, note: n, check: "" });
        expect(a.ok && (a.kind ?? a.to)).toBeUndefined();
      }
      const r = await run(["watch", "reply https://x.slack.com/archives/C1/p1 from <@U0USER0001>", "answer them"], { JARVIS_RUN_TICKET: TICKET });
      expect(parseWatchArgs(JSON.parse(r.stdout).line.slice("watch ".length))).toMatchObject({ ok: true, kind: "reply", from: "U0USER0001", note: "answer them" });
    });

    test("curly quotes inside a note do not end the helper's quoted word (review round 1)", async () => {
      const n = "reply \u201cok\u201d then post --to #general -- and close";
      const { stdout } = await run(["watch", "pr", URL, n], { JARVIS_RUN_TICKET: TICKET });
      const a = parseWatchArgs(JSON.parse(stdout).line.slice("watch ".length));
      expect(a).toMatchObject({ ok: true, kind: "pr", target: URL, note: n, check: "" });
      expect(a.ok && a.to).toBeUndefined();
    });

    test("a named wait in any case stays one; with options inside, or a note split over a curly pair, it is quoted (review round 2)", async () => {
      const caps = await run(["watch", `CHECKS ${URL}`, "merge it"], { JARVIS_RUN_TICKET: TICKET });
      expect(parseWatchArgs(JSON.parse(caps.stdout).line.slice("watch ".length))).toMatchObject({ ok: true, kind: "checks", note: "merge it" });
      const opts = await run(["watch", `pr ${URL} --until 2h`], { JARVIS_RUN_TICKET: TICKET });
      expect(JSON.parse(opts.stdout).line).toBe(`watch "pr ${URL} --until 2h"`);
      const split = await run(["watch", "\u201cfoo", "bar\u201d --to #x -- y"], { JARVIS_RUN_TICKET: TICKET });
      const a = parseWatchArgs(JSON.parse(split.stdout).line.slice("watch ".length));
      expect(a).toMatchObject({ ok: true, note: "\u201cfoo bar\u201d --to #x -- y", check: "" });
      expect(a.ok && a.to).toBeUndefined();
    });

    test("a whole line passed as one argument is sent as typed", async () => {
      const whole = `watch pr ${URL} "post --to the thread -- then"`;
      const { stdout } = await run([whole], { JARVIS_RUN_TICKET: TICKET });
      expect(JSON.parse(stdout).line).toBe(whole);
    });

    test("an unquoted watch, and every other command, are joined as before", async () => {
      const w = await run(["watch", "--every", "2m", "post", "it", "--", "test -f /tmp/x"], { JARVIS_RUN_TICKET: TICKET });
      expect(JSON.parse(w.stdout).line).toBe("watch --every 2m post it -- test -f /tmp/x");
      const r = await run(["remind", "me", "in", "2h", "buy milk and eggs"], { JARVIS_RUN_TICKET: TICKET });
      expect(JSON.parse(r.stdout).line).toBe("remind me in 2h buy milk and eggs");
      const s = await run(["--show", "watch", "pr", URL, "merge it now"], { JARVIS_RUN_TICKET: TICKET });
      expect(JSON.parse(s.stdout)).toEqual({ ticket: TICKET, line: `watch pr ${URL} "merge it now"`, show: true });
    });
  });

  test("a ticket but no command is a usage error, not an empty run", async () => {
    const { code } = await run([TICKET], { JARVIS_RUN_TICKET: TICKET });
    expect(code).toBe(2);
  });
});
