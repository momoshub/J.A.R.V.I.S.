/**
 * One screen, one driver at a time.
 *
 * The gap: one session was creating users in Brave while a second, asked to
 * deactivate others "in a small window", opened its own. The new window took
 * focus, the first session's clicks landed in it, and a reset-password link
 * was generated for a user nobody meant to touch. Each thread has its own CLI
 * session and none of them knew the others were on the screen - the drivers
 * ran every click they were given.
 *
 * So every action that can move focus or type goes through `bin/desktop.ts`,
 * which takes a desktop-wide lock keyed on the session (`desktopHolder`: `BOT_SESSION_ID`, or an Orca
 * worker's own session).
 * A second session is refused with who holds it, and waits on `free` with a
 * watch rather than opening another window. Reading the screen (a tree, a
 * snapshot, a screenshot) needs no lock: it moves nothing.
 *
 * The lock lapses after `DESKTOP_LOCK_TTL_MS` of no actions, so a turn that
 * died mid-job cannot hold the screen forever. Its holder can `release` it
 * as soon as it is done.
 */

export type DesktopDriver = "mac-ui" | "agent-desktop";

export type DesktopLock = {
  /** Session that is driving the screen. */
  readonly holder: string;
  /** When it took the lock, epoch ms. */
  readonly since: number;
  /** Its last action, epoch ms. The TTL counts from here. */
  readonly last: number;
  /** What that last action was, for the busy message. */
  readonly action: string;
};

export type LockDecision =
  | { readonly kind: "take"; readonly lock: DesktopLock }
  | { readonly kind: "busy"; readonly lock: DesktopLock };

/**
 * Who holds the lock for this process: the bot session (`BOT_SESSION_ID`), else the Orca agent session of a worker
 * (`ORCA_AGENT_SESSION_ID`, then `ORCA_TERMINAL_HANDLE`), else `anonymous`. A worker home blanks `BOT_SESSION_ID`
 * (`WORKER_BLANKED_ENV`): a worker that kept the id its terminal inherited from a bot turn would hold, and walk
 * through, that turn's lock, and with no fallback every worker would share the one `anonymous` holder (bug #115).
 */
export const desktopHolder = (env: Readonly<Record<string, string | undefined>>): string => {
  if (env.BOT_SESSION_ID) return env.BOT_SESSION_ID;
  if (env.ORCA_AGENT_SESSION_ID) return `orca:${env.ORCA_AGENT_SESSION_ID}`;
  if (env.ORCA_TERMINAL_HANDLE) return `orca-terminal:${env.ORCA_TERMINAL_HANDLE}`;
  return "anonymous";
};

/** Idle time after which a holder's lock no longer counts. */
export const DESKTOP_LOCK_TTL_MS = 5 * 60_000;

const READ_ONLY: Record<DesktopDriver, ReadonlySet<string>> = {
  "mac-ui": new Set(["apps", "tree", "find", "read", "windows"]),
  "agent-desktop": new Set([
    "snapshot", "find", "screenshot", "get", "is", "skills", "help", "version",
    "list-windows", "list-displays", "list-apps", "list-surfaces", "list-notifications",
  ]),
};

export const isDesktopDriver = (name: string): name is DesktopDriver =>
  name === "mac-ui" || name === "agent-desktop";

/** True when the command only reads the screen, so no lock is needed. */
export const isReadOnly = (driver: DesktopDriver, args: readonly string[]): boolean => {
  const sub = driver === "agent-desktop" ? positionals(args)[0] : args.find((a) => !a.startsWith("-"));
  if (!sub) return args.length === 0 || args.every((a) => /^(-h|--help|-V|--version)$/.test(a));
  return READ_ONLY[driver].has(sub);
};

/**
 * Whether `desktop.ts` lets go of every modifier key after the command.
 *
 * The gap: a Shift posted by one helper and an agent-desktop `press cmd+a`
 * left a modifier held, so the bot's next keystrokes fired as shortcuts on the
 * person's Mac - a new Brave window, stray bookmarks, Finder windows. Any
 * action may press keys, so every one ends with `mac-ui.js release-keys`,
 * whichever driver ran it. Reading the screen presses nothing.
 */
export const releasesKeysAfter = (driver: DesktopDriver, args: readonly string[]): boolean =>
  !isReadOnly(driver, args) && !(driver === "mac-ui" && args[0] === "release-keys");

