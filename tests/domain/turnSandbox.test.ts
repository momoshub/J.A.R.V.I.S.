import { describe, expect, test } from "bun:test";
import {
  BROKER_DASHBOARD_PATHS,
  CONTAINER_INHERITABLE,
  CONTAINER_PASS_ENV,
  brokerRoute,
  containerRunArgs,
  containerTurnEnv,
  envRefusal,
  forwardHeaders,
  mountRefusal,
  safeStateKey,
  turnMounts,
  turnSandboxFor,
  type ContainerSpec,
  type MountContext,
} from "../../src/domain/turnSandbox.ts";
import { MODEL_ENV_NAMES } from "../../src/domain/workerModels.ts";

const ctx: MountContext = { home: "/Users/bot", checkout: "/Users/bot/Workspaces/jarvis", stateRoot: "/Users/bot/.jarvis/container-state" };

const spec = (over: Partial<ContainerSpec> = {}): ContainerSpec => ({
  bin: "container",
  image: "jarvis-turn:1",
  name: "jarvis-turn-abc",
  network: "jarvis-turn-net",
  cpus: 2,
  memory: "2G",
  workdir: "/tmp/work",
  mounts: [{ source: "/tmp/work", target: "/tmp/work", readonly: false }],
  env: { HOME: "/home/node" },
  inheritEnv: ["CLAUDE_CODE_OAUTH_TOKEN"],
  command: ["claude", "-p"],
  ...over,
});

describe("which wrapper a turn runs under", () => {
  const off = { seatbelt: false, fullAccess: false, hostLogin: false };
  test("off changes nothing", () => {
    expect(turnSandboxFor({ mode: "off", ...off })).toBe("none");
    expect(turnSandboxFor({ mode: "off", ...off, fullAccess: true })).toBe("none");
  });
  test("container: a non-owner turn is contained, the owner's and a host-login command never are", () => {
    expect(turnSandboxFor({ mode: "container", ...off })).toBe("container");
    expect(turnSandboxFor({ mode: "container", ...off, fullAccess: true })).toBe("none");
    expect(turnSandboxFor({ mode: "container", ...off, hostLogin: true })).toBe("none");
  });
  test("container with the seatbelt also on: the owner keeps the seatbelt, the rest go in the container", () => {
    expect(turnSandboxFor({ mode: "container", seatbelt: true, fullAccess: true, hostLogin: false })).toBe("seatbelt");
    expect(turnSandboxFor({ mode: "container", seatbelt: true, fullAccess: false, hostLogin: false })).toBe("container");
  });
  test("seatbelt mode and SEATBELT=on wrap every turn as before", () => {
    expect(turnSandboxFor({ mode: "seatbelt", ...off, fullAccess: true })).toBe("seatbelt");
    expect(turnSandboxFor({ mode: "off", seatbelt: true, fullAccess: true, hostLogin: true })).toBe("seatbelt");
  });
});

