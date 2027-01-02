// @feature container sandbox | each non-owner turn runs in its own small VM with only its folder, the helpers and no internet | more: docs/agents/sandbox-container.md | off: off unless TURN_SANDBOX=container; `playground` lets the owner try it | find: security, isolation, docker, vm, network, blocked
/**
 * The container sandbox for a non-owner turn (`TURN_SANDBOX=container`): the pure rules.
 *
 * A turn is a `claude -p` process driven by a model that reads untrusted text. Under the
 * container it runs inside its own lightweight VM (Apple `container`), DENY BY DEFAULT: it sees
 * only what is mounted, holds only the environment listed here, and reaches only the bot's broker
 * on the host-only network (`brokerRoute`), never the internet. This file builds the command line
 * and refuses anything outside those rules; it starts nothing (`infrastructure/system/containerRuntime.ts`
 * does). The owner's turns are never put in a container: `turnSandboxFor`.
 *
 * Never in a container, whatever a caller asks (`mountRefusal`, `envRefusal`): the home or any
 * folder above it, `~/.claude`, `~/.config`, `~/.ssh`, cloud credential folders, keychains, the
 * bot's checkout root (its `.env`), another repository, a docker/podman/container socket, and any
 * credential other than the turn's own login and tickets (the dashboard's shared secret included).
 */
import { MODEL_ENV_NAMES } from "./workerModels.ts";
import { isAbsolute, posix } from "node:path";
import { isSecretEnvName } from "./turnEnv.ts";

export type TurnSandboxMode = "off" | "seatbelt" | "container";

/** Which wrapper a turn runs under: owner (full access) and host-login turns never go in the container. */
export type TurnSandboxChoice = "container" | "seatbelt" | "none";

export const turnSandboxFor = (a: {
  mode: TurnSandboxMode;
  /** `SEATBELT=on` (or `TURN_SANDBOX=seatbelt`): the host-side layer. */
  seatbelt: boolean;
  /** The role holds `tools:full-access`: the owner, unchanged on the host. */
  fullAccess: boolean;
  /** The spawn is one of the bot's own host-login commands (read, ticket, note, close). */
  hostLogin: boolean;
}): TurnSandboxChoice => {
  if (a.mode === "container" && !a.fullAccess && !a.hostLogin) return "container";
  return a.seatbelt || a.mode === "seatbelt" ? "seatbelt" : "none";
};

/** The user inside the image (the base image's `node`, uid 1000) and its home. */
export const CONTAINER_USER = "1000:1000";
export const CONTAINER_HOME = "/home/node";
/** Where the per-session Claude state is mounted (sessions resume from it). */
export const CONTAINER_CLAUDE_DIR = `${CONTAINER_HOME}/.claude`;

export type ContainerMount = { source: string; target: string; readonly: boolean };

export type ContainerSpec = {
  /** Path or name of the `container` CLI. */
  bin: string;
  image: string;
  /** Unique per spawn: how a stuck turn's VM is found and stopped. */
  name: string;
  network: string;
  cpus: number;
  memory: string;
  /** Working directory inside (the turn's own folder, at the same absolute path as on the host). */
  workdir: string;
  mounts: readonly ContainerMount[];
  /** Non-secret variables set by value. */
  env: Readonly<Record<string, string>>;
  /** Credential names the container CLI inherits from ITS OWN environment: the value never sits on a command line (`ps` shows argv). */
  inheritEnv: readonly string[];
  /** The command in the image: `claude` and its arguments. */
  command: readonly string[];
};

/** The only credentials a container may hold: the turn's Claude login and its two tickets. Nothing else secret-shaped, ever. */
export const CONTAINER_INHERITABLE: ReadonlySet<string> = new Set(["CLAUDE_CODE_OAUTH_TOKEN", "JARVIS_RUN_TICKET", "JARVIS_SLACK_TICKET"]);

/** Variables of the bot's environment a turn may carry in by value (none is a credential). Everything else is dropped. */
export const CONTAINER_PASS_ENV: readonly string[] = [
  "ENABLE_CLAUDEAI_MCP_SERVERS",
  "CLAUDE_CODE_AUTO_COMPACT_WINDOW",
  ...MODEL_ENV_NAMES,
  "BOT_SESSION_ID",
  "BOT_SLACK_CALL",
  "BOT_MCP_ACCESS",
  "BOT_MCP_DENY",
  "ORCA_TERMINAL_HANDLE",
  "ORCA_TERMINAL_STATUS",
];

/** Names no container ever gets, even if a caller asks: the dashboard's shared secret and anything that names the admin surface. */
const NEVER_ENV = /DASHBOARD|ADMIN/i;

