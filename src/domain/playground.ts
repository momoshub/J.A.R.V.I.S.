/**
 * The owner's playground: the pure rules (`playground on|off|status|help`).
 *
 * With `TURN_SANDBOX=container` the owner's own turns stay on the host (full access), so the owner never sees what a contained
 * turn sees. `playground on` marks ONE thread, for a limited time, as a place where the owner's turns run exactly as a non-owner's
 * would: the same container, mounts, environment, broker, no MCP server and no host tool.
 *
 * Why the turn acts as a reduced role (never owner, admin or anything with full access): the run ticket a turn holds is what the
 * broker honours for `gh`, `orca` and the command bridge. A contained turn that held the OWNER's ticket would still drive owner
 * commands through the broker (roles, restart, workers, the GitHub App), which defeats the point of containing it and hands a
 * prompt injection read inside the playground the owner's whole power. So the ticket carries a role (`role` of `TicketContext`)
 * and the turn's tool policy is that role's, which is also what puts it in the container (`turnSandboxFor`: no full access).
 *
 * This file builds nothing and starts nothing: the repo (`infrastructure/db/playgroundRepo.ts`) stores it, the command
 * (`application/commands/playground.ts`) runs it, `handleMessage` applies it to a turn.
 */
import { PERM, commandPerm } from "./permissions.ts";
import { OWNER_ROLE, can, lowestRole, type RoleBook } from "./roles.ts";
import type { UserRole } from "./types.ts";

export const PLAYGROUND_DEFAULT_TTL_MS = 2 * 3_600_000;
/** The longest a playground may be switched on for: an owner who forgets it is back on the host after this. */
export const PLAYGROUND_MAX_TTL_MS = 8 * 3_600_000;
export const PLAYGROUND_MIN_TTL_MS = 60_000;

/** A thread marked as a playground. Live while `expiresAt` is in the future. */
export type PlaygroundEntry = {
  readonly channelId: string;
  readonly threadTs: string;
  /** The reduced role the turn's run ticket and tool policy use: never the owner's. */
  readonly role: UserRole;
  readonly startedBy: string;
  readonly startedAt: number;
  readonly expiresAt: number;
};

export const playgroundLive = (entry: Pick<PlaygroundEntry, "expiresAt">, now: number): boolean => entry.expiresAt > now;

export type PlaygroundRequest =
  | { readonly kind: "on"; readonly ttlMs: number; readonly role?: string }
  | { readonly kind: "off" }
  | { readonly kind: "status" }
  | { readonly kind: "help" }
  | { readonly kind: "error"; readonly message: string };

/** What the owner typed, safe to echo: no backticks or line breaks (they would break the code span), clipped. */
const SHOWN_MAX = 40;
export const shown = (text: string): string => {
  const flat = text.replace(/[`\r\n]+/g, " ").trim();
  return flat.length > SHOWN_MAX ? `${flat.slice(0, SHOWN_MAX)}...` : flat;
};

/** `90m`, `2h`, `1.5h` or a bare number of hours. Undefined when it is not a duration. */
export const parsePlaygroundTtl = (token: string): number | undefined => {
  const m = token.trim().toLowerCase().match(/^(\d+(?:\.\d+)?)\s*([mh])?$/);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  return Math.round(n * (m[2] === "m" ? 60_000 : 3_600_000));
};

const fmtMs = (ms: number): string => {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return `${minutes}m`;
  const h = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest === 0 ? `${h}h` : `${h}h${rest}m`;
};

/** Read the arguments after `playground`. Anything unclear is an error with its reason, never a guess. */
export const parsePlayground = (args: readonly string[]): PlaygroundRequest => {
  const sub = (args[0] ?? "status").toLowerCase();
  const rest = args.slice(1);
  if (sub === "help" || sub === "?") return { kind: "help" };
  if (sub === "status" || sub === "show") return rest.length === 0 ? { kind: "status" } : { kind: "error", message: "`playground status` takes no arguments." };
  if (sub === "off" || sub === "stop") return rest.length === 0 ? { kind: "off" } : { kind: "error", message: "`playground off` takes no arguments." };
  if (sub !== "on" && sub !== "start") return { kind: "error", message: `Unknown form \`${shown(sub)}\`. Use \`on [--ttl 2h] [--as <role>]\`, \`off\`, \`status\` or \`help\`.` };

  let ttlMs = PLAYGROUND_DEFAULT_TTL_MS;
  let role: string | undefined;
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i] ?? "";
    const eq = a.indexOf("=");
    const flag = (eq > 0 ? a.slice(0, eq) : a).toLowerCase();
    if (flag !== "--ttl" && flag !== "--as") return { kind: "error", message: `Unknown option \`${shown(a)}\`. \`playground on\` takes \`--ttl <2h|90m>\` and \`--as <role>\`.` };
    const value = eq > 0 ? a.slice(eq + 1) : (rest[++i] ?? "");
    if (!value) return { kind: "error", message: `\`${flag}\` needs a value.` };
    if (flag === "--ttl") {
      const parsed = parsePlaygroundTtl(value);
      if (parsed === undefined) return { kind: "error", message: `\`${shown(value)}\` is not a duration. Use \`90m\` or \`2h\`.` };
      if (parsed < PLAYGROUND_MIN_TTL_MS) return { kind: "error", message: `The shortest playground is ${fmtMs(PLAYGROUND_MIN_TTL_MS)}.` };
      if (parsed > PLAYGROUND_MAX_TTL_MS) return { kind: "error", message: `The longest playground is ${fmtMs(PLAYGROUND_MAX_TTL_MS)}; \`${shown(value)}\` is more. Nothing was switched on.` };
      ttlMs = parsed;
    } else {
      role = value.trim().toLowerCase();
    }
  }
  return { kind: "on", ttlMs, ...(role ? { role } : {}) };
};