/** agent-desktop commands that act at an absolute screen point: whatever is under it gets the click. */
const COORDINATE_COMMANDS: ReadonlySet<string> = new Set(["mouse-click", "mouse-move", "mouse-down", "mouse-up", "mouse-wheel"]);
/** Flags that carry a screen point on any command (`drag --from-xy`, `hover --xy`, ...). */
const COORDINATE_FLAGS = ["--xy", "--from-xy", "--to-xy"] as const;
/** Commands that run other commands, so the check above never sees what they run. */
const RUNS_OTHER_COMMANDS: ReadonlySet<string> = new Set(["batch", "mcp"]);
/** agent-desktop options that take a value as the next argument; the value is not the subcommand. */
const VALUE_FLAGS: ReadonlySet<string> = new Set([
  "--session", "--agent-id", "--trace", "--screenshot", "-w", "--wait-for", "--wait-for-gone", "--wait-timeout",
  "--app", "--window-id", "--timeout-ms",
]);

/** Every agent-desktop command (`agent-desktop --help`, 1.2.0): the subcommand must be one of these. */
const KNOWN_COMMANDS: ReadonlySet<string> = new Set([
  "snapshot", "find", "screenshot", "get", "is", "click", "double-click", "triple-click", "right-click", "type",
  "set-value", "clear", "focus", "select", "toggle", "check", "uncheck", "expand", "collapse", "scroll", "scroll-to",
  "press", "key-down", "key-up", "hover", "drag", "mouse-move", "mouse-click", "mouse-down", "mouse-up", "mouse-wheel",
  "launch", "close-app", "list-windows", "list-displays", "list-apps", "focus-window", "resize-window", "move-window",
  "minimize", "maximize", "restore", "list-surfaces", "open-system-surface", "list-notifications",
  "dismiss-notification", "dismiss-all-notifications", "notification-action", "clipboard-get", "clipboard-set",
  "clipboard-clear", "wait", "status", "permissions", "version", "batch", "skills", "session", "cursor-overlay",
  "trace", "mcp", "help",
]);

/** A short flag cluster ending in `w` (`-w`, `-vw`) is clap's `-w <SEL>`: it takes the next argument as its value. */
const takesValue = (a: string): boolean => VALUE_FLAGS.has(a) || /^-[A-Za-z]*w$/.test(a);

/** The arguments that are neither a flag nor a flag's value, in order, with where each one sits: the subcommand first. */
const positionalsAt = (args: readonly string[]): { arg: string; at: number }[] => {
  const out: { arg: string; at: number }[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (takesValue(a)) i++;
    else if (!a.startsWith("-")) out.push({ arg: a, at: i });
  }
  return out;
};
const positionals = (args: readonly string[]): string[] => positionalsAt(args).map((p) => p.arg);

const hasFlag = (args: readonly string[], name: string): boolean => args.some((a) => a === name || a.startsWith(`${name}=`));

const flagValue = (args: readonly string[], name: string): string | undefined => {
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a.startsWith(`${name}=`) && a.length > name.length + 1) return a.slice(name.length + 1);
    const next = args[i + 1];
    if (a === name && next !== undefined && next !== "" && !next.startsWith("-")) return next;
  }
  return undefined;
};

/**
 * Why a command that sends keys, text or a click is refused, or null when it names its target.
 *
 * The gap: a background agent testing in the browser sent `agent-desktop press ...` with no app, so
 * the keys went to whatever had focus (the owner's Slack, and two of their Brave tabs were closed by
 * a coordinate click). A key, a typed string or a click that names no app or element lands wherever
 * the screen happens to be, so the wrapper refuses it instead of guessing:
 * - `agent-desktop press` needs `--app <name>` (or `--window-id`), which sends the keys to that
 *   process without stealing focus;
 * - `agent-desktop type` needs an `@ref` from a snapshot as its first argument;
 * - `mac-ui type` / `key` need the app as their first argument;
 * - anything at an absolute screen point (`mouse-*`, any `--xy`, `--from-xy`, `--to-xy`) is refused:
 *   use `click @ref`;
 * - `batch` and `mcp` run other commands behind this check, so they are refused.
 * The subcommand is found past the global options that take a value (`--session s1 press ...`, `-vw SEL press ...`); one that is not a known command is refused.
 * Closing a tab with a targeted `press cmd+w --app ...` is still allowed: that one rests on the prompt.
 */