describe("mount rules: deny by default", () => {
  const m = (source: string, target = source) => ({ source, target, readonly: false });
  test("a turn's own folder, the bot's bin and src/domain, a state folder, a worktree of the bot's repo are fine", () => {
    for (const p of [
      "/var/folders/xx/T/bot-sandbox-workspace",
      "/Users/bot/Workspaces/jarvis/bin",
      "/Users/bot/Workspaces/jarvis/src/domain",
      "/Users/bot/.jarvis/container-state/abc-12345678",
      "/Users/bot/Workspaces/jarvis/.claude/worktrees/feat-x",
      "/Users/bot/Workspaces/another-repo/.claude/worktrees/feat-y",
    ]) {
      expect(mountRefusal(m(p), ctx)).toBeUndefined();
    }
  });
  test("never the home, anything above it, or the checkout root", () => {
    for (const p of ["/Users/bot", "/Users", "/", "/Users/bot/Workspaces", "/Users/bot/Workspaces/jarvis"]) {
      expect(mountRefusal(m(p), ctx)).toBeDefined();
    }
  });
  test("never a credential folder of the home, wherever the turn names it", () => {
    for (const p of ["/Users/bot/.claude", "/Users/bot/.claude/projects", "/Users/bot/.config", "/Users/bot/.config/jarvis", "/Users/bot/.ssh", "/Users/bot/.aws", "/Users/bot/Library/Keychains", "/Users/bot/.orca", "/Users/bot/.gnupg", "/Users/bot/.docker", "/tmp/copy-of/.ssh", "/tmp/x/Keychains"]) {
      expect(mountRefusal(m(p), ctx)).toBeDefined();
    }
  });
  test("never inside the checkout beyond bin, src/domain and its worktrees: .env, data, the rest of src", () => {
    for (const p of ["/Users/bot/Workspaces/jarvis/.env", "/Users/bot/Workspaces/jarvis/data", "/Users/bot/Workspaces/jarvis/src", "/Users/bot/Workspaces/jarvis/src/infrastructure", "/Users/bot/Workspaces/jarvis/.git", "/Users/bot/Workspaces/jarvis/.claude", "/Users/bot/Workspaces/jarvis/.claude/worktrees"]) {
      expect(mountRefusal(m(p), ctx)).toBeDefined();
    }
  });
  test("never an .env file, a container/docker socket or a system folder", () => {
    for (const p of ["/tmp/x/.env", "/tmp/x/.env.local", "/var/run/docker.sock", "/tmp/docker.sock", "/tmp/x/containerd.sock", "/run/podman", "/etc/ssh", "/private/var/run/x", "/dev/disk"]) {
      expect(mountRefusal(m(p), ctx)).toBeDefined();
    }
  });
  test("a path that can add a field to --mount, or walk out of its folder, is refused", () => {
    for (const p of ["/tmp/a,target=/etc", "/tmp/a\nb", "/tmp/../Users/bot/.ssh", "/tmp/a/./b", "relative/dir", "/tmp//x"]) {
      expect(mountRefusal(m(p), ctx)).toBeDefined();
    }
    expect(mountRefusal(m("/tmp/ok", "/tmp/a,readonly"), ctx)).toBeDefined(); // the target too
  });
});

describe("variable rules", () => {
  test("only the login and the two tickets may be inherited; no other credential, never the dashboard's secret", () => {
    expect([...CONTAINER_INHERITABLE].sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "JARVIS_RUN_TICKET", "JARVIS_SLACK_TICKET"]);
    for (const n of CONTAINER_INHERITABLE) expect(envRefusal(n, false)).toBeUndefined();
    for (const n of ["SLACK_BOT_TOKEN", "GH_TOKEN", "AWS_SECRET_ACCESS_KEY", "GITHUB_APP_PRIVATE_KEY_PATH", "DASHBOARD_SECRET", "DASHBOARD_ADMIN_TOKEN", "ADMIN_SECRET", "DASHBOARD_PORT"]) {
      expect(envRefusal(n, false)).toBeDefined();
    }
  });
  test("a credential-shaped variable is never set by value (it would sit in `ps`)", () => {
    expect(envRefusal("CLAUDE_CODE_OAUTH_TOKEN", true)).toBeDefined();
    expect(envRefusal("HOME", true)).toBeUndefined();
    expect(envRefusal("bad name", true)).toBeDefined();
  });
});

