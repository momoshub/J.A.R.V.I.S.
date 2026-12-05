import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDashboard } from "../../src/infrastructure/dashboard/server.ts";
import { loadDashboardSecret } from "../../src/infrastructure/dashboard/secret.ts";
import { routeAuth } from "../../src/domain/dashboardAuth.ts";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createUserRepo } from "../../src/infrastructure/db/userRepo.ts";
import { createMessageRepo } from "../../src/infrastructure/db/messageRepo.ts";
import { createLearningsRepo } from "../../src/infrastructure/db/learningsRepo.ts";
import { createSettingsRepo } from "../../src/infrastructure/db/settingsRepo.ts";
import { loadBotProfile } from "../../src/application/botProfile.ts";

const ROOT = join(import.meta.dir, "..", "..");
const AUTH_SH = join(ROOT, "bin", "dashboard-auth.sh");
const OPEN_SH = join(ROOT, "bin", "dashboard-open.sh");

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "dash-auth-sh-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** Async on purpose: a spawnSync would block the event loop the in-process dashboard answers on. */
const run = async (cmd: string[], env: Record<string, string>) => {
  const p = Bun.spawn({ cmd, env: { PATH: process.env.PATH ?? "", ...env }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
};

const SECRET = "h".repeat(48);

describe("bin/dashboard-auth.sh (the host reads the secret file)", () => {
  test("the path comes from DASHBOARD_SECRET_PATH, then the checkout's .env, then the default under HOME", async () => {
    const home = tmp();
    const repo = tmp();
    expect((await run([AUTH_SH, "path"], { HOME: home, JARVIS_SOURCE_REPO: repo })).out.trim()).toBe(join(home, ".config/jarvis/dashboard-secret"));
    writeFileSync(join(repo, ".env"), 'DASHBOARD_SECRET_PATH="~/custom/dash"\n');
    expect((await run([AUTH_SH, "path"], { HOME: home, JARVIS_SOURCE_REPO: repo })).out.trim()).toBe(join(home, "custom/dash"));
    expect((await run([AUTH_SH, "path"], { HOME: home, JARVIS_SOURCE_REPO: repo, DASHBOARD_SECRET_PATH: "/x/y" })).out.trim()).toBe("/x/y");
  });

  test("the curl config carries the bearer header, and a missing or empty file is an error with no output", async () => {
    const home = tmp();
    const file = join(home, "s");
    writeFileSync(file, `${SECRET}\n`);
    const ok = await run([AUTH_SH, "curl-config"], { HOME: home, DASHBOARD_SECRET_PATH: file });
    expect(ok).toMatchObject({ code: 0, out: `header = "Authorization: Bearer ${SECRET}"\n` });
    const missing = await run([AUTH_SH, "curl-config"], { HOME: home, DASHBOARD_SECRET_PATH: join(home, "nope") });
    expect(missing.code).toBe(1);
    expect(missing.out).toBe("");
    expect(missing.err).toContain("missing or empty");
    writeFileSync(file, "\n");
    expect((await run([AUTH_SH, "curl-config"], { HOME: home, DASHBOARD_SECRET_PATH: file })).code).toBe(1);
  });

  test("bin/dashboard-open.sh --print puts the secret in the URL fragment, which no server ever sees", async () => {
    const home = tmp();
    const file = join(home, "s");
    writeFileSync(file, SECRET);
    const r = await run([OPEN_SH, "--print"], { HOME: home, DASHBOARD_SECRET_PATH: file, DASHBOARD_PORT: "2999" });
    expect(r).toMatchObject({ code: 0, out: `http://127.0.0.1:2999/#key=${SECRET}\n` });
    expect((await run([OPEN_SH, "--print"], { HOME: home, DASHBOARD_SECRET_PATH: join(home, "nope") })).code).toBe(1);
  });
});

describe("bin/dashboard-open.sh opening the browser", () => {
  test("the secret reaches osascript on stdin and is in no argv (a ps-polling sandboxed turn would read it)", async () => {
    const home = tmp();
    const shims = join(home, "shims");
    mkdirSync(shims);
    const file = join(home, "s");
    writeFileSync(file, SECRET);
    for (const tool of ["osascript", "open"]) {
      writeFileSync(join(shims, tool), `#!/usr/bin/env bash\necho "$*" > "${home}/${tool}.args"\ncat > "${home}/${tool}.stdin"\n`);
      chmodSync(join(shims, tool), 0o755);
    }
    const r = await run([OPEN_SH], { HOME: home, DASHBOARD_SECRET_PATH: file, DASHBOARD_PORT: "2999", PATH: `${shims}:${process.env.PATH ?? ""}` });
    expect(r.code).toBe(0);
    expect(readFileSync(join(home, "osascript.stdin"), "utf8")).toContain(`http://127.0.0.1:2999/#key=${SECRET}`);
    expect(readFileSync(join(home, "osascript.args"), "utf8")).not.toContain(SECRET);
    expect(existsSync(join(home, "open.args"))).toBe(false);
  });
});

describe("the helper path against a real dashboard server", () => {
  const boot = async (secretPath: string, restarted: string[]) => {
    const probe = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = probe.port ?? 0;
    probe.stop(true);
    const loaded = loadDashboardSecret(secretPath);
    const db = openDatabase(":memory:");
    const settings = createSettingsRepo(db);
    const dash = createDashboard(
      { port, ownerSlackId: "U0OWNER0001", model: "m", distDir: "/nonexistent", commandPrefix: "//b", slashCommand: "/b", ...(loaded.ok ? { secret: loaded.secret } : {}) },
      {
        users: createUserRepo(db),
        messages: createMessageRepo(db),
        learnings: createLearningsRepo(db),
        settings,
        clock: () => 1,
        profile: () => loadBotProfile(settings, { name: "T", thinkingLabels: ["t"] }),
        requestRestart: (r) => restarted.push(r),
      },
    );
    dash.start();
    return { port, stop: () => dash.stop() };
  };

  test("the secret the bot made is the one the helper sends: a signed restart lands, an unsigned one does not", async () => {
    const home = tmp();
    const secretPath = join(home, ".config", "jarvis", "dashboard-secret");
    const restarted: string[] = [];
    const { port, stop } = await boot(secretPath, restarted);
    try {
      const url = `http://127.0.0.1:${port}/api/restart`;
      const signed = await run(["bash", "-c", `. '${AUTH_SH}'; dashboard_curl_config | curl -s -K - -X POST -H 'content-type: application/json' -d '{"reason":"from the helper"}' '${url}'`], { HOME: home, DASHBOARD_SECRET_PATH: secretPath });
      expect(signed.out).toContain('"restarting":true');
      expect(restarted).toEqual(["from the helper"]);
      const unsigned = await run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "-X", "POST", "-d", "{}", url], {});
      expect(unsigned.out).toBe("401");
      expect(restarted).toHaveLength(1);
    } finally {
      stop();
    }
  });

  test("a ticket helper (no secret, a ticket) still reaches its route on the same server", async () => {
    const home = tmp();
    const { port, stop } = await boot(join(home, "s"), []);
    try {
      // no runCommand wired in this fixture: the route answers 503 itself, which a 401 would have pre-empted
      const r = await run(["curl", "-s", "-o", "/dev/null", "-w", "%{http_code}", "-X", "POST", "-H", "content-type: application/json", "-d", '{"ticket":"t","line":"ping"}', `http://127.0.0.1:${port}/api/commands/run`], {});
      expect(r.out).toBe("503");
    } finally {
      stop();
    }
  });
});

