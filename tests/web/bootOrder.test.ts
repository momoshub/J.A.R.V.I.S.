import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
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
    expect(pkg.scripts.postinstall).toBe("cd web && bun install --frozen-lockfile");
    expect(pkg.scripts["web:install"]).toBe("cd web && bun install");
  });
});
