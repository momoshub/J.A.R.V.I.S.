import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(60_000);

const fixture = join(import.meta.dir, "fixtures", "bootDashboard.ts");
const KEY = "boot-secret-0123456789";

type Boot = { rootError: boolean; errors: unknown; stored: string | null; current: string | null; hash: string; calls: { url: string; authorized: boolean }[]; initialized: boolean };
const boot = async (mode: "first" | "last" | "paste"): Promise<Boot> => {
  const p = Bun.spawn({ cmd: ["bun", fixture, mode], stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`fixture failed: ${err}`);
  return JSON.parse(out.trim().split("\n").at(-1) ?? "{}") as Boot;
};

describe("the dashboard boots with the key in the address (bug: the router fired its first request before the key was stored)", () => {
  test("in main.tsx's order every first request carries the bearer, the key stays stored and the fragment leaves the address", async () => {
    const r = await boot("first");
    expect(r.initialized).toBe(true);
    expect(r.calls.length).toBeGreaterThan(0);
    expect(r.calls.filter((c) => !c.authorized)).toEqual([]);
    expect(r).toMatchObject({ stored: KEY, current: KEY, hash: "" });
  });

  test("the guard bites: capturing AFTER the router (the old order) sends the first requests with no bearer", async () => {
    const r = await boot("last");
    expect(r.calls.some((c) => !c.authorized)).toBe(true);
  });

  test("a link pasted into an already-open tab (hash change only) stores the key, drops the fragment and the failed route loads again", async () => {
    const r = await boot("paste");
    expect(r.rootError).toBe(true);
    expect(r.errors).toBeNull();
    expect(r.calls.length).toBeGreaterThan(0);
    expect(r.calls.filter((c) => !c.authorized)).toEqual([]);
    expect(r).toMatchObject({ stored: KEY, current: KEY, hash: "" });
  });

  test("main.tsx imports the capture module before anything that builds the router", () => {
    const src = readFileSync(resolve(import.meta.dir, "..", "..", "web", "src", "main.tsx"), "utf8");
    const imports = [...src.matchAll(/^import\s+(?:[^"']*from\s+)?["']([^"']+)["']/gm)].map((m) => m[1]);
    expect(imports[0]).toBe("./bootKey.ts");
    expect(imports.indexOf("./bootKey.ts")).toBeLessThan(imports.indexOf("./routes/router.tsx"));
    expect(src).toContain('addEventListener("hashchange"');
    expect(src).toContain("adoptAndRevalidate(");
  });

  test("every root `bun install` also installs the dashboard's deps, because the root suite boots the real router", () => {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, "..", "..", "package.json"), "utf8")) as { scripts: Record<string, string> };
    // frozen: a web/bun.lock that drifted from web/package.json must fail the root install, as the CI web install used to
    // guarded: an export without web/ (a bare source tree) must still install
    expect(pkg.scripts.postinstall).toBe("[ ! -d web ] || (cd web && bun install --frozen-lockfile)");
    expect(pkg.scripts["web:install"]).toBe("cd web && bun install");
  });

  test("the postinstall skips a tree with no web/ but never swallows a real web install failure", () => {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, "..", "..", "package.json"), "utf8")) as { scripts: Record<string, string> };
    const dir = mkdtempSync(join(tmpdir(), "postinstall-"));
    try {
      const shims = join(dir, "shims");
      mkdirSync(shims);
      writeFileSync(join(shims, "bun"), "#!/usr/bin/env bash\necho \"bun $* @$(basename \"$PWD\")\" >> \"$BUN_LOG\"\nexit \"${BUN_EXIT:-0}\"\n");
      chmodSync(join(shims, "bun"), 0o755);
      const run = (cwd: string, exit: string) =>
        Bun.spawnSync(["sh", "-c", pkg.scripts.postinstall ?? ""], { cwd, env: { ...process.env, PATH: `${shims}:${process.env.PATH ?? ""}`, BUN_LOG: join(dir, "log"), BUN_EXIT: exit } }).exitCode;
      const bare = join(dir, "bare");
      mkdirSync(bare);
      expect(run(bare, "0")).toBe(0);
      const withWeb = join(dir, "full");
      mkdirSync(join(withWeb, "web"), { recursive: true });
      expect(run(withWeb, "0")).toBe(0);
      expect(readFileSync(join(dir, "log"), "utf8")).toBe("bun install --frozen-lockfile @web\n");
      expect(run(withWeb, "1")).not.toBe(0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
