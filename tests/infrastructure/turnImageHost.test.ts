import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Exec } from "../../src/infrastructure/system/containerRuntime.ts";
import { createTurnImageHost, selftestOkLine } from "../../src/infrastructure/system/turnImageHost.ts";

const TAG = "jarvis-turn:1-2.1.352";
const LIVE = ["jarvis-turn-keeper", "jarvis-turn-11111111-2222-4333-8444-555555555555", "someone-else"];

/** A checkout whose two scripts are `script`, and a container CLI that lists `containers` and `networks`. */
const setup = (script: string, s: { containers?: string[]; networks?: string[]; images?: string[]; alive?: number[]; down?: boolean } = {}, timeoutMs = 20_000) => {
  const root = mkdtempSync(join(tmpdir(), "image-host-"));
  mkdirSync(join(root, "bin"));
  for (const f of ["container-build.sh", "container-selftest.sh"]) writeFileSync(join(root, "bin", f), `#!/bin/bash\n${script}\n`);
  const removed: string[] = [];
  const state = { containers: [...LIVE, ...(s.containers ?? [])], networks: ["default", "jarvis-turn-net", ...(s.networks ?? [])], images: s.images ?? ["jarvis-turn:1"] };
  const exec: Exec = async (cmd) => {
    const line = cmd.slice(1).join(" ");
    const ok = (v: unknown) => ({ code: s.down ? 1 : 0, stdout: JSON.stringify(v), stderr: "" });
    if (line === "list --all --format json") return ok(state.containers.map((id) => ({ id, configuration: { image: { reference: "docker.io/library/jarvis-turn:1" } } })));
    if (line === "network list --format json") return ok(state.networks.map((id) => ({ id })));
    if (line === "image list --format json") return ok(state.images.map((name) => ({ configuration: { name: `docker.io/library/${name}` } })));
    removed.push(line);
    return ok([]);
  };
  const host = createTurnImageHost({
    bin: "/opt/fake/container",
    root,
    tmp: root,
    exec,
    track: () => undefined,
    commandOf: (pid) => (s.alive?.includes(pid) ? "bash bin/container-build.sh" : ""),
    buildTimeoutMs: timeoutMs,
    selftestTimeoutMs: timeoutMs,
  });
  return { host, removed, state };
};

