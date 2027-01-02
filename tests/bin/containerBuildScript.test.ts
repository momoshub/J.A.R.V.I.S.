import { describe, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
  /** The script with a fake `container` that has `images`, and a fake `bun` (the download) that ends with `download`. */
  const build = (o: { images?: string[]; download?: number; tag?: string; vmOnline?: boolean }) => {
    const dir = mkdtempSync(join(tmpdir(), "build-"));
    const calls = join(dir, "calls");
    const has = (o.images ?? [DEFAULT_TURN_IMAGE]).map((i) => `"image inspect ${i}"`).join("|") || "none";
    writeFileSync(
      join(dir, "container"),
      `#!/bin/bash\necho "container $*" >> ${calls}\ncase "$*" in ${has}) ;; "image inspect"*) exit 1 ;; *process.arch) echo arm64 ;; exec*registry.npmjs.org*) exit ${o.vmOnline === false ? 1 : 0} ;; esac\n`,
      { mode: 0o755 },
    );
    writeFileSync(join(dir, "bun"), `#!/bin/bash\necho "bun $*" >> ${calls}\ntouch "\${@: -1}/part"\nexit ${o.download ?? 0}\n`, { mode: 0o755 });
    const r = Bun.spawnSync(["bash", SCRIPT, "--cli-version", "2.1.352", "--tag", o.tag ?? "jarvis-turn:1-2.1.352"], { env: { PATH: `${dir}:/usr/bin:/bin`, TMPDIR: dir } });
    return { code: r.exitCode, err: r.stderr.toString(), ran: readFileSync(calls, "utf8"), left: readdirSync(dir).filter((n) => n.startsWith("jarvis-turn-build-")) };
  };

  test("it refuses to build over a tag that exists", () => {
    const r = build({ tag: DEFAULT_TURN_IMAGE });
    expect(r.code).toBe(1);
    expect(r.err).toContain("exists already");
    expect(r.ran).not.toMatch(/^container (run|commit)/m);
  });
  test("a CLI update starts from the default image, even when a newer one is there, without a network, and gets the two files only", () => {
    const r = build({ images: [DEFAULT_TURN_IMAGE, "jarvis-turn:1-2.1.340"] });
    expect(r.code).toBe(0);
    expect(r.ran).toMatch(/^container run -d --name jarvis-turn-build-\d+ --network none .* jarvis-turn:1 sleep 3600$/m);
    expect(r.ran.match(/^container run/gm)).toHaveLength(1);
    expect(r.ran).toMatch(/^bun --no-env-file bin\/fetch-cli-packages\.ts 2\.1\.352 arm64 /m);
    expect([...r.ran.matchAll(/^container copy .*:(\S+)$/gm)].map((m) => m[1])).toEqual(["/tmp/claude-code.tgz", "/tmp/claude-code-platform.tgz"]);
    expect(r.ran).toContain("npm install -g --offline");
    expect(r.ran).toMatch(/^container commit jarvis-turn-build-\d+ jarvis-turn:1-2\.1\.352$/m);
    expect(r.left).toEqual([]);
  });
  test("a download that fails stops it with the same exit code: 75 for no registry, else a failure; VM and folder go", () => {
    for (const code of [75, 1]) {
      const r = build({ download: code });
      expect(r.code).toBe(code);
      expect(r.ran).not.toMatch(/^container (copy|commit)/m);
      expect(r.ran).toMatch(/^container rm jarvis-turn-build-\d+$/m);
      expect(r.left).toEqual([]);
    }
  });
  test("without the default image it builds everything from the internet, and says 76 when the VM has none", () => {
    const r = build({ images: [] });
    expect(r.code).toBe(0);
    expect(r.ran).toContain("CLAUDE_CODE_VERSION=2.1.352");
    expect(r.ran).not.toContain("bun --no-env-file");
    const cut = build({ images: [], vmOnline: false });
    expect(cut.code).toBe(76);
    expect(cut.err).toContain("cannot reach");
    expect(cut.ran).not.toMatch(/^container (copy|commit)|setup\.sh/m);
    expect(cut.ran).toMatch(/^container rm jarvis-turn-build-\d+$/m);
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
