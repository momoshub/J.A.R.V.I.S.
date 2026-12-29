import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

// each case shells out to the script many times (git, tar, bash); a loaded host needs more than 5s
setDefaultTimeout(60_000);

const script = resolve(import.meta.dir, "..", "..", "bin", "jarvis-restart.sh");

// `bun` and `curl` are shims on PATH: each call is logged, and FAIL_ON names the
// `bun` call that fails, so nothing real is typechecked, tested, built or restarted.
let dir: string;
let repo: string;
let log: string;
let shims: string;
let secretFile: string;
const SECRET = "t".repeat(40);
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "jarvis-restart-"));
  repo = join(dir, "repo");
  mkdirSync(join(repo, "web"), { recursive: true });
  log = join(dir, "calls.log");
  shims = join(dir, "shims");
  secretFile = join(dir, "dashboard-secret");
  mkdirSync(shims);
  writeFileSync(
    join(shims, "bun"),
    `#!/usr/bin/env bash
if [ "$1" = "-e" ]; then echo '{"reason":"x"}'; exit 0; fi
echo "bun $* @$(basename "$PWD")" >> "${log}"
[ -n "\${JARVIS_RESTART_LOCK:-}" ] && echo "LEAKED JARVIS_RESTART_LOCK" >> "${log}"
[ -n "\${FAIL_ON:-}" ] && [ "$*" = "$FAIL_ON" ] && exit 1
# TEST_PLAN: what each \`bun test\` call in turn does (comma separated): pass, fail (a summary with a failure),
# crash (exit 1, no summary), lock (the test-lock give-up), term (killed by a real SIGTERM, no summary)
if [ "$1" = "test" ] && [ -n "\${TEST_PLAN:-}" ]; then
  n=$(( $(cat "${dir}/test.calls" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "${dir}/test.calls"
  step=$(printf '%s' "$TEST_PLAN" | cut -d, -f"$n")
  case "$step" in
    fail) echo "(fail) a test"; echo " 9 pass"; echo " 1 fail"; echo "Ran 10 tests across 2 files. [1.00ms]"; exit 1 ;;
    crash) echo "error: something blew up"; exit 1 ;;
    lock) echo "[test-lock] gave up after 1800s: another full \"bun test\" still holds /tmp/x (pid 1)" >&2; exit 1 ;;
    term) echo "(pass) a test"; kill -TERM $$; sleep 5; exit 0 ;;
    *) echo " 10 pass"; echo " 0 fail"; echo "Ran 10 tests across 2 files. [1.00ms]"; exit 0 ;;
  esac
fi
exit 0
`,
  );
  // the curl shim keeps what it was given: its argv, and the config the secret header comes in on (`-K -`).
  // It answers CURL_BODY (default ok) with the status line CURL_CODE after it, as `-w '\n%{http_code}'` would.
  // Nothing here opens a socket, so no real port is touched.
  writeFileSync(
    join(shims, "curl"),
    `#!/usr/bin/env bash\necho "curl" >> "${log}"\necho "$*" > "${dir}/curl.args"\ncat > "${dir}/curl.stdin"\nprintf '%s\\n%s' "\${CURL_BODY:-{\\"ok\\":true}}" "\${CURL_CODE:-200}"\n`,
  );
  writeFileSync(secretFile, `${SECRET}\n`);
  chmodSync(join(shims, "bun"), 0o755);
  chmodSync(join(shims, "curl"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

// JARVIS_RELEASES_DIR is always set: a real host's supervisor must never leak in.
const run = (args: string[], failOn = "", env: Record<string, string> = {}) =>
  Bun.spawnSync(["bash", script, ...args], {
    env: {
      PATH: `${shims}:/usr/bin:/bin`,
      HOME: process.env.HOME,
      JARVIS_REPO: repo,
      JARVIS_RELEASES_DIR: join(dir, "releases"),
      DASHBOARD_SECRET_PATH: secretFile,
      JARVIS_RESTART_DIR: join(dir, "state"),
      JARVIS_RESTART_FOREGROUND: "1",
      FAIL_ON: failOn,
      ...env,
    },
  });

const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);

describe("bin/jarvis-restart.sh", () => {
  test("rebuilds the dashboard after the checks and before asking for the restart", () => {
    const res = run([]);
    expect(res.exitCode).toBe(0);
    expect(calls()).toEqual(["bun run typecheck @repo", "bun test @repo", "bun run build:web @repo", "curl"]);
  });

  test("the restart request is signed with the dashboard secret, which rides on stdin and never in argv", () => {
    const res = run([]);
    expect(res.exitCode).toBe(0);
    expect(readFileSync(join(dir, "curl.stdin"), "utf8")).toBe(`header = "Authorization: Bearer ${SECRET}"\n`);
    const args = readFileSync(join(dir, "curl.args"), "utf8");
    expect(args).toContain("/api/restart");
    expect(args).toContain("-K -");
    expect(args).not.toContain(SECRET);
  });

  test("no secret file yet (a pre-auth bot never made it): the request goes out unsigned, loudly", () => {
    rmSync(secretFile);
    const res = run([]);
    expect(res.exitCode).toBe(0);
    expect(res.stderr.toString()).toContain("no dashboard secret yet");
    expect(res.stderr.toString()).toContain("sending unsigned for a pre-auth bot");
    expect(calls().filter((c) => c === "curl")).toHaveLength(1);
    expect(readFileSync(join(dir, "curl.stdin"), "utf8").trim()).toBe("");
    const args = readFileSync(join(dir, "curl.args"), "utf8");
    expect(args).toContain("/api/restart");
    expect(args).not.toContain("-K");
    expect(args).not.toContain("Authorization");
  });

  test("an unsigned request the bot refuses (401, or 503) fails with a clear message and is sent once", () => {
    rmSync(secretFile);
    for (const code of ["401", "503"]) {
      rmSync(log, { force: true });
      const res = run([], "", { CURL_CODE: code, CURL_BODY: '{"error":"unauthorized"}' });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain(`refused the unsigned restart request (HTTP ${code})`);
      expect(res.stderr.toString()).toContain("Not retrying");
      expect(calls().filter((c) => c === "curl")).toHaveLength(1);
    }
  });

  test("a secret file that exists but is empty or unreadable is an error, never an unsigned request", () => {
    writeFileSync(secretFile, "\n");
    const empty = run([]);
    expect(empty.exitCode).toBe(1);
    expect(empty.stderr.toString()).toContain("cannot be signed");
    expect(empty.stderr.toString()).not.toContain("sending unsigned");
    expect(calls()).not.toContain("curl");

    writeFileSync(secretFile, `${SECRET}\n`);
    chmodSync(secretFile, 0o000);
    try {
      // root reads a 0000 file anyway: only assert where the mode really denies it
      if (process.getuid?.() !== 0) {
        const unreadable = run([]);
        expect(unreadable.exitCode).toBe(1);
        expect(unreadable.stderr.toString()).not.toContain("sending unsigned");
        expect(calls()).not.toContain("curl");
      }
    } finally {
      chmodSync(secretFile, 0o600);
    }
  });

  test("a secret file that cannot even be looked up (closed parent folder) is an error, not an absent file", () => {
    // root and a 0000 folder still stat fine: only assert where the mode really denies it
    if (process.getuid?.() === 0) return;
    const closed = join(dir, "closed");
    mkdirSync(closed);
    writeFileSync(join(closed, "secret"), `${SECRET}\n`);
    chmodSync(closed, 0o000);
    try {
      const res = run([], "", { DASHBOARD_SECRET_PATH: join(closed, "secret") });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("cannot be looked at");
      expect(res.stderr.toString()).not.toContain("sending unsigned");
      expect(calls()).not.toContain("curl");
    } finally {
      chmodSync(closed, 0o700);
    }
  });

  test("a signed request refused by the bot is reported as a failed request", () => {
    const res = run([], "", { CURL_CODE: "401", CURL_BODY: '{"error":"unauthorized"}' });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toContain("the restart request failed");
    expect(calls().filter((c) => c === "curl")).toHaveLength(1);
  });

  describe("a test run killed by a signal is not a test failure (bug #101)", () => {
    const testCalls = () => calls().filter((c) => c === "bun test @repo").length;

    test("killed once (SIGTERM): logged as killed, retried once, and the restart goes on", () => {
      const res = run([], "", { TEST_PLAN: "term,pass" });
      expect(res.exitCode).toBe(0);
      expect(res.stderr.toString()).toContain("test run was killed (signal 15), not a test failure");
      expect(res.stderr.toString()).not.toContain("REFUSING");
      expect(testCalls()).toBe(2);
      expect(calls()).toContain("curl");
    });

    test("killed twice: refused, as killed and not as failed, after exactly one retry", () => {
      const res = run([], "", { TEST_PLAN: "term,term,pass" });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("REFUSING TO RESTART: the test run was killed twice (signal 15), no test failed");
      expect(res.stderr.toString()).not.toContain("tests failed");
      expect(testCalls()).toBe(2);
      expect(calls()).not.toContain("curl");
    });

    test("killed, then the retry has a real failure: refused as tests failed", () => {
      const res = run([], "", { TEST_PLAN: "term,fail" });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("REFUSING TO RESTART: tests failed");
      expect(testCalls()).toBe(2);
    });

    test("a real failure is refused at once, never retried and never called killed", () => {
      const res = run([], "", { TEST_PLAN: "fail,pass" });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("REFUSING TO RESTART: tests failed");
      expect(res.stderr.toString()).not.toContain("killed");
      expect(testCalls()).toBe(1);
      expect(calls()).not.toContain("curl");
    });

    test("an exit below 128 with no summary (a crash) is a failure too: refused at once, not retried", () => {
      const res = run([], "", { TEST_PLAN: "crash,pass" });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("test run ended without a test summary (exit 1)");
      expect(res.stderr.toString()).toContain("REFUSING TO RESTART: tests failed");
      expect(res.stderr.toString()).not.toContain("killed");
      expect(testCalls()).toBe(1);
    });

    test("the test-lock give-up is refused as no result, not retried (a retry would wait the whole timeout again)", () => {
      const res = run([], "", { TEST_PLAN: "lock,pass" });
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("could not get the test lock");
      expect(testCalls()).toBe(1);
    });

    test("the test output still reaches the log", () => {
      const res = run([], "", { TEST_PLAN: "pass" });
      expect(res.exitCode).toBe(0);
      expect(res.stdout.toString()).toContain("Ran 10 tests across 2 files.");
    });
  });

  test("a failed dashboard build refuses the restart", () => {
    const res = run([], "run build:web");
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toContain("REFUSING TO RESTART: dashboard build failed");
    expect(calls()).not.toContain("curl");
  });

  test("--check-only builds into a throwaway folder and never touches web/dist or restarts", () => {
    const res = run(["--check-only"]);
    expect(res.exitCode).toBe(0);
    const built = calls().find((c) => c.startsWith("bun x vite build"));
    expect(built).toMatch(/--outDir \S*jarvis-web\.\S+ --emptyOutDir @web$/);
    expect(calls()).not.toContain("bun run build:web @repo");
    expect(calls()).not.toContain("curl");
  });

  test("--check-only fails when the dashboard does not build", () => {
    const res = run(["--check-only"], "install");
    expect(res.exitCode).toBe(1);
    expect(calls()).not.toContain("curl");
  });
});

// Under the release supervisor (a live launcher.pid) the checks run on an
// immutable copy of HEAD, and `current` moves only when they all passed.
describe("bin/jarvis-restart.sh under the release supervisor", () => {
  let sha: string;
  let releases: string;
  const git = (...args: string[]) => {
    const res = Bun.spawnSync(["git", "-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" },
    });
    if (res.exitCode !== 0) throw new Error(res.stderr.toString());
    return res.stdout.toString().trim();
  };
  const current = () => {
    try {
      return readlinkSync(join(releases, "current"));
    } catch {
      return undefined;
    }
  };
  const supervised = (extra: Record<string, string> = {}) => ({ JARVIS_SOURCE_REPO: repo, ...extra });

  beforeEach(() => {
    releases = join(dir, "releases");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "src", "index.ts"), "// bot\n");
    writeFileSync(join(repo, "web", "package.json"), "{}\n");
    git("init", "-q", "-b", "main");
    git("add", "-A");
    git("commit", "-q", "-m", "one");
    sha = git("rev-parse", "HEAD");
    mkdirSync(releases);
    writeFileSync(join(releases, "launcher.pid"), String(process.pid));
  });

  test("builds a release by sha, runs every check inside it, only then points current at it and asks for the restart", () => {
    const res = run([], "", supervised());
    expect(res.exitCode).toBe(0);
    expect(calls()).toEqual([
      `bun install --frozen-lockfile @${sha}`,
      `bun install --frozen-lockfile @web`,
      `bun run typecheck @${sha}`,
      `bun test @${sha}`,
      `bun run build:web @${sha}`,
      "curl",
    ]);
    expect(current()).toBe(join(releases, sha));
    expect(res.stdout.toString()).toContain("returns to the last known good one by itself");
  });

  test("a red check refuses, and current stays on the release that is running", () => {
    const first = run([], "", supervised());
    expect(first.exitCode).toBe(0);
    writeFileSync(join(repo, "src", "index.ts"), "// bot 2\n");
    git("commit", "-q", "-am", "two");
    for (const failing of ["run typecheck", "test", "run build:web"]) {
      const res = run([], failing, supervised());
      expect(res.exitCode).toBe(1);
      expect(res.stderr.toString()).toContain("REFUSING TO RESTART");
      expect(current()).toBe(join(releases, sha));
    }
    expect(calls().filter((c) => c === "curl")).toHaveLength(1);
  });

  test("the checkout is left alone: nothing is installed, tested or built in it", () => {
    run([], "", supervised());
    expect(calls().filter((c) => c.endsWith("@repo"))).toEqual([]);
  });

  test("--check-only checks the release copy and moves nothing", () => {
    const res = run(["--check-only"], "", supervised());
    expect(res.exitCode).toBe(0);
    expect(current()).toBeUndefined();
    expect(calls()).not.toContain("curl");
    expect(calls()).toContain(`bun test @${sha}`);
  });

  test("a release that failed its health check before is refused, not retried", () => {
    run(["--check-only"], "", supervised());
    writeFileSync(join(releases, sha, ".bad"), "exited before it reported healthy");
    const res = run([], "", supervised());
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toContain("REFUSING TO RESTART: could not prepare release");
  });

  test("a stale launcher.pid is not a supervisor: it checks the checkout in place, as before", () => {
    writeFileSync(join(releases, "launcher.pid"), "999999");
    const res = run([], "", supervised());
    expect(res.exitCode).toBe(0);
    expect(calls()).toEqual(["bun run typecheck @repo", "bun test @repo", "bun run build:web @repo", "curl"]);
    expect(current()).toBeUndefined();
  });
});

