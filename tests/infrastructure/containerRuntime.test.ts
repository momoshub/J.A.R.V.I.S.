import { describe, expect, test } from "bun:test";
import { lstatSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KEEPER_NAME, createContainerRuntime, parseNetwork, stageFeaturesPage, worktreeOf, type Exec } from "../../src/infrastructure/system/containerRuntime.ts";

const U1 = "jarvis-turn-11111111-2222-4333-8444-555555555555";
const U2 = "jarvis-turn-aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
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
  hostAddresses: () => ["127.0.0.1", "192.168.128.1"],
  settleMs: 0,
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

  test("a later ensure never reaps a live turn (only the first start removes leftovers)", async () => {
    const f = fake({ network: NET_JSON(), keeper: "running", list: [U1] });
    const rt = createContainerRuntime(config(f.exec));
    await rt.ensure();
    expect(f.calls.some((c) => c[0] === "rm" && c.includes(U1))).toBe(true);
    f.s.list = [U2];
    const before = f.calls.length;
    await rt.ensure();
    expect(f.calls.slice(before).some((c) => c[0] === "rm" || c[0] === "list")).toBe(false);
  });

  test("bug #122: a switch takes effect for the next turn and the next keeper, and leaves the running keeper alone", async () => {
    const f = fake({ network: NET_JSON(), keeper: "running" });
    const rt = createContainerRuntime(config(f.exec));
    await rt.ensure();
    rt.useImage("jarvis-turn:1-2.1.352");
    expect(rt.image()).toBe("jarvis-turn:1-2.1.352");
    await rt.ensure();
    expect(f.calls.some((c) => c[0] === "run" || (c[0] === "rm" && c.includes(KEEPER_NAME)))).toBe(false);
    expect(f.calls.filter((c) => c[0] === "image").map((c) => c[2])).toEqual(["jarvis-turn:1", "jarvis-turn:1-2.1.352"]);
    f.s.keeper = "stopped";
    await rt.ensure();
    expect(f.calls.find((c) => c[0] === "run")).toContain("jarvis-turn:1-2.1.352");
  });

  test("bug #122: a missing image names the command that builds exactly that one", async () => {
    const rt = createContainerRuntime(config(fake({ image: false }).exec, [], { image: "jarvis-turn:1-2.1.352" }));
    await expect(rt.ensure()).rejects.toThrow("bin/container-build.sh --cli-version 2.1.352 --tag jarvis-turn:1-2.1.352");
  });

  test("bug #122: a selftest's runtime beside the live bot removes no turn and touches only its own keeper", async () => {
    const f = fake({ list: [U1, KEEPER_NAME] });
    await createContainerRuntime(config(f.exec, [], { keeper: "jarvis-turn-selftest-7-keeper", reapTurns: false, network: "jarvis-turn-selftest-7-net" })).ensure();
    expect(f.calls.some((c) => c.includes(U1) || c.includes(KEEPER_NAME) || c.includes("jarvis-turn-net"))).toBe(false);
    expect(f.calls.find((c) => c[0] === "run")).toContain("jarvis-turn-selftest-7-keeper");
  });

  test("a failed first list is retried by the next ensure", async () => {
    const f = fake({ network: NET_JSON(), keeper: "running", list: [U1] });
    let fail = true;
    const exec: Exec = async (cmd) => (cmd[1] === "list" && fail ? { code: 1, stdout: "", stderr: "x" } : f.exec(cmd));
    const rt = createContainerRuntime(config(exec));
    await rt.ensure();
    expect(f.calls.some((c) => c[0] === "rm" && c.includes(U1))).toBe(false);
    fail = false;
    await rt.ensure();
    expect(f.calls.some((c) => c[0] === "rm" && c.includes(U1))).toBe(true);
  });

  test("a keeper that died is started again, and its VMs left by a crashed bot are removed (the keeper is not)", async () => {
    const f = fake({ network: NET_JSON(), keeper: "stopped", list: [KEEPER_NAME, "jarvis-turn-build-4242", U1, U2, "someone-elses-container"] });
    await createContainerRuntime(config(f.exec)).ensure();
    expect(f.calls.some((c) => c[0] === "run" && c.includes(KEEPER_NAME))).toBe(true);
    const removed = f.calls.filter((c) => c[0] === "rm" && c.includes("--force")).map((c) => c[c.length - 1]);
    expect(removed).toContain(U1);
    expect(removed).toContain(U2);
    expect(removed).not.toContain("jarvis-turn-build-4242"); // a concurrent image build is not a turn
    expect(removed).not.toContain("someone-elses-container");
    expect(f.calls.filter((c) => c[0] === "rm" && c[c.length - 1] === KEEPER_NAME)).toHaveLength(1); // only the stale keeper before its restart
  });

  /** A host whose bridge is missing until `appearsAfter` says so. */
  const hostWith = (appearsAfter: (calls: string[][]) => boolean, calls: string[][]) => () => (appearsAfter(calls) ? ["127.0.0.1", "192.168.128.1"] : ["127.0.0.1", "192.168.129.1"]);

  test("a gateway address missing from every host interface: the keeper is recycled, and the broker bound once it is back (bug 81)", async () => {
    const f = fake({ network: NET_JSON(), keeper: "running" });
    const started: Array<{ hostname: string; port: number; subnet: string }> = [];
    const hostAddresses = hostWith((c) => c.some((x) => x[0] === "run" && x.includes(KEEPER_NAME)), f.calls);
    const rt = createContainerRuntime(config(f.exec, started, { hostAddresses }));
    expect(await rt.ensure()).toBe("http://192.168.128.1:2010");
    expect(started).toHaveLength(1);
    expect(f.calls.some((c) => c[0] === "network" && c[1] === "delete")).toBe(false); // the recycle was enough
  });

  test("a recycle that does not bring the bridge back: the network is deleted and recreated with the same subnet, then the broker binds (bug 81)", async () => {
    const f = fake({ network: NET_JSON(), keeper: "running" });
    const started: Array<{ hostname: string; port: number; subnet: string }> = [];
    const hostAddresses = hostWith((c) => c.some((x) => x[0] === "network" && x[1] === "create"), f.calls);
    const rt = createContainerRuntime(config(f.exec, started, { hostAddresses }));
    expect(await rt.ensure()).toBe("http://192.168.128.1:2010");
    const joined = f.calls.map((c) => c.join(" "));
    const del = joined.indexOf("network delete jarvis-turn-net");
    const create = joined.indexOf("network create --internal --subnet 192.168.128.0/24 jarvis-turn-net");
    expect(del).toBeGreaterThan(-1);
    expect(create).toBeGreaterThan(del);
    expect(f.calls.slice(create).some((c) => c[0] === "run" && c.includes(KEEPER_NAME))).toBe(true); // keeper started on the new network
    expect(started).toEqual([{ hostname: "192.168.128.1", port: 2010, subnet: "192.168.128.0/24" }]);
  });

  test("the bridge never comes back: it fails closed with the real cause, not 'port in use', and never tries to bind (bug 81)", async () => {
    const f = fake({ network: NET_JSON(), keeper: "running" });
    let tries = 0;
    const startBroker = (() => {
      tries++;
      throw new Error("Failed to start server. Is port 2010 in use?");
    }) as never;
    const rt = createContainerRuntime(config(f.exec, [], { startBroker, hostAddresses: () => ["127.0.0.1", "192.168.129.1"] }));
    await expect(rt.ensure()).rejects.toThrow(/192\.168\.128\.1 of jarvis-turn-net is on no host interface/);
    expect(tries).toBe(0);
    expect(rt.brokerUrl()).toBeUndefined();
    expect(rt.lastError()).not.toMatch(/port 2010 in use/);
  });

  test("a bind that fails while the address IS on the host says the port is taken, and does not rebuild anything", async () => {
    const f = fake({ network: NET_JSON(), keeper: "running" });
    const startBroker = (() => {
      throw new Error("Failed to start server. Is port 2010 in use?");
    }) as never;
    const rt = createContainerRuntime(config(f.exec, [], { startBroker }));
    await expect(rt.ensure()).rejects.toThrow(/address is on a host interface, so the port is probably taken/);
    expect(f.calls.some((c) => (c[0] === "run" && c.includes(KEEPER_NAME)) || (c[0] === "network" && (c[1] === "delete" || c[1] === "create")))).toBe(false);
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

describe("the staged feature list", () => {
  const setup = () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "features-")));
    const checkout = join(base, "bot");
    const stateRoot = join(base, "state");
    mkdirSync(join(checkout, "docs/reference"), { recursive: true });
    mkdirSync(stateRoot);
    const source = join(checkout, "docs/reference/features.md");
    writeFileSync(source, "one\n");
    writeFileSync(join(checkout, "docs/reference/env.md"), "not for a sandboxed role\n");
    return { base, checkout, stateRoot, source, dir: join(stateRoot, ".features-page"), done: () => rmSync(base, { recursive: true, force: true }) };
  };

  test("holds that page alone, follows a change of it, and leaves no temp file", () => {
    const s = setup();
    expect(stageFeaturesPage(s.checkout, s.stateRoot)).toBe(s.dir);
    expect(readdirSync(s.dir)).toEqual(["features.md"]);
    const inode = lstatSync(join(s.dir, "features.md")).ino;
    stageFeaturesPage(s.checkout, s.stateRoot);
    expect(lstatSync(join(s.dir, "features.md")).ino).toBe(inode); // unchanged: not written again
    writeFileSync(s.source, "two\n");
    stageFeaturesPage(s.checkout, s.stateRoot);
    expect(readFileSync(join(s.dir, "features.md"), "utf8")).toBe("two\n");
    expect(readdirSync(s.stateRoot)).toEqual([".features-page"]);
    s.done();
  });

  test("a symlink is never followed, neither the folder, the copy nor the source, and what it points at is untouched", () => {
    const s = setup();
    const victim = join(s.base, "victim");
    writeFileSync(victim, "keep\n");
    mkdirSync(s.dir);
    symlinkSync(victim, join(s.dir, "features.md"));
    expect(() => stageFeaturesPage(s.checkout, s.stateRoot)).toThrow(/not a regular file/);
    expect(readFileSync(victim, "utf8")).toBe("keep\n");
    rmSync(s.dir, { recursive: true });
    const elsewhere = join(s.base, "elsewhere");
    mkdirSync(elsewhere);
    symlinkSync(elsewhere, s.dir);
    expect(() => stageFeaturesPage(s.checkout, s.stateRoot)).toThrow(/not a folder/);
    expect(readdirSync(elsewhere)).toEqual([]);
    unlinkSync(s.dir);
    unlinkSync(s.source);
    symlinkSync(victim, s.source);
    expect(() => stageFeaturesPage(s.checkout, s.stateRoot)).toThrow(/not a regular file/);
    s.done();
  });

  test("anything else in the folder, or no page at all, means no mount: the turn gets undefined, not an error", () => {
    const s = setup();
    const rt = createContainerRuntime({ ...config(fake().exec), stateRoot: s.stateRoot });
    expect(rt.featuresPageDir(s.checkout)).toBe(s.dir);
    writeFileSync(join(s.dir, "extra"), "x");
    expect(rt.featuresPageDir(s.checkout)).toBeUndefined();
    expect(readFileSync(join(s.dir, "extra"), "utf8")).toBe("x"); // not deleted either
    unlinkSync(join(s.dir, "extra"));
    unlinkSync(s.source);
    expect(rt.featuresPageDir(s.checkout)).toBeUndefined(); // no stale copy is served
    s.done();
  });

  test("processes staging at once while the page changes: every read sees a whole page", async () => {
    const s = setup();
    const script = join(s.base, "stage.ts");
    const big = (c: string): string => `${c.repeat(20_000)}\n`;
    writeFileSync(s.source, big("a"));
    stageFeaturesPage(s.checkout, s.stateRoot);
    writeFileSync(script, `import { renameSync, writeFileSync } from "node:fs";
import { stageFeaturesPage } from ${JSON.stringify(join(import.meta.dir, "../../src/infrastructure/system/containerRuntime.ts"))};
const [c] = process.argv.slice(2);
for (let i = 0; i < 40; i++) {
  writeFileSync(${JSON.stringify(s.source)} + c, c.repeat(20000) + "\\n");
  renameSync(${JSON.stringify(s.source)} + c, ${JSON.stringify(s.source)});
  stageFeaturesPage(${JSON.stringify(s.checkout)}, ${JSON.stringify(s.stateRoot)});
}`);
    const procs = ["a", "b", "c"].map((c) => Bun.spawn({ cmd: [process.execPath, script, c], stdout: "pipe", stderr: "pipe" }));
    const all = Promise.all(procs.map((p) => p.exited));
    let running = true;
    void all.then(() => (running = false));
    while (running) {
      const seen = readFileSync(join(s.dir, "features.md"), "utf8");
      expect([big("a"), big("b"), big("c")].includes(seen)).toBe(true);
      await Bun.sleep(1);
    }
    expect(await all).toEqual([0, 0, 0]);
    expect(readdirSync(s.stateRoot)).toEqual([".features-page"]);
    s.done();
  });
});

