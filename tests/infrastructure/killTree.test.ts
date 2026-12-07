import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { killTree, releasable, stopProcess, sweepStrayGroups, trackGroup } from "../../src/infrastructure/llm/killTree.ts";

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const sleepers = async (): Promise<number[]> => {
  const out = Bun.spawnSync({ cmd: ["pgrep", "-f", "sleep 31700"], stdout: "pipe", stderr: "ignore" });
  return new TextDecoder()
    .decode(out.stdout)
    .split("\n")
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isInteger(n) && n > 0);
};

describe("killTree", () => {
  test("it kills grandchildren, which a plain kill leaves running", async () => {
    // measured: proc.kill() on a shell blocked waiting for its children left
    // the parent at exitCode null and two sleeps orphaned. That is a turn that
    // survives its own stop button.
    const proc = Bun.spawn({ cmd: ["sh", "-c", "sleep 31700 & sleep 31700"], stdout: "ignore", stderr: "ignore" });
    await Bun.sleep(300);
    expect((await sleepers()).length).toBeGreaterThan(0);

    killTree(proc.pid!, "SIGKILL");
    await Bun.sleep(400);

    expect(await sleepers()).toEqual([]);
    expect(alive(proc.pid!)).toBe(false);
  });

  test("killing a pid that is already gone is not an error", () => {
    const proc = Bun.spawn({ cmd: ["true"], stdout: "ignore", stderr: "ignore" });
    const pid = proc.pid!;
    expect(() => killTree(pid, "SIGKILL")).not.toThrow();
    expect(() => killTree(pid, "SIGKILL")).not.toThrow();
  });

  test("it refuses to signal init, whatever it is handed", () => {
    expect(() => killTree(1, "SIGKILL")).not.toThrow();
    expect(() => killTree(0, "SIGKILL")).not.toThrow();
    expect(() => killTree(-1, "SIGKILL")).not.toThrow();
  });
});

describe("stopProcess", () => {
  test("a process that IGNORES SIGTERM still dies", async () => {
    // this is the production case exactly: the wedged turn sat at 0% CPU with
    // no children, shrugged off SIGTERM, and only went down on SIGKILL - 26
    // minutes and four stop presses after it was first asked to stop
    const proc = Bun.spawn({
      cmd: ["bun", "-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      stdout: "ignore",
      stderr: "ignore",
    });
    await Bun.sleep(700);
    const pid = proc.pid!;
    expect(alive(pid)).toBe(true);

    stopProcess(proc as unknown as { pid?: number; kill: () => void; exitCode: number | null }, 300);
    await Bun.sleep(1200);

    expect(alive(pid)).toBe(false);
  });
});

const groupsFile = join(mkdtempSync(join(tmpdir(), "jarvis-groups-")), "turn-groups.json");

describe("bug #60: a stop that races the client's own forks", () => {
  const pgrepAll = (pattern: string): number[] =>
    new TextDecoder()
      .decode(Bun.spawnSync({ cmd: ["pgrep", "-f", pattern], stdout: "pipe", stderr: "ignore" }).stdout)
      .split("\n")
      .map((l) => Number(l.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);

  test("a detached client dies with everything it forked, even a stop sent the instant it spawned", async () => {
    // measured before the fix: `sh -c "sleep N; true"` stopped 0-3 ms after spawn left the sleep orphaned on init,
    // holding the turn's pipes, in ~20% of runs
    // each stop lists processes with blocking pgrep calls (~0.5 s at host load 20+): a few iterations, a roomy timeout
    for (let i = 0; i < 6; i++) {
      const proc = Bun.spawn({ cmd: ["sh", "-c", "sleep 31702; true"], stdout: "pipe", stderr: "pipe", stdin: "ignore", detached: true });
      trackGroup(proc, groupsFile);
      await Bun.sleep(i % 2 ? 0 : 5);
      stopProcess(proc, 300);
    }
    await Bun.sleep(900);
    expect(pgrepAll("sleep 31702")).toEqual([]);
  }, 30_000);

  test("the hard kill sweeps the group after the leader is already gone", async () => {
    // the leader dies on SIGTERM, its child ignores it and is reparented: only the group still names it
    const proc = Bun.spawn({
      cmd: ["sh", "-c", "(trap '' TERM; sleep 31703) & wait"],
      stdout: "ignore",
      stderr: "ignore",
      detached: true,
    });
    trackGroup(proc, groupsFile);
    await Bun.sleep(300);
    expect(pgrepAll("sleep 31703").length).toBeGreaterThan(0);
    stopProcess(proc, 300);
    await Bun.sleep(900);
    expect(pgrepAll("sleep 31703")).toEqual([]);
  });

  test("a stream the holder keeps open is let go once released", async () => {
    const proc = Bun.spawn({ cmd: ["sh", "-c", "sleep 31704 & wait"], stdout: "pipe", stderr: "ignore", detached: true });
    await Bun.sleep(200);
    process.kill(proc.pid!, "SIGKILL"); // the leader only: the sleep keeps the pipe
    let release!: () => void;
    const out = new Response(releasable(proc.stdout, new Promise<void>((r) => (release = r)))).text();
    setTimeout(release, 100);
    const t0 = performance.now();
    expect(await out).toBe("");
    expect(await proc.exited).toBe(137);
    expect(performance.now() - t0).toBeLessThan(2000);
    process.kill(-proc.pid!, "SIGKILL");
  });
});

describe("bug #60: a bot that dies hard does not leave turn clients behind", () => {
  const pgrep = (pattern: string): number[] =>
    new TextDecoder()
      .decode(Bun.spawnSync({ cmd: ["pgrep", "-f", pattern], stdout: "pipe", stderr: "ignore" }).stdout)
      .split("\n")
      .map((l) => Number(l.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);

  test("the boot sweep kills a group whose bot was SIGKILLed (no exit hook ran)", async () => {
    const file = join(mkdtempSync(join(tmpdir(), "jarvis-groups-")), "turn-groups.json");
    const script = `import { trackGroup } from ${JSON.stringify(join(import.meta.dir, "../../src/infrastructure/llm/killTree.ts"))};
      const p = Bun.spawn({ cmd: ["sh", "-c", "sleep " + (31700 + 5) + "; true"], stdout: "ignore", stderr: "ignore", detached: true });
      trackGroup(p, ${JSON.stringify(file)}); console.log("up"); setInterval(() => {}, 1000);`;
    const bot = Bun.spawn({ cmd: ["bun", "-e", script], stdout: "pipe", stderr: "ignore" });
    await bot.stdout.getReader().read();
    await Bun.sleep(200);
    expect(pgrep("sleep 31705").length).toBeGreaterThan(0);
    bot.kill("SIGKILL");
    await bot.exited;
    await Bun.sleep(200);
    expect(pgrep("sleep 31705").length).toBeGreaterThan(0); // survived its bot: the hole the sweep closes
    expect(sweepStrayGroups(file).length).toBe(1);
    await Bun.sleep(300);
    expect(pgrep("sleep 31705")).toEqual([]);
  });

  test("the sweep leaves alone a pgid whose leader was started at another time (a reused pid)", () => {
    const file = join(mkdtempSync(join(tmpdir(), "jarvis-groups-")), "turn-groups.json");
    // this test process's own group, recorded as if spawned a day ago
    require("node:fs").writeFileSync(file, JSON.stringify([{ pgid: process.pid, spawnedAt: Date.now() - 86_400_000 }]));
    expect(sweepStrayGroups(file)).toEqual([]);
  });
});