describe("the command line", () => {
  test("deny by default: own network, no capability, read-only root, tmpfs home, explicit mounts, env by name for secrets", () => {
    const args = containerRunArgs(spec({ mounts: [{ source: "/tmp/work", target: "/tmp/work", readonly: false }, { source: "/Users/bot/Workspaces/jarvis/bin", target: "/Users/bot/Workspaces/jarvis/bin", readonly: true }] }), ctx);
    const line = args.join(" ");
    expect(args.slice(0, 2)).toEqual(["run", "--rm"]);
    expect(line).toContain("--network jarvis-turn-net");
    expect(line).toContain("--cap-drop ALL");
    expect(line).toContain("--read-only");
    expect(line).toContain("--user 1000:1000");
    expect(line).toContain("--tmpfs /home/node");
    expect(line).toContain("--mount type=bind,source=/tmp/work,target=/tmp/work");
    expect(line).toContain("source=/Users/bot/Workspaces/jarvis/bin,target=/Users/bot/Workspaces/jarvis/bin,readonly");
    expect(line).toContain("-e HOME=/home/node");
    // the login is passed by name only: no `=value` can leak into argv
    expect(args).toContain("CLAUDE_CODE_OAUTH_TOKEN");
    expect(line).not.toContain("CLAUDE_CODE_OAUTH_TOKEN=");
    expect(args.slice(-3)).toEqual(["jarvis-turn:1", "claude", "-p"]);
    expect(line).not.toContain("--publish");
    expect(line).not.toContain("--ssh");
    expect(line).not.toContain("--volume");
  });
  test("a refused mount, variable, name, image, network or memory throws: the turn does not run", () => {
    expect(() => containerRunArgs(spec({ mounts: [{ source: "/Users/bot/.ssh", target: "/x/ssh", readonly: true }] }), ctx)).toThrow(/refused mount/);
    expect(() => containerRunArgs(spec({ env: { DASHBOARD_SECRET: "x" } }), ctx)).toThrow(/refused variable/);
    expect(() => containerRunArgs(spec({ env: { SLACK_BOT_TOKEN: "x" } }), ctx)).toThrow(/refused variable/);
    expect(() => containerRunArgs(spec({ env: { A: "x\ny" } }), ctx)).toThrow(/control character/);
    expect(() => containerRunArgs(spec({ inheritEnv: ["SLACK_BOT_TOKEN"] }), ctx)).toThrow(/refused variable/);
    expect(() => containerRunArgs(spec({ name: "x y" }), ctx)).toThrow(/name/);
    expect(() => containerRunArgs(spec({ image: "img --privileged" }), ctx)).toThrow(/image/);
    expect(() => containerRunArgs(spec({ network: "default" + " --publish" }), ctx)).toThrow(/network/);
    expect(() => containerRunArgs(spec({ memory: "2G --cpus 99" }), ctx)).toThrow(/memory/);
  });
});

