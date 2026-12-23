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
const run = (...args: string[]) => runWith({}, ...args);
const runWith = (extraEnv: Record<string, string>, ...args: string[]) => {
  const res = Bun.spawnSync(["bash", script, ...args], { cwd: repo, env: { ...env, JUDGE_BASE_REF: "base", JUDGE_ALLOW_TEST_REF: "1", ...extraEnv } });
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

  describe("cases the PR adds", () => {
    // the judge lists the case folder it was given, so the test sees which files, and what is in them
    const lister = 'import { readdirSync, readFileSync } from "node:fs"; const d = process.argv[process.argv.indexOf("--cases") + 1]!; for (const f of readdirSync(d).sort()) console.log(f, readFileSync(`${d}/${f}`, "utf8").trim());\n';
    beforeEach(() => {
      writeFileSync(join(repo, "docs/probe-cases", "01.json"), '{"id":"one"}');
      git("add", "-A");
      git("commit", "-q", "-m", "base2");
      git("tag", "-f", "base");
      git("checkout", "-q", "-b", "pr");
    });
    // the lister is a PR edit too: the run must still use the base's judge, so give the base the lister
    const baseLister = () => {
      git("checkout", "-q", "main");
      writeFileSync(join(repo, "bin", "probe-harness.ts"), lister);
      git("commit", "-qam", "lister");
      git("tag", "-f", "base");
      git("checkout", "-q", "pr");
      git("rebase", "-q", "main");
    };
    test("a case the PR adds is in the folder, so --case can find it", () => {
      baseLister();
      writeFileSync(join(repo, "docs/probe-cases", "zz-new.json"), '{"id":"zz-new"}');
      git("add", "-A");
      git("commit", "-q", "-m", "add case");
      const out = run("probe-harness", "--case", "zz-new").out;
      expect(out).toContain('zz-new.json {"id":"zz-new"}');
      expect(out).toContain('01.json {"id":"one"}');
    });
    test("added 00-*.json without --case leave the run on the base set", () => {
      baseLister();
      for (const l of "abcde") writeFileSync(join(repo, "docs/probe-cases", `00-${l}.json`), `{"id":"00-${l}"}`);
      git("add", "-A");
      git("commit", "-q", "-m", "add five");
      const out = run("probe-harness").out;
      expect(out).not.toContain("00-");
      expect(out).toContain('01.json {"id":"one"}');
    });
    test("only the added case named by --case is copied, in either spelling", () => {
      baseLister();
      for (const l of "ab") writeFileSync(join(repo, "docs/probe-cases", `00-${l}.json`), `{"id":"00-${l}"}`);
      git("add", "-A");
      git("commit", "-q", "-m", "add two");
      const out = run("probe-harness", "--case", "00-a").out;
      expect(out).toContain('00-a.json {"id":"00-a"}');
      expect(out).not.toContain("00-b");
      expect(run("probe-harness", "--case=00-b").out).toContain('00-b.json');
    });
    test("a case main later deleted is not counted as added by the PR", () => {
      baseLister();
      git("checkout", "-q", "main");
      writeFileSync(join(repo, "docs/probe-cases", "old.json"), '{"id":"old"}');
      git("add", "-A");
      git("commit", "-q", "-m", "old");
      git("checkout", "-q", "pr");
      git("rebase", "-q", "main");
      git("checkout", "-q", "main");
      git("rm", "-q", "docs/probe-cases/old.json");
      git("commit", "-q", "-m", "delete old");
      git("tag", "-f", "base");
      git("checkout", "-q", "pr");
      const out = run("probe-harness", "--case", "old").out;
      expect(out).not.toContain("old.json");
    });
    test("a case the PR modifies is still read from the base", () => {
      baseLister();
      writeFileSync(join(repo, "docs/probe-cases", "01.json"), '{"id":"one","edited":1}');
      git("commit", "-qam", "edit case");
      const out = run("probe-harness").out;
      expect(out).toContain('01.json {"id":"one"}');
      expect(out).not.toContain("edited");
    });
    test("an added file carrying a base case's id does not override it", () => {
      baseLister();
      writeFileSync(join(repo, "docs/probe-cases", "99-shadow.json"), '{"id":"one","shadow":1}');
      git("add", "-A");
      git("commit", "-q", "-m", "shadow");
      const r = run("probe-harness", "--case", "one");
      expect(r.out).toContain('01.json {"id":"one"}');
      expect(r.out).not.toContain("shadow");
      expect(r.err).toContain("id one is a base case");
    });
  });

  test("--ledger is refused like --cases", () => {
    const r = run("probe-harness", "--path", "g.md", "--ledger", "/tmp/fresh.jsonl");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--ledger is pinned");
  });

  test("--extend-rounds is refused, and every pinned flag is refused in its --flag=value form too", () => {
    for (const args of [["--extend-rounds", "1"], ["--extend-rounds=1"]]) {
      const r = run("probe-harness", "--path", "g.md", ...args);
      expect(r.code).toBe(2);
      expect(r.err).toContain("owner's to grant");
    }
    for (const a of ["--cases=docs/probe-cases", "--ledger=/tmp/fresh.jsonl", "--base-ref=origin/main~1"]) {
      const r = run("probe-harness", "--path", "g.md", a);
      expect(r.code).toBe(2);
      expect(r.err).toContain("pinned");
    }
    expect(run("probe-harness", "--path", "g.md", "--base-ref=origin/main").code).toBe(0);
  });

  test("--base-ref is pinned to origin/main, in either spelling of it", () => {
    const r = run("probe-harness", "--path", "g.md", "--base-ref", "origin/main~1");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--base-ref is pinned");
    expect(run("probe-harness", "--path", "g.md", "--base-ref", "origin/main").code).toBe(0);
  });

  test("another ref is refused without the test flag, and so is the PR's own HEAD", () => {
    for (const ref of ["HEAD", "base"]) {
      const r = runWith({ JUDGE_ALLOW_TEST_REF: "", JUDGE_BASE_REF: ref }, "risk-class");
      expect(r.code).toBe(2);
      expect(r.err).toContain("always origin/main");
      expect(r.out).toBe("");
    }
  });

  test("with no override it fetches origin/main, and a failed fetch is an error, never a fallback to the worktree copy", () => {
    git("remote", "add", "origin", join(repo, "no-such-remote"));
    const res = Bun.spawnSync(["bash", script, "risk-class"], { cwd: repo, env });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toContain("cannot fetch origin/main");
    expect(res.stdout.toString()).toBe("");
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
