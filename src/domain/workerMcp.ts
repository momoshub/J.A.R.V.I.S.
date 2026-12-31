/**
 * Keeping the host's MCP servers out of Orca workers.
 *
 * Every `claude` session loads every user-scope server in `~/.claude.json`, and
 * a stdio one is a process (or three) per session. An Orca worker is a full
 * session that almost never needs a database server, so a batch of workers
 * multiplied them: 17 sessions held about 1.3GB and pushed the host into swap.
 *
 * Orca gives no per-launch way in: `worker-start` and `worktree create` take no
 * extra agent arguments, settings file or environment (only `automations` do).
 * What a session does read at start is the project settings of its working
 * directory, and `deniedMcpServers` in `.claude/settings.local.json` there
 * keeps a named server from starting (checked on 2.1.285: the file written
 * before the launch removes the stdio servers, the same file written after the
 * session started changes nothing). So the exclusion is a file written into
 * the folder just before a worker starts in it, by `bin/worker-mcp-trim.ts`,
 * and the prompts that start workers say to run it first.
 *
 * That file is the folder's, so it must be a folder only workers use: trimming
 * the owner's own `~/Workspaces` would strip the same servers from their own
 * sessions there. Workers therefore start in a dedicated folder, the worker home
 * (`WORKER_HOME_DIR`, default `~/.jarvis/worker-home`), which the helper creates,
 * registers with Orca as a plain folder (`--worktree path:` only takes folders
 * Orca knows) and trims. A worker that changes code cuts its own
 * `git worktree add` from the real repository, by absolute path.
 *
 * The names come from `WORKER_MCP_DENY`; empty keeps every server, as before. A role's own
 * home (`workerRoles.ts`) gets the same exclusions plus the tool rules of its role.
 */

import { WORKER_REPORT_BRIEF_LINE, WORKER_REPORT_FENCE } from "./workerReport.ts";
import { WORKER_ROLE_MCP_DENY_ENV } from "./workerRoles.ts";

/** Env var a turn carries with the excluded server names, comma separated. */
export const WORKER_MCP_DENY_ENV = "BOT_WORKER_MCP_DENY";
/** Env var a turn carries with the path of the helper that writes the exclusion. */
export const WORKER_MCP_TRIM_ENV = "BOT_WORKER_MCP_TRIM";
/** Env var a turn carries with the worker home, the folder every Orca worker starts in. */
export const WORKER_HOME_ENV = "BOT_WORKER_HOME";
/** Env var a turn carries with the path of the helper that starts the Orca app with no turn environment. */
export const ORCA_LAUNCH_ENV = "BOT_ORCA_LAUNCH";
/** The project settings file a session reads from its working directory, never committed. */
export const WORKER_SETTINGS_PATH = ".claude/settings.local.json";

/**
 * Every worker inherits the Orca app's own environment (bug #108), so an app a turn
 * starts hands that turn's tickets to each worker for as long as it runs. The tool
 * policy denies the usual `open` forms (`ORCA_APP_LAUNCH_DENY`); this covers the rest,
 * a script included, and names the one way to start it.
 */
export const ORCA_LAUNCH_RULE = `Never start or relaunch the Orca app itself from a turn, by hand or inside a script you run (an upgrade ending in \`open -a Orca\`): every worker inherits the app's environment, this turn's tickets included. When it has to be started, quit it and run \`"$${ORCA_LAUNCH_ENV}"\`, which starts it with no turn environment`;

/**
 * The sentence every prompt that starts an Orca worker carries. The order is the
 * point: the file is read when the session starts, so a worker started first and
 * trimmed after keeps every server. The folder is the worker home, never a folder
 * the owner works in, because the trim leaves its file there.
 */
