import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_TURN_IMAGE } from "../../src/domain/turnImage.ts";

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
    for (const args of [["--bogus"], ["--print", "x"], ["a", "b"], ["--cli-version", "2.1.352"], ["--tag", "jarvis-turn:x"], ["--cli-version", "2.1.352", "--tag", "jarvis-turn:x", "y"], ["--PRINT"], ["-h"], [" "]]) {
      const r = run(...args);
      expect(r.exitCode).toBe(2);
      expect(r.stderr.toString()).toContain("usage:");
      expect(r.stderr.toString()).not.toContain("not installed");
    }
  });
  test("a version or tag that is not plainly one is refused before anything runs", () => {
    for (const v of ["latest", "2.1", "2.1.352;id", "2.1.352 ", "2.1.352\n3", "$(id)", "--print", ""]) expect(run("--cli-version", v, "--tag", "jarvis-turn:x").exitCode).toBe(2);
    for (const t of ["other:1", "jarvis-turn:", "jarvis-turn:-x", "jarvis-turn:a b", "jarvis-turn:a;id", "docker.io/x/jarvis-turn:1", ""]) expect(run("--cli-version", "2.1.352", "--tag", t).exitCode).toBe(2);
    expect(run("--cli-version", "2.1.352", "--tag", "jarvis-turn:1-2.1.352").exitCode).toBe(127); // good arguments: on to the missing CLI
  });
  test("it refuses to build over a tag that exists, and builds a new one with the given version", () => {
    const dir = mkdtempSync(join(tmpdir(), "build-"));
    const calls = join(dir, "calls");
    // a fake `container`: only `jarvis-turn:1` exists
    writeFileSync(join(dir, "container"), `#!/bin/bash\necho "$*" >> ${calls}\nif [ "$1 $2" = "image inspect" ]; then [ "$3" = jarvis-turn:1 ]; fi\n`, { mode: 0o755 });
    const go = (...args: string[]) => Bun.spawnSync(["bash", SCRIPT, ...args], { env: { PATH: `${dir}:/usr/bin:/bin` } });
    const over = go("--cli-version", "2.1.352", "--tag", "jarvis-turn:1");
    expect(over.exitCode).toBe(1);
    expect(over.stderr.toString()).toContain("exists already");
    expect(readFileSync(calls, "utf8")).not.toMatch(/^(run|commit)/m);
    expect(go("--cli-version", "2.1.352", "--tag", "jarvis-turn:1-2.1.352").exitCode).toBe(0);
    const ran = readFileSync(calls, "utf8");
    expect(ran).toContain("CLAUDE_CODE_VERSION=2.1.352");
    expect(ran).toMatch(/^commit jarvis-turn-build-\d+ jarvis-turn:1-2\.1\.352$/m);
  });
  test("a build VM that cannot reach the npm registry stops with exit 75 before the setup, and is removed", () => {
    const dir = mkdtempSync(join(tmpdir(), "build-blocked-"));
    const calls = join(dir, "calls");
    writeFileSync(join(dir, "container"), `#!/bin/bash\necho "$*" >> ${calls}\ncase "$*" in "image inspect"*|exec*registry.npmjs.org*) exit 1 ;; esac\n`, { mode: 0o755 });
    const r = Bun.spawnSync(["bash", SCRIPT, "--cli-version", "2.1.352", "--tag", "jarvis-turn:1-2.1.352"], { env: { PATH: `${dir}:/usr/bin:/bin` } });
    expect(r.exitCode).toBe(75);
    expect(r.stderr.toString()).toContain("cannot reach");
    const ran = readFileSync(calls, "utf8");
    expect(ran).not.toMatch(/^(copy|commit)|setup\.sh/m);
    expect(ran).toMatch(/^rm jarvis-turn-build-\d+$/m);
  });
  test("its image version is the one the bot names its tags with", () => {
    expect(run("--print").stdout.toString().trim()).toBe(DEFAULT_TURN_IMAGE);
  });
  test("no argument gets past the argument check (here it stops at the missing CLI, exit 127)", () => {
    const r = run();
    expect(r.exitCode).toBe(127);
    expect(r.stderr.toString()).toContain("not installed");
  });
});
