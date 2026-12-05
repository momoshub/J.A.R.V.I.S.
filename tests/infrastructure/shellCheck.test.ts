import { describe, expect, test } from "bun:test";
import { builtinCheck } from "../../src/domain/watch.ts";
import { createCheckValidator, createShellCheck } from "../../src/infrastructure/system/shellCheck.ts";

describe("shell check", () => {
  test("runs a predicate and reports its exit code and output", async () => {
    const check = createShellCheck();
    expect(await check("echo hi; exit 0", 5_000)).toEqual({ code: 0, output: "hi\n" });
    expect((await check("exit 3", 5_000)).code).toBe(3);
  });

  test("a read-only Slack ticket reaches the predicate for the length of one run, and no longer", async () => {
    const events: string[] = [];
    const check = createShellCheck(undefined, () => {
      events.push("issued");
      return { env: { JARVIS_SLACK_TICKET: "jvsl_one-check" }, done: () => void events.push("done") };
    });
    const res = await check('echo "[$JARVIS_SLACK_TICKET]"', 5_000);
    expect(res.output).toBe("[jvsl_one-check]\n");
    expect(events).toEqual(["issued", "done"]);
    // a second run asks again rather than reusing the first
    await check("true", 5_000);
    expect(events).toEqual(["issued", "done", "issued", "done"]);
  });

  test("the ticket is handed back even when the predicate fails to run", async () => {
    const events: string[] = [];
    const check = createShellCheck("/nonexistent-dir-for-test", () => ({ env: {}, done: () => void events.push("done") }));
    const res = await check("true", 5_000);
    expect(res.code).toBe(-1);
    expect(events).toEqual(["done"]);
  });
});

describe("shell check timeout", () => {
  test("a predicate killed by the clock is an error, not a quiet non-zero", async () => {
    const check = createShellCheck();
    const res = await check("sleep 5", 200);
    expect(res.error).toContain("timed out");
  });
});

describe("shell check exit contract: 0 ready, 1 not yet, anything else broken", () => {
  const check = createShellCheck();

  test("exit 0 is ready and exit 1 is not yet, neither is an error", async () => {
    expect(await check("exit 0", 5_000)).toEqual({ code: 0, output: "" });
    expect(await check("echo waiting; exit 1", 5_000)).toEqual({ code: 1, output: "waiting\n" });
  });

  test("exit 2 and up is broken, and carries the first stderr line as its reason", async () => {
    const res = await check("echo noise; echo 'thread_not_found' >&2; echo more >&2; exit 2", 5_000);
    expect(res.code).toBe(2);
    expect(res.error).toBe("exit 2: thread_not_found");
    expect((await check("exit 64", 5_000)).error).toContain("exit 64");
  });

  test("grep on a missing file and a sh syntax error are broken, not a quiet no", async () => {
    const missing = await check("grep -q ready /nonexistent-file-for-test", 5_000);
    expect(missing.code).toBeGreaterThanOrEqual(2);
    expect(missing.error).toContain("/nonexistent-file-for-test");
    const syntax = await check("if then fi (", 5_000);
    expect(syntax.code).toBeGreaterThanOrEqual(2);
    expect(syntax.error).toBeDefined();
  });

  test("a broken check with no stderr still says its exit code", async () => {
    expect((await check("exit 3", 5_000)).error).toBe("exit 3: no output");
    expect((await check("echo only-stdout; exit 3", 5_000)).error).toBe("exit 3: only-stdout");
  });

  test("127 (command not found) and a timeout are broken", async () => {
    const missing = await check("definitely-not-a-command-for-test", 5_000);
    expect(missing.code).toBe(127);
    expect(missing.error).toBeDefined();
    expect((await check("sleep 5", 200)).error).toContain("timed out");
  });
});

describe("the url kind maps every connection failure to not yet", () => {
  const check = createShellCheck();
  const run = async (url: string, env: Record<string, string> = {}) => {
    const built = builtinCheck("url", url);
    if (!("check" in built)) throw new Error(built.error);
    return createShellCheck(undefined, () => ({ env, done: () => {} }))(built.check, 15_000);
  };

  test("an answering server is ready, an HTTP error is not yet", async () => {
    let status = 200;
    const server = Bun.serve({ port: 0, fetch: () => new Response("x", { status }) });
    try {
      const url = `http://127.0.0.1:${server.port}/`;
      expect(await run(url)).toMatchObject({ code: 0 });
      status = 503;
      const down = await run(url);
      expect(down.code).toBe(1);
      expect(down.error).toBeUndefined();
      status = 404;
      expect((await run(url)).code).toBe(1);
    } finally {
      server.stop(true);
    }
  });

  test("connection refused is not yet, not broken", async () => {
    const server = Bun.serve({ port: 0, fetch: () => new Response("x") });
    const url = `http://127.0.0.1:${server.port}/`;
    server.stop(true);
    const res = await run(url);
    expect(res.code).toBe(1);
    expect(res.error).toBeUndefined();
  });

  test("a curl timeout is not yet", async () => {
    const built = builtinCheck("url", "http://127.0.0.1:9/");
    if (!("check" in built)) throw new Error(built.error);
    // the same wrapper with a stand-in curl that exits 28 (operation timed out)
    const res = await check(built.check.replace("curl -sfS --max-time 20 -o /dev/null", "sh -c 'exit 28' --"), 5_000);
    expect(res.code).toBe(1);
    expect(res.error).toBeUndefined();
  });

  test("curl missing is still broken (127)", async () => {
    const res = await run("http://127.0.0.1:9/", { PATH: "/nonexistent-path-for-test" });
    expect(res.code).toBe(127);
    expect(res.error).toBeDefined();
  });
});

describe("check validator: what may not be armed", () => {
  const validate = createCheckValidator(createShellCheck(), 5_000);

  test("a syntax error is refused with sh's reason, before anything runs", async () => {
    const why = await validate("if then fi (");
    expect(why).toContain("sh -n rejects it");
  });

  test("a dry run that exits 0 or 1 is accepted", async () => {
    expect(await validate("exit 0")).toBeUndefined();
    expect(await validate("exit 1")).toBeUndefined();
  });

  test("a dry run that exits 2 or more is refused with its first stderr line", async () => {
    const why = await validate("echo thread_not_found >&2; exit 2");
    expect(why).toContain("dry run");
    expect(why).toContain("thread_not_found");
    expect(await validate("grep -q x /nonexistent-file-for-test")).toContain("dry run");
  });

  test("127 and a timeout are refused", async () => {
    expect(await validate("definitely-not-a-command-for-test")).toContain("dry run");
    const slow = createCheckValidator(createShellCheck(), 200);
    expect(await slow("sleep 5")).toContain("timed out");
  });
});