export const targetProblem = (driver: DesktopDriver, args: readonly string[]): string | null => {
  if (driver === "mac-ui") {
    const sub = args.find((a) => !a.startsWith("-"));
    if (sub !== "type" && sub !== "key") return null;
    const target = args[args.indexOf(sub) + 1];
    if (target && !target.startsWith("-")) return null;
    return `mac-ui ${sub} needs the app it is for: \`mac-ui ${sub} "<app>" ...\`. Without one the ${sub === "key" ? "keys" : "text"} would go to whatever has focus`;
  }
  const found = positionalsAt(args);
  const [sub, first] = positionals(args);
  // A subcommand that is not a known command means an option we did not read as taking a value has
  // hidden the real one (`-vw x press cmd+w`): refuse rather than guess which command this is.
  if (sub !== undefined && !KNOWN_COMMANDS.has(sub)) {
    return `agent-desktop: cannot tell which command \`${sub}\` is (put the command first, options after it)`;
  }
  const subAt = found[0]?.at ?? args.length;
  if (args.slice(0, subAt).some((a) => a === "press" || a === "type" || a === "batch" || a === "mcp" || COORDINATE_COMMANDS.has(a))) {
    return "agent-desktop: a command name sits before the command (an option's value?); put the command first, options after it";
  }
  if (sub && RUNS_OTHER_COMMANDS.has(sub)) {
    return `agent-desktop ${sub} runs other commands behind this check, so it is refused. Run each command on its own, with its target`;
  }
  const point = COORDINATE_FLAGS.find((f) => hasFlag(args, f));
  if ((sub && COORDINATE_COMMANDS.has(sub)) || point) {
    return `agent-desktop ${sub ?? ""}${point ? ` ${point}` : ""} acts at a screen coordinate, so it hits whatever is under that point (another app's tab, a Slack window). Take a snapshot of the app and use \`click @<ref>\` instead`;
  }
  if (sub === "press") {
    if (flagValue(args, "--app") || flagValue(args, "--window-id")) return null;
    return "agent-desktop press needs a target app: pass `--app \"<app>\"` (or `--window-id <id>` from list-windows). Without one the keys go to whatever has focus, such as the owner's chat or another browser tab";
  }
  if (sub === "type") {
    if (first && /^@\S/.test(first)) return null;
    return "agent-desktop type needs an element ref from a snapshot as its first argument: `type @<ref> \"<text>\"`. Typing with no element sends the text to whatever has focus";
  }
  return null;
};

const live = (lock: DesktopLock | null, now: number, ttlMs: number): lock is DesktopLock =>
  lock !== null && now - lock.last < ttlMs;

/** Take (or keep) the screen for `me`, unless another live session has it. */
export const decideDesktopLock = (
  current: DesktopLock | null,
  me: string,
  action: string,
  now: number,
  ttlMs: number = DESKTOP_LOCK_TTL_MS,
): LockDecision => {
  if (live(current, now, ttlMs) && current.holder !== me) return { kind: "busy", lock: current };
  const since = live(current, now, ttlMs) ? current.since : now;
  return { kind: "take", lock: { holder: me, since, last: now, action } };
};

/** Whether `me` could act now - what a watch waits on. */
export const isDesktopFree = (
  current: DesktopLock | null,
  me: string,
  now: number,
  ttlMs: number = DESKTOP_LOCK_TTL_MS,
): boolean => !live(current, now, ttlMs) || current.holder === me;

const ago = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 90 ? `${s}s` : `${Math.round(s / 60)}m`;
};

/** What a refused session is told: who has it, and how to wait. */
export const busyMessage = (lock: DesktopLock, now: number, freeCommand: string, ttlMs: number = DESKTOP_LOCK_TTL_MS): string =>
  [
    `desktop busy: session ${lock.holder} is driving the screen (since ${ago(now - lock.since)} ago, last action ${ago(now - lock.last)} ago: ${lock.action})`,
    "do NOT open another window or click anyway - its clicks would land in yours",
    `wait for it: set a watch on \`${freeCommand}\` (exits 0 when the screen is yours), or tell that thread you are waiting`,
    `the lock lapses on its own after ${ago(ttlMs)} with no action`,
  ].join("\n");
