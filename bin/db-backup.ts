#!/usr/bin/env bun
//
// Snapshot the live database into a backup folder.
//
//   db-backup.ts [--keep N] [--commit]
//
// The live database sits outside the git checkout (DATABASE_PATH), so git no
// longer holds a copy of it. This is the copy: a consistent `VACUUM INTO`
// snapshot, safe while the bot is running, as `<name>-<UTC stamp>.db` in
// DATABASE_BACKUP_DIR (default `~/.jarvis/backups`). `--keep N` (default 14)
// prunes the oldest beyond N. `--commit` also commits the folder when it is a
// git repository of its own - point DATABASE_BACKUP_DIR at a private clone to
// keep the old "database in git" property without the live file ever being in
// a checkout someone stashes.
// Run it from cron or launchd (docs/owner-setup.md, "Database location and backups").
// @feature database backup | writes a consistent snapshot of the live database to the backup folder while the bot runs, and prunes old ones (--keep, default 14) | more: docs/owner-setup.md | off: nothing runs it by itself, the host schedules it | find: snapshot, restore, sqlite, copy, cron
import { existsSync, readdirSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { loadConfig } from "../src/config/env.ts";
import { expandHome } from "../src/domain/dbPath.ts";
import { snapshotDatabase } from "../src/infrastructure/db/location.ts";

const args = process.argv.slice(2);
const keepAt = args.indexOf("--keep");
const keep = keepAt >= 0 ? Number(args[keepAt + 1]) : 14;
if (!Number.isInteger(keep) || keep < 1) {
  console.error("--keep needs a whole number of 1 or more");
  process.exit(2);
}

const config = loadConfig();
const dir = expandHome((process.env.DATABASE_BACKUP_DIR ?? "").trim() || "~/.jarvis/backups");
const stamp = new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "Z");

const src = config.databasePath;
if (!existsSync(src)) {
  console.error("no database found to back up");
  process.exit(1);
}

const name = basename(src, ".db");
const dest = join(dir, `${name}-${stamp}.db`);
snapshotDatabase(src, dest);
console.log(`backed up ${src} -> ${dest}`);
const mine = readdirSync(dir)
  .filter((f) => f.startsWith(`${name}-`) && f.endsWith(".db"))
  .sort();
for (const old of mine.slice(0, Math.max(0, mine.length - keep))) rmSync(join(dir, old));

if (args.includes("--commit") && existsSync(join(dir, ".git"))) {
  const git = (...a: string[]) => Bun.spawnSync(["git", "-C", dir, ...a]);
  git("add", "-A");
  const res = git("commit", "-m", `db backup ${stamp}`);
  console.log(res.exitCode === 0 ? "committed" : "nothing to commit");
}
