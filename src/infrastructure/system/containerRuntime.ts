/**
 * Apple `container` as the turn sandbox: the host-only network, the keeper that holds it up, the
 * broker on its gateway, and the per-turn VM (`TURN_SANDBOX=container`). Pure rules are in
 * `domain/turnSandbox.ts`.
 *
 * Facts measured on apple/container 1.7.1 that shape this file (see SECURITY.md):
 *  - `container network create --internal` makes a host-only network: no internet, no DNS. The host
 *    reaches it only through a bridge whose gateway address exists only while a container runs on it,
 *    so one tiny KEEPER container holds the network up and the broker binds that gateway address.
 *  - a host service on loopback is NOT reachable from the VM, one on 0.0.0.0 IS (also through the LAN
 *    address): the broker therefore binds the gateway address alone.
 *  - the gateway address can vanish from every host interface while the keeper still runs (Bun then says "port in
 *    use", which is misleading: the address is simply not there). So the runtime checks the host's interfaces
 *    (`os.networkInterfaces()`) before it binds, and when the address is missing it recycles the keeper and, if that does
 *    not bring the bridge back, deletes and recreates the network with the same subnet. Only a still-missing address fails
 *    closed, saying so; a bind that fails while the address IS there is a port really taken, and says that.
 *  - killing the `container run` client does not stop the VM: a turn is stopped by name (`killTurn`),
 *    and VMs left by a crashed bot are reaped at start (`reap`).
 */
import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { logAndIgnore } from "../../application/ignoredError.ts";
import { buildCommandOf } from "../../domain/turnImage.ts";
import { CONTAINER_USER } from "../../domain/turnSandbox.ts";
import { startBroker, type BrokerServer } from "./containerBroker.ts";

export type ExecResult = { code: number; stdout: string; stderr: string };
export type Exec = (cmd: string[]) => Promise<ExecResult>;

export const defaultExec: Exec = async (cmd) => {
  const proc = Bun.spawn({ cmd, stdout: "pipe", stderr: "pipe", stdin: "ignore" });
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
  return { code, stdout, stderr };
};

export type ContainerRuntimeConfig = {
  bin: string;
  /** The image to start with; `useImage` moves it while the process runs. */
  image: string;
  network: string;
  /** The keeper's name (default `KEEPER_NAME`). The selftest has its own, so it never touches the live one. */
  keeper?: string;
  /** False: VMs named like a turn are not this runtime's to remove (the selftest runs beside the live bot). Default true. */
  reapTurns?: boolean;
  brokerPort: number;
  dashboardPort: number;
  /** Per-session Claude state folders live here (`<stateRoot>/<session>`). */
  stateRoot: string;
  /** For tests. */
  exec?: Exec;
  startBroker?: typeof startBroker;
  /** The addresses on the host's interfaces (default: `os.networkInterfaces()`). */
  hostAddresses?: () => string[];
  /** How long a missing gateway address gets to show up after the keeper or network was (re)started, ms. */
  settleMs?: number;
};

export const KEEPER_NAME = "jarvis-turn-keeper";
export const TURN_NAME_PREFIX = "jarvis-turn-";
/** A turn's VM name: prefix and a UUID. Not the keeper, not an image build (`jarvis-turn-build-<pid>`), not anything else. */
const TURN_NAME = /^jarvis-turn-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

type Gateway = { gateway: string; subnet: string };

/** The network's gateway and subnet from `container network inspect`, or an error line. Refuses a network that is not host-only: a turn there would reach the internet. */
export const parseNetwork = (stdout: string): Gateway | string => {
  try {
    const n = (JSON.parse(stdout) as Array<{ configuration?: { mode?: string }; status?: { ipv4Gateway?: string; ipv4Subnet?: string } }>)[0];
    if (n?.configuration?.mode !== "hostOnly") return `the network is not host-only (mode ${n?.configuration?.mode ?? "unknown"}): a turn on it would reach the internet`;
    const gateway = n.status?.ipv4Gateway;
    const subnet = n.status?.ipv4Subnet;
    return gateway && subnet ? { gateway, subnet } : "the network has no gateway yet";
  } catch {
    return "unreadable `container network inspect` output";
  }
};

/** Every address on the host's interfaces. */
export const hostInterfaceAddresses = (): string[] => Object.values(networkInterfaces()).flatMap((list) => (list ?? []).map((i) => i.address));

/** The staged feature list's folder under the state root. The dot keeps it apart from a session's folder (`safeStateKey` allows none). */
const FEATURES_DIR = ".features-page";
const FEATURES_FILE = "features.md";

/**
 * A folder holding only the feature list, for a read-only mount: a single file cannot be mounted, and `docs/` holds more than a
 * sandboxed role may read. Copied again whenever the page changed. Two turns may do this at once, and a VM may be reading: the
 * copy is written under a name of its own outside the mounted folder and renamed in, so a reader sees the old page or the new
 * one, whole. A symlink or anything unexpected in the folder means no mount: nothing is followed, nothing is deleted. Throws
 * with the reason.
 */
