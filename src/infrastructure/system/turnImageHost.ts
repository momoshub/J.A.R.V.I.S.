/**
 * The container CLI side of `application/turnImage.ts`: list and remove images, build one (`bin/container-build.sh`) and
 * run the container selftest against it (`bin/container-selftest.sh`).
 *
 * Both scripts run as children with a fixed, small environment: none of the bot's credentials. Everything they start
 * carries their pid in its name (`jarvis-turn-build-<pid>`, `jarvis-turn-selftest-<pid>-...`), so what a dead one left can
 * be told from one still running, and from a live turn or the live keeper, which this file never touches.
 */
import { readdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { ignoreQuietly } from "../../application/ignoredError.ts";
import type { ImageOutcome, TurnImageHost } from "../../application/turnImage.ts";
import { shortImageName, type BlockedSide } from "../../domain/turnImage.ts";
import { releasable, stopProcess, trackGroup } from "../llm/killTree.ts";
import { defaultExec, type Exec } from "./containerRuntime.ts";

/** More than the download may take (`cliPackages.ts`). */
const BUILD_TIMEOUT_MS = 25 * 60_000;
const SELFTEST_TIMEOUT_MS = 10 * 60_000;
/** Exit codes of `bin/container-build.sh`: who cannot reach the npm registry. */
const BLOCKED_EXITS: Readonly<Record<number, BlockedSide>> = { 75: "host", 76: "vm" };
/** How long a stopped script's output may still come in. */
const RELEASE_MS = 8_000;

/** A build's VM and download folder, and the VMs, keeper and network of a selftest: the pid of the script that made them. */
const OWNED = /^jarvis-turn-(?:build|selftest)-(\d+)(?:-[A-Za-z0-9-]+)?$/;
/** What the command line of such a script holds: a pid that now belongs to something else is a dead script. */
const SCRIPTS = /container-build\.sh|containerSandbox\.test\.ts/;

export type TurnImageHostConfig = {
  /** The `container` CLI (`CONTAINER_BIN`). */
  readonly bin: string;
  /** The checkout whose `bin/` scripts run. */
  readonly root: string;
  /**
   * The temp folder the scripts work in. Folders of dead scripts are deleted there, so no default: a test that forgot its
   * own would delete those of a live build.
   */
  readonly tmp: string;
  /** For tests. */
  readonly exec?: Exec;
  readonly buildTimeoutMs?: number;
  readonly selftestTimeoutMs?: number;
  readonly track?: typeof trackGroup;
  readonly commandOf?: (pid: number) => string;
};

type ScriptRun = { readonly code: number | null; readonly out: string; readonly timedOut: boolean };

/** The command line of a live process, empty when there is none. */
const psCommand = (pid: number): string => Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)], { stderr: "ignore" }).stdout.toString();

/** The selftest's last word: printed by `containerSandbox.test.ts` once the new CLI answered its version and reached the model API. */
export const selftestOkLine = (tag: string, cliVersion: string): string => `SELFTEST OK image=${tag} claude=${cliVersion}`;

const parseList = <T>(r: { code: number; stdout: string }, read: (entry: T) => string | undefined): string[] | undefined => {
  if (r.code !== 0) return undefined;
  try {
    const names = (JSON.parse(r.stdout) as T[]).map(read);
    return names.every((n): n is string => typeof n === "string") ? names : undefined;
  } catch {
    return undefined;
  }
};

/** The end of a script's output, on one line. */
const tail = (out: string): string => out.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ").trim().slice(-300);