describe("turn mounts and environment", () => {
  test("own folder rw, bin and src/domain ro, the session's state at ~/.claude; a worktree adds its git folders", () => {
    const base = { cwd: "/tmp/w", checkout: ctx.checkout, stateDir: "/Users/bot/.jarvis/container-state/s1-12345678" };
    const plain = turnMounts(base);
    expect(plain.map((x) => `${x.readonly ? "ro" : "rw"} ${x.source} -> ${x.target}`)).toEqual([
      "rw /tmp/w -> /tmp/w",
      `ro ${ctx.checkout}/bin -> ${ctx.checkout}/bin`,
      `ro ${ctx.checkout}/src/domain -> ${ctx.checkout}/src/domain`,
      "rw /Users/bot/.jarvis/container-state/s1-12345678 -> /home/node/.claude",
    ]);
    // the feature list: the staged folder only, never the checkout's own docs/, and read-only
    const staged = "/Users/bot/.jarvis/container-state/.features-page";
    const page = turnMounts({ ...base, featuresDir: staged }).filter((x) => x.target.includes("/docs"));
    expect(page).toEqual([{ source: staged, target: `${ctx.checkout}/docs/reference`, readonly: true }]);
    for (const x of page) expect(mountRefusal(x, ctx)).toBeUndefined();
    expect(mountRefusal({ source: `${ctx.checkout}/docs/reference`, target: `${ctx.checkout}/docs/reference`, readonly: true }, ctx)).toBeDefined();
    expect(turnMounts({ cwd: "/tmp/w", checkout: ctx.checkout }).some((x) => x.target === "/home/node/.claude")).toBe(false);
    const wt = turnMounts({ ...base, worktree: { commonDir: "/r/.git", gitDir: "/r/.git/worktrees/w" } });
    expect(wt.slice(-2)).toEqual([
      { source: "/r/.git", target: "/r/.git", readonly: true },
      { source: "/r/.git/worktrees/w", target: "/r/.git/worktrees/w", readonly: true },
    ]);
    const own = turnMounts({ ...base, worktree: { commonDir: `${ctx.checkout}/.git`, gitDir: `${ctx.checkout}/.git/worktrees/w` } });
    for (const x of own.slice(-2)) expect(mountRefusal(x, ctx)).toBeUndefined();
    expect(own.slice(-2).every((x) => x.readonly)).toBe(true);
    // the checkout's git folder is never writable, however it is asked for
    expect(mountRefusal({ source: `${ctx.checkout}/.git`, target: `${ctx.checkout}/.git`, readonly: false }, ctx)).toBeDefined();
  });
  test("every mount of a real turn passes the rules", () => {
    for (const x of turnMounts({ cwd: "/var/folders/a/T/bot-sandbox-workspace", checkout: ctx.checkout, stateDir: "/Users/bot/.jarvis/container-state/s1-12345678" })) expect(mountRefusal(x, ctx)).toBeUndefined();
  });
  test("the environment is an allow-list: the bot's secrets, the dashboard's secret and every unlisted name are dropped", () => {
    const host = {
      CLAUDE_CODE_OAUTH_TOKEN: "login",
      JARVIS_RUN_TICKET: "ticket",
      JARVIS_SLACK_TICKET: "slack-ticket",
      SLACK_BOT_TOKEN: "xoxb",
      DASHBOARD_SECRET: "dash",
      GH_TOKEN: "gh",
      SSH_AUTH_SOCK: "/sock",
      PATH: "/opt/homebrew/bin:/usr/bin",
      HOME: "/Users/bot",
      BOT_SESSION_ID: "sess",
      ORCA_TERMINAL_HANDLE: "term_1",
      BOT_SLACK_CALL: "/x/bin/slack-api.sh",
      JARVIS_SLACK_API_URL: "http://127.0.0.1:2002/api/slack",
      JARVIS_OWNER_TICKET: "owner",
      RANDOM_EXTRA: "x",
    };
    const { env, inheritEnv } = containerTurnEnv({ host, brokerUrl: "http://192.168.128.1:2010", checkout: ctx.checkout });
    expect(inheritEnv.sort()).toEqual(["CLAUDE_CODE_OAUTH_TOKEN", "JARVIS_RUN_TICKET", "JARVIS_SLACK_TICKET"]);
    expect(Object.keys(env)).not.toContain("SLACK_BOT_TOKEN");
    expect(Object.keys(env)).not.toContain("DASHBOARD_SECRET");
    expect(Object.keys(env)).not.toContain("GH_TOKEN");
    expect(Object.keys(env)).not.toContain("SSH_AUTH_SOCK");
    expect(Object.keys(env)).not.toContain("JARVIS_OWNER_TICKET");
    expect(Object.keys(env)).not.toContain("RANDOM_EXTRA");
    expect(env.HOME).toBe("/home/node");
    expect(env.PATH).toBe(`${ctx.checkout}/bin/sandbox-shims:/usr/local/bin:/usr/bin:/bin`);
    expect(env.JARVIS_PROXY_URL).toBe("http://192.168.128.1:2010");
    expect(env.JARVIS_SLACK_API_URL).toBe("http://192.168.128.1:2010/api/slack");
    expect(env.ANTHROPIC_BASE_URL).toBe("http://192.168.128.1:2010/anthropic");
    expect(env.BOT_SESSION_ID).toBe("sess");
    expect(env.ORCA_TERMINAL_HANDLE).toBe("term_1");
    expect(env.BOT_SLACK_CALL).toBe("/x/bin/slack-api.sh");
    // and what it builds always passes the command builder
    expect(() => containerRunArgs(spec({ env, inheritEnv }), ctx)).not.toThrow();
  });
  test("a login that is not in the host environment is not inherited (no empty value)", () => {
    expect(containerTurnEnv({ host: { PATH: "/x" }, brokerUrl: "http://g:1", checkout: "/c" }).inheritEnv).toEqual([]);
    expect(containerTurnEnv({ host: { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "213000" }, brokerUrl: "http://g:1", checkout: "/c" }).env.CLAUDE_CODE_AUTO_COMPACT_WINDOW).toBe("213000");
  });
  test("a session id names a folder only if it is plainly one", () => {
    expect(safeStateKey("0f8fad5b-d9cb-469f-a165-70867728950e")).toBe("0f8fad5b-d9cb-469f-a165-70867728950e");
    for (const bad of [undefined, "", "../x", "a/b", "short", "x".repeat(65), ".hidden-1234567", "a b c d e f g h"]) expect(safeStateKey(bad)).toBeUndefined();
  });
});

