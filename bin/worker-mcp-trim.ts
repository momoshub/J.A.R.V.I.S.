#!/usr/bin/env bun
//
// Keeps the host's chosen MCP servers out of the Orca worker about to start in a
// folder (see src/domain/workerMcp.ts for why this is a file and not a flag).
//
//   worker-mcp-trim.ts                  the shared worker home: BOT_WORKER_HOME (WORKER_HOME_DIR)
//   worker-mcp-trim.ts --role <role>    that role's own home, $BOT_WORKER_HOME-<role>: the role's
//                                       tool rules (src/domain/workerRoles.ts) and the MCP exclusions,
//                                       the folder to start a writer, reviewer, verifier,
//                                       investigator or ui-tester in
//   worker-mcp-trim.ts <folder>         one checkout (fanout's own worktrees); with --role, that role
//
// Adds the servers named in BOT_WORKER_MCP_DENY (the bot's WORKER_MCP_DENY, comma
// separated) to `deniedMcpServers` in <folder>/.claude/settings.local.json and keeps
// the file out of git, and sets every turn ticket and the owner's id to "" in its
// `env` (WORKER_BLANKED_ENV in src/domain/workerRoles.ts: a worker must not use the
// tickets its terminal inherited, bug #108). It also writes today's model names there
// (src/domain/workerModels.ts), so a worker never runs on the model of an old terminal. Run it BEFORE the worker launches: a
// session reads the file once, at start. Safe to repeat. With the variable empty it
// excludes no server but still blanks the tickets, so a prompt can call it
// unconditionally. A settings file it cannot read as JSON is left alone (exit 1).
//
// With no argument the folder is the worker home, the one place every Orca worker
// starts: it is created, and registered with Orca as a plain folder when `orca repo
// list` does not know it (`--worktree path:` only takes folders Orca knows), so the
// trim never touches a folder a person works in.
//
// Exit: 0 done or nothing to do, 1 could not write or register, 2 usage.
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { logAndIgnore } from "../src/application/ignoredError.ts";
import {
  mergeDeniedServers,
  orcaRepoPaths,
  parseDenyList,
  WORKER_HOME_ENV,
  WORKER_MCP_DENY_ENV,
  WORKER_SETTINGS_PATH,
} from "../src/domain/workerMcp.ts";
import {
  applyRoleProfile,
  applyWorkerEnv,
  isWorkerRole,
  roleHomeDir,
  roleMcpDeny,
  WORKER_ROLE_MCP_DENY_ENV,
  WORKER_ROLES,
  type WorkerRole,
} from "../src/domain/workerRoles.ts";
import { readWorkerModels, workerModelsFile } from "../src/domain/workerModels.ts";

const git = (dir: string, ...args: string[]): { ok: boolean; out: string } => {
  const proc = Bun.spawnSync({ cmd: ["git", "-C", dir, ...args], stdout: "pipe", stderr: "pipe" });
  return { ok: proc.exitCode === 0, out: new TextDecoder().decode(proc.stdout).trim() };
};

/**
 * The file is host config, never something a worker should commit with `git add -A`.
 * The exclude list is the repository's own and shared by its worktrees, so it is one
 * line per folder; a folder that is not in a repository has nothing to exclude.
 */
const keepOutOfGit = (dir: string): void => {
  if (git(dir, "check-ignore", "-q", WORKER_SETTINGS_PATH).ok) return;
  const where = git(dir, "rev-parse", "--path-format=absolute", "--git-path", "info/exclude");
  if (!where.ok || !where.out) return;
  // The folder may be a subfolder of the repository, and the exclude list is anchored at its root.
  const prefix = git(dir, "rev-parse", "--show-prefix");
  if (!prefix.ok) return;
  const line = `/${prefix.out}${WORKER_SETTINGS_PATH}`;
  try {
    mkdirSync(dirname(where.out), { recursive: true });
    const have = existsSync(where.out) ? readFileSync(where.out, "utf8") : "";
    writeFileSync(where.out, `${have}${have === "" || have.endsWith("\n") ? "" : "\n"}${line}\n`);
  } catch (e) {
    logAndIgnore("add the worker settings file to the git exclude list")(e);
  }
};

const orca = (...args: string[]): { ok: boolean; out: string; err: string } => {
  try {
    const proc = Bun.spawnSync({ cmd: ["orca", ...args], stdout: "pipe", stderr: "pipe" });
    const text = (b: Uint8Array): string => new TextDecoder().decode(b).trim();
    return { ok: proc.exitCode === 0, out: text(proc.stdout), err: text(proc.stderr) };
  } catch (e) {
    return { ok: false, out: "", err: e instanceof Error ? e.message : String(e) };
  }
};

