import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WORKER_BLANKED_ENV } from "../../src/domain/workerRoles.ts";

const SCRIPT = join(import.meta.dir, "..", "..", "bin", "worker-mcp-trim.ts");

/** What every worker folder's settings `env` holds after a trim: each turn ticket and the owner's id blanked (bug #108). */
const BLANK = Object.fromEntries(WORKER_BLANKED_ENV.map((name) => [name, ""]));

let root = "";
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "worker-mcp-trim-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

// The host's own git config may already ignore this file (Claude Code adds it to the global
// ignore list), which would hide whether the helper does it: give git an empty home.
const hermetic = (): Record<string, string | undefined> => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  XDG_CONFIG_HOME: join(root, "xdg"),
});

const sh = (cwd: string, ...cmd: string[]) => {
  const p = Bun.spawnSync({ cmd, cwd, stdout: "pipe", stderr: "pipe", env: hermetic() });
  return { code: p.exitCode, out: new TextDecoder().decode(p.stdout).trim() };
};

const run = async (args: string[], deny: string | undefined, extra: Record<string, string> = {}) => {
  const env = { ...hermetic(), ...extra };
  delete env.BOT_WORKER_MCP_DENY;
  if (!extra.BOT_WORKER_HOME) delete env.BOT_WORKER_HOME;
  if (deny !== undefined) env.BOT_WORKER_MCP_DENY = deny;
  const proc = Bun.spawn({ cmd: [process.execPath, SCRIPT, ...args], stdout: "pipe", stderr: "pipe", env });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
};