export const WORKER_MCP_TRIM_RULE = `Workers run in their own folder, never in \`~/Workspaces\` or any folder a person works in (the MCP exclusion below is written into the folder and would strip those servers from the person's own sessions there). Each worker has a role (\`writer\`, \`reviewer\`, \`verifier\`, \`investigator\` or \`ui-tester\`) and each role its own folder, because the tools a role may use are written into the folder too and workers of different roles run at the same time. Before the worker starts, run \`"$${WORKER_MCP_TRIM_ENV}" --role <role>\`: it creates the role's worker home (\`$${WORKER_HOME_ENV}-<role>\`), registers it with Orca if missing and writes the role's tool rules (a reviewer or investigator cannot edit, push or merge, a writer cannot merge by hand, a ui-tester is read-only and drives the screen only through \`bin/desktop.ts\`) and the host's MCP exclusions into its \`${WORKER_SETTINGS_PATH}\`, which a session reads only when it starts, so it must come before the launch, never after. Then start the worker with \`--worktree path:$${WORKER_HOME_ENV}-<role>\`, and put absolute paths in its brief: it is not inside the repository, so a worker that changes code cuts its own \`git worktree add <abs path> -b <branch> origin/<base>\` from the real repository. Its brief ends by telling it to finish its report with the fenced \`${WORKER_REPORT_FENCE}\` block (${WORKER_REPORT_BRIEF_LINE}), keeping the \`VERDICT:\` line a reviewer or verifier posts. ${ORCA_LAUNCH_RULE}`;

/**
 * Fanout gives each worker its own checkout of the repository instead, so the exclusion goes
 * into that checkout (excluded from git there) rather than into the worker home.
 */
export const WORKER_CHECKOUT_TRIM_RULE = `Before the worker starts, run \`"$${WORKER_MCP_TRIM_ENV}" <worktree path>\`: it writes the host's MCP exclusions into that checkout's \`${WORKER_SETTINGS_PATH}\` (kept out of git), which a session reads only when it starts, so it must come before the launch, never after. With no exclusion it still blanks the turn tickets the worker would inherit, so run it every time. Never start a worker in a new worktree in one step (\`--worktree new-child\`, \`worktree create --agent\`): the agent would be running before the file exists. ${ORCA_LAUNCH_RULE}`;

/** Server names from a comma list, trimmed, without blanks or repeats. */
export const parseDenyList = (raw: string | undefined): string[] => [
  ...new Set(
    (raw ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean),
  ),
];

/** The environment a turn gets: the names to exclude, the helper that applies them and the worker home. */
export const workerMcpEnv = (
  deny: readonly string[],
  trimScript: string,
  workerHome: string,
  roleDeny = "",
): Record<string, string> => ({
  [WORKER_MCP_DENY_ENV]: deny.join(","),
  [WORKER_MCP_TRIM_ENV]: trimScript,
  [WORKER_HOME_ENV]: workerHome,
  [WORKER_ROLE_MCP_DENY_ENV]: roleDeny,
});

/** The paths `orca repo list --json` reports, or none when the output is not that shape. */
export const orcaRepoPaths = (listJson: unknown): string[] => {
  const repos = asRecord(asRecord(listJson)?.result)?.repos;
  if (!Array.isArray(repos)) return [];
  return repos.map((r) => asRecord(r)?.path).filter((p): p is string => typeof p === "string");
};

export type MergeResult =
  | { ok: true; text: string; added: string[]; changed: boolean }
  | { ok: false; error: string };

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

const nameOf = (entry: unknown): string | undefined => {
  const name = asRecord(entry)?.serverName;
  return typeof name === "string" ? name : undefined;
};

/**
 * `existing` (the text of a settings file, or nothing) with `names` added to its
 * `deniedMcpServers`. Everything else in the file stays as it is, an entry already
 * there (by name or by another shape, e.g. a url) is never duplicated or dropped, and
 * a file that is not a settings object is refused rather than overwritten.
 */
export const mergeDeniedServers = (existing: string | undefined, names: readonly string[]): MergeResult => {
  let settings: Record<string, unknown> = {};
  if (existing !== undefined && existing.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      return { ok: false, error: "the settings file is not valid JSON; fix or remove it by hand" };
    }
    const record = asRecord(parsed);
    if (!record) return { ok: false, error: "the settings file is not a JSON object; fix or remove it by hand" };
    settings = record;
  }
  const current = settings.deniedMcpServers;
  if (current !== undefined && !Array.isArray(current)) {
    return { ok: false, error: "`deniedMcpServers` in the settings file is not a list; fix it by hand" };
  }
  const entries: unknown[] = current ?? [];
  const have = new Set(entries.map(nameOf).filter((n): n is string => n !== undefined));
  const added = names.filter((n) => !have.has(n));
  if (added.length === 0 && existing !== undefined && existing.trim() !== "") {
    return { ok: true, text: existing, added, changed: false };
  }
  const next = { ...settings, deniedMcpServers: [...entries, ...added.map((serverName) => ({ serverName }))] };
  return { ok: true, text: `${JSON.stringify(next, null, 2)}\n`, added, changed: true };
};
