import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(60_000);

const script = resolve(import.meta.dir, "..", "..", "bin", "judge-from-base.sh");

// A throwaway repo whose base commit holds the judge (it prints BASE and the cases it was given), then a "PR" working tree
// that rewrites the judge and the case folder: the run must still read the base.
let repo: string;
const env = { PATH: process.env.PATH ?? "", HOME: "", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
const git = (...args: string[]) => {
  const res = Bun.spawnSync(["git", "-C", repo, ...args], { env });
  if (res.exitCode !== 0) throw new Error(res.stderr.toString());
};
const run = (...args: string[]) => {
  const res = Bun.spawnSync(["bash", script, ...args], { cwd: repo, env: { ...env, JUDGE_BASE_REF: "base" } });
  return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
};
const judge = (word: string) => `console.log("${word}", process.argv.slice(2).join(" ").replace(/\\/[^ ]*\\/docs\\/probe-cases/, "<base-cases>"));\n`;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), "jarvis-judge-test-"));
  git("init", "-q", "-b", "main");
  for (const d of ["bin", "src", "docs/probe-cases"]) mkdirSync(join(repo, d), { recursive: true });
  for (const n of ["risk-class", "probe-harness"]) writeFileSync(join(repo, "bin", `${n}.ts`), judge("BASE"));
  writeFileSync(join(repo, "src", "x.ts"), "export {};\n");
  writeFileSync(join(repo, "docs/probe-cases", "01.json"), "{}");
  git("add", "-A");
  git("commit", "-q", "-m", "base");
  git("tag", "base");
  // the PR edits the judge and its cases
  for (const n of ["risk-class", "probe-harness"]) writeFileSync(join(repo, "bin", `${n}.ts`), judge("PR"));
  writeFileSync(join(repo, "docs/probe-cases", "01.json"), "{\"edited\":1}");
});
afterEach(() => rmSync(repo, { recursive: true, force: true }));

describe("bin/judge-from-base.sh", () => {
  test("runs the base's version of the script, not the PR's edit of it, and says which ref it read", () => {
    const r = run("risk-class", "--base", "origin/main");
    expect(r.code).toBe(0);
    expect(r.out.trim()).toBe("BASE --base origin/main");
    expect(r.err).toMatch(/judge: risk-class from base \([0-9a-f]{40}\)/);
  });

  test("the probe's cases are pinned to the base copy, and --cases is refused", () => {
    expect(run("probe-harness", "--path", "g.md").out.trim()).toBe("BASE --path g.md --cases <base-cases>");
    const r = run("probe-harness", "--cases", "docs/probe-cases");
    expect(r.code).toBe(2);
    expect(r.err).toContain("pinned");
  });

  test("an unknown script, or one the base does not have, is refused", () => {
    expect(run("rm").code).toBe(2);
    expect(run("verify-brief").code).toBe(1);
    expect(run("verify-brief").err).toContain("does not exist on base");
  });

  test("leaves no temp folder behind", () => {
    const before = Bun.spawnSync(["bash", "-c", `ls ${tmpdir()} | grep -c judge-base`], { env }).stdout.toString().trim();
    run("risk-class");
    const after = Bun.spawnSync(["bash", "-c", `ls ${tmpdir()} | grep -c judge-base`], { env }).stdout.toString().trim();
    expect(after).toBe(before);
  });
});