describe("bin/jarvis-restart.sh detached", () => {
  // a turn that ends SIGTERMs its process group; the helper must have left it by then
  const detachedEnv = (extra: Record<string, string> = {}) => ({
    PATH: `${shims}:/usr/bin:/bin`,
    HOME: process.env.HOME ?? "",
    JARVIS_REPO: repo,
    JARVIS_RELEASES_DIR: join(dir, "releases"),
    DASHBOARD_SECRET_PATH: secretFile,
    JARVIS_RESTART_DIR: join(dir, "state"),
    ...extra,
  });
  const until = async (ok: () => boolean, ms = 20_000) => {
    const end = Date.now() + ms;
    while (!ok() && Date.now() < end) await Bun.sleep(100);
    return ok();
  };

  test("returns at once with the log path, and the child outlives a SIGTERM/SIGHUP to the parent's process group", async () => {
    // a slow typecheck stands in for the real one; the marker proves it ran to the end
    const marker = join(dir, "typecheck.done");
    writeFileSync(
      join(shims, "bun"),
      `#!/usr/bin/env bash
if [ "$1" = "-e" ]; then echo '{"reason":"x"}'; exit 0; fi
echo "bun $* @$(basename "$PWD")" >> "${log}"
[ "$*" = "run typecheck" ] && { sleep 3; touch "${marker}"; }
exit 0
`,
    );
    // the wrapper is a process group leader of its own, like a turn's Bash tool, and stays
    // alive after the helper returned. It ignores SIGHUP only from then on (the helper never
    // inherits that), so the SIGTERM after it still finds a live group: macOS answers a kill
    // to a group of only exiting or zombie members with EPERM
    const turn = Bun.spawn(["bash", "-c", `bash "${script}"; trap '' HUP; echo done > "${dir}/returned"; sleep 30`], {
      env: detachedEnv(),
      stdout: Bun.file(join(dir, "turn.out")),
      stderr: Bun.file(join(dir, "turn.err")),
      detached: true,
    });
    const started = Date.now();
    try {
      expect(await until(() => existsSync(join(dir, "returned")), 2_500)).toBe(true);
      expect(Date.now() - started).toBeLessThan(2_500);
      const logPath = join(dir, "state", "restart.log");
      expect(readFileSync(join(dir, "turn.out"), "utf8")).toContain(logPath);
      expect(existsSync(marker)).toBe(false); // still typechecking

      // one signal at a time: a kill to a group that already died can be EPERM or ESRCH
      for (const sig of ["SIGHUP", "SIGTERM"] as const) {
        try {
          process.kill(-turn.pid, sig);
        } catch {}
      }
      await turn.exited;

      expect(await until(() => existsSync(marker))).toBe(true);
      expect(await until(() => readFileSync(logPath, "utf8").includes("== exit 0"))).toBe(true);
      expect(calls()).toEqual(["bun run typecheck @repo", "bun test @repo", "bun run build:web @repo", "curl"]);
      expect(existsSync(join(dir, "state", "restart.lock"))).toBe(false);
    } finally {
      try {
        process.kill(-turn.pid, "SIGKILL");
      } catch {}
    }
  });

  test("a red check shows in the log as a non-zero exit, and a second run is refused while one is alive", async () => {
    const state = join(dir, "state");
    mkdirSync(join(state, "restart.lock"), { recursive: true });
    writeFileSync(join(state, "restart.lock", "pid"), `${process.pid}\n`);
    const refused = Bun.spawnSync(["bash", script], { env: detachedEnv() });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("already running");
    expect(calls()).toEqual([]);

    // a lock whose pid is gone is stale: the next run takes it over
    writeFileSync(join(state, "restart.lock", "pid"), "999999\n");
    const res = Bun.spawnSync(["bash", script], { env: detachedEnv({ FAIL_ON: "run typecheck" }) });
    expect(res.exitCode).toBe(0);
    const logPath = join(state, "restart.log");
    expect(await until(() => existsSync(logPath) && readFileSync(logPath, "utf8").includes("== exit "))).toBe(true);
    expect(readFileSync(logPath, "utf8")).toContain("REFUSING TO RESTART: typecheck failed");
    expect(readFileSync(logPath, "utf8")).toContain("== exit 1");
    expect(calls()).toEqual(["bun run typecheck @repo"]);
  });
  const lockDir = () => join(dir, "state", "restart.lock");
  const slowTypecheck = () =>
    writeFileSync(
      join(shims, "bun"),
      `#!/usr/bin/env bash
if [ "$1" = "-e" ]; then echo '{"reason":"x"}'; exit 0; fi
echo "bun $* @$(basename "$PWD")" >> "${log}"
[ "$*" = "run typecheck" ] && sleep 2
exit 0
`,
    );

  test("a lock with no pid yet belongs to a run that is starting: refused, unless it is over a minute old", async () => {
    mkdirSync(lockDir(), { recursive: true });
    const refused = Bun.spawnSync(["bash", script], { env: detachedEnv() });
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr.toString()).toContain("already starting");
    expect(existsSync(lockDir())).toBe(true);
    expect(calls()).toEqual([]);

    // that run died between its mkdir and its first write: after a minute the lock is stale
    const old = new Date(Date.now() - 5 * 60_000);
    utimesSync(lockDir(), old, old);
    const res = Bun.spawnSync(["bash", script], { env: detachedEnv() });
    expect(res.exitCode).toBe(0);
    const logPath = join(dir, "state", "restart.log");
    expect(await until(() => readFileSync(logPath, "utf8").includes("== exit 0"))).toBe(true);
    expect(calls()).toEqual(["bun run typecheck @repo", "bun test @repo", "bun run build:web @repo", "curl"]);
    expect(existsSync(lockDir())).toBe(false);
  });

  test("runs that all find the same stale lock take it over one at a time: exactly one runs", async () => {
    slowTypecheck();
    mkdirSync(lockDir(), { recursive: true });
    writeFileSync(join(lockDir(), "pid"), "999999\n");
    const runs = Array.from({ length: 6 }, () =>
      Bun.spawn(["bash", script], { env: detachedEnv(), stdout: "pipe", stderr: "pipe" }),
    );
    const codes = await Promise.all(runs.map((r) => r.exited));
    expect(codes.filter((c) => c === 0)).toHaveLength(1);
    expect(codes.filter((c) => c === 1)).toHaveLength(5);
    const logPath = join(dir, "state", "restart.log");
    expect(await until(() => readFileSync(logPath, "utf8").includes("== exit "))).toBe(true);
    expect(readFileSync(logPath, "utf8")).toContain("== exit 0");
    expect(calls().filter((c) => c === "bun run typecheck @repo")).toHaveLength(1);
    expect(calls().filter((c) => c === "curl")).toHaveLength(1);
    expect(existsSync(lockDir())).toBe(false);
  });

  test("a child that never starts is a non-zero exit at once, and the lock is freed", () => {
    // perl stays usable for the lock, but the exec into the detached child fails
    writeFileSync(
      join(shims, "perl"),
      `#!/usr/bin/env bash
case "$*" in *POSIX::setsid*) echo "exec: no such file" >&2; exit 127 ;; esac
exec /usr/bin/perl "$@"
`,
    );
    chmodSync(join(shims, "perl"), 0o755);
    const res = Bun.spawnSync(["bash", script], { env: detachedEnv() });
    expect(res.exitCode).toBe(1);
    expect(res.stderr.toString()).toContain("did not start");
    expect(res.stdout.toString()).not.toContain("running detached");
    expect(existsSync(lockDir())).toBe(false);
    expect(calls()).toEqual([]);
  });

  test("JARVIS_RESTART_LOCK must name a restart.lock, since it is removed on exit", () => {
    const precious = join(dir, "precious");
    mkdirSync(precious);
    const res = run([], "", { JARVIS_RESTART_LOCK: precious });
    expect(res.exitCode).toBe(2);
    expect(res.stderr.toString()).toContain("must name a restart.lock");
    expect(existsSync(precious)).toBe(true);
    expect(calls()).toEqual([]);
  });
});