export const createTurnImageHost = (config: TurnImageHostConfig): TurnImageHost => {
  const exec = config.exec ?? defaultExec;
  const track = config.track ?? trackGroup;
  const commandOf = config.commandOf ?? psCommand;
  const { tmp } = config;
  const cli = (...args: string[]) => exec([config.bin, ...args]);

  const containers = async () => parseList<{ id?: string }>(await cli("list", "--all", "--format", "json"), (c) => c.id);
  const networks = async () => parseList<{ id?: string }>(await cli("network", "list", "--format", "json"), (n) => n.id);
  const images = async () =>
    parseList<{ configuration?: { name?: string } }>(await cli("image", "list", "--format", "json"), (i) => i.configuration?.name)?.map(shortImageName);

  const folders = (): string[] => readdirSync(tmp).filter((n) => OWNED.test(n));

  /** Remove the containers, the networks and the download folders of every script pid `mine` picks. */
  const removeOwned = async (mine: (pid: number) => boolean): Promise<void> => {
    const owned = (names: readonly string[] | undefined): string[] => (names ?? []).filter((n) => mine(Number(OWNED.exec(n)?.[1] ?? Number.NaN)));
    for (const name of owned(await containers())) await cli("rm", "--force", name);
    for (const name of owned(await networks())) await cli("network", "delete", name);
    for (const name of owned(folders())) rmSync(join(tmp, name), { recursive: true, force: true });
  };

  const run = async (script: string, args: readonly string[], env: Record<string, string>, timeoutMs: number): Promise<ScriptRun> => {
    // The scripts find `container` and `bun` by name.
    const path = [...(isAbsolute(config.bin) ? [dirname(config.bin)] : []), process.env.PATH ?? "/usr/bin:/bin", dirname(process.execPath)].join(":");
    const proc = Bun.spawn({
      cmd: ["bash", join(config.root, "bin", script), ...args],
      cwd: config.root,
      env: { PATH: path, HOME: process.env.HOME ?? homedir(), TMPDIR: tmp, ...env },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    track(proc);
    let timedOut = false;
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    const limit = setTimeout(() => {
      timedOut = true;
      stopProcess(proc);
      setTimeout(release, RELEASE_MS).unref?.();
    }, timeoutMs);
    try {
      const [out, err, code] = await Promise.all([
        new Response(releasable(proc.stdout, released)).text(),
        new Response(releasable(proc.stderr, released)).text(),
        proc.exited,
      ]);
      return { code, out: `${out}\n${err}`, timedOut };
    } finally {
      clearTimeout(limit);
      // A killed script does not run its own cleanup; after a clean end there is nothing left to remove.
      await removeOwned((pid) => pid === proc.pid).catch(ignoreQuietly("remove what a sandbox image script left"));
    }
  };

  const outcome = (r: ScriptRun, timeoutMs: number): ImageOutcome => {
    if (r.timedOut) return `no end after ${Math.round(timeoutMs / 60_000)} minutes`;
    return r.code === 0 ? undefined : `exit ${r.code}: ${tail(r.out)}`;
  };

  return {
    images,
    used: async () =>
      parseList<{ configuration?: { image?: { reference?: string } } }>(await cli("list", "--all", "--format", "json"), (c) => c.configuration?.image?.reference),
    clearLeftovers: async () => {
      const alive = (pid: number): boolean => SCRIPTS.test(commandOf(pid));
      const pids = [...((await containers()) ?? []), ...((await networks()) ?? []), ...folders()].flatMap((n) => OWNED.exec(n)?.[1] ?? []).map(Number);
      const dead = new Set(pids.filter((pid) => !alive(pid)));
      if (dead.size > 0) await removeOwned((pid) => dead.has(pid));
      return pids.every((pid) => dead.has(pid));
    },
    build: async (cliVersion, tag) => {
      const ms = config.buildTimeoutMs ?? BUILD_TIMEOUT_MS;
      const r = await run("container-build.sh", ["--cli-version", cliVersion, "--tag", tag], {}, ms);
      const blocked = r.timedOut || r.code === null ? undefined : BLOCKED_EXITS[r.code];
      return blocked ? { blocked } : outcome(r, ms);
    },
    selftest: async (cliVersion, tag) => {
      const ms = config.selftestTimeoutMs ?? SELFTEST_TIMEOUT_MS;
      const r = await run("container-selftest.sh", [], { CONTAINER_BIN: config.bin, TURN_SANDBOX_IMAGE: tag, SELFTEST_CLI_VERSION: cliVersion }, ms);
      const failed = outcome(r, ms);
      if (failed) return failed;
      // A skipped run exits 0 and proves nothing.
      if (r.out.includes("SKIPPED container sandbox tests")) return `it was skipped: ${tail(/SKIPPED container sandbox tests.*/.exec(r.out)?.[0] ?? "")}`;
      return r.out.split("\n").includes(selftestOkLine(tag, cliVersion)) ? undefined : `it did not confirm claude ${cliVersion} in ${tag}`;
    },
    remove: async (tag) => {
      await cli("image", "delete", tag);
      const left = await images();
      return !!left && !left.includes(tag);
    },
  };
};