describe("guard: nothing a turn or worker runs calls an admin route without the secret", () => {
  const apiPaths = (text: string): string[] => [...text.matchAll(/\/api\/[a-z][a-z/-]*/g)].map((m) => m[0].replace(/\/+$/, ""));
  const read = (p: string): string => readFileSync(join(ROOT, p), "utf8");

  test("every dashboard path in the bin/ helpers, the shims, the prompt snippets and index.ts is a ticket route (or one the host signs)", async () => {
    const files = [
      ...readdirSync(join(ROOT, "bin")).filter((f) => f.endsWith(".sh") && !["grafana-get.sh", "jarvis-restart.sh"].includes(f)).map((f) => `bin/${f}`),
      ...readdirSync(join(ROOT, "bin", "sandbox-shims")).map((f) => `bin/sandbox-shims/${f}`),
      "src/domain/kitEvents.ts",
      "src/domain/personality.ts",
      "src/index.ts",
    ];
    const bad: string[] = [];
    for (const f of files) {
      // `/api/slack` alone is the base the slack helpers append `/proxy` and `/file` to
      for (const p of apiPaths(read(f))) if (p !== "/api/slack" && routeAuth("POST", p) === "secret") bad.push(`${f}: ${p}`);
    }
    expect(bad).toEqual([]);
  });

  test("the helper that does call an admin route (the restart) signs it through the host-side secret reader", async () => {
    const src = read("bin/jarvis-restart.sh");
    expect(src).toContain("/api/restart");
    expect(src).toContain("dashboard-auth.sh");
    // the secret rides on curl's stdin (`-K -`), never in argv; only an absent file may go unsigned (see jarvisRestart.test.ts)
    expect(src).toContain("curl_auth=(-K -)");
    expect(src).toContain("dashboard_curl_config");
    expect(src).toMatch(/curl .*curl_auth.*\/api\/restart/);
  });

  test("the prompt snippets that post a learning or a modal send the turn's ticket", async () => {
    for (const f of ["src/domain/kitEvents.ts", "src/domain/personality.ts"]) {
      const lines = read(f).split("\n").filter((l) => /curl .*\$\{(kit|learn)Url\}/.test(l));
      expect(lines.length).toBeGreaterThan(0);
      for (const l of lines) expect(l).toContain("X-Jarvis-Ticket");
    }
  });
});

