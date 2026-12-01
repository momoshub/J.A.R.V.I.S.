import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEPER_NAME, createContainerRuntime, parseNetwork, worktreeOf, type Exec } from "../../src/infrastructure/system/containerRuntime.ts";

const NET_JSON = (mode = "hostOnly") => JSON.stringify([{ configuration: { mode, name: "n" }, status: { ipv4Gateway: "192.168.128.1", ipv4Subnet: "192.168.128.0/24" } }]);

/** A fake `container` CLI: records every call and answers from a small state. */
const fake = (state: { service?: boolean; image?: boolean; network?: string | undefined; keeper?: "running" | "stopped" | "none"; list?: string[]; createFails?: boolean } = {}) => {
  const s = { service: true, image: true, network: undefined as string | undefined, keeper: "none" as "running" | "stopped" | "none", list: [] as string[], createFails: false, ...state };
  const calls: string[][] = [];
  const exec: Exec = async (cmd) => {
    calls.push(cmd.slice(1));
    const [a, b] = [cmd[1], cmd[2]];
    const ok = (stdout = "") => ({ code: 0, stdout, stderr: "" });
    const no = (stderr = "no") => ({ code: 1, stdout: "", stderr });
    if (a === "system" && b === "status") return s.service ? ok() : no();
    if (a === "image" && b === "inspect") return s.image ? ok() : no();
    if (a === "network" && b === "inspect") return s.network ? ok(s.network) : no();
    if (a === "network" && b === "create") {
      if (s.createFails) return no("denied");
      s.network = NET_JSON();
      return ok();
    }
    if (a === "inspect") return s.keeper === "none" ? no() : ok(JSON.stringify([{ status: { state: s.keeper } }]));
    if (a === "run") {
      s.keeper = "running";
      return ok();
    }
    if (a === "list") return ok(JSON.stringify(s.list.map((id) => ({ id, status: { state: "running" } }))));
    return ok();
  };
  return { exec, calls, s };
};

const config = (exec: Exec, started: Array<{ hostname: string; port: number; subnet: string }> = [], over = {}) => ({
  bin: "container",
  image: "jarvis-turn:1",
  network: "jarvis-turn-net",
  brokerPort: 2010,
  dashboardPort: 2002,
  stateRoot: join(tmpdir(), `rt-state-${crypto.randomUUID()}`),
  exec,
  startBroker: ((c: { hostname: string; port: number; subnet: string }) => {
    started.push({ hostname: c.hostname, port: c.port, subnet: c.subnet });
    return { hostname: c.hostname, port: c.port, stop: () => undefined };
  }) as never,
  ...over,
});

describe("parseNetwork", () => {
  test("a host-only network gives its gateway and subnet", () => {
    expect(parseNetwork(NET_JSON())).toEqual({ gateway: "192.168.128.1", subnet: "192.168.128.0/24" });
  });
  test("a network that is not host-only is refused: a turn on it would reach the internet", () => {
    expect(parseNetwork(NET_JSON("nat"))).toMatch(/not host-only/);
    expect(parseNetwork("[]")).toMatch(/not host-only/);
    expect(parseNetwork("garbage")).toMatch(/unreadable/);
    expect(parseNetwork(JSON.stringify([{ configuration: { mode: "hostOnly" }, status: {} }]))).toMatch(/no gateway/);
  });
});

