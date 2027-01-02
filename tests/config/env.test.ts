import { describe, expect, test } from "bun:test";
import { homedir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config/env.ts";

const base = {
  SLACK_BOT_TOKEN: "xoxb-x",
  SLACK_APP_TOKEN: "xapp-x",
  ANTHROPIC_API_KEY: "sk-x",
  OWNER_SLACK_ID: "U0OWNER0001",
};

describe("loadConfig: the merge gate's app-only verdicts", () => {
  test("app verdicts default off", () => {
    expect(loadConfig(base).githubApp.mergeGate.appVerdicts).toBe(false);
  });
  test("MERGE_GATE_ROLE_TICKETS is off by default and read when on", () => {
    expect(loadConfig(base).githubApp.mergeGate.roleTickets).toBe(false);
    expect(loadConfig({ ...base, MERGE_GATE_ROLE_TICKETS: "on" }).githubApp.mergeGate.roleTickets).toBe(true);
    expect(() => loadConfig({ ...base, MERGE_GATE_ROLE_TICKETS: "yes" })).toThrow("MERGE_GATE_ROLE_TICKETS");
  });
  test("MERGE_GATE_APP_VERDICTS=on refuses to start without MERGE_GATE_ROLE_TICKETS=on", () => {
    expect(() => loadConfig({ ...base, MERGE_GATE_APP_VERDICTS: "on" })).toThrow("MERGE_GATE_ROLE_TICKETS");
    expect(loadConfig({ ...base, MERGE_GATE_APP_VERDICTS: "on", MERGE_GATE_ROLE_TICKETS: "on" }).githubApp.mergeGate.appVerdicts).toBe(true);
  });
});

describe("loadConfig: the model catalog", () => {
  const cli = { ...base, LLM_PROVIDER: "claude-cli" };
  const of = (over: Record<string, string> = {}) => loadConfig({ ...cli, ...over }).modelCatalog;
  test("on and daily by default; off is the kill switch, and only claude-cli has it", () => {
    expect(of()).toEqual({ enabled: true, refreshMs: 24 * 3_600_000, operator: {} });
    expect(of({ MODEL_CATALOG: "off" }).enabled).toBe(false);
    expect(loadConfig({ ...base, LLM_PROVIDER: "anthropic" }).modelCatalog.enabled).toBe(false);
    expect(() => of({ MODEL_CATALOG: "maybe" })).toThrow("MODEL_CATALOG");
  });
  test("the interval is in hours, blank is the default, out of range is refused", () => {
    expect(of({ MODEL_CATALOG_REFRESH_HOURS: "6" }).refreshMs).toBe(6 * 3_600_000);
    expect(of({ MODEL_CATALOG_REFRESH_HOURS: " " }).refreshMs).toBe(24 * 3_600_000);
    for (const bad of ["0", "721", "1.5", "x"]) expect(() => of({ MODEL_CATALOG_REFRESH_HOURS: bad })).toThrow("MODEL_CATALOG_REFRESH_HOURS");
  });
  test("the operator's own alias variable is read, one the bot put there is not", () => {
    expect(of({ ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5" }).operator).toEqual({ opus: "claude-opus-5-5" });
    expect(of({ ANTHROPIC_DEFAULT_OPUS_MODEL: "claude-opus-5-5", BOT_MODEL_DEFAULTS: "opus" }).operator).toEqual({});
  });
});

describe("loadConfig: the auto-compact point", () => {
  test("defaults to 200k tokens, can be set, 0 means the CLI default, blank is the default, and out-of-range values are refused", () => {
    expect(loadConfig(base).claudeAutocompactTokens).toBe(200_000);
    expect(loadConfig({ ...base, CLAUDE_AUTOCOMPACT_TOKENS: "500000" }).claudeAutocompactTokens).toBe(500_000);
    expect(loadConfig({ ...base, CLAUDE_AUTOCOMPACT_TOKENS: "0" }).claudeAutocompactTokens).toBe(0);
    expect(loadConfig({ ...base, CLAUDE_AUTOCOMPACT_TOKENS: "" }).claudeAutocompactTokens).toBe(200_000);
    expect(loadConfig({ ...base, CLAUDE_AUTOCOMPACT_TOKENS: "  " }).claudeAutocompactTokens).toBe(200_000);
    expect(() => loadConfig({ ...base, CLAUDE_AUTOCOMPACT_TOKENS: "-1" })).toThrow("CLAUDE_AUTOCOMPACT_TOKENS");
    expect(() => loadConfig({ ...base, CLAUDE_AUTOCOMPACT_TOKENS: "2000000" })).toThrow("CLAUDE_AUTOCOMPACT_TOKENS");
  });
});

describe("loadConfig", () => {
  test("the release supervisor's source checkout and releases folder are unset by default and read from the env", () => {
    const c = loadConfig(base);
    expect([c.sourceRepo, c.releasesDir]).toEqual([undefined, undefined]);
    const o = loadConfig({ ...base, JARVIS_SOURCE_REPO: "/src/jarvis", JARVIS_RELEASES_DIR: "/rel" });
    expect([o.sourceRepo, o.releasesDir]).toEqual(["/src/jarvis", "/rel"]);
  });

  test("voice transcription has sane defaults and every path can be set", () => {
    const c = loadConfig(base);
    expect(c.whisperBin).toBe("/opt/homebrew/bin/whisper-cli");
    expect(c.ffmpegBin).toBe("/opt/homebrew/bin/ffmpeg");
    expect(c.whisperModelPath).toBe(join(homedir(), ".local", "share", "whisper-models", "ggml-large-v3-turbo-q5_0.bin"));
    expect(c.whisperTimeoutMs).toBe(120_000);
    const o = loadConfig({ ...base, WHISPER_BIN: "/x/w", WHISPER_MODEL_PATH: "~/m.bin", FFMPEG_BIN: "/x/f", WHISPER_TIMEOUT_MS: "5000" });
    expect([o.whisperBin, o.whisperModelPath, o.ffmpegBin, o.whisperTimeoutMs]).toEqual(["/x/w", join(homedir(), "m.bin"), "/x/f", 5000]);
  });

  test("the coordinator ticks every 30 min, quiet 22 -> 5 in UTC+7, stale after 3 days, prod asked again every 30 min; each is configurable and 0 is off", () => {
    expect(loadConfig(base).coordinator).toEqual({
      enabled: true,
      name: "Coordinator",
      intervalMs: 30 * 60_000,
      staleJourneyMs: 3 * 24 * 60 * 60_000,
      prodRepingMs: 30 * 60_000,
      quietStartHour: 22,
      quietEndHour: 5,
      tzOffsetMin: 420,
      lang: "vi",
    });
    expect(loadConfig({ ...base, COORDINATOR_INTERVAL_MS: "0" }).coordinator.intervalMs).toBe(0);
    expect(loadConfig({ ...base, COORDINATOR_NAME: "Aide" }).coordinator.name).toBe("Aide");
    expect(loadConfig({ ...base, COORDINATOR_NAME: "  " }).coordinator.name).toBe("Coordinator");
    expect(loadConfig({ ...base, COORDINATOR_INTERVAL_MS: "900000", COORDINATOR_QUIET_START_HOUR: "23", COORDINATOR_TZ_OFFSET_MIN: "0" }).coordinator).toMatchObject({
      intervalMs: 900_000,
      quietStartHour: 23,
      tzOffsetMin: 0,
    });
  });

  test("COORDINATOR and SELF_FIX are on unless set to off (any case, trimmed); nothing else turns them off", () => {
    expect([loadConfig(base).coordinator.enabled, loadConfig(base).selfFixEnabled]).toEqual([true, true]);
    for (const v of ["off", "OFF", "  Off  "]) {
      expect(loadConfig({ ...base, COORDINATOR: v }).coordinator.enabled).toBe(false);
      expect(loadConfig({ ...base, SELF_FIX: v }).selfFixEnabled).toBe(false);
    }
    for (const v of ["", "on", "0", "false", "no"]) {
      expect(loadConfig({ ...base, COORDINATOR: v }).coordinator.enabled).toBe(true);
      expect(loadConfig({ ...base, SELF_FIX: v }).selfFixEnabled).toBe(true);
    }
    // independent of each other
    expect(loadConfig({ ...base, COORDINATOR: "off" }).selfFixEnabled).toBe(true);
    expect(loadConfig({ ...base, SELF_FIX: "off" }).coordinator.enabled).toBe(true);
  });

  test("workers start in their own folder: ~/.jarvis/worker-home by default, blank included, ~ expanded", () => {
    expect(loadConfig(base).workerHomeDir).toBe(join(homedir(), ".jarvis", "worker-home"));
    expect(loadConfig({ ...base, WORKER_HOME_DIR: " " }).workerHomeDir).toBe(join(homedir(), ".jarvis", "worker-home"));
    expect(loadConfig({ ...base, WORKER_HOME_DIR: "/srv/workers" }).workerHomeDir).toBe("/srv/workers");
    expect(loadConfig({ ...base, WORKER_HOME_DIR: "~/w" }).workerHomeDir).toBe(join(homedir(), "w"));
  });

  test("the bot's own Orca terminal defaults to ~/Workspaces, blank included, and can be switched off", () => {
    expect(loadConfig(base).orcaTerminalWorktree).toMatch(/^path:.*\/Workspaces$/);
    expect(loadConfig({ ...base, ORCA_TERMINAL_WORKTREE: "path:/srv/work" }).orcaTerminalWorktree).toBe("path:/srv/work");
    expect(loadConfig({ ...base, ORCA_TERMINAL_WORKTREE: "off" }).orcaTerminalWorktree).toBeUndefined();
    // a blank line in .env is the default, not off
    expect(loadConfig({ ...base, ORCA_TERMINAL_WORKTREE: " " }).orcaTerminalWorktree).toMatch(/^path:.*\/Workspaces$/);
  });

  test("SANDBOX_TOOLS is a comma list; unset or blank keeps the built-in default", () => {
    expect(loadConfig(base).sandboxTools).toEqual([]);
    expect(loadConfig({ ...base, SANDBOX_TOOLS: " " }).sandboxTools).toEqual([]);
    expect(loadConfig({ ...base, SANDBOX_TOOLS: "Read, Bash(cat:*),,Bash(ls:*)" }).sandboxTools).toEqual([
      "Read",
      "Bash(cat:*)",
      "Bash(ls:*)",
    ]);
  });

  test("a turn started while a restart waits gets a 2 minute budget by default", () => {
    expect(loadConfig(base).restartTurnBudgetMs).toBe(120_000);
    expect(loadConfig({ ...base, RESTART_TURN_BUDGET_MS: "90000" }).restartTurnBudgetMs).toBe(90_000);
    expect(() => loadConfig({ ...base, RESTART_TURN_BUDGET_MS: "0" })).toThrow();
  });

  test("the offline alarm channel is an id, never a name", () => {
    expect(loadConfig(base).offlineAlarmChannel).toBeUndefined();
    expect(loadConfig({ ...base, OFFLINE_ALARM_CHANNEL: "" }).offlineAlarmChannel).toBeUndefined();
    expect(loadConfig({ ...base, OFFLINE_ALARM_CHANNEL: "C0TEST00002" }).offlineAlarmChannel).toBe("C0TEST00002");
    expect(loadConfig({ ...base, OFFLINE_ALARM_CHANNEL: " " }).offlineAlarmChannel).toBeUndefined();
    expect(loadConfig({ ...base, OFFLINE_ALARM_CHANNEL: "C0TEST00002 " }).offlineAlarmChannel).toBe("C0TEST00002");
    expect(() => loadConfig({ ...base, OFFLINE_ALARM_CHANNEL: "#jarvis_status" })).toThrow(/channel id/);
  });

  test("no secret-shaped variable is passed to a turn unless it is named", () => {
    expect(loadConfig(base).turnEnvPassthrough).toEqual([]);
    expect(loadConfig({ ...base, TURN_ENV_PASSTHROUGH: " GRAFANA_TOKEN, ,LINEAR_API_KEY" }).turnEnvPassthrough).toEqual([
      "GRAFANA_TOKEN",
      "LINEAR_API_KEY",
    ]);
  });

  test("review rounds default to 5 rounds and a week, 0 turns them off, nonsense is refused", () => {
    const c = loadConfig(base);
    expect(c.reviewRoundsMax).toBe(5);
    expect(c.reviewRoundsIdleDays).toBe(7);
    const d = loadConfig({ ...base, REVIEW_ROUNDS_MAX: "3", REVIEW_ROUNDS_IDLE_DAYS: "2" });
    expect(d.reviewRoundsMax).toBe(3);
    expect(d.reviewRoundsIdleDays).toBe(2);
    expect(loadConfig({ ...base, REVIEW_ROUNDS_MAX: "0" }).reviewRoundsMax).toBe(0);
    expect(() => loadConfig({ ...base, REVIEW_ROUNDS_MAX: "-1" })).toThrow();
    expect(() => loadConfig({ ...base, REVIEW_ROUNDS_IDLE_DAYS: "0" })).toThrow();
  });

  test("a leftover REVIEW_EXTENDED_OWNERS is ignored: every PR gets the non-blocking findings now", () => {
    expect(() => loadConfig({ ...base, REVIEW_EXTENDED_OWNERS: "acme" })).not.toThrow();
    expect("reviewExtendedOwners" in loadConfig(base)).toBe(false);
  });

  test("owner and database-server lists are comma lists, empty by default", () => {
    const c = loadConfig(base);
    expect(c.dbMcpServers).toEqual([]);
    expect(c.executerDbMcpServers).toEqual([]);
    expect(c.acceptedBotIds).toEqual([]);
    const d = loadConfig({
      ...base,
      DB_MCP_SERVERS: "pg-prod, ch-ro",
      EXECUTER_DB_MCP_SERVERS: "ch-ro",
      ACCEPTED_BOT_IDS: " BA, BB ,,",
    });
    expect(d.dbMcpServers).toEqual(["pg-prod", "ch-ro"]);
    expect(d.executerDbMcpServers).toEqual(["ch-ro"]);
    expect(d.acceptedBotIds).toEqual(["BA", "BB"]);
  });

  test("the servers kept out of Orca workers are a comma list, empty (every server stays) by default", () => {
    expect(loadConfig(base).workerMcpDeny).toEqual([]);
    expect(loadConfig({ ...base, WORKER_MCP_DENY: " pg-prod, ch-ro ,,pg-prod" }).workerMcpDeny).toEqual(["pg-prod", "ch-ro"]);
  });

  test("applies defaults", () => {
    const c = loadConfig(base);
    expect(c.dashboardPort).toBe(2001);
    expect(c.anthropicModel).toBe("claude-opus-4-8");
    expect(c.databasePath).toBe("data/bot.db");
    expect(c.commandPrefix).toBe("//bot");
    expect(c.slashCommand).toBe("/bot");
  });

  test("database paths may live outside the checkout (~ expands) and name where to migrate from", () => {
    const c = loadConfig(base);
    expect(c.databaseMigrateFrom).toBeUndefined();
    const o = loadConfig({
      ...base,
      DATABASE_PATH: "~/.jarvis/data/jarvis.db",
      DATABASE_MIGRATE_FROM: "data/jarvis.db",
    });
    expect(o.databasePath).toMatch(/^\/.*\/\.jarvis\/data\/jarvis\.db$/);
    expect(o.databasePath.startsWith("~")).toBe(false);
    expect(o.databaseMigrateFrom).toBe("data/jarvis.db");
    // a blank line in .env is unset, not a path
    expect(loadConfig({ ...base, DATABASE_MIGRATE_FROM: " " }).databaseMigrateFrom).toBeUndefined();
  });

  test("the removed token database settings left in an old .env are ignored, whatever their value", () => {
    const leftover = loadConfig({
      ...base,
      TOKEN_DATABASE_PATH: "/srv/jarvis/tokens.db",
      TOKEN_DATABASE_MIGRATE_FROM: "data/tokens.db",
      TOKEN_KEY_PATH: "data/tokens.key",
      TOKEN_KEY_SOURCE: "vault",
      TOKEN_KEY_KEYCHAIN_SERVICE: "",
    });
    expect(leftover).toEqual(loadConfig(base));
    expect(Object.keys(leftover).filter((k) => /^token(Database|Key)/.test(k))).toEqual([]);
  });

  test("GitHub App defaults keep every secret in files outside the repo", () => {
    const g = loadConfig(base).githubApp;
    expect(g.port).toBe(2003);
    expect(g.slug).toBe("jarvis");
    expect(g.label).toBe("jarvis");
    expect(g.allowedOwners).toEqual([]);
    expect(g.privateKeyPath).toMatch(/\.config\/jarvis\/github-app\/private-key\.pem$/);
    expect(g.webhookSecretPath).toMatch(/\.config\/jarvis\/github-app\/webhook-secret$/);
    expect(g.webhookSecret).toBeUndefined();
    expect(g.appId).toBeUndefined();
    const o = loadConfig({ ...base, GITHUB_APP_ALLOWED_OWNERS: "Acme, kai-at-acme", GITHUB_APP_PORT: "2010" }).githubApp;
    expect(o.allowedOwners).toEqual(["acme", "kai-at-acme"]);
    expect(o.port).toBe(2010);
  });

  test("throws a readable error when required vars are missing", () => {
    expect(() => loadConfig({})).toThrow(/Invalid configuration/);
  });

  test("coerces the dashboard port", () => {
    const c = loadConfig({ ...base, DASHBOARD_PORT: "3000" });
    expect(c.dashboardPort).toBe(3000);
  });

  test("splits self PRs across two GitHub accounts only when both are set", () => {
    expect(loadConfig(base).selfPrAccounts).toBeUndefined();
    expect(loadConfig({ ...base, SELF_PR_AUTHOR: "writer" }).selfPrAccounts).toBeUndefined();
    expect(loadConfig({ ...base, SELF_PR_AUTHOR: "writer", SELF_PR_REVIEWER: " " }).selfPrAccounts).toBeUndefined();
    // one login twice is no second pair of eyes
    expect(loadConfig({ ...base, SELF_PR_AUTHOR: "writer", SELF_PR_REVIEWER: "Writer" }).selfPrAccounts).toBeUndefined();
    expect(loadConfig({ ...base, SELF_PR_AUTHOR: " writer ", SELF_PR_REVIEWER: "checker" }).selfPrAccounts).toEqual({
      author: "writer",
      reviewer: "checker",
    });
  });

  test("TURN_SANDBOX is off by default (merging changes nothing), and container carries its own settings", () => {
    const off = loadConfig(base);
    expect(off.turnSandbox).toEqual({
      mode: "off",
      image: "jarvis-turn:1",
      imagePinned: false,
      network: "jarvis-turn-net",
      brokerPort: 2010,
      cpus: 2,
      memory: "2G",
      stateDir: join(homedir(), ".jarvis", "container-state"),
      bin: "/opt/homebrew/bin/container",
    });
    expect(off.seatbelt.enabled).toBe(false);
    const on = loadConfig({ ...base, TURN_SANDBOX: "container", TURN_SANDBOX_IMAGE: "jarvis-turn:2", TURN_SANDBOX_BROKER_PORT: "2020", TURN_SANDBOX_CPUS: "4", TURN_SANDBOX_MEMORY: "4G", TURN_SANDBOX_STATE_DIR: "~/st" });
    expect(on.turnSandbox).toMatchObject({ mode: "container", image: "jarvis-turn:2", imagePinned: true, brokerPort: 2020, cpus: 4, memory: "4G", stateDir: join(homedir(), "st") });
    expect(on.seatbelt.enabled).toBe(false); // the container is not the seatbelt
    expect(loadConfig({ ...base, TURN_SANDBOX: "container", SEATBELT: "on" }).seatbelt.enabled).toBe(true); // the owner's host-side layer stays its own switch
  });

  test("TURN_SANDBOX=seatbelt is the same switch as SEATBELT=on; anything else is refused", () => {
    expect(loadConfig({ ...base, TURN_SANDBOX: "seatbelt" }).seatbelt.enabled).toBe(true);
    expect(() => loadConfig({ ...base, TURN_SANDBOX: "docker" })).toThrow();
    expect(() => loadConfig({ ...base, TURN_SANDBOX: "container", TURN_SANDBOX_BROKER_PORT: "80" })).toThrow();
    expect(() => loadConfig({ ...base, TURN_SANDBOX: "container", TURN_SANDBOX_MEMORY: "lots" })).toThrow();
    expect(() => loadConfig({ ...base, TURN_SANDBOX_IMAGE: "   " })).toThrow();
    expect(() => loadConfig({ ...base, TURN_SANDBOX_NETWORK: "  " })).toThrow();
  });

  test("SEATBELT is off unless switched on, and the secret path expands ~", () => {
    expect(loadConfig(base).seatbelt).toEqual({ enabled: false, secretPath: join(homedir(), ".config", "jarvis", "sandbox-secret") });
    expect(loadConfig({ ...base, SEATBELT: "on", SEATBELT_SECRET_PATH: "~/s" }).seatbelt).toEqual({ enabled: true, secretPath: join(homedir(), "s") });
    expect(loadConfig({ ...base, SEATBELT: "off" }).seatbelt.enabled).toBe(false);
    expect(() => loadConfig({ ...base, SEATBELT: "yes" })).toThrow();
  });

  test("the dashboard secret lives under ~/.config/jarvis unless DASHBOARD_SECRET_PATH says otherwise, and ~ expands", () => {
    expect(loadConfig(base).dashboardSecretPath).toBe(join(homedir(), ".config", "jarvis", "dashboard-secret"));
    expect(loadConfig({ ...base, DASHBOARD_SECRET_PATH: "~/d" }).dashboardSecretPath).toBe(join(homedir(), "d"));
    expect(() => loadConfig({ ...base, DASHBOARD_SECRET_PATH: "secret" })).toThrow("DASHBOARD_SECRET_PATH");
  });
});

describe("loadConfig: the voice rules fixed in code (STYLE_FIX_RULES)", () => {
  test("off by default, a comma list turns rules on, an unknown name refuses to start", () => {
    expect(loadConfig(base).styleFix.rules.size).toBe(0);
    expect(loadConfig(base).styleFix.words).toEqual([]);
    const on = loadConfig({ ...base, STYLE_FIX_RULES: "capital, arrow", STYLE_FIX_WORDS: "Okay,Sure" }).styleFix;
    expect([...on.rules].sort()).toEqual(["arrow", "capital"]);
    expect(on.words).toEqual(["Okay", "Sure"]);
    expect(() => loadConfig({ ...base, STYLE_FIX_RULES: "capital,semicolon" })).toThrow("STYLE_FIX_RULES");
  });
});

describe("loadConfig: inbox upkeep", () => {
  test("safe defaults: two days of finished rows, hourly, 2048 pages per pass, convert under 64 MB", () => {
    expect(loadConfig(base).inboxUpkeep).toEqual({
      keepFinishedMs: 48 * 60 * 60_000,
      maintainEveryMs: 60 * 60_000,
      vacuumPages: 2048,
      vacuumConvertMaxBytes: 64 * 1024 * 1024,
    });
  });
  test("can be set, and nonsense is refused", () => {
    const c = loadConfig({ ...base, INBOX_KEEP_FINISHED_HOURS: "6", INBOX_MAINTAIN_EVERY_MIN: "15", INBOX_VACUUM_PAGES: "100", INBOX_VACUUM_CONVERT_MAX_MB: "0" });
    expect(c.inboxUpkeep).toEqual({ keepFinishedMs: 6 * 60 * 60_000, maintainEveryMs: 15 * 60_000, vacuumPages: 100, vacuumConvertMaxBytes: 0 });
    expect(() => loadConfig({ ...base, INBOX_KEEP_FINISHED_HOURS: "0" })).toThrow("INBOX_KEEP_FINISHED_HOURS");
    expect(() => loadConfig({ ...base, INBOX_VACUUM_PAGES: "-1" })).toThrow("INBOX_VACUUM_PAGES");
  });
});