export const stageFeaturesPage = (checkout: string, stateRoot: string): string => {
  const source = join(checkout, "docs", "reference", FEATURES_FILE);
  if (!lstatSync(source).isFile()) throw new Error(`${source} is not a regular file`);
  const text = readFileSync(source);
  const dir = join(stateRoot, FEATURES_DIR);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a folder`);
  const extra = readdirSync(dir).filter((name) => name !== FEATURES_FILE);
  if (extra.length > 0) throw new Error(`${dir} holds more than the page: ${extra.join(", ")}`);
  const target = join(dir, FEATURES_FILE);
  const current = lstatSync(target, { throwIfNoEntry: false });
  if (current && !current.isFile()) throw new Error(`${target} is not a regular file`);
  if (current && readFileSync(target).equals(text)) return dir;
  const temp = join(stateRoot, `${FEATURES_DIR}-${crypto.randomUUID()}.tmp`);
  try {
    writeFileSync(temp, text, { flag: "wx", mode: 0o600 });
    renameSync(temp, target);
  } finally {
    rmSync(temp, { force: true });
  }
  return dir;
};

export const createContainerRuntime = (config: ContainerRuntimeConfig) => {
  const exec = config.exec ?? defaultExec;
  const serve = config.startBroker ?? startBroker;
  const hostAddresses = config.hostAddresses ?? hostInterfaceAddresses;
  const settleMs = config.settleMs ?? 3000;
  const keeper = config.keeper ?? KEEPER_NAME;
  let image = config.image;
  let broker: BrokerServer | undefined;
  let url: string | undefined;
  let pending: Promise<string> | undefined;
  let reaped = config.reapTurns === false;
  let lastError = "the container sandbox has not started";

  /** True once the list was read (leftovers, if any, removed). */
  const reap = async (): Promise<boolean> => {
    const list = await exec([config.bin, "list", "--all", "--format", "json"]);
    if (list.code !== 0) return false;
    try {
      for (const c of JSON.parse(list.stdout) as Array<{ id?: string; configuration?: { id?: string }; status?: { state?: string } }>) {
        const id = c.id ?? c.configuration?.id ?? "";
        if (TURN_NAME.test(id)) await exec([config.bin, "rm", "--force", id]);
      }
    } catch {
      // an unreadable list reaps nothing; the next ensure tries again
      return false;
    }
    return true;
  };

  const keeperRunning = async (): Promise<boolean> => {
    const r = await exec([config.bin, "inspect", keeper]);
    if (r.code !== 0) return false;
    try {
      return (JSON.parse(r.stdout) as Array<{ status?: { state?: string } }>)[0]?.status?.state === "running";
    } catch {
      return false;
    }
  };

  const setup = async (): Promise<string> => {
    const current = image;
    const status = await exec([config.bin, "system", "status"]);
    if (status.code !== 0) throw new Error("the container service is not running (container system start)");
    const built = await exec([config.bin, "image", "inspect", current]);
    if (built.code !== 0) throw new Error(`the image ${current} is not built (${buildCommandOf(current)})`);
    let net = await exec([config.bin, "network", "inspect", config.network]);
    if (net.code !== 0) {
      const made = await exec([config.bin, "network", "create", "--internal", config.network]);
      if (made.code !== 0) throw new Error(`could not create the host-only network: ${made.stderr.trim().slice(0, 200)}`);
    }
    const startKeeper = async (): Promise<void> => {
      await exec([config.bin, "rm", "--force", keeper]);
      const k = await exec([config.bin, "run", "--detach", "--name", keeper, "--network", config.network, "--user", CONTAINER_USER, "--cap-drop", "ALL", "--read-only", "--cpus", "1", "--memory", "256M", "--progress", "none", current, "sleep", "infinity"]);
      if (k.code !== 0) throw new Error(`could not start the network keeper: ${k.stderr.trim().slice(0, 200)}`);
    };
    const readNetwork = async (): Promise<Gateway> => {
      const read = parseNetwork((await exec([config.bin, "network", "inspect", config.network])).stdout);
      if (typeof read === "string") throw new Error(read);
      return read;
    };
    const bind = (g: Gateway): BrokerServer => serve({ hostname: g.gateway, port: config.brokerPort, dashboardPort: config.dashboardPort, subnet: g.subnet });
    const reason = (e: unknown): string => (e instanceof Error ? e.message : String(e));
    /** The gateway address on a host interface, given a moment to appear. */
    const onHost = async (gateway: string): Promise<boolean> => {
      for (let waited = 0; ; waited += 250) {
        if (hostAddresses().includes(gateway)) return true;
        if (waited >= settleMs) return false;
        await new Promise((r) => setTimeout(r, 250));
      }
    };
    if (!(await keeperRunning())) await startKeeper();
    let parsed = await readNetwork();
    // a running keeper does not prove the gateway address is on a host interface: the bridge can vanish while it lives
    if (!(await onHost(parsed.gateway))) {
      broker?.stop();
      broker = undefined;
      await startKeeper();
      parsed = await readNetwork();
      if (!(await onHost(parsed.gateway))) {
        // the recycle did not bring the bridge back: rebuild the network itself, same subnet
        await exec([config.bin, "rm", "--force", keeper]);
        const gone = await exec([config.bin, "network", "delete", config.network]);
        if (gone.code !== 0) throw new Error(`the gateway ${parsed.gateway} of ${config.network} is on no host interface, and the network could not be deleted to rebuild it: ${gone.stderr.trim().slice(0, 200)}`);
        const made = await exec([config.bin, "network", "create", "--internal", "--subnet", parsed.subnet, config.network]);
        if (made.code !== 0) throw new Error(`the gateway ${parsed.gateway} of ${config.network} is on no host interface, and the network could not be recreated: ${made.stderr.trim().slice(0, 200)}`);
        await startKeeper();
        parsed = await readNetwork();
        if (!(await onHost(parsed.gateway))) {
          throw new Error(`the gateway address ${parsed.gateway} of ${config.network} is on no host interface, also after recycling the keeper and recreating the network (the bridge did not come back)`);
        }
      }
    }
    if (!broker || broker.hostname !== parsed.gateway) {
      broker?.stop();
      broker = undefined;
      try {
        broker = bind(parsed);
      } catch (e) {
        // the address is on a host interface (checked above), so the port is the problem
        throw new Error(`could not bind the broker on ${parsed.gateway}:${config.brokerPort}: the address is on a host interface, so the port is probably taken by another process: ${reason(e)}`);
      }
    }
    const target = `http://${parsed.gateway}:${config.brokerPort}`;
    // once, at the first start of this process: later ensures run while turns are live, and those must not be reaped
    if (!reaped) reaped = await reap();
    mkdirSync(config.stateRoot, { recursive: true, mode: 0o700 });
    url = target;
    return target;
  };

  /** Bring the sandbox up (idempotent: also repairs a keeper or broker that went away). Rejects with the reason. */
  const ensure = (): Promise<string> => {
    pending ??= setup()
      .catch((e: unknown) => {
        url = undefined;
        lastError = e instanceof Error ? e.message : String(e);
        throw new Error(`container sandbox unavailable: ${lastError}`);
      })
      .finally(() => {
        pending = undefined;
      });
    return pending;
  };

  return {
    ensure,
    /** The broker's URL once `ensure` has succeeded, else undefined (a turn then fails closed). */
    brokerUrl: (): string | undefined => url,
    lastError: (): string => lastError,
    /** The image the next turn starts in. */
    image: (): string => image,
    /** From now on turns start in `tag`. Turns already running, and the keeper, stay on the image they have. */
    useImage: (tag: string): void => void (image = tag),
    /** Stop one turn's VM by name (killing the client alone leaves it running). */
    killTurn: async (name: string): Promise<void> => {
      await exec([config.bin, "kill", name]).catch(() => undefined);
      await exec([config.bin, "rm", "--force", name]).catch(() => undefined);
    },
    stateDirFor: (key: string): string => {
      const dir = join(config.stateRoot, key);
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      return dir;
    },
    /** The folder to mount for the feature list, or undefined: the turn then runs without the page and says it could not check. */
    featuresPageDir: (checkout: string): string | undefined => {
      try {
        return stageFeaturesPage(checkout, config.stateRoot);
      } catch (e) {
        logAndIgnore("container sandbox: staging the feature list")(e);
        return undefined;
      }
    },
    stop: (): void => broker?.stop(),
  };
};