describe("createContainerRuntime", () => {
  test("first start: creates the network with --internal, starts the keeper, binds the broker on the gateway only", async () => {
    const f = fake();
    const started: Array<{ hostname: string; port: number; subnet: string }> = [];
    const rt = createContainerRuntime(config(f.exec, started));
    expect(rt.brokerUrl()).toBeUndefined();
    expect(await rt.ensure()).toBe("http://192.168.128.1:2010");
    expect(rt.brokerUrl()).toBe("http://192.168.128.1:2010");
    expect(f.calls.some((c) => c.join(" ") === "network create --internal jarvis-turn-net")).toBe(true);
    const keeper = f.calls.find((c) => c[0] === "run" && c.includes(KEEPER_NAME));
    expect(keeper).toBeDefined();
    expect(keeper?.join(" ")).toContain("--network jarvis-turn-net");
    expect(keeper?.join(" ")).toContain("--cap-drop ALL");
    expect(keeper).not.toContain("--mount");
    expect(started).toEqual([{ hostname: "192.168.128.1", port: 2010, subnet: "192.168.128.0/24" }]);
    expect(started.every((s) => s.hostname !== "0.0.0.0" && s.hostname !== "127.0.0.1")).toBe(true);
  });

  test("a second ensure keeps what runs: no new network, keeper or broker", async () => {
    const f = fake();
    const started: Array<{ hostname: string; port: number; subnet: string }> = [];
    const rt = createContainerRuntime(config(f.exec, started));
    await rt.ensure();
    const before = f.calls.length;
    await rt.ensure();
    expect(started).toHaveLength(1);
    expect(f.calls.slice(before).some((c) => c[0] === "run" || c.join(" ").startsWith("network create"))).toBe(false);
  });

  test("a keeper that died is started again, and its VMs left by a crashed bot are removed (the keeper is not)", async () => {
    const f = fake({ network: NET_JSON(), keeper: "stopped", list: [KEEPER_NAME, "jarvis-turn-1111", "jarvis-turn-2222", "someone-elses-container"] });
    await createContainerRuntime(config(f.exec)).ensure();
    expect(f.calls.some((c) => c[0] === "run" && c.includes(KEEPER_NAME))).toBe(true);
    const removed = f.calls.filter((c) => c[0] === "rm" && c.includes("--force")).map((c) => c[c.length - 1]);
    expect(removed).toContain("jarvis-turn-1111");
    expect(removed).toContain("jarvis-turn-2222");
    expect(removed).not.toContain("someone-elses-container");
    expect(f.calls.filter((c) => c[0] === "rm" && c[c.length - 1] === KEEPER_NAME)).toHaveLength(1); // only the stale keeper before its restart
  });

  test("it fails closed with the reason: service down, image missing, a network that is not host-only, network not creatable", async () => {
    await expect(createContainerRuntime(config(fake({ service: false }).exec)).ensure()).rejects.toThrow(/service is not running/);
    await expect(createContainerRuntime(config(fake({ image: false }).exec)).ensure()).rejects.toThrow(/container-build/);
    await expect(createContainerRuntime(config(fake({ network: NET_JSON("nat"), keeper: "running" }).exec)).ensure()).rejects.toThrow(/not host-only/);
    await expect(createContainerRuntime(config(fake({ createFails: true }).exec)).ensure()).rejects.toThrow(/could not create the host-only network/);
    const rt = createContainerRuntime(config(fake({ service: false }).exec));
    await rt.ensure().catch(() => undefined);
    expect(rt.brokerUrl()).toBeUndefined();
    expect(rt.lastError()).toMatch(/service is not running/);
  });

  test("a concurrent ensure shares one setup", async () => {
    const f = fake();
    const started: unknown[] = [];
    const rt = createContainerRuntime(config(f.exec, started as never));
    await Promise.all([rt.ensure(), rt.ensure(), rt.ensure()]);
    expect(started).toHaveLength(1);
  });

  test("killTurn stops the VM by name (killing the client leaves it running)", async () => {
    const f = fake();
    await createContainerRuntime(config(f.exec)).killTurn("jarvis-turn-abc");
    expect(f.calls).toEqual([["kill", "jarvis-turn-abc"], ["rm", "--force", "jarvis-turn-abc"]]);
  });

  test("a session's state folder is its own, owner-only, under the state root", () => {
    const cfg = config(fake().exec);
    const rt = createContainerRuntime(cfg);
    const dir = rt.stateDirFor("sess-12345678");
    expect(dir).toBe(join(cfg.stateRoot, "sess-12345678"));
    expect(rt.stateDirFor("other-12345678")).not.toBe(dir);
    rmSync(cfg.stateRoot, { recursive: true, force: true });
  });
});

describe("worktreeOf", () => {
  test("a linked worktree gives its git folders; a plain folder or checkout gives none", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "wt-")));
    const gitDir = join(base, "repo/.git/worktrees/w");
    mkdirSync(gitDir, { recursive: true });
    writeFileSync(join(gitDir, "commondir"), "../..\n");
    mkdirSync(join(base, "w"));
    writeFileSync(join(base, "w/.git"), `gitdir: ${gitDir}\n`);
    expect(worktreeOf(join(base, "w"))).toEqual({ gitDir, commonDir: join(base, "repo/.git") });
    mkdirSync(join(base, "plain"));
    expect(worktreeOf(join(base, "plain"))).toBeUndefined();
    mkdirSync(join(base, "repo/.git"), { recursive: true });
    expect(worktreeOf(join(base, "repo"))).toBeUndefined();
    writeFileSync(join(base, "w/.git"), "gitdir: relative/path\n");
    expect(worktreeOf(join(base, "w"))).toBeUndefined();
    rmSync(base, { recursive: true, force: true });
  });
});
