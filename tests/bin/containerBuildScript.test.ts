import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "..", "bin", "container-build.sh");
/** A PATH with a `container` that would record being called: the script must refuse before it gets there. */
const run = (...args: string[]) => Bun.spawnSync(["bash", SCRIPT, ...args], { env: { PATH: "/usr/bin:/bin" } });

describe("bin/container-build.sh arguments", () => {
  test("--print prints the pinned tag and builds nothing", () => {
    const r = run("--print");
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString().trim()).toMatch(/^jarvis-turn:\d+$/);
  });
  test("anything else prints usage and exits 2 before touching the container CLI (no build over the pinned tag)", () => {
    for (const args of [["--bogus"], ["--print", "x"], ["a", "b"], ["--PRINT"], ["-h"], [" "]]) {
      const r = run(...args);
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain("usage:");
      expect(r.stderr.toString()).not.toContain("not installed");
    }
  });
  test("no argument gets past the argument check (here it stops at the missing CLI, exit 127)", () => {
    const r = run();
    expect(r.exitCode).toBe(127);
    expect(r.stderr.toString()).toContain("not installed");
  });
});