describe("worktreeOf", () => {
  /** A fake bot checkout with a real-looking worktree under .claude/worktrees. */
  const setup = () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "wt-")));
    const checkout = join(base, "bot");
    const gitDir = join(checkout, ".git/worktrees/w");
    mkdirSync(gitDir, { recursive: true });
    const wt = join(checkout, ".claude/worktrees/w");
    mkdirSync(wt, { recursive: true });
    writeFileSync(join(wt, ".git"), `gitdir: ${gitDir}\n`);
    return { base, checkout, gitDir, wt };
  };

  test("a worktree of the bot's own checkout gives its git folders", () => {
    const { base, checkout, gitDir, wt } = setup();
    expect(worktreeOf(wt, checkout)).toEqual({ gitDir, commonDir: join(checkout, ".git") });
    rmSync(base, { recursive: true, force: true });
  });

  test("a hostile pointer in a folder the turn can write gets no git mount: another repo, the scratch workspace, a commondir lie, a pointer outside worktrees/", () => {
    const { base, checkout, wt } = setup();
    const other = join(base, "other-repo/.git/worktrees/x");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "commondir"), "../..\n");
    // pointer rewritten to another repository's worktree metadata
    writeFileSync(join(wt, ".git"), `gitdir: ${other}\n`);
    expect(worktreeOf(wt, checkout)).toBeUndefined();
    // pointer at the home-ish folders a commondir lie would have exposed
    for (const p of [join(base, "other-repo"), join(checkout, ".git"), join(checkout, ".git/worktrees/../.."), "relative/path"]) {
      writeFileSync(join(wt, ".git"), `gitdir: ${p}\n`);
      expect(worktreeOf(wt, checkout)).toBeUndefined();
    }
    // the shared scratch workspace with a planted .git file
    const scratch = join(base, "bot-sandbox-workspace");
    mkdirSync(scratch);
    writeFileSync(join(scratch, ".git"), `gitdir: ${join(checkout, ".git/worktrees/w")}\n`);
    expect(worktreeOf(scratch, checkout)).toBeUndefined();
    // a symlink under worktrees/ that leads elsewhere
    const { symlinkSync } = require("node:fs") as typeof import("node:fs");
    symlinkSync(scratch, join(checkout, ".claude/worktrees/link"));
    expect(worktreeOf(join(checkout, ".claude/worktrees/link"), checkout)).toBeUndefined();
    // plain folders and a missing one
    expect(worktreeOf(base, checkout)).toBeUndefined();
    expect(worktreeOf(join(base, "nope"), checkout)).toBeUndefined();
    // relative or empty input is never resolved against the process folder
    for (const rel of ["", ".", "relative/x"]) expect(worktreeOf(rel, checkout)).toBeUndefined();
    rmSync(base, { recursive: true, force: true });
  });
});