/** A reason this variable may not enter a container, or undefined. */
export const envRefusal = (name: string, byValue: boolean): string | undefined => {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) return `bad variable name ${JSON.stringify(name)}`;
  if (NEVER_ENV.test(name)) return `${name} is never passed into a container`;
  if (isSecretEnvName(name)) {
    if (byValue) return `${name} looks like a credential and would sit on the command line`;
    if (!CONTAINER_INHERITABLE.has(name)) return `${name} is not one of the credentials a container may hold`;
  }
  return undefined;
};

export type MountContext = {
  /** The bot's user's home. */
  home: string;
  /** The bot's checkout root: its `.env` and data live there, so neither it nor a folder above it is ever mounted. */
  checkout: string;
  /** The per-session state folders live under this (inside `~/.jarvis`); the only place under the home a mount may come from besides the turn's own folder. */
  stateRoot: string;
};

/** Folders directly under a home that hold credentials or what the host runs later. */
const HOME_SECRET_TOP = new Set([".ssh", ".aws", ".gnupg", ".gcloud", ".azure", ".kube", ".docker", ".config", ".claude", ".orca", ".npmrc", ".netrc", "Library"]);
/** Folder names that hold credentials wherever they are (a copy of `~/.ssh` in a temp folder). */
const SECRET_NAMES = new Set([".ssh", ".aws", ".gnupg", ".gcloud", ".azure", ".kube", "Keychains"]);
const SOCKET_NAME = /\.sock(et)?$|(^|\/)(docker|containerd|podman|container)[^/]*$/i;

const within = (path: string, dir: string): boolean => path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);

/** A reason this mount is refused, or undefined. Paths are compared as written: the caller passes resolved ones. */
export const mountRefusal = (m: ContainerMount, ctx: MountContext): string | undefined => {
  for (const p of [m.source, m.target]) {
    if (!isAbsolute(p)) return `${JSON.stringify(p)} is not an absolute path`;
    // a comma or newline would add a field to --mount (`source=x,target=...`); `..` walks out of a folder
    if (/[,\n\r\0]/.test(p)) return `${JSON.stringify(p)} holds a character that splits a mount spec`;
    if (p.split("/").includes("..") || p !== posix.normalize(p)) return `${JSON.stringify(p)} is not a normalised path`;
  }
  const src = m.source;
  const parts = src.split("/").filter(Boolean);
  if (parts.length < 2) return `${src} is too broad to mount`;
  // the bot's own checkout: its .env and data are at the root, so only bot code, its git folder (read-only by construction) and the worktrees cut under it
  if (within(src, ctx.checkout)) {
    const rel = src.slice(ctx.checkout.length + 1);
    const ok = rel === ".git" || rel.startsWith(".git/") || rel === "bin" || rel.startsWith("bin/") || rel === "src/domain" || rel.startsWith("src/domain/") || /^\.claude\/worktrees\/[^/]+(\/|$)/.test(rel);
    if (ok && (rel === ".git" || rel.startsWith(".git/")) && !m.readonly) return "the checkout's git folder is only ever mounted read-only";
    if (!ok) return `${src} is ${rel === "" ? "the bot's checkout root" : "inside the bot's checkout"}, which holds its .env and data`;
  } else {
    if (within(ctx.home, src) || within(ctx.checkout, src)) return `${src} holds the home or the bot's checkout`;
    if (within(src, ctx.home) && !within(src, ctx.stateRoot)) {
      const top = src.slice(ctx.home.length + 1).split("/")[0] ?? "";
      if (HOME_SECRET_TOP.has(top)) return `${src} is inside ~/${top}, a credential folder`;
    }
    if (parts.some((seg) => SECRET_NAMES.has(seg))) return `${src} is a credential folder`;
  }
  const base = parts[parts.length - 1] ?? "";
  if (/^\.env/.test(base)) return "an .env file is never mounted";
  if (SOCKET_NAME.test(src)) return `${src} looks like a container or docker socket`;
  if (/^\/(var\/run|run|private\/var\/run|dev|etc|System|usr|bin|sbin)(\/|$)/.test(src)) return `${src} is a system folder`;
  return undefined;
};