/**
 * The grant ceiling for `--as`, in the one wording every doc and message uses: a role may hold command grants only up to what the book's
 * executer role holds now (the pal role's when there is no executer role; none when neither exists). It is the CURRENT rows, not the
 * seeded meaning: an owner who edits the executer role moves the ceiling with it.
 */
export const PLAYGROUND_ROLE_CEILING = "a command grant beyond what the executer role holds (the pal role's when there is no executer role)";

/**
 * Why this role may not be the playground's, or undefined when it may. The playground exists to see what a CONTAINED turn
 * sees, so a role that would not be contained (full access) or that can reach outside the container (Orca workers run on the
 * host) is refused, and so is the owner and the admin role: their power through the broker is the thing being kept out.
 */
export const playgroundRoleRefusal = (book: RoleBook, name: string): string | undefined => {
  if (name === OWNER_ROLE) return "`owner` is never a playground role: the point is a turn without the owner's power.";
  const role = book.get(name);
  if (!role) return `There is no role named \`${shown(name)}\`.`;
  if (!role.enabled) return `The \`${shown(name)}\` role is switched off.`;
  // by rank, not only by seed: a role that outranks or equals the admin seed holds its configuration commands, which would run through the broker
  const adminRank = book.list().find((r) => r.seed === "admin")?.rank;
  if (role.seed === "admin" || (adminRank !== undefined && role.rank >= adminRank)) return `\`${name}\` is not a playground role: it ranks at or above admin, and its configuration commands would run through the broker.`;
  // A command the owner's playground turn could reach through the broker is still gated by the role's grants, so a role holding a grant
  // beyond the ordinary and executer commands (`mindful`, `tell`, `role`, ... seeded at admin or owner) is refused: whatever such a
  // command does with someone else's identity would be the owner's reach. The ceiling is what the book's executer row holds (the pal
  // row when there is none; nothing when neither exists).
  const ceiling = new Set(
    (book.list().find((r) => r.seed === "executer") ?? book.list().find((r) => r.seed === "pal"))?.grants.filter((g) => g.startsWith(commandPerm("")) ) ?? [],
  );
  const beyond = role.grants.filter((g) => g.startsWith(commandPerm("")) && !ceiling.has(g)).map((g) => g.slice(commandPerm("").length));
  if (beyond.length > 0) return `\`${shown(name)}\` is not a playground role: it holds ${PLAYGROUND_ROLE_CEILING}: ${beyond.slice(0, 5).map((c) => `\`${shown(c)}\``).join(", ")}${beyond.length > 5 ? ", ..." : ""}. Such a command could run as someone else through the broker.`;
  if (can(book, name, PERM.fullAccess)) return `\`${name}\` holds full access, so its turns are not contained.`;
  if (can(book, name, PERM.orca)) return `\`${name}\` can start Orca workers, which run on the host outside the container.`;
  return undefined;
};

/** The role used when `--as` is not given: the ordinary member, the lowest-ranked one. */
export const defaultPlaygroundRole = (book: RoleBook): string | undefined => lowestRole(book)?.name;

export const PLAYGROUND_ACTOR_SUFFIX = ":playground";

/**
 * The actor id a playground turn's commands run under. Some commands compare the actor's id with the owner's (force-release a
 * claim, a critical watch, the coordinator, unblock): with the real id a contained turn would pass them whatever its role is.
 * The suffix makes every such comparison fail closed; it is also what the command log shows, so a playground call is recognisable.
 */
export const playgroundActorId = (slackId: string): string => `${slackId}${PLAYGROUND_ACTOR_SUFFIX}`;

/** Is this actor id the playground's own (what a contained turn's bridged commands run as, see `playgroundActorId`)? */
export const isPlaygroundActor = (ownerSlackId: string | undefined, slackId: string): boolean =>
  !!ownerSlackId && slackId === playgroundActorId(ownerSlackId);

/** One line for the turn's context block, so the model does not claim host abilities it does not have. */
export const playgroundContextLine = (role: UserRole): string =>
  `This thread is the owner's playground: this turn runs in the container sandbox as the ${role} role, with no MCP server, no host tool and no host access, so do not claim abilities outside it.`;

