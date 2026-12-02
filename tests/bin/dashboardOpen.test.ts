import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const script = resolve(import.meta.dir, "..", "..", "bin", "dashboard-open.sh");
const SECRET = "k".repeat(48);

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A home with the secret file and shims for the two things that would open a browser: nothing real is started. */
const setup = () => {
  const home = mkdtempSync(join(tmpdir(), "dash-open-"));
  dirs.push(home);
  const file = join(home, "secret");
  writeFileSync(file, SECRET);
  const shims = join(home, "shims");
  mkdirSync(shims);
  for (const tool of ["osascript", "open"]) {
    writeFileSync(join(shims, tool), `#!/usr/bin/env bash\ntouch "${home}/${tool}.called"\ncat > /dev/null\n`);
    chmodSync(join(shims, tool), 0o755);
  }
  return { home, env: { HOME: home, DASHBOARD_SECRET_PATH: file, DASHBOARD_PORT: "2999", PATH: `${shims}:${process.env.PATH ?? ""}` } };
};

const run = async (args: string[], env: Record<string, string>) => {
  const p = Bun.spawn({ cmd: [script, ...args], env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
};

describe("bin/dashboard-open.sh --print --host", () => {
  test("prints the given origin with the key fragment, and nothing is opened", async () => {
    const { home, env } = setup();
    for (const [host, shown] of [
      ["http://box.tail1234.ts.net:2001", "http://box.tail1234.ts.net:2001"],
      ["https://dash.example.ts.net", "https://dash.example.ts.net"],
      ["http://100.64.0.7:2001", "http://100.64.0.7:2001"],
      ["http://[fd7a:115c::1]:2001", "http://[fd7a:115c::1]:2001"],
      ["http://box:2001/", "http://box:2001"],
    ] as const) {
      expect(await run(["--print", "--host", host], env)).toMatchObject({ code: 0, out: `${shown}/#key=${SECRET}\n`, err: "" });
    }
    expect(await run(["--host=http://box:2001", "--print"], env)).toMatchObject({ code: 0, out: `http://box:2001/#key=${SECRET}\n` });
    expect(existsSync(join(home, "osascript.called")) || existsSync(join(home, "open.called"))).toBe(false);
  });

  test("without --host the loopback URL is unchanged", async () => {
    const { env } = setup();
    expect(await run(["--print"], env)).toMatchObject({ code: 0, out: `http://127.0.0.1:2999/#key=${SECRET}\n` });
  });

  test("an origin with a path, userinfo, query, fragment, bad scheme or port is refused, and the secret is never printed", async () => {
    const { env } = setup();
    for (const bad of ["http://box/path", "http://user@box", "http://user:pw@box:2001", "http://box?x=1", "http://box#key=1", "ftp://box", "box:2001", "http://", "http://box:99999", "http://box:", "http://bo x", "http://box//", "javascript://box", 'http://box"', "http://box'", "http://box;ls", "http://box`id`", "http://box$(id)", "http://box\\x", "http://box\nx"]) {
      const r = await run(["--print", "--host", bad], env);
      expect([bad, r.code, r.out]).toEqual([bad, 2, ""]);
      expect(r.err).toContain("--host must be http(s)://host[:port]");
      expect(r.err).not.toContain(SECRET);
    }
  });

  test("--host needs a value and --print; it never opens the local browser; unknown flags are refused", async () => {
    const { home, env } = setup();
    expect((await run(["--print", "--host"], env)).code).toBe(2);
    const noPrint = await run(["--host", "http://box:2001"], env);
    expect(noPrint).toMatchObject({ code: 2, out: "" });
    expect(noPrint.err).toContain("only works with --print");
    expect((await run(["--bogus"], env)).code).toBe(2);
    expect(existsSync(join(home, "osascript.called")) || existsSync(join(home, "open.called"))).toBe(false);
  });

  test("a missing secret file still fails with nothing printed", async () => {
    const { home, env } = setup();
    const r = await run(["--print", "--host", "http://box:2001"], { ...env, DASHBOARD_SECRET_PATH: join(home, "nope") });
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
  });
});