/** `container run` arguments for a spec, after checking every mount and variable. Throws on a refusal: a turn that cannot be sandboxed does not run. */
export const containerRunArgs = (spec: ContainerSpec, ctx: MountContext): string[] => {
  for (const m of spec.mounts) {
    const why = mountRefusal(m, ctx);
    if (why) throw new Error(`container sandbox: refused mount: ${why}`);
  }
  for (const name of Object.keys(spec.env)) {
    const why = envRefusal(name, true);
    if (why) throw new Error(`container sandbox: refused variable: ${why}`);
    if (/[\0\n\r]/.test(spec.env[name] ?? "")) throw new Error(`container sandbox: refused variable: ${name} holds a control character`);
  }
  for (const name of spec.inheritEnv) {
    const why = envRefusal(name, false);
    if (why) throw new Error(`container sandbox: refused variable: ${why}`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(spec.name)) throw new Error("container sandbox: bad container name");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:/@-]*$/.test(spec.image)) throw new Error("container sandbox: bad image reference");
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(spec.network)) throw new Error("container sandbox: bad network name");
  if (!/^\d+[KMGkmg]?$/.test(spec.memory)) throw new Error("container sandbox: bad memory size");
  const args = [
    "run",
    "--rm",
    "-i",
    // no progress lines on stderr: a turn's stderr is read for its errors
    "--progress", "none",
    "--name", spec.name,
    "--network", spec.network,
    "--cpus", String(spec.cpus),
    "--memory", spec.memory,
    "--user", CONTAINER_USER,
    "--cap-drop", "ALL",
    "--read-only",
    // the image's own folders are read-only; these are the places the CLI and git must write
    "--tmpfs", "/tmp",
    "--tmpfs", `${CONTAINER_HOME}`,
    "--workdir", spec.workdir,
  ];
  for (const m of spec.mounts) args.push("--mount", `type=bind,source=${m.source},target=${m.target}${m.readonly ? ",readonly" : ""}`);
  for (const [k, v] of Object.entries(spec.env)) args.push("-e", `${k}=${v}`);
  for (const k of spec.inheritEnv) args.push("-e", k);
  args.push(spec.image, ...spec.command);
  return args;
};

/**
 * The mounts of a turn. Deny by default: its own folder (read-write), the bot's bin/ read-only
 * (the helper scripts the prompt names and the gh/orca shims), `src/domain` read-only (the agent guard hook imports it; a file cannot be mounted alone),
 * the session's own Claude state folder (read-write, nothing of the host's `~/.claude`), and the feature list read-only
 * (`featuresDir`: a staged folder holding only that page, shown where the prompt names it; the checkout's docs/ is never mounted).
 * A worktree of the bot's own checkout adds the repository's git folder and the worktree's own
 * metadata folder, BOTH read-only at their host paths (the worktree's `.git` file points there):
 * `git status|diff|log` work, while a commit, an index write, a branch move, a hook or a config
 * write are refused, so nothing the host's git runs later can be planted through them. Committing and pushing from inside needs a brokered git
 * transport (there is no route to github.com): follow-up, see SECURITY.md.
 */
export const turnMounts = (a: {
  cwd: string;
  checkout: string;
  /** The session's state folder; none (a one-shot run) leaves `~/.claude` in the container as scratch space that dies with it. */
  stateDir?: string;
  /** The staged folder with only `features.md` in it (`featuresPageDir` of the runtime). */
  featuresDir?: string;
  worktree?: { commonDir: string; gitDir: string };
}): ContainerMount[] => [
  { source: a.cwd, target: a.cwd, readonly: false },
  { source: `${a.checkout}/bin`, target: `${a.checkout}/bin`, readonly: true },
  { source: `${a.checkout}/src/domain`, target: `${a.checkout}/src/domain`, readonly: true },
  ...(a.stateDir ? [{ source: a.stateDir, target: CONTAINER_CLAUDE_DIR, readonly: false }] : []),
  ...(a.featuresDir ? [{ source: a.featuresDir, target: `${a.checkout}/docs/reference`, readonly: true }] : []),
  ...(a.worktree
    ? [
        { source: a.worktree.commonDir, target: a.worktree.commonDir, readonly: true },
        { source: a.worktree.gitDir, target: a.worktree.gitDir, readonly: true },
      ]
    : []),
];

/**
 * The environment of a container turn: an allow-list, never the bot's environment minus secrets.
 * `host` is what the spawn would have carried; only `CONTAINER_PASS_ENV` and the three credentials
 * of `CONTAINER_INHERITABLE` survive, and everything about the network points at the broker.
 */
