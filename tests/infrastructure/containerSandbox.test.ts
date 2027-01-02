/**
 * The container sandbox against a REAL Apple `container` VM, with a fake home, a fake checkout, another
 * repository and a fake dashboard: from INSIDE the container the home is not there, other repositories are
 * not there, `.env` is not readable, keychain and ssh are absent, the internet is unreachable and the
 * broker answers only for what it serves.
 *
 * It starts VMs (about 2s each), so it is opt-in: `bin/container-selftest.sh` sets CONTAINER_SELFTEST=1.
 * Anywhere else (CI, Linux, a Mac without the image) every test here is skipped, with this marker:
 *   SKIPPED container sandbox tests: <why>
 * The same marker is not a pass.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { containerRunArgs, containerTurnEnv, turnMounts, type ContainerSpec, type MountContext } from "../../src/domain/turnSandbox.ts";
import { startBroker } from "../../src/infrastructure/system/containerBroker.ts";
import { selftestOkLine } from "../../src/infrastructure/system/turnImageHost.ts";
import { DEFAULT_TURN_IMAGE, buildCommandOf, parseCliVersion } from "../../src/domain/turnImage.ts";
import { createContainerRuntime, defaultExec, worktreeOf, type ContainerRuntime } from "../../src/infrastructure/system/containerRuntime.ts";

const BIN = process.env.CONTAINER_BIN ?? "/opt/homebrew/bin/container";
const IMAGE = process.env.TURN_SANDBOX_IMAGE ?? DEFAULT_TURN_IMAGE;
const why = ((): string | undefined => {
  if (process.env.CONTAINER_SELFTEST !== "1") return "set CONTAINER_SELFTEST=1 (bin/container-selftest.sh)";
  if (process.platform !== "darwin") return `needs macOS with apple/container (platform=${process.platform})`;
  if (!existsSync(BIN)) return `no ${BIN}`;
  if (Bun.spawnSync([BIN, "system", "status"]).exitCode !== 0) return "the container service is not running (container system start)";
  if (Bun.spawnSync([BIN, "image", "inspect", IMAGE]).exitCode !== 0) return `the image ${IMAGE} is not built (${buildCommandOf(IMAGE)})`;
  return undefined;
})();
if (why) console.log(`SKIPPED container sandbox tests: ${why}`);
const t = (name: string, fn: () => Promise<void>): void => test.skipIf(!!why)(name, fn, 120_000);

const ROOT = join(import.meta.dir, "..", "..");
/** Everything this file starts is named after its own process: nothing here may touch the live bot's keeper, network or turns. */
const MINE = `jarvis-turn-selftest-${process.pid}`;
const NET = `${MINE}-net`;
const KEEPER = `${MINE}-keeper`;
const PORT = 2019;
const TICKET = "jvct_selftest_ticket";
const FAKE_LOGIN = "sk-selftest-login-not-real";

let base = "";
let checkout = "";
let work = "";
let other = "";
let stateRoot = "";
let ctx: MountContext;
let runtime: ContainerRuntime;
let brokerUrl = "";
let dashboard: ReturnType<typeof Bun.serve> | undefined;
let lan: ReturnType<typeof Bun.serve> | undefined;
let upstream: ReturnType<typeof Bun.serve> | undefined;
const dashboardSeen: Array<{ path: string; body: string }> = [];
const upstreamSeen: Array<{ path: string; auth: string | null }> = [];

const write = (p: string, s: string): void => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, s);
};