describe("the broker's routes", () => {
  test("the ticketed hooks are served, POST only", () => {
    for (const p of BROKER_DASHBOARD_PATHS) {
      expect(brokerRoute("POST", p)).toEqual({ kind: "dashboard", path: p });
      expect(brokerRoute("GET", p)).toMatchObject({ kind: "refused", status: 405 });
    }
    expect([...BROKER_DASHBOARD_PATHS].sort()).toEqual(["/api/commands/run", "/api/github-app/action", "/api/github-app/comment", "/api/proxy/exec", "/api/slack/file", "/api/slack/proxy"]);
  });
  test("the model API is served under /anthropic/v1 only", () => {
    expect(brokerRoute("POST", "/anthropic/v1/messages")).toEqual({ kind: "anthropic", path: "/v1/messages" });
    expect(brokerRoute("POST", "/anthropic/v1/messages?beta=true")).toEqual({ kind: "anthropic", path: "/v1/messages" });
    expect(brokerRoute("POST", "/anthropic/v1/messages/count_tokens")).toMatchObject({ kind: "anthropic" });
    for (const p of ["/anthropic", "/anthropic/", "/anthropic/v2/x", "/anthropic/other", "/anthropic/v1/", "/v1/messages"]) expect(brokerRoute("POST", p).kind).toBe("refused");
    expect(brokerRoute("DELETE", "/anthropic/v1/messages")).toMatchObject({ kind: "refused", status: 405 });
  });
  test("everything else is refused: every admin endpoint, static pages, owner tickets, traversal and encoded tricks", () => {
    for (const p of ["/api/restart", "/api/users", "/api/users/update", "/api/roles/save", "/api/slack/post", "/api/slack/update", "/api/slack/delete", "/api/slack/draft", "/api/owner-ticket", "/api/command-log/clear", "/api/overview", "/", "/index.html", "/api", "/api/"]) {
      expect(brokerRoute("POST", p).kind).toBe("refused");
      expect(brokerRoute("GET", p).kind).toBe("refused");
    }
    for (const p of ["/api/slack/proxy/../restart", "/api/slack/proxy/./", "/api/%2e%2e/restart", "/api%2frestart", "//api/restart", "/api\\restart", "/anthropic/v1/../../api/restart", "/anthropic/v1/%2e%2e/x", "relative"]) {
      expect(brokerRoute("POST", p)).toMatchObject({ kind: "refused", status: 400 });
    }
  });
  test("health answers GET only", () => {
    expect(brokerRoute("GET", "/health")).toEqual({ kind: "health" });
    expect(brokerRoute("POST", "/health").kind).toBe("refused");
  });
  test("what is forwarded: the dashboard gets content-type and accept only (no Authorization, no cookie); the model API its own headers", () => {
    const h: Array<[string, string]> = [["Content-Type", "application/json"], ["Authorization", "Bearer x"], ["Cookie", "a=b"], ["Host", "10.0.0.1"], ["Content-Length", "5"], ["X-Api-Key", "k"], ["anthropic-version", "2023-06-01"], ["Accept-Encoding", "gzip"], ["accept", "*/*"]];
    expect(forwardHeaders(h, "dashboard")).toEqual({ "content-type": "application/json", accept: "*/*" });
    expect(forwardHeaders(h, "anthropic")).toEqual({ "content-type": "application/json", authorization: "Bearer x", "x-api-key": "k", "anthropic-version": "2023-06-01", accept: "*/*", "accept-encoding": "identity" });
  });
});

describe("the broker and the dashboard's shared secret", () => {
  test("every hook the broker forwards is one the dashboard authenticates by ticket, so a container never needs (or gets) the secret", async () => {
    const { routeAuth } = await import("../../src/domain/dashboardAuth.ts");
    for (const p of BROKER_DASHBOARD_PATHS) expect(routeAuth("POST", p)).toBe("ticket");
    // and none of the routes that DO demand the secret is routed
    for (const p of ["/api/restart", "/api/users/update", "/api/roles/save", "/api/slack/post"]) {
      expect(routeAuth("POST", p)).not.toBe("ticket");
      expect(BROKER_DASHBOARD_PATHS.has(p)).toBe(false);
    }
  });
});

test("every variable that names a model reaches a container turn", () => {
  for (const name of MODEL_ENV_NAMES) expect(CONTAINER_PASS_ENV).toContain(name);
  expect(MODEL_ENV_NAMES).toContain("BOT_REVIEWER_MODEL");
  expect(MODEL_ENV_NAMES).toContain("ANTHROPIC_DEFAULT_OPUS_MODEL");
});