export type ContainerRuntime = ReturnType<typeof createContainerRuntime>;

/**
 * The git folders of a linked worktree of the BOT'S OWN checkout, or undefined. Nothing here is trusted
 * from files a turn can write: the turn's folder is mounted read-write, so its `.git` pointer (and a
 * `commondir` file in it) may say anything. A mount is therefore derived only when `cwd` is a folder
 * under `<checkout>/.claude/worktrees/` AND the pointer names exactly `<checkout>/.git/worktrees/<name>`;
 * the repository's git folder is the checkout's own, never read from a pointer. Any other `.git` file
 * (the shared scratch workspace, another repo, a planted pointer) gets no git mount at all.
 */
export const worktreeOf = (cwd: string, checkout: string): { commonDir: string; gitDir: string } | undefined => {
  if (!isAbsolute(cwd) || !isAbsolute(checkout)) return undefined;
  try {
    const root = join(realpathSync(checkout), ".claude", "worktrees");
    const real = realpathSync(cwd);
    if (dirname(real) !== root) return undefined;
    const dotGit = join(real, ".git");
    if (!statSync(dotGit).isFile()) return undefined;
    const pointed = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim();
    const commonDir = join(realpathSync(checkout), ".git");
    if (!pointed || !isAbsolute(pointed) || dirname(resolve(pointed)) !== join(commonDir, "worktrees")) return undefined;
    const gitDir = realpathSync(pointed);
    return dirname(gitDir) === join(realpathSync(commonDir), "worktrees") ? { commonDir: realpathSync(commonDir), gitDir } : undefined;
  } catch {
    return undefined;
  }
};
