import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { OFFLINE_PRICES, parseWorkerUsageLine } from "../../src/domain/workerUsage.ts";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "..", "bin", "orca-worker-wait.ts");

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "orca-worker-wait-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** A fake `orca` that prints this `worker-show` answer. */
const fakeOrca = (json: unknown): string => {
  const path = join(dir, "orca");
  writeFileSync(path, `#!/bin/sh\ncat <<'JSON'\n${JSON.stringify(json)}\nJSON\n`);
  chmodSync(path, 0o755);
  return path;
};

const run = async (orcaBin: string, args: string[], extra: Record<string, string> = {}) => {
  const proc = Bun.spawn({
    cmd: [process.execPath, SCRIPT, ...args],
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, ORCA_BIN: orcaBin, ...extra },
  });
  const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { stdout, code };
};

const waiting = { ok: true, result: { projection: { outcome: "in_progress", liveness: { verdict: "live" }, attention: { categories: ["approval"] } } } };

describe("bin/orca-worker-wait.ts", () => {
  test("orca missing is a broken check (127), never 'still running'", async () => {
    const r = await run(join(dir, "no-such-orca"), ["ctx_abc"]);
    expect(r.code).toBe(127);
    expect(r.stdout).toContain("could not run");
  });

  test("finished prints the line the hand-back reads", async () => {
    const r = await run(fakeOrca({ ok: true, result: { projection: { outcome: "succeeded", liveness: { verdict: "exited" } } } }), ["ctx_abc"]);
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe("orca worker ctx_abc finished: outcome succeeded");
  });

  test("a finished worker also prints what its transcript used", async () => {
    const cwd = "/work/tree";
    const projects = join(dir, "claude", "projects", cwd.replace(/[^A-Za-z0-9]/g, "-"));
    mkdirSync(projects, { recursive: true });
    writeFileSync(
      join(projects, "sess-9.jsonl"),
      `${JSON.stringify({ type: "assistant", uuid: "u-1", message: { id: "msg_1", model: "claude-haiku-4-5", usage: { input_tokens: 10, output_tokens: 20 } } })}\n`,
    );
    const show = { ok: true, result: { projection: { outcome: "succeeded" }, terminal: { worktreePath: cwd }, dispatch: { runId: "run_7" } } };
    const read = { ok: true, result: { source: "transcript", sourceExact: true, transcript: { messages: [{ id: "u-1" }] } } };
    const orca = join(dir, "orca");
    writeFileSync(
      orca,
      `#!/bin/sh\ncase "$*" in\n  *worker-read*) cat <<'JSON'\n${JSON.stringify(read)}\nJSON\n;;\n  *) cat <<'JSON'\n${JSON.stringify(show)}\nJSON\n;;\nesac\n`,
    );
    chmodSync(orca, 0o755);
    const r = await run(orca, ["ctx_abc"], { CLAUDE_CONFIG_DIR: join(dir, "claude") });
    expect(r.code).toBe(0);
    const [first, second] = r.stdout.trim().split("\n");
    expect(first).toBe("orca worker ctx_abc finished: outcome succeeded, run run_7");
    const usage = parseWorkerUsageLine(second ?? "", OFFLINE_PRICES);
    expect(usage).toMatchObject({ dispatchId: "ctx_abc", sessionId: "sess-9", runId: "run_7" });
    expect(usage?.models[0]).toMatchObject({ model: "claude-haiku-4-5", input: 10, output: 20 });
  });

  test("waiting fires, unless --past-wait", async () => {
    const orca = fakeOrca(waiting);
    const a = await run(orca, ["ctx_abc"]);
    expect(a.code).toBe(0);
    expect(a.stdout).toContain("orca worker ctx_abc waiting:");
    const b = await run(orca, ["ctx_abc", "--past-wait"]);
    expect(b.code).toBe(1);
    expect(b.stdout.trim()).toBe("orca worker ctx_abc still running");
  });

  test("--past-wait=<ms> still fires idle once output moved past it and went silent", async () => {
    const parked = (lastOutputAt: number) => ({
      ok: true,
      result: {
        projection: { outcome: "in_progress", liveness: { verdict: "live" }, attention: { categories: ["input_required"] } },
        observation: { agentWait: { kind: "input", prompt: "which db?" } },
        terminal: { lastOutputAt, preview: "❯ " },
      },
    });
    const armed = Date.now() - 3 * 3_600_000;
    const quiet = await run(fakeOrca(parked(armed - 1000)), ["ctx_abc", `--past-wait=${armed}`]);
    expect(quiet.code).toBe(1);
    expect(quiet.stdout).not.toContain("still waiting for input");
    const idle = await run(fakeOrca(parked(Date.now() - 30 * 60_000)), ["ctx_abc", `--past-wait=${armed}`]);
    expect(idle.code).toBe(0);
    expect(idle.stdout).toContain("orca worker ctx_abc waiting: idle at its prompt for 30m with no report");
  });

  test("a bare --past-wait keeps the old behaviour: never idle while a wait is open", async () => {
    const parked = {
      ok: true,
      result: {
        projection: { outcome: "in_progress", liveness: { verdict: "live" }, attention: { categories: ["input_required"] } },
        observation: { agentWait: { kind: "input", prompt: "which db?" } },
        terminal: { lastOutputAt: Date.now() - 20 * 60_000, preview: "❯ " },
      },
    };
    const r = await run(fakeOrca(parked), ["ctx_abc", "--past-wait"]);
    expect(r.code).toBe(1);
    expect(r.stdout.trim()).toBe("orca worker ctx_abc still running");
  });

  test("a worker re-armed after an idle hand-back stays quiet until new output", async () => {
    const live = (lastOutputAt: number) => ({
      ok: true,
      result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, terminal: { lastOutputAt, preview: "❯ " } },
    });
    const armed = Date.now();
    const quiet = await run(fakeOrca(live(armed - 20 * 60_000)), ["ctx_abc", `--past-wait=${armed}`]);
    expect(quiet.code).toBe(1);
  });

  test("an answer that is not a worker record is not yet (1), never a broken check (2)", async () => {
    const r = await run(fakeOrca({ ok: false, error: { code: "runtime_unavailable" } }), ["ctx_abc"]);
    expect(r.code).toBe(1);
  });

  describe("the estimation watch's look", () => {
    const worktree = () => {
      const wt = join(dir, "wt");
      mkdirSync(wt, { recursive: true });
      const git = (...a: string[]) => Bun.spawnSync(["git", "-C", wt, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { stdout: "pipe" });
      git("init", "-q");
      git("commit", "-q", "--allow-empty", "-m", "one");
      return { wt, head: new TextDecoder().decode(git("rev-parse", "HEAD").stdout).trim() };
    };
    const live = (wt: string, lastOutputAt: number) => ({
      ok: true,
      result: { projection: { outcome: "in_progress", liveness: { verdict: "live" } }, terminal: { worktreePath: wt, lastOutputAt } },
    });
    const dead = { ok: true, result: { state: "stopped", projection: { outcome: "in_progress", liveness: { verdict: "exited" } } } };
    const done = { ok: true, result: { projection: { outcome: "succeeded", liveness: { verdict: "exited" } } } };
    /** A fake orca whose `worker-show` answers `before` until `worker-stop` has run, then `after`; each call is logged. */
    const stoppable = (before: unknown, after: unknown): { bin: string; calls: () => string } => {
      const bin = join(dir, "orca");
      const log = join(dir, "calls.log");
      const marker = join(dir, "stopped");
      writeFileSync(
        bin,
        `#!/bin/sh\necho "$*" >> ${log}\ncase "$*" in\n  *worker-stop*) touch ${marker};;\n  *) if [ -f ${marker} ]; then cat <<'JSON'\n${JSON.stringify(after)}\nJSON\n  else cat <<'JSON'\n${JSON.stringify(before)}\nJSON\n  fi;;\nesac\n`,
      );
      chmodSync(bin, 0o755);
      return { bin, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
    };
    /** Output five minutes ago (inside the idle window) and a look a minute after it: nothing printed since. */
    const QUIET = Date.now() - 5 * 60_000;
    const args = (seen: string, due = 1) => ["ctx_abc", "--est=3600000", `--est-due=${due}`, `--est-seen=${seen}`, "--respawns=1"];

    test("not yet due: nothing is looked at and the worker is just running", async () => {
      const { wt } = worktree();
      const o = stoppable(live(wt, QUIET), dead);
      const r = await run(o.bin, args("-:0:0", Date.now() + 3_600_000));
      expect(r.code).toBe(1);
      expect(r.stdout.trim()).toBe("orca worker ctx_abc still running");
      expect(o.calls()).not.toContain("worker-stop");
    });

    test("due and moving (new output): prints estimate-extended, exits 0, stops nothing", async () => {
      const { wt } = worktree();
      const o = stoppable(live(wt, Date.now() - 1000), dead);
      const r = await run(o.bin, args("-:0:100"));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("orca worker ctx_abc estimate-extended: alive with progress --est=1800000");
      expect(r.stdout).toContain("--respawns=1");
      expect(o.calls()).not.toContain("worker-stop");
    });

    test("due and moving (a new commit read from terminal.worktreePath), though the terminal is quiet", async () => {
      const { wt, head } = worktree();
      const o = stoppable(live(wt, QUIET), dead);
      const r = await run(o.bin, args(`deadbeef:${QUIET}:${QUIET + 60_000}`));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`--est-seen=${head}:${QUIET}:`);
    });

    test("due and not moving: the worker is stopped, and once confirmed gone it is handed back as stalled with the count", async () => {
      const { wt, head } = worktree();
      const o = stoppable(live(wt, QUIET), dead);
      const r = await run(o.bin, args(`${head}:${QUIET}:${QUIET + 60_000}`));
      expect(o.calls()).toContain("worker-stop --dispatch ctx_abc");
      expect(r.code).toBe(0);
      const lines = r.stdout.trim().split("\n");
      expect(lines[0]).toStartWith("orca worker ctx_abc stalled: alive but no new commit or output");
      expect(lines[1]).toBe("orca worker ctx_abc respawns 1 of 2");
    });

    test("due and not moving, still running after the stop: exit 1 with no stalled line, so no successor", async () => {
      const { wt, head } = worktree();
      const o = stoppable(live(wt, QUIET), live(wt, QUIET));
      const r = await run(o.bin, args(`${head}:${QUIET}:${QUIET + 60_000}`));
      expect(o.calls()).toContain("worker-stop");
      expect(r.code).toBe(1);
      expect(r.stdout).not.toContain("stalled:");
      expect(r.stdout).not.toContain("respawns");
    });

    test("due and not moving, unknown after the stop: exit 1 with no stalled line", async () => {
      const { wt, head } = worktree();
      const o = stoppable(live(wt, QUIET), { ok: false, error: { code: "runtime_unavailable" } });
      const r = await run(o.bin, args(`${head}:${QUIET}:${QUIET + 60_000}`));
      expect(r.code).toBe(1);
      expect(r.stdout).not.toContain("stalled:");
    });

    test("finished between the look and the stop: handed back as finished, never stalled", async () => {
      const { wt, head } = worktree();
      const o = stoppable(live(wt, QUIET), done);
      const r = await run(o.bin, args(`${head}:${QUIET}:${QUIET + 60_000}`));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("orca worker ctx_abc finished: outcome succeeded");
      expect(r.stdout).not.toContain("stalled");
    });

    test("a worker that died on its own past the estimate carries the count and is never stopped", async () => {
      const o = stoppable(dead, dead);
      const r = await run(o.bin, args("-:0:0"));
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("orca worker ctx_abc died:");
      expect(r.stdout).toContain("orca worker ctx_abc respawns 1 of 2");
      expect(o.calls()).not.toContain("worker-stop");
    });
  });
});
