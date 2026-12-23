import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ledgerKey, type RunRecord } from "../../src/domain/probe.ts";

// each case spawns a cold bun; under the full suite's load that can stall past the 5s default
setDefaultTimeout(60_000);

const script = resolve(import.meta.dir, "..", "..", "bin", "probe-harness.ts");

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jarvis-probe-test-"));
  writeFileSync(join(dir, "base.md"), "Be brief.");
  writeFileSync(join(dir, "cand.md"), "Be brief and lead with the answer.");
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// `claude` is not on PATH here: any run that reaches a model call would fail loudly.
const run = (...args: string[]) => {
  const proc = Bun.spawnSync(["bun", script, ...args], { cwd: dir, env: { PATH: process.env.PATH, HOME: dir } });
  return { code: proc.exitCode, out: new TextDecoder().decode(proc.stdout), err: new TextDecoder().decode(proc.stderr) };
};
const cases = resolve(import.meta.dir, "..", "..", "docs", "probe-cases");

describe("bin/probe-harness.ts", () => {
  test("--help prints the usage", () => {
    const r = run("--help");
    expect(r.code).toBe(0);
    expect(r.out).toContain("usage: bun bin/probe-harness.ts");
  });
  test("a usage problem exits 2 with the usage", () => {
    const r = run("--runs", "9", "--path", "x");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--runs");
    expect(r.err).toContain("usage:");
  });
  test("--dry-run prints the estimate and the plan, calls no model, writes no report", () => {
    const r = run("--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--dry-run");
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/5 cases x 2 runs x 2 versions \+ 10 judgements = 30 model calls, about [\d,]+ input and [\d,]+ output tokens/);
    expect(r.out).toContain("dry run: cases lead-with-answer");
    expect(readdirSync(dir).filter((f) => f.endsWith(".md")).sort()).toEqual(["base.md", "cand.md"]);
  });
  describe("the run ledger", () => {
    const key = ledgerKey("Be brief.", "Be brief and lead with the answer.");
    const rec = (id: string, wins: number, losses: number, state: RunRecord["state"] = "done"): RunRecord => ({ id, key, file: "cand.md", head: "abc123456789", time: `2026-01-01T10:0${id}:00Z`, state, wins, losses, ties: 0, errors: 0 });
    const ledgerWith = (...records: RunRecord[]) => {
      writeFileSync(join(dir, "runs.jsonl"), records.map((r) => JSON.stringify(r)).join("\n") + "\n");
      return ["--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--ledger", join(dir, "runs.jsonl"), "--dry-run"];
    };
    test("a dry run names the earlier runs and which run this would be, and records nothing", () => {
      const r = run(...ledgerWith(rec("1", 3, 4)));
      expect(r.code).toBe(0);
      expect(r.out).toContain("1 earlier run of this text, together 3 wins, 4 losses, 0 ties (loss); this would be run 2");
      expect(readFileSync(join(dir, "runs.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
    });
    test("after three rounds that did not win, a further run exits 3 before any model call", () => {
      const r = run(...ledgerWith(rec("1", 3, 4), rec("2", 2, 5), rec("3", 1, 1, "started")));
      expect(r.code).toBe(3);
      expect(r.err).toContain("stop: 3 runs of this text so far, 3 not a win");
      expect(r.err).toContain("--extend-rounds");
    });
    test("--extend-rounds, which the report names, lets the next round start", () => {
      const r = run(...ledgerWith(rec("1", 3, 4), rec("2", 2, 5), rec("3", 1, 1)), "--extend-rounds", "1");
      expect(r.code).toBe(0);
      expect(r.out).toContain("this would be run 4");
    });
    test("a copy of the candidate under another name, or another path to it, shares the history", () => {
      const args = ledgerWith(rec("1", 3, 4), rec("2", 2, 5), rec("3", 1, 1));
      writeFileSync(join(dir, "cand2.md"), readFileSync(join(dir, "cand.md"), "utf8"));
      const r = run(...args.map((a) => (a === "cand.md" ? "./cand2.md" : a)));
      expect(r.code).toBe(3);
    });
    test("another text starts at run one", () => {
      writeFileSync(join(dir, "cand.md"), "Something else entirely.");
      const r = run(...ledgerWith(rec("1", 3, 4), rec("2", 2, 5), rec("3", 1, 1)));
      expect(r.code).toBe(0);
      expect(r.out).not.toContain("earlier run");
    });
  });
  test("--max-cases and --runs shrink the plan", () => {
    const r = run("--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--max-cases", "2", "--runs", "1", "--dry-run");
    expect(r.out).toContain("2 cases x 1 run x 2 versions + 2 judgements = 6 model calls");
  });
  test("--case picks the one case a PR added, whatever its place in file-name order, and an unknown id exits 1", () => {
    const r = run("--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--case", "plain-thanks", "--runs", "1", "--dry-run");
    expect(r.out).toContain("1 case x 1 run x 2 versions + 1 judgements = 3 model calls");
    expect(r.out).toContain("dry run: cases plain-thanks;");
    const bad = run("--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--case", "nope", "--dry-run");
    expect([bad.code, bad.err]).toEqual([1, expect.stringContaining("no case with id nope")]);
  });
  test("identical texts are flagged", () => {
    const r = run("--base", "base.md", "--candidate", "base.md", "--cases", cases, "--dry-run");
    expect(r.out).toContain("identical");
  });
  test("a missing file, an empty file and a missing cases folder exit 1", () => {
    expect(run("--base", "nope.md", "--candidate", "cand.md", "--dry-run").err).toContain("cannot read nope.md");
    writeFileSync(join(dir, "empty.md"), "  \n");
    expect(run("--base", "empty.md", "--candidate", "cand.md", "--dry-run").code).toBe(1);
    const r = run("--base", "base.md", "--candidate", "cand.md", "--cases", join(dir, "none"), "--dry-run");
    expect(r.code).toBe(1);
    expect(r.err).toContain("cannot read cases");
  });
  describe("a text over the size limit", () => {
    const big = (edit: (i: number) => string) => Array.from({ length: 100 }, (_, i) => `## Section ${i}\n${edit(i).repeat(2_600)}\n`).join("\n");
    test("one changed section is probed alone instead of refused", () => {
      writeFileSync(join(dir, "big-base.md"), big(() => "a"));
      writeFileSync(join(dir, "big-cand.md"), big((i) => (i === 50 ? "b" : "a")));
      const r = run("--base", "big-base.md", "--candidate", "big-cand.md", "--cases", cases, "--dry-run");
      expect(r.code).toBe(0);
      expect(r.out).toContain("probing only the 1 changed section");
      expect(r.out).toContain("(changed sections)");
      expect(r.out).not.toMatch(/\(2\d\d\d\d\d chars/);
    });
    test("changes that are still over the limit are refused with a message", () => {
      writeFileSync(join(dir, "big-base.md"), big(() => "a"));
      writeFileSync(join(dir, "big-cand.md"), big(() => "b"));
      const r = run("--base", "big-base.md", "--candidate", "big-cand.md", "--cases", cases, "--dry-run");
      expect(r.code).toBe(1);
      expect(r.err).toMatch(/changed section.* alone are \d+ chars, still over the 200000/);
    });
  });
  test("--path reads the base from git at a ref", () => {
    // its own throwaway repo: the suite also runs inside a release folder (a `git archive` export, no .git)
    const repo = join(dir, "gitrepo");
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, "package.json"), "{}\n");
    const git = (...a: string[]) => Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...a], { env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" } });
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    const r = Bun.spawnSync(["bun", script, "--path", "package.json", "--base-ref", "HEAD", "--cases", cases, "--dry-run"], { cwd: repo, env: { PATH: process.env.PATH, HOME: dir } });
    expect(r.exitCode).toBe(0);
    expect(new TextDecoder().decode(r.stdout)).toContain("package.json@HEAD");
    const bad = Bun.spawnSync(["bun", script, "--path", "package.json", "--base-ref", "no-such-ref", "--cases", cases, "--dry-run"], { cwd: repo, env: { PATH: process.env.PATH, HOME: dir } });
    expect(bad.exitCode).toBe(1);
  });

  describe("with a fake claude on PATH", () => {
    // Records argv and env of every call, answers with canned JSON: the judge call gets a verdict.
    const fakeClaude = (fail = false) => {
      const bin = join(dir, "bin");
      mkdirSync(bin, { recursive: true });
      const body = fail
        ? 'echo "{\\"is_error\\":true,\\"result\\":\\"boom\\"}"; exit 1'
        : `case "$*" in *"two assistant answers"*|*"Answer A"*) R='{\\"winner\\":\\"A\\",\\"a\\":\\"direct\\",\\"b\\":\\"rambling\\"}';; *) R='an answer';; esac
echo "{\\"result\\":\\"$R\\",\\"usage\\":{\\"input_tokens\\":10,\\"output_tokens\\":5},\\"total_cost_usd\\":0.001}"`;
      writeFileSync(join(bin, "claude"), `#!/bin/sh\n{ for a in "$@"; do printf '%s\\n' "$a"; done; echo ---; env; } > "${dir}/call-$$.log"\n${body}\n`);
      chmodSync(join(bin, "claude"), 0o755);
      return bin;
    };
    const runFake = (bin: string, ...args: string[]) => {
      const proc = Bun.spawnSync(["bun", script, ...args], {
        cwd: dir,
        env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir, SLACK_BOT_TOKEN: "xoxb-secret", GH_TOKEN: "ghs-secret", BOT_WORKER_HOME: "/x" },
      });
      return { code: proc.exitCode, out: new TextDecoder().decode(proc.stdout), err: new TextDecoder().decode(proc.stderr) };
    };

    test("runs pair -> judge -> report, sandboxed, with no secrets in the child env", () => {
      const out = join(dir, "report.md");
      const r = runFake(fakeClaude(), "--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--max-cases", "1", "--runs", "1", "--out", out);
      expect(r.code).toBe(0);
      expect(r.out).toContain("report written to");
      expect(readFileSync(out, "utf8")).toContain("Probe report");
      const calls = readdirSync(dir).filter((f) => f.startsWith("call-")).map((f) => readFileSync(join(dir, f), "utf8"));
      expect(calls).toHaveLength(3);
      for (const call of calls) {
        const [argv = "", env = ""] = call.split("---\n");
        const args = argv.replace(/\n$/, "").split("\n");
        expect(args).toContain("--strict-mcp-config");
        expect(args.slice(args.indexOf("--setting-sources"), args.indexOf("--setting-sources") + 2)).toEqual(["--setting-sources", "local"]);
        expect(args.slice(-2)).toEqual(["--tools", ""]);
        expect(env).not.toContain("SLACK_BOT_TOKEN");
        expect(env).not.toContain("GH_TOKEN");
        expect(env).not.toContain("BOT_WORKER_HOME");
      }
    });

    test("every real run is recorded and the report ends with the sum of all runs of the text", () => {
      const args = ["--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--max-cases", "1", "--runs", "1", "--ledger", join(dir, "l.jsonl")];
      const first = runFake(fakeClaude(), ...args, "--out", join(dir, "r1.md"));
      const second = runFake(fakeClaude(), ...args, "--out", join(dir, "r2.md"));
      expect(first.out).toContain("runs=1 ");
      expect(second.out).toContain("this would be run 2");
      expect(second.out).toContain("runs=2 ");
      expect(readFileSync(join(dir, "r2.md"), "utf8")).toContain("| all |");
      // started + done per run
      expect(readFileSync(join(dir, "l.jsonl"), "utf8").trim().split("\n")).toHaveLength(4);
    });

    test("two runs at two lost rounds cannot both take the third: taking a round is one step under a lock", async () => {
      const key = ledgerKey("Be brief.", "Be brief and lead with the answer.");
      const lost = (id: string): RunRecord => ({ id, key, file: "cand.md", head: "abc", time: `2026-01-01T10:0${id}:00Z`, state: "done", wins: 1, losses: 3, ties: 0, errors: 0 });
      writeFileSync(join(dir, "l.jsonl"), `${JSON.stringify(lost("1"))}\n${JSON.stringify(lost("2"))}\n`);
      const bin = fakeClaude();
      const start = (n: number) =>
        Bun.spawn(["bun", script, "--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--max-cases", "1", "--runs", "1", "--ledger", join(dir, "l.jsonl"), "--out", join(dir, `r${n}.md`)], {
          cwd: dir,
          env: { PATH: `${bin}:${process.env.PATH}`, HOME: dir },
          stdout: "pipe",
          stderr: "pipe",
        });
      const procs = [0, 1, 2, 3, 4].map(start);
      const codes = await Promise.all(procs.map((p) => p.exited));
      expect(codes.filter((c) => c === 3)).toHaveLength(4);
      expect(codes.filter((c) => c !== 3)).toHaveLength(1);
      const started = readFileSync(join(dir, "l.jsonl"), "utf8").split("\n").filter((l) => l.includes('"state":"started"'));
      expect(started).toHaveLength(1);
      expect(existsSync(join(dir, "l.jsonl.lock"))).toBe(false);
    });

    test("a lock left by a dead process does not block for ever, and a fresh one is waited for", () => {
      writeFileSync(join(dir, "l.jsonl"), "");
      mkdirSync(join(dir, "l.jsonl.lock"));
      const old = new Date(Date.now() - 120_000);
      utimesSync(join(dir, "l.jsonl.lock"), old, old);
      const r = runFake(fakeClaude(), "--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--max-cases", "1", "--runs", "1", "--ledger", join(dir, "l.jsonl"), "--out", join(dir, "r.md"));
      expect(r.code).toBe(0);
    });

    test("a run that finds nothing to judge is still recorded, as a round that did not win", () => {
      const r = runFake(fakeClaude(true), "--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--max-cases", "1", "--runs", "1", "--ledger", join(dir, "l.jsonl"), "--out", join(dir, "r.md"));
      expect(r.code).toBe(1);
      expect(readFileSync(join(dir, "l.jsonl"), "utf8")).toContain('"state":"done"');
    });

    test("every pair failing exits 1", () => {
      const r = runFake(fakeClaude(true), "--base", "base.md", "--candidate", "cand.md", "--cases", cases, "--max-cases", "1", "--runs", "1", "--out", join(dir, "r.md"));
      expect(r.code).toBe(1);
      expect(r.err).toContain("every pair failed");
    });
  });

  test("a binary or oversized base is refused before any call", () => {
    writeFileSync(join(dir, "bin.md"), "a\0b");
    expect(run("--base", "bin.md", "--candidate", "cand.md", "--cases", cases, "--dry-run").err).toContain("binary");
  });
});