const canonical = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/** Makes sure Orca knows the folder, so `--worktree path:<folder>` is accepted. Returns an error text. */
const registerWithOrca = (dir: string): string | undefined => {
  const listed = orca("repo", "list", "--json");
  if (!listed.ok) return `orca repo list failed (is Orca running? \`orca open\`): ${listed.err || listed.out}`;
  let parsed: unknown;
  try {
    parsed = JSON.parse(listed.out);
  } catch {
    return "orca repo list did not return JSON";
  }
  const want = canonical(dir);
  if (orcaRepoPaths(parsed).some((p) => canonical(p) === want)) return undefined;
  const added = orca("repo", "add", "--path", dir, "--kind", "folder", "--json");
  return added.ok ? undefined : `orca repo add failed: ${added.err || added.out}`;
};

/** What the bot last wrote about today's models (src/domain/workerModels.ts), or nothing: the worker then keeps what it inherits. */
const currentModels = (): Record<string, string> => {
  const home = process.env[WORKER_HOME_ENV];
  const file = home ? workerModelsFile(resolve(home)) : "";
  try {
    return file && existsSync(file) ? readWorkerModels(readFileSync(file, "utf8")) : {};
  } catch (e) {
    return logAndIgnore("read the worker models file", {})(e);
  }
};

/**
 * Writes the exclusions (and, for a role, its tool rules) into the folder's settings file.
 * Returns an exit code and says what it did.
 */
const trimFolder = (dir: string, names: readonly string[], role?: WorkerRole): number => {
  const file = join(dir, WORKER_SETTINGS_PATH);
  const before = existsSync(file) ? readFileSync(file, "utf8") : undefined;
  const merged = mergeDeniedServers(before, names);
  if (!merged.ok) {
    console.error(`worker-mcp-trim: ${file}: ${merged.error}`);
    return 1;
  }
  const models = currentModels();
  // Every worker folder blanks the turn tickets it would inherit (bug #108), a role home with its tool rules.
  const profiled = role ? applyRoleProfile(merged.text, role, { home: canonical(dir), repo: canonical(resolve(import.meta.dir, "..")) }, models) : applyWorkerEnv(merged.text, models);
  if (!profiled.ok) {
    console.error(`worker-mcp-trim: ${file}: ${profiled.error}`);
    return 1;
  }
  const text = profiled.text;
  const changed = before === undefined || text !== before;
  if (changed) {
    try {
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, text);
    } catch (e) {
      console.error(`worker-mcp-trim: cannot write ${file}: ${e instanceof Error ? e.message : String(e)}`);
      return 1;
    }
  }
  keepOutOfGit(dir);
  const what = [
    merged.added.length ? `${merged.added.length} MCP server${merged.added.length === 1 ? "" : "s"} excluded` : "",
    role ? `${role} tool rules set` : "turn tickets blanked",
  ].filter(Boolean).join(", ");
  const settled = role ? `already up to date (${what})` : `already excludes all ${names.length} and blanks the turn tickets`;
  console.log(`worker-mcp-trim: ${file}: ${changed ? what : settled}, start the worker now`);
  return 0;
};

const usage = `usage: worker-mcp-trim.ts [--role ${WORKER_ROLES.join("|")}] [<folder>]`;

const main = (): number => {
  const args = process.argv.slice(2);
  let role: WorkerRole | undefined;
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    const value = a === "--role" ? args[++i] : a.startsWith("--role=") ? a.slice("--role=".length) : undefined;
    if (a === "--role" || a.startsWith("--role=")) {
      if (!isWorkerRole(value)) {
        console.error(`worker-mcp-trim: --role must be one of ${WORKER_ROLES.join(", ")}\n${usage}`);
        return 2;
      }
      role = value;
    } else rest.push(a);
  }
  if (rest.length > 1) {
    console.error(usage);
    return 2;
  }
  const all = parseDenyList(process.env[WORKER_MCP_DENY_ENV]);
  const names = role ? roleMcpDeny(all, process.env[WORKER_ROLE_MCP_DENY_ENV], role) : all;
  const arg = rest[0];
  if (arg) {
    const dir = resolve(arg);
    if (!existsSync(dir) || !statSync(dir).isDirectory()) {
      console.error(`worker-mcp-trim: ${dir} is not a folder`);
      return 1;
    }
    return trimFolder(dir, names, role);
  }
  const home = process.env[WORKER_HOME_ENV];
  if (!home) {
    console.error(`worker-mcp-trim: no folder given and ${WORKER_HOME_ENV} is not set`);
    return 2;
  }
  const dir = resolve(role ? roleHomeDir(home, role) : home);
  try {
    mkdirSync(dir, { recursive: true });
  } catch (e) {
    console.error(`worker-mcp-trim: cannot create ${dir}: ${e instanceof Error ? e.message : String(e)}`);
    return 1;
  }
  // Trim even when registering fails, so a retry only has the registration left to do.
  const trimmed = trimFolder(dir, names, role);
  const failed = registerWithOrca(dir);
  if (failed) {
    console.error(`worker-mcp-trim: ${dir}: ${failed}`);
    return 1;
  }
  if (trimmed === 0) console.log(`worker-mcp-trim: worker home ${dir} is ready: start the worker with --worktree path:${dir}`);
  return trimmed;
};

process.exit(main());