export const playgroundOnText = (entry: PlaygroundEntry, prefix: string, now: number): string =>
  `🧪 Playground ON for this thread: your turns here run in the container sandbox as *${entry.role}* until ${stamp(entry.expiresAt)} (${fmtMs(entry.expiresAt - now)} left). \`${prefix} playground off\` ends it.`;

export const playgroundOffText = (): string => "🧪 Playground OFF for this thread: your turns here are the owner's again (host, full access).";

export const playgroundStatusText = (entry: PlaygroundEntry | undefined, here: boolean, now: number, others: readonly PlaygroundEntry[]): string => {
  const lines: string[] = [];
  if (entry) lines.push(`🧪 Playground ON here: thread \`${entry.threadTs}\`, role *${entry.role}*, expires ${stamp(entry.expiresAt)} (${fmtMs(entry.expiresAt - now)} left).`);
  else lines.push(here ? "Playground is OFF for this thread." : "Run `playground status` inside a thread to see that thread's playground.");
  const elsewhere = others.filter((o) => o.channelId !== entry?.channelId || o.threadTs !== entry?.threadTs);
  for (const o of elsewhere) lines.push(`- <#${o.channelId}> thread \`${o.threadTs}\`: role *${o.role}*, ${fmtMs(o.expiresAt - now)} left (\`playground off\` in that thread ends it)`);
  return lines.join("\n");
};

const stamp = (ms: number): string => new Date(ms).toISOString().replace("T", " ").slice(0, 16) + " UTC";

export const playgroundHelpText = (prefix: string): string =>
  [
    "*playground* - the owner's try-out of the container sandbox (owner only)",
    `- \`${prefix} playground on [--ttl 2h] [--as <role>]\` - mark THIS thread as a playground (default 2h, at most 8h). Your turns here then run in the container exactly as a non-owner's would: same mounts, environment and broker, no MCP server, no host tool.`,
    `- \`${prefix} playground off\` - end it now. It also ends by itself when the time is up, and survives a restart until then.`,
    `- \`${prefix} playground status\` - this thread's playground: role and expiry, and any other live ones.`,
    "A contained turn acts as a reduced role (default the lowest-ranked one, `--as` picks another; never the owner, admin, a full-access role or one that can start Orca workers): its ticket must not carry the owner's power through the broker, or it could still drive owner commands from inside the box.",
    `What changes: your turns in the thread, and every model a command you type there starts (\`ask\`, \`btw\`, the errands, ...): they run contained as the playground role, and one that needs the host login is refused. A \`workflow\` and a \`quick-review\` (and the later rounds of one) are refused in a playground thread, because they would run on the host. Commands that start no model (\`remind\`, \`follow\`, ...) run as you, as before. A \`tell\`, \`reply\` or \`mindful reply|continue\` you type here aims at ANOTHER thread: it starts that thread's own turn, which is yours on the host unless that thread is a playground too. A contained turn's own bridged commands are an allowlist (\`help\`, \`ping\`, \`whoami\`, \`ask\`, \`btw\`, \`ticket\`, \`investigate\`, \`claim\`, \`unblock\`, \`journey\`, \`bug-report\`; \`ticket\` and \`investigate\` need the host login, so the spawn refuses them there); anything else is refused. \`--as\` refuses a role that holds ${PLAYGROUND_ROLE_CEILING}. A contained turn cannot set a watch or a reminder (they are not on its allowlist, so nothing it sets can fire later as you). What does run as you later, on the host: a turn the bot starts under your identity once the playground has ended or expired (a watch you set yourself, the stale-promise sweep nudging a session that read playground content, or an \`unblock\` a contained turn filed that you approve after it ended).`,
    "Needs `TURN_SANDBOX=container` and the container service up; otherwise `on` refuses and a turn never runs on the host as if it were contained.",
  ].join("\n");

/**
 * The only commands a contained turn may run through the command bridge (as `playgroundActorId`). Everything else is refused with one
 * line: the bridge used to be gated by the role's grants alone, and a command that acts as someone else (`mindful continue` runs as
 * whoever asked the last time, `tell`, `reply`, `post`, `role`, ...) must not be one a playground turn can reach, whatever grants the
 * playground role holds. Each of these starts a model that the container policy contains, or acts only as the caller. (`ticket` and
 * `investigate` are on it so that they are refused where they are refused for real: by the spawn, since they need the host login.)
 */
export const PLAYGROUND_BRIDGE_COMMANDS: ReadonlySet<string> = new Set([
  "help", "ping", "whoami", "ask", "btw", "ticket", "investigate", "claim", "unblock", "journey", "bug-report",
]);

export const playgroundBridgeRefusal = (command: string): string | undefined =>
  PLAYGROUND_BRIDGE_COMMANDS.has(command)
    ? undefined
    : `🧪 \`${shown(command)}\` does not run from a contained playground turn. Allowed there: ${[...PLAYGROUND_BRIDGE_COMMANDS].map((c) => `\`${c}\``).join(", ")}.`;