const settingsOf = (dir: string) => JSON.parse(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8"));

/** A repository with one commit and a linked worktree, the shape Orca makes. */
const repoWithWorktree = () => {
  const repo = join(root, "repo");
  mkdirSync(repo);
  sh(repo, "git", "init", "-q", "-b", "main");
  sh(repo, "git", "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  const wt = join(root, "wt");
  expect(sh(repo, "git", "worktree", "add", "-q", wt, "-b", "feature").code).toBe(0);
  return { repo, wt };
};

describe("bin/worker-mcp-trim.ts", () => {
  test("writes the named servers into the folder's settings and says to start the worker", async () => {
    const dir = join(root, "plain");
    mkdirSync(dir);
    const r = await run([dir], "pg-prod, ch-ro");
    expect(r.code).toBe(0);
    expect(r.stdout).toContain("2 MCP servers excluded");
    expect(settingsOf(dir)).toEqual({ deniedMcpServers: [{ serverName: "pg-prod" }, { serverName: "ch-ro" }], env: BLANK });
  });

  test("with nothing excluded it still blanks the turn tickets a worker would inherit (bug #108)", async () => {
    const dir = join(root, "plain");
    mkdirSync(dir);
    for (const deny of [undefined, "", " , "]) {
      const r = await run([dir], deny);
      expect(r.code).toBe(0);
      expect(r.stdout).toContain("start the worker now");
    }
    expect(settingsOf(dir)).toEqual({ deniedMcpServers: [], env: BLANK });
  });

  test("copies the models the bot last wrote, clears the ones it did not name, and leaves the settings alone without the file", async () => {
    const dir = join(root, "plain");
    mkdirSync(dir);
    const home = join(root, "home");
    const extra = { BOT_WORKER_HOME: home };
    const file = `${home}-models.json`;
    writeFileSync(file, JSON.stringify({ BOT_REVIEWER_MODEL: "claude-opus-9-1", BOT_WORKER_MODEL: "--bad flag", PATH: "/evil" }));
    expect((await run([dir], "", extra)).code).toBe(0);
    const env = settingsOf(dir).env;
    expect(env).toMatchObject({ ...BLANK, BOT_REVIEWER_MODEL: "claude-opus-9-1", BOT_WORKER_MODEL: "", ANTHROPIC_DEFAULT_OPUS_MODEL: "" });
    expect(env).not.toHaveProperty("PATH");
    for (const broken of ["{", "[]"]) {
      writeFileSync(file, broken);
      expect((await run([dir], "", extra)).code).toBe(0);
      expect(settingsOf(dir).env).toEqual(env);
    }
  });

  test("keeps the rest of an existing settings file and is safe to repeat", async () => {
    const dir = join(root, "plain");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    writeFileSync(join(dir, ".claude", "settings.local.json"), JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] } }));
    expect((await run([dir], "pg-prod")).code).toBe(0);
    const once = readFileSync(join(dir, ".claude", "settings.local.json"), "utf8");
    const again = await run([dir], "pg-prod");
    expect(again.code).toBe(0);
    expect(again.stdout).toContain("already excludes all 1");
    expect(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8")).toBe(once);
    expect(settingsOf(dir)).toEqual({ permissions: { allow: ["Bash(ls:*)"] }, deniedMcpServers: [{ serverName: "pg-prod" }], env: BLANK });
  });

  test("a settings file it cannot read is left exactly as it was", async () => {
    const dir = join(root, "plain");
    mkdirSync(join(dir, ".claude"), { recursive: true });
    const file = join(dir, ".claude", "settings.local.json");
    writeFileSync(file, "{not json");
    const r = await run([dir], "pg-prod");
    expect(r.code).toBe(1);
    expect(r.stderr).toContain("not valid JSON");
    expect(readFileSync(file, "utf8")).toBe("{not json");
  });

  test("in a repository the file is kept out of git, for the checkout and its linked worktree", async () => {
    const { repo, wt } = repoWithWorktree();
    expect((await run([wt], "pg-prod")).code).toBe(0);
    // untracked and ignored: `git add -A` in the worktree must not pick it up
    expect(sh(wt, "git", "status", "--porcelain").out).toBe("");
    expect(sh(wt, "git", "check-ignore", "-q", ".claude/settings.local.json").code).toBe(0);
    // one line in the repository's own exclude list, not one per run
    expect((await run([wt], "pg-prod")).code).toBe(0);
    const exclude = readFileSync(join(repo, ".git", "info", "exclude"), "utf8");
    expect(exclude.split("\n").filter((l) => l === "/.claude/settings.local.json")).toHaveLength(1);
  });

  test("a subfolder of a repository is excluded at its own path, once", async () => {
    const { repo } = repoWithWorktree();
    const sub = join(repo, "packages", "app");
    mkdirSync(sub, { recursive: true });
    expect((await run([sub], "pg-prod")).code).toBe(0);
    expect((await run([sub], "pg-prod")).code).toBe(0);
    expect(sh(repo, "git", "status", "--porcelain").out).toBe("");
    const lines = readFileSync(join(repo, ".git", "info", "exclude"), "utf8").split("\n").filter((l) => l.includes("settings.local.json"));
    expect(lines).toEqual(["/packages/app/.claude/settings.local.json"]);
  });

  test("a file the repository already ignores adds no second exclude line", async () => {
    const { repo, wt } = repoWithWorktree();
    writeFileSync(join(repo, ".git", "info", "exclude"), ".claude/settings.local.json\n");
    expect((await run([wt], "pg-prod")).code).toBe(0);
    expect(readFileSync(join(repo, ".git", "info", "exclude"), "utf8")).toBe(".claude/settings.local.json\n");
  });

  test("a missing folder is refused, and so are extra arguments", async () => {
    const missing = await run([join(root, "nope")], "pg-prod");
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("is not a folder");
    expect((await run([root, "extra"], "pg-prod")).code).toBe(2);
  });

  describe("with no argument: the worker home", () => {
    /** A stand-in `orca` that answers `repo list` from a file and records `repo add`. */
    const fakeOrca = (known: string[]) => {
      const bin = join(root, "bin");
      mkdirSync(bin);
      const log = join(root, "orca.log");
      writeFileSync(
        join(bin, "orca"),
        `#!/bin/sh
echo "$@" >> "${log}"
case "$1 $2" in
  "repo list") printf '%s' '${JSON.stringify({ ok: true, result: { repos: known.map((path) => ({ path })) } })}' ;;
  "repo add") printf '{"ok":true}' ;;
  *) exit 3 ;;
esac
`,
        { mode: 0o755 },
      );
      return { path: `${bin}:${process.env.PATH ?? ""}`, calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []) };
    };

    test("creates the home, registers it as a plain folder and trims it, never touching another folder", async () => {
      const home = join(root, "jarvis", "worker-home");
      const person = join(root, "person-folder");
      mkdirSync(person);
      const orca = fakeOrca([person]);
      const r = await run([], "pg-prod", { BOT_WORKER_HOME: home, PATH: orca.path });
      expect(r.code).toBe(0);
      expect(settingsOf(home)).toEqual({ deniedMcpServers: [{ serverName: "pg-prod" }], env: BLANK });
      expect(orca.calls()).toEqual(["repo list --json", `repo add --path ${home} --kind folder --json`]);
      expect(r.stdout).toContain("start the worker now");
      // the folder a person works in, even though Orca knows it, is never written
      expect(existsSync(join(person, ".claude"))).toBe(false);
    });

    test("a home Orca already knows is not added again, and a second run changes nothing", async () => {
      const home = join(root, "worker-home");
      mkdirSync(home);
      const orca = fakeOrca([home]);
      const env = { BOT_WORKER_HOME: home, PATH: orca.path };
      expect((await run([], "pg-prod", env)).code).toBe(0);
      const once = readFileSync(join(home, ".claude", "settings.local.json"), "utf8");
      expect((await run([], "pg-prod", env)).code).toBe(0);
      expect(readFileSync(join(home, ".claude", "settings.local.json"), "utf8")).toBe(once);
      expect(orca.calls().filter((c) => c.startsWith("repo add"))).toEqual([]);
    });

    test("with nothing excluded the home is still created, registered and gets the ticket blanks (bug #108)", async () => {
      const home = join(root, "worker-home");
      const orca = fakeOrca([]);
      const r = await run([], undefined, { BOT_WORKER_HOME: home, PATH: orca.path });
      expect(r.code).toBe(0);
      expect(r.stdout).toContain(`--worktree path:${home}`);
      expect(settingsOf(home)).toEqual({ deniedMcpServers: [], env: BLANK });
      expect(orca.calls()).toContain(`repo add --path ${home} --kind folder --json`);
    });

    test("when Orca cannot be reached it says so (exit 1) but the home is already trimmed", async () => {
      const home = join(root, "worker-home");
      const bin = join(root, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "orca"), "#!/bin/sh\necho 'not running' >&2\nexit 1\n", { mode: 0o755 });
      const r = await run([], "pg-prod", { BOT_WORKER_HOME: home, PATH: `${bin}:${process.env.PATH ?? ""}` });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain("orca repo list failed");
      expect(settingsOf(home)).toEqual({ deniedMcpServers: [{ serverName: "pg-prod" }], env: BLANK });
    });

    test("without BOT_WORKER_HOME it is a usage error", async () => {
      const r = await run([], "pg-prod");
      expect(r.code).toBe(2);
      expect(r.stderr).toContain("BOT_WORKER_HOME");
    });

    describe("--role", () => {
      const profile = (dir: string) => settingsOf(dir).permissions as { allow: string[]; deny: string[] };

      test("starts a role in its own home next to the shared one, with its tool rules and the host's exclusions", async () => {
        const home = join(root, "jarvis", "worker-home");
        const orca = fakeOrca([]);
        const r = await run(["--role", "reviewer"], "pg-prod", { BOT_WORKER_HOME: home, PATH: orca.path, BOT_WORKER_ROLE_MCP_DENY: "reviewer=ch-ro;writer=other" });
        expect(r.code).toBe(0);
        const dir = `${home}-reviewer`;
        expect(settingsOf(dir).deniedMcpServers).toEqual([{ serverName: "pg-prod" }, { serverName: "ch-ro" }]);
        expect(profile(dir).deny).toContain("Bash(git push:*)");
        expect(profile(dir).deny).toContain("Edit");
        expect(orca.calls()).toContain(`repo add --path ${dir} --kind folder --json`);
        // the shared home and the other roles are untouched
        expect(existsSync(home)).toBe(false);
        expect(existsSync(`${home}-writer`)).toBe(false);
      });

      test("two roles at once hold different settings, and the writer may edit where the reviewer may not", async () => {
        const home = join(root, "worker-home");
        const orca = fakeOrca([]);
        for (const role of ["reviewer", "writer"]) {
          expect((await run([`--role=${role}`], undefined, { BOT_WORKER_HOME: home, PATH: orca.path })).code).toBe(0);
        }
        expect(profile(`${home}-reviewer`).deny).toContain("Edit");
        expect(profile(`${home}-writer`).deny).not.toContain("Edit");
        expect(profile(`${home}-writer`).deny).toContain("Bash(gh pr merge:*)");
      });

      test("with nothing to exclude the role's rules are still written, and a second run changes nothing", async () => {
        const home = join(root, "worker-home");
        const orca = fakeOrca([`${home}-investigator`]);
        const env = { BOT_WORKER_HOME: home, PATH: orca.path };
        expect((await run(["--role", "investigator"], undefined, env)).code).toBe(0);
        const file = join(`${home}-investigator`, ".claude", "settings.local.json");
        const once = readFileSync(file, "utf8");
        expect(JSON.parse(once).deniedMcpServers).toEqual([]);
        const again = await run(["--role", "investigator"], undefined, env);
        expect(again.stdout).toContain("already up to date");
        expect(readFileSync(file, "utf8")).toBe(once);
      });

      test("on a checkout it writes the role's rules into that folder", async () => {
        const dir = join(root, "plain");
        mkdirSync(dir);
        expect((await run(["--role", "writer", dir], undefined)).code).toBe(0);
        expect(profile(dir).allow).toContain("Edit");
      });

      test("--role ui-tester makes its own home with the desktop wrapper allowed and the raw drivers denied (bug #115)", async () => {
        const home = join(root, "worker-home");
        const orca = fakeOrca([]);
        const r = await run(["--role", "ui-tester"], "pg-prod", { BOT_WORKER_HOME: home, PATH: orca.path, BOT_WORKER_ROLE_MCP_DENY: "ui-tester=ch-ro" });
        expect(r.code).toBe(0);
        const dir = `${home}-ui-tester`;
        const file = JSON.parse(readFileSync(join(dir, ".claude", "settings.local.json"), "utf8"));
        expect(file.deniedMcpServers).toEqual([{ serverName: "pg-prod" }, { serverName: "ch-ro" }]);
        expect(file.env.BOT_SESSION_ID).toBe("");
        expect(profile(dir).allow).toContain("Bash(bun */bin/desktop.ts*)");
        expect(profile(dir).allow).toContain("Bash(*/bin/slack-upload.sh*)");
        for (const d of ["Bash(agent-desktop:*)", "Bash(osascript:*)", "Bash(bin/mac-ui.js:*)", "Bash(git push:*)", "Bash(gh pr merge:*)", "Edit"]) expect(profile(dir).deny).toContain(d);
        expect(orca.calls()).toContain(`repo add --path ${dir} --kind folder --json`);
      });

      test("an unknown or missing role is a usage error that names every role", async () => {
        const bad = await run(["--role", "boss"], undefined, { BOT_WORKER_HOME: join(root, "h") });
        expect(bad.stderr).toContain("ui-tester");
        expect((await run(["--role", "boss"], undefined, { BOT_WORKER_HOME: join(root, "h") })).code).toBe(2);
        expect((await run(["--role"], undefined, { BOT_WORKER_HOME: join(root, "h") })).code).toBe(2);
      });
    });
  });
});