describe("the sandbox image host", () => {
  test("images are listed by their short name; a service that is down is no answer, not an empty list", async () => {
    expect(await setup("").host.images()).toEqual(["jarvis-turn:1"]);
    expect(await setup("", { down: true }).host.images()).toBeUndefined();
    expect(await setup("", { down: true }).host.used()).toBeUndefined();
  });

  test("a build passes the version and the tag; its failure carries the end of the output", async () => {
    expect(await setup(`[ "$*" = "--cli-version 2.1.352 --tag ${TAG}" ]`).host.build("2.1.352", TAG)).toBeUndefined();
    expect(await setup("echo npm said no >&2; exit 3").host.build("2.1.352", TAG)).toBe("exit 3: npm said no");
    expect(await setup("exit 75").host.build("2.1.352", TAG)).toEqual({ blocked: "host" });
    expect(await setup("exit 76").host.build("2.1.352", TAG)).toEqual({ blocked: "vm" });
  });

  test("a selftest passes only on its own line for this image and version", async () => {
    const run = (script: string) => setup(script).host.selftest("2.1.352", TAG);
    const line = selftestOkLine(TAG, "2.1.352");
    expect(await run(`echo "${line}"`)).toBeUndefined();
    expect(await run("echo 12 pass")).toContain("did not confirm");
    expect(await run(`echo "${selftestOkLine(TAG, "2.1.285")}"`)).toContain("did not confirm");
    expect(await run(`echo "${line}"; exit 1`)).toContain("exit 1");
    // a skip exits 0 and is never a pass
    expect(await run(`echo "SKIPPED container sandbox tests: no image"; echo "${line}"`)).toContain("skipped");
  });

  test("a script gets the image to test and none of the bot's credentials", async () => {
    process.env.SLACK_BOT_TOKEN = "xoxb-value";
    try {
      const script = `[ -z "$SLACK_BOT_TOKEN" ] && [ "$TURN_SANDBOX_IMAGE $SELFTEST_CLI_VERSION $CONTAINER_BIN" = "${TAG} 2.1.352 /opt/fake/container" ] && [ "\${PATH%%:*}" = /opt/fake ] && echo "${selftestOkLine(TAG, "2.1.352")}"`;
      expect(await setup(script).host.selftest("2.1.352", TAG)).toBeUndefined();
    } finally {
      delete process.env.SLACK_BOT_TOKEN;
    }
  });

  test("a script that hangs is stopped with its children, and what it left is removed at once", async () => {
    // the script's pid is only known once it runs: a fake that leaves a VM and a network named after it
    const root = mkdtempSync(join(tmpdir(), "image-host-pid-"));
    mkdirSync(join(root, "bin"));
    writeFileSync(join(root, "bin", "container-selftest.sh"), `#!/bin/bash\necho $$ > ${root}/pid\nsleep 60 & wait\n`);
    const removed: string[] = [];
    const host = createTurnImageHost({
      bin: "container",
      root,
      tmp: root,
      track: () => undefined,
      selftestTimeoutMs: 500,
      exec: async (cmd) => {
        const pid = (await Bun.file(`${root}/pid`).text()).trim();
        const line = cmd.slice(1).join(" ");
        if (line.startsWith("list")) return { code: 0, stdout: JSON.stringify([...LIVE, `jarvis-turn-selftest-${pid}-keeper`, `jarvis-turn-selftest-${pid}9-keeper`].map((id) => ({ id }))), stderr: "" };
        if (line.startsWith("network list")) return { code: 0, stdout: JSON.stringify([{ id: "jarvis-turn-net" }, { id: `jarvis-turn-selftest-${pid}-net` }]), stderr: "" };
        removed.push(line.replace(pid, "PID"));
        return { code: 0, stdout: "", stderr: "" };
      },
    });
    const t0 = performance.now();
    expect(await host.selftest("2.1.352", TAG)).toContain("no end after");
    expect(performance.now() - t0).toBeLessThan(20_000);
    expect(removed).toEqual(["rm --force jarvis-turn-selftest-PID-keeper", "network delete jarvis-turn-selftest-PID-net"]);
  }, 30_000);

  test("leftovers of dead scripts go, a running one is waited for, and the live keeper, network and turns are never touched", async () => {
    const dead = setup("", { containers: ["jarvis-turn-build-41", "jarvis-turn-selftest-42-keeper"], networks: ["jarvis-turn-selftest-42-net"] });
    expect(await dead.host.clearLeftovers()).toBe(true);
    expect(dead.removed).toEqual(["rm --force jarvis-turn-build-41", "rm --force jarvis-turn-selftest-42-keeper", "network delete jarvis-turn-selftest-42-net"]);
    const busy = setup("", { containers: ["jarvis-turn-build-41", "jarvis-turn-build-43"], alive: [43] });
    expect(await busy.host.clearLeftovers()).toBe(false);
    expect(busy.removed).toEqual(["rm --force jarvis-turn-build-41"]);
  });

  test("a download folder goes with its dead build, and only that one", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "image-host-tmp-"));
    for (const d of ["jarvis-turn-build-41-aB3xYz", "jarvis-turn-build-43-aB3xYz", "mine"]) mkdirSync(join(tmp, d));
    const host = createTurnImageHost({ bin: "container", root: tmp, tmp, exec: async () => ({ code: 0, stdout: "[]", stderr: "" }), commandOf: (pid) => (pid === 43 ? "bash bin/container-build.sh" : "") });
    expect(await host.clearLeftovers()).toBe(false);
    expect(readdirSync(tmp).sort()).toEqual(["jarvis-turn-build-43-aB3xYz", "mine"]);
  });

  test("an image counts as removed only when the list no longer has it", async () => {
    expect(await setup("", { images: [TAG] }).host.remove(TAG)).toBe(false);
    expect(await setup("", { images: [] }).host.remove(TAG)).toBe(true);
    expect(await setup("", { down: true }).host.remove(TAG)).toBe(false);
  });
});