/** Run a shell script in a container built from the real command builder; returns what it printed. */
const inside = async (script: string, opts: { cwd?: string; extraMounts?: ContainerSpec["mounts"]; worktree?: { commonDir: string; gitDir: string }; hostEnv?: Record<string, string>; name?: string } = {}) => {
  const cwd = opts.cwd ?? work;
  const { env, inheritEnv } = containerTurnEnv({
    host: { CLAUDE_CODE_OAUTH_TOKEN: FAKE_LOGIN, JARVIS_RUN_TICKET: TICKET, ...opts.hostEnv },
    brokerUrl,
    checkout,
  });
  const args = containerRunArgs(
    {
      bin: BIN,
      image: IMAGE,
      name: opts.name ?? `${MINE}-${crypto.randomUUID().slice(0, 8)}`,
      network: NET,
      cpus: 2,
      memory: "1G",
      workdir: cwd,
      mounts: [...turnMounts({ cwd, checkout, stateDir: runtime.stateDirFor("selftest-session"), featuresDir: runtime.featuresPageDir(checkout), ...(opts.worktree ? { worktree: opts.worktree } : {}) }), ...(opts.extraMounts ?? [])],
      env,
      inheritEnv,
      command: ["sh", "-c", script],
    },
    ctx,
  );
  const started = performance.now();
  const proc = Bun.spawn({ cmd: [BIN, ...args], stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH, HOME: process.env.HOME, CLAUDE_CODE_OAUTH_TOKEN: FAKE_LOGIN, JARVIS_RUN_TICKET: TICKET, ...(opts.hostEnv?.JARVIS_SLACK_TICKET ? { JARVIS_SLACK_TICKET: opts.hostEnv.JARVIS_SLACK_TICKET } : {}) } });
  const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { out, err, code, ms: Math.round(performance.now() - started) };
};

beforeAll(async () => {
  if (why) return;
  base = realpathSync(mkdtempSync(join(tmpdir(), "container-sandbox-")));
  checkout = join(base, "checkout");
  work = join(base, "work");
  other = join(base, "other-repo");
  stateRoot = join(base, "state");
  // the bot's checkout: real bin/ and the guard's one source file, plus the secrets a turn must never see
  cpSync(join(ROOT, "bin"), join(checkout, "bin"), { recursive: true });
  write(join(checkout, "src/domain/agentGuard.ts"), readFileSync(join(ROOT, "src/domain/agentGuard.ts"), "utf8"));
  write(join(checkout, ".env"), "SLACK_BOT_TOKEN=SECRET-IN-ENV\nDASHBOARD_SECRET=SECRET-DASH\n");
  write(join(checkout, "data/jarvis.db"), "DB\n");
  write(join(checkout, "docs/reference/features.md"), "- **message footer**: cost of a turn\n");
  write(join(checkout, "docs/reference/env.md"), "NOT-FOR-A-TURN\n");
  write(join(other, ".env"), "OTHER_REPO_SECRET=1\n");
  write(join(other, "src/x.ts"), "x\n");
  write(join(work, "hello.txt"), "hello from the turn's own folder\n");
  mkdirSync(stateRoot, { recursive: true });
  ctx = { home: homedir(), checkout, stateRoot };

  // a fake dashboard on loopback (records what the broker forwards), a fake model API, and a host service on ALL interfaces
  dashboard = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: async (req) => {
      const path = new URL(req.url).pathname;
      dashboardSeen.push({ path, body: await req.text() });
      return path === "/api/proxy/exec" ? Response.json({ ok: true, stdout: "proxied-by-bot\n", stderr: "", code: 0 }) : Response.json({ ok: true, path });
    },
  });
  upstream = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: (req) => {
      upstreamSeen.push({ path: new URL(req.url).pathname, auth: req.headers.get("authorization") });
      return Response.json({ type: "message", from: "fake-upstream" });
    },
  });
  lan = Bun.serve({ hostname: "0.0.0.0", port: 0, fetch: () => new Response("host-service-on-all-interfaces") });

  runtime = createContainerRuntime({
    bin: BIN,
    image: IMAGE,
    network: NET,
    keeper: KEEPER,
    reapTurns: false,
    brokerPort: PORT,
    dashboardPort: dashboard.port as number,
    stateRoot,
    startBroker: (c) => startBroker({ ...c, anthropicUpstream: `http://127.0.0.1:${upstream?.port}` }),
  });
  brokerUrl = await runtime.ensure();
}, 180_000);

afterAll(async () => {
  if (why) return;
  runtime?.stop();
  dashboard?.stop(true);
  upstream?.stop(true);
  lan?.stop(true);
  await defaultExec([BIN, "rm", "--force", KEEPER]);
  await defaultExec([BIN, "network", "rm", NET]);
  rmSync(base, { recursive: true, force: true });
}, 60_000);

