import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(60_000);

const script = resolve(import.meta.dir, "..", "..", "bin", "worker-checkout.sh");

// A bare "origin" holding refs/pull/7/head, a clone of it that carries a copy of the script (as the real
// repository does), and a `bun` shim on PATH so no install runs. The worker's cwd is `home`.
let dir: string;
let repo: string;
let home: string;
let headSha: string;
let env: Record<string, string>;

const git = (cwd: string, ...args: string[]) => {
  const res = Bun.spawnSync(["git", "-C", cwd, ...args], { env });
  if (res.exitCode !== 0) throw new Error(res.stderr.toString());
  return res.stdout.toString().trim();
};

const run = (...args: string[]) => runIn(home, ...args);
const runIn = (cwd: string, ...args: string[]) => {
  const res = Bun.spawnSync(["bash", join(repo, "bin", "worker-checkout.sh"), ...args], { cwd, env });
  return { code: res.exitCode, out: res.stdout.toString(), err: res.stderr.toString() };
};

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "worker-checkout-")));
  const origin = join(dir, "origin.git");
  repo = join(dir, "repo");
  home = join(dir, "home");
  const shims = join(dir, "shims");
  mkdirSync(home);
  mkdirSync(shims);
  writeFileSync(join(shims, "bun"), "#!/usr/bin/env bash\necho \"bun $* @$(basename \"$PWD\")\" >> \"$BUN_LOG\"\n");
  chmodSync(join(shims, "bun"), 0o755);
  env = {
    ...process.env,
    PATH: `${shims}:${process.env.PATH ?? ""}`,
    BUN_LOG: join(dir, "bun.log"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.com",
  };
  Bun.spawnSync(["git", "init", "--bare", "--quiet", origin], { env });
  Bun.spawnSync(["git", "clone", "--quiet", origin, repo], { env });
  mkdirSync(join(repo, "bin"));
  copyFileSync(script, join(repo, "bin", "worker-checkout.sh"));
  writeFileSync(join(repo, "a.txt"), "main\n");
  mkdirSync(join(repo, "web"));
  writeFileSync(join(repo, "web", "package.json"), "{}\n");
  git(repo, "add", "-A");
  git(repo, "commit", "--quiet", "-m", "main");
  git(repo, "branch", "-M", "main");
  git(repo, "push", "--quiet", "origin", "main");
  writeFileSync(join(repo, "a.txt"), "pr head\n");
  git(repo, "commit", "--quiet", "-am", "pr");
  headSha = git(repo, "rev-parse", "HEAD");
  git(repo, "push", "--quiet", "origin", "HEAD:refs/pull/7/head");
  git(repo, "reset", "--quiet", "--hard", "HEAD~1");
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("worker-checkout.sh", () => {
  test("add cuts a detached checkout of the PR head inside the worker's cwd and installs there", () => {
    const r = run("add", "7", headSha);
    expect(r.code).toBe(0);
    const folder = join(home, "checkouts", "pr-7");
    expect(r.out).toContain(`CHECKOUT=${folder}`);
    expect(r.out).toContain(`HEAD=${headSha}`);
    expect(git(folder, "rev-parse", "HEAD")).toBe(headSha);
    expect(git(folder, "branch", "--show-current")).toBe("");
    expect(Bun.file(join(folder, "a.txt")).text()).resolves.toBe("pr head\n");
    // the dashboard's deps too: the root suite boots the real router (tests/web/bootOrder.test.ts)
    const log = readFileSync(env.BUN_LOG as string, "utf8");
    expect(log).toContain("bun install --frozen-lockfile @pr-7");
    expect(log).toContain("bun install --frozen-lockfile @web");
    // the main checkout is untouched
    expect(git(repo, "log", "--format=%s", "-1")).toBe("main");
  });

  test("a head that moved on is refused and nothing is cut", () => {
    const r = run("add", "7", "0".repeat(40));
    expect(r.code).toBe(1);
    expect(r.err).toContain("moved");
    expect(existsSync(join(home, "checkouts", "pr-7"))).toBe(false);
  });

  test("a bad PR number or sha is a usage error, and a short sha is not accepted", () => {
    expect(run("add", "7; rm -rf /").code).toBe(2);
    expect(run("add", "7", "abc123").code).toBe(2);
    expect(run("add", "7", "Z".repeat(40)).code).toBe(2);
    expect(run("nope", "7").code).toBe(2);
    expect(run("add").code).toBe(2);
  });

  test("add twice replaces the checkout, remove deletes it", () => {
    expect(run("add", "7").code).toBe(0);
    expect(run("add", "7", headSha).code).toBe(0);
    const folder = join(home, "checkouts", "pr-7");
    expect(existsSync(join(folder, "a.txt"))).toBe(true);
    expect(run("remove", "7").code).toBe(0);
    expect(existsSync(folder)).toBe(false);
    expect(git(repo, "worktree", "list")).not.toContain("pr-7");
  });

  test("remove run from inside the checkout (where a worker is after cd) removes that checkout, and a missing one is an error", () => {
    expect(run("add", "7").code).toBe(0);
    const folder = join(home, "checkouts", "pr-7");
    const r = runIn(folder, "remove", "7");
    expect(r.code).toBe(0);
    expect(existsSync(folder)).toBe(false);
    expect(existsSync(join(home, "checkouts", "pr-7", "checkouts"))).toBe(false);
    expect(run("remove", "7").code).toBe(1);
  });

  test("run from the main repository or one of its worktrees it refuses, creates nothing and removes nothing", () => {
    const wt = join(dir, "other-wt");
    git(repo, "worktree", "add", "--quiet", "--detach", wt, "HEAD");
    for (const cwd of [repo, wt]) {
      for (const action of ["add", "remove"]) {
        const r = runIn(cwd, action, "7");
        expect(r.code).toBe(2);
        expect(r.err).toContain("inside");
      }
      expect(existsSync(join(cwd, "checkouts"))).toBe(false);
    }
    // a stray folder at the would-be path is left alone
    mkdirSync(join(repo, "checkouts", "pr-7"), { recursive: true });
    expect(runIn(repo, "remove", "7").code).toBe(2);
    expect(existsSync(join(repo, "checkouts", "pr-7"))).toBe(true);
  });

  test("CHECKOUT_ROOT is not an override any more", () => {
    env = { ...env, CHECKOUT_ROOT: repo };
    expect(run("add", "7").code).toBe(0);
    expect(existsSync(join(home, "checkouts", "pr-7"))).toBe(true);
    expect(existsSync(join(repo, "pr-7"))).toBe(false);
  });

  test("add works again after the home was wiped and git still lists the old checkout", () => {
    expect(run("add", "7").code).toBe(0);
    rmSync(join(home, "checkouts"), { recursive: true, force: true });
    const r = run("add", "7", headSha);
    expect(r.code).toBe(0);
    expect(existsSync(join(home, "checkouts", "pr-7", "a.txt"))).toBe(true);
  });
});