export const containerTurnEnv = (a: {
  host: Readonly<Record<string, string | undefined>>;
  brokerUrl: string;
  checkout: string;
}): { env: Record<string, string>; inheritEnv: string[] } => {
  const env: Record<string, string> = {
    HOME: CONTAINER_HOME,
    CLAUDE_CONFIG_DIR: CONTAINER_CLAUDE_DIR,
    // the shims of bin/sandbox-shims come first: `gh` and `orca` ask the bot, no real one exists in the image
    PATH: `${a.checkout}/bin/sandbox-shims:/usr/local/bin:/usr/bin:/bin`,
    LANG: "C.UTF-8",
    TERM: "dumb",
    IS_SANDBOX: "1",
    DISABLE_AUTOUPDATER: "1",
    // the CLI talks to the broker, which forwards to Anthropic and nowhere else; no telemetry or update traffic
    ANTHROPIC_BASE_URL: `${a.brokerUrl}/anthropic`,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    JARVIS_PROXY_URL: a.brokerUrl,
    JARVIS_SLACK_API_URL: `${a.brokerUrl}/api/slack`,
    JARVIS_SANDBOXED: "1",
    JARVIS_CONTAINER: "1",
    // the mounted folders show as root-owned inside the VM: without this git refuses them ("dubious ownership")
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "*",
  };
  for (const name of CONTAINER_PASS_ENV) {
    const v = a.host[name];
    if (v !== undefined && v !== "" && !envRefusal(name, true)) env[name] = v;
  }
  const inheritEnv = [...CONTAINER_INHERITABLE].filter((n) => (a.host[n] ?? "") !== "");
  return { env, inheritEnv };
};

/** A session id safe to name a folder with (a UUID in practice); anything else gets no persistent state. */
export const safeStateKey = (id: string | undefined): string | undefined => (id && /^[A-Za-z0-9][A-Za-z0-9-]{7,63}$/.test(id) ? id : undefined);

// --- the broker: what a container may reach on the host ---

export type BrokerRoute = { kind: "dashboard"; path: string } | { kind: "anthropic"; path: string } | { kind: "health" } | { kind: "refused"; status: number; error: string };

/** Hooks of the dashboard a turn's helpers call, each checks its own ticket in the bot. Exact paths, POST only. */
export const BROKER_DASHBOARD_PATHS: ReadonlySet<string> = new Set([
  "/api/slack/proxy",
  "/api/slack/file",
  "/api/commands/run",
  "/api/proxy/exec",
  "/api/github-app/action",
  "/api/github-app/comment",
]);

/** The model API: only `/v1/...` of `api.anthropic.com`, reached through `/anthropic/v1/...`. */
export const ANTHROPIC_UPSTREAM = "https://api.anthropic.com";

/**
 * Route one request. Everything not named here is refused, among it every admin endpoint of the
 * dashboard (users, roles, restart, Slack posting, owner tickets), its static pages and any
 * other host or path: a container cannot be used to reach them through the broker.
 */
export const brokerRoute = (method: string, rawPath: string): BrokerRoute => {
  const no = (status: number, error: string): BrokerRoute => ({ kind: "refused", status, error });
  const path = rawPath.split("?")[0] ?? "";
  // a normalised, plain path: no dot segments, no encoded slash or dot, no backslash, no double slash
  if (!path.startsWith("/") || /%2e|%2f|%5c|\\|\/\/|\/\.\.?(\/|$)/i.test(rawPath.split("?")[0] ?? "")) return no(400, "bad path");
  if (path === "/health") return method === "GET" ? { kind: "health" } : no(405, "method not allowed");
  if (BROKER_DASHBOARD_PATHS.has(path)) return method === "POST" ? { kind: "dashboard", path } : no(405, "method not allowed");
  if (/^\/anthropic\/v1\/[A-Za-z0-9_./-]+$/.test(path)) return method === "POST" || method === "GET" ? { kind: "anthropic", path: path.slice("/anthropic".length) } : no(405, "method not allowed");
  return no(403, "not served to a sandboxed turn");
};

/** Request headers the broker never forwards to the dashboard: hop-by-hop ones and anything that could carry the host's identity. */
export const forwardHeaders = (headers: Iterable<[string, string]>, kind: "dashboard" | "anthropic"): Record<string, string> => {
  const out: Record<string, string> = {};
  const drop = new Set(["host", "connection", "content-length", "transfer-encoding", "keep-alive", "upgrade", "proxy-authorization", "te", "trailer", "cookie", "accept-encoding"]);
  for (const [k, v] of headers) {
    const name = k.toLowerCase();
    if (drop.has(name)) continue;
    // the dashboard takes JSON and its own body-borne tickets: nothing else is passed on (no stray Authorization)
    if (kind === "dashboard" && name !== "content-type" && name !== "accept") continue;
    out[name] = v;
  }
  if (kind === "anthropic") out["accept-encoding"] = "identity";
  return out;
};