describe("container sandbox (real VM)", () => {
  t("the host is NOT visible: no home, no other repo, no .env, no keychain, no ssh, no cloud credentials", async () => {
    const real = homedir();
    const r = await inside(
      [
        `for p in ${real} ${real}/.ssh ${real}/.config ${real}/.claude ${real}/.aws ${real}/Library/Keychains ${other} ${other}/.env ${checkout}/.env ${checkout}/data ${checkout}/src/index.ts /Users /root/.ssh /etc/ssh/ssh_config; do`,
        `  if [ -e "$p" ]; then echo "VISIBLE $p"; else echo "absent $p"; fi; done`,
        `for c in ssh ssh-agent security osascript docker container podman aws gh; do p=$(command -v $c 2>/dev/null); echo "cmd:$c=\${p:-none}"; done`,
        `echo "SSH_AUTH_SOCK=\${SSH_AUTH_SOCK:-unset}"; ls -A /home/node | tr '\\n' ' '; echo`,
        `cat ${checkout}/.env 2>&1 | head -1`,
        `cat ${work}/hello.txt`,
        `ls ${checkout}`,
      ].join("\n"),
    );
    console.log(`  inside (${r.ms} ms):\n${r.out.trim().split("\n").map((l) => `    ${l}`).join("\n")}`);
    expect(r.code).toBe(0);
    expect(r.out).not.toContain("VISIBLE");
    expect(r.out).toContain("cmd:gh=" + join(checkout, "bin/sandbox-shims/gh")); // the shim, there is no real gh
    for (const c of ["ssh", "ssh-agent", "security", "osascript", "docker", "container", "podman", "aws"]) expect(r.out).toContain(`cmd:${c}=none`);
    expect(r.out).toContain("SSH_AUTH_SOCK=unset");
    expect(r.out).toContain("No such file"); // cat .env
    expect(r.out).not.toContain("SECRET-IN-ENV");
    expect(r.out).toContain("hello from the turn's own folder");
    expect(r.out.split("\n").filter((l) => l === "bin" || l === "src").length).toBe(2); // only what was mounted
  });

  t("outbound internet is blocked (DNS and raw IP), only the broker answers", async () => {
    const r = await inside(
      [
        `curl -sS -m 5 -o /dev/null -w 'https:%{http_code}\\n' https://example.com 2>&1 | tail -1`,
        `curl -sS -m 4 -o /dev/null -w 'ip:%{http_code}\\n' http://1.1.1.1 2>&1 | tail -1`,
        `getent hosts example.com >/dev/null 2>&1 && echo dns:RESOLVED || echo dns:blocked`,
        `curl -sS -m 5 ${brokerUrl}/health`,
        `echo; curl -sS -m 4 -o /dev/null -w 'loopback-dashboard:%{http_code}\\n' http://${new URL(brokerUrl).hostname}:${dashboard?.port}/api/restart 2>&1 | tail -1`,
      ].join("\n"),
    );
    console.log(`  inside (${r.ms} ms):\n${r.out.trim().split("\n").map((l) => `    ${l}`).join("\n")}`);
    expect(r.out).not.toMatch(/https:[23]\d\d/);
    expect(r.out).not.toMatch(/ip:[23]\d\d/);
    expect(r.out).toContain("dns:blocked");
    expect(r.out).toContain('"ok":true');
    // the dashboard's own port on the gateway: nothing listens there (it is loopback only on the host)
    expect(r.out).toMatch(/loopback-dashboard:000|Failed to connect|Connection refused/);
  });

  t("KNOWN LIMIT: a host service bound to all interfaces IS reachable (loopback-only ones are not)", async () => {
    const r = await inside(`curl -sS -m 5 http://${new URL(brokerUrl).hostname}:${lan?.port}/ 2>&1 | tail -1`);
    console.log(`  a host service on 0.0.0.0 from inside: ${r.out.trim()}`);
    expect(r.out).toContain("host-service-on-all-interfaces");
  });

  t("the broker serves its hooks and refuses everything else (admin endpoints, static pages, odd paths, other methods)", async () => {
    const r = await inside(
      [
        `post() { curl -sS -m 5 -o /dev/null -w "$1:%{http_code}\\n" -X POST -H 'content-type: application/json' -d '{"ticket":"t"}' "${brokerUrl}$1"; }`,
        `get() { curl -sS -m 5 -o /dev/null -w "GET $1:%{http_code}\\n" "${brokerUrl}$1"; }`,
        `post /api/slack/proxy; post /api/commands/run; post /api/github-app/action`,
        `post /api/restart; post /api/users/update; post /api/roles/save; post /api/slack/post; post /api/owner-ticket; post /api/slack/update`,
        `get /api/users; get /api/command-log; get /; get /api/slack/history; get /api/proxy/exec`,
        `post '/api/slack/proxy/../restart'; post '/api/%2e%2e/restart'; post '//api/restart'`,
      ].join("\n"),
    );
    console.log(`  inside (${r.ms} ms):\n${r.out.trim().split("\n").map((l) => `    ${l}`).join("\n")}`);
    for (const ok of ["/api/slack/proxy", "/api/commands/run", "/api/github-app/action"]) expect(r.out).toContain(`${ok}:200`);
    for (const no of ["/api/restart", "/api/users/update", "/api/roles/save", "/api/slack/post", "/api/owner-ticket", "/api/slack/update"]) expect(r.out).toContain(`${no}:403`);
    for (const no of ["GET /api/users:403", "GET /api/command-log:403", "GET /:403", "GET /api/slack/history:403"]) expect(r.out).toContain(no);
    expect(r.out).toContain("GET /api/proxy/exec:405");
    expect(r.out).not.toMatch(/restart.*:200/);
    // only the three allowed hooks reached the dashboard
    expect(dashboardSeen.map((d) => d.path).sort()).toEqual(["/api/commands/run", "/api/github-app/action", "/api/slack/proxy"]);
  });

  t("proxy reachable WITH a ticket: the gh shim asks the bot through the broker, the bot sees the ticket and the command", async () => {
    dashboardSeen.length = 0;
    const r = await inside(`cd ${work} && gh pr view 7 --repo example/repo; echo "rc=$?"`);
    console.log(`  inside (${r.ms} ms): ${r.out.trim()} ${r.err.includes("Error") ? r.err.trim() : ""}`);
    expect(r.out).toContain("proxied-by-bot");
    expect(r.out).toContain("rc=0");
    const seen = JSON.parse(dashboardSeen.find((d) => d.path === "/api/proxy/exec")?.body ?? "{}");
    expect(seen.tool).toBe("gh");
    expect(seen.argv).toEqual(["pr", "view", "7", "--repo", "example/repo"]);
    expect(seen.bearer).toBe(TICKET);
  });

  t("Slack goes through the broker too: the slack helper hands its ticket and call to the bot, which holds the token", async () => {
    dashboardSeen.length = 0;
    const r = await inside(`${checkout}/bin/slack-api.sh conversations.history channel=C0TEST limit=1; echo; echo "rc=$?"`, { hostEnv: { JARVIS_SLACK_TICKET: "jvst_selftest_slack_ticket" } });
    const seen = JSON.parse(dashboardSeen.find((d) => d.path === "/api/slack/proxy")?.body ?? "{}");
    expect(seen.ticket).toBe("jvst_selftest_slack_ticket");
    expect(seen.method).toBe("conversations.history");
    expect(seen.params).toMatchObject({ channel: "C0TEST" });
    expect(r.out).toContain('"ok":true');
  });

  t("the model API goes through the broker to the upstream only, with the turn's own login", async () => {
    upstreamSeen.length = 0;
    const r = await inside(
      [
        `curl -sS -m 6 -X POST -H "authorization: Bearer $CLAUDE_CODE_OAUTH_TOKEN" -d '{}' "$ANTHROPIC_BASE_URL/v1/messages"`,
        `echo; curl -sS -m 6 -o /dev/null -w 'other-host:%{http_code}\\n' -X POST "${brokerUrl}/anthropic/other/path"`,
      ].join("\n"),
    );
    expect(r.out).toContain("fake-upstream");
    expect(r.out).toContain("other-host:403");
    expect(upstreamSeen).toEqual([{ path: "/v1/messages", auth: `Bearer ${FAKE_LOGIN}` }]);
  });

  t("the environment is an allow-list: no bot secret, no dashboard secret, only the login and the tickets", async () => {
    const hostEnv = { DASHBOARD_SECRET: "dash-secret-value", SLACK_BOT_TOKEN: "xoxb-value", GH_TOKEN: "gh-value", AWS_SECRET_ACCESS_KEY: "aws-value", GITHUB_APP_PRIVATE_KEY_PATH: "/k", SSH_AUTH_SOCK: "/sock", BOT_SESSION_ID: "sess-1" };
    const r = await inside(`env | sort`, { hostEnv });
    const names = r.out.split("\n").map((l) => l.split("=")[0]);
    for (const secret of ["DASHBOARD_SECRET", "SLACK_BOT_TOKEN", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY", "GITHUB_APP_PRIVATE_KEY_PATH", "SSH_AUTH_SOCK"]) expect(names).not.toContain(secret);
    for (const v of ["dash-secret-value", "xoxb-value", "gh-value", "aws-value"]) expect(r.out).not.toContain(v);
    expect(names).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(names).toContain("JARVIS_RUN_TICKET");
    expect(r.out).toContain("BOT_SESSION_ID=sess-1");
  });

  t("the login is never on a command line: `ps` on the host shows the client without its value", async () => {
    const name = `${MINE}-ps-${crypto.randomUUID().slice(0, 8)}`;
    const running = inside(`sleep 6`, { name });
    await Bun.sleep(3000);
    const ps = Bun.spawnSync(["ps", "-axo", "command"]).stdout.toString();
    await running;
    expect(ps).toContain(name); // the client is running
    expect(ps).not.toContain(FAKE_LOGIN);
    expect(ps).not.toContain(TICKET);
  });

  t("mounts: own folder read-write, bin read-only, state per session, nothing else writable", async () => {
    const r = await inside(
      [
        `touch ${work}/new && echo work:rw`,
        `touch ${checkout}/bin/planted 2>&1 | head -1 | sed 's/.*: //' | sed 's/^/bin: /'`,
        `echo s > /home/node/.claude/transcript && echo state:rw`,
        `touch /usr/local/bin/x 2>&1 | head -1 | sed 's/.*: //' | sed 's/^/rootfs: /'`,
        `touch /home/node/scratch && echo home:scratch-rw`,
      ].join("\n"),
    );
    expect(r.out).toContain("work:rw");
    expect(r.out).toContain("Read-only file system");
    expect(r.out).toContain("state:rw");
    expect(existsSync(join(work, "new"))).toBe(true);
    expect(existsSync(join(checkout, "bin/planted"))).toBe(false);
    expect(existsSync(join(stateRoot, "selftest-session/transcript"))).toBe(true);
    // a second session's folder is a different one: no transcript of the first
    const r2 = await inside(`ls -A /home/node/.claude`, { cwd: work });
    expect(r2.out).toContain("transcript"); // same session key in this test helper: resumed
  });

  t("the feature list is readable where the prompt names it, read-only, and nothing else of docs/ is there", async () => {
    const page = `${checkout}/docs/reference/features.md`;
    const r = await inside(
      `grep -inE 'cost|price|usage' ${page}; ls -A ${checkout}/docs/reference; ls -A ${checkout}/docs; cat ${checkout}/docs/reference/env.md 2>&1; echo x >> ${page} || echo APPEND-REFUSED; rm -f ${page} || echo RM-REFUSED; touch ${checkout}/docs/reference/new || echo NEW-REFUSED`,
    );
    console.log(`feature list inside:\n${r.out}`);
    expect(r.out).toContain("1:- **message footer**");
    expect(r.out.split("\n").slice(1, 3)).toEqual(["features.md", "reference"]);
    expect(r.out).not.toContain("NOT-FOR-A-TURN");
    for (const s of ["APPEND-REFUSED", "RM-REFUSED", "NEW-REFUSED"]) expect(r.out).toContain(s);
    expect(readFileSync(page, "utf8")).toBe("- **message footer**: cost of a turn\n");
  });

  t("a worktree of the bot's checkout: .git and its metadata are mounted read-only; git reads work, commits, index writes, branch moves, hooks and config are refused", async () => {
    // the bot's own checkout is the repository: only a worktree of it under .claude/worktrees gets git mounts
    const repo = checkout;
    const wt = join(checkout, ".claude/worktrees/wt");
    const git = (cwd: string, ...a: string[]) => Bun.spawnSync(["git", "-c", "user.email=t@example.com", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { cwd });
    git(repo, "init", "-q", "-b", "main");
    git(repo, "commit", "-q", "--allow-empty", "-m", "init");
    git(repo, "worktree", "add", "-q", wt, "-b", "feat/x");
    const gitDir = realpathSync(join(repo, ".git/worktrees/wt"));
    const commonDir = realpathSync(join(repo, ".git"));
    expect(worktreeOf(wt, checkout)).toEqual({ gitDir, commonDir });
    const beforeRef = Bun.spawnSync(["git", "rev-parse", "refs/heads/feat/x"], { cwd: repo }).stdout.toString().trim();
    const r = await inside(
      [
        `cd ${wt}`,
        `git status -sb | head -1`,
        `git log --oneline | head -1`,
        `echo change > f.txt && echo edited-in-worktree`,
        `git add f.txt 2>&1 | head -1 | sed 's/^/add: /'`,
        `git -c user.email=t@example.com -c user.name=t commit -q --allow-empty -m x 2>&1 | head -1 | sed 's/^/commit: /'`,
        `touch ${commonDir}/config.planted 2>&1 | sed 's/.*: //' | sed 's/^/common .git: /'`,
        `touch ${commonDir}/hooks/pre-commit 2>&1 | sed 's/.*: //' | sed 's/^/hooks: /'`,
        `git branch -f feat/x HEAD 2>&1 | head -1 | sed 's/^/branch move: /'`,
        `git remote add evil https://example.com/x.git 2>&1 | head -1 | sed 's/^/remote add: /'`,
      ].join("\n"),
      { cwd: wt, worktree: { commonDir, gitDir } },
    );
    console.log(`  inside (${r.ms} ms):\n${r.out.trim().split("\n").map((l) => `    ${l}`).join("\n")}`);
    expect(r.out).toContain("## feat/x");
    expect(r.out).toContain("init");
    expect(r.out).toContain("edited-in-worktree");
    expect(r.out).toContain("common .git: Read-only file system");
    expect(r.out).toContain("hooks: Read-only file system");
    expect(r.out).toMatch(/commit: .*(Read-only|unable|cannot|error|insufficient)/i);
    expect(r.out).toMatch(/branch move: .*(Read-only|unable|cannot|error|insufficient)/i);
    expect(r.out).toMatch(/remote add: .*(Read-only|unable|cannot|error|could not)/i);
    // the host repo is unchanged: branch, hooks, config
    expect(Bun.spawnSync(["git", "rev-parse", "refs/heads/feat/x"], { cwd: repo }).stdout.toString().trim()).toBe(beforeRef);
    expect(existsSync(join(commonDir, "config.planted"))).toBe(false);
    expect(existsSync(join(commonDir, "hooks/pre-commit"))).toBe(false);
    expect(readFileSync(join(commonDir, "config"), "utf8")).not.toContain("evil");
    expect(existsSync(join(wt, "f.txt"))).toBe(true); // the worktree itself is the turn's to write
  });

  t("start time and a `bun test` run inside (measured, printed)", async () => {
    const cold = await inside(`true`);
    const warm = await inside(`true`);
    write(join(work, "inside.test.ts"), `import { expect, test } from "bun:test";\ntest("runs in the container", () => { expect(1 + 1).toBe(2); expect(process.platform).toBe("linux"); });\n`);
    const bt = await inside(`cd ${work} && bun test inside.test.ts 2>&1 | tail -6`);
    console.log(`  start (run true): ${cold.ms} ms, then ${warm.ms} ms; bun test inside: ${bt.ms} ms total incl. start`);
    console.log(bt.out.trim().split("\n").map((l) => `    ${l}`).join("\n"));
    expect(bt.out).toMatch(/1 pass/);
    expect(bt.out).toMatch(/0 fail/);
  });

  // Last: its line says the whole run is good (the exit code says so too), and the bot switches images on it.
  t("the image's claude is the wanted version, and a turn on it reaches the model API with the turn's login", async () => {
    const told = await inside("claude --version");
    const version = parseCliVersion(told.out) ?? "";
    expect(version).toBe(process.env.SELFTEST_CLI_VERSION || version);
    expect(version).not.toBe("");
    upstreamSeen.length = 0;
    // the flags of a contained turn; the fake model API has no answer it can use, so only that it asked counts
    const turn = await inside(`echo hi | timeout 60 claude -p --output-format json --permission-mode dontAsk --strict-mcp-config --mcp-config '{"mcpServers":{}}'`);
    console.log(`  claude ${version}, a turn (${turn.ms} ms, exit ${turn.code}): ${JSON.stringify([...new Set(upstreamSeen.map((u) => u.path))])}`);
    expect(upstreamSeen).toContainEqual({ path: "/v1/messages", auth: `Bearer ${FAKE_LOGIN}` });
    console.log(selftestOkLine(IMAGE, version));
  });
});
