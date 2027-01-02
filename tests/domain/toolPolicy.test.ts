import { describe, expect, test } from "bun:test";
import { builtinRoles } from "../../src/domain/roleSeed.ts";
import { staticBook } from "../../src/domain/roles.ts";
import type { UserRole } from "../../src/domain/types.ts";
import {
  isFullAccess,
  READ_ONLY_REDIRECT_DENY,
  SHELL_ESCAPE_DENY,
  sandboxToolsOf,
  DATADOG_MCP_SERVER,
  DATADOG_READ_TOOLS,
  DATADOG_WRITE_TOOLS,
  EXECUTER_CODE_TOOLS,
  mayUseNotion,
  mayUseOrca,
  NOTION_MCP_SERVER,
  noTools,
  ORCA_APP_LAUNCH_DENY,
  ORCA_DENY,
  PAL_TOOLS,
  sandboxDisallow,
  dbServerTools,
  executerDisallow,
  toolPolicyFor,
} from "../../src/domain/toolPolicy.ts";

const REACT = "/opt/jarvis/bin/slack-react.sh";
// Sample host config: what DB_MCP_SERVERS / EXECUTER_DB_MCP_SERVERS would carry.
const DB_NAMES = ["pg-prod", "pg-staging", "ch-ro", "ch-rw", "ch-cloud"];
const EXEC_DB_NAMES = ["pg-prod", "pg-staging", "ch-ro"];
const DB_MCP_SERVERS = dbServerTools(DB_NAMES);
const EXECUTER_DB_SERVERS = dbServerTools(EXEC_DB_NAMES);
const SANDBOX_DISALLOW = sandboxDisallow(DB_NAMES);
const NO_TOOLS = noTools(DB_NAMES);
const SEED = { commands: [], dbServers: DB_NAMES, executerDbServers: EXEC_DB_NAMES, extraMcpServers: [] };
/** The seeded roles with `edit` applied to each, as an owner would by editing their grants. */
const bookWith = (edit: (r: ReturnType<typeof builtinRoles>[number]) => ReturnType<typeof builtinRoles>[number]) =>
  staticBook(builtinRoles(SEED).map(edit));
/** Only these roles hold `mcp:notion`: the old `note_min_role` floor, as grants. */
const notionHeldBy = (holders: readonly string[]) =>
  bookWith((r) => ({ ...r, grants: [...r.grants.filter((g) => g !== "mcp:notion"), ...(holders.includes(r.name) ? ["mcp:notion"] : [])] }));
const opts = {
  fullCwd: "/work",
  sandboxCwd: "/scratch",
  reactScript: REACT,
  dbServers: DB_NAMES,
  executerDbServers: EXEC_DB_NAMES,
};

describe("the bot's config dir (GitHub App key, worker ticket files)", () => {
  test("every role but the owner cannot Read it; the owner is not restricted", () => {
    expect(SANDBOX_DISALLOW).toContain("Read(~/.config/jarvis/**)");
    for (const role of ["pal", "executer", "admin"] as const) {
      expect(toolPolicyFor(role, opts).disallowedTools).toContain("Read(~/.config/jarvis/**)");
    }
    expect(toolPolicyFor("owner", opts).disallowedTools ?? []).not.toContain("Read(~/.config/jarvis/**)");
  });
});

describe("toolPolicyFor", () => {
  test("the owner runs unsandboxed in the working directory", () => {
    const p = toolPolicyFor("owner", opts);
    expect(p.skipPermissions).toBe(true);
    expect(p.cwd).toBe("/work");
    expect(p.allowedTools).toBeUndefined(); // no allow-list: everything is permitted
  });

  test("some things are denied even at full access", () => {
    // --disallowedTools is honoured alongside --dangerously-skip-permissions,
    // so these are real denials rather than a request in the prompt
    for (const role of ["owner", "admin", "executer", "pal"] as const) {
      const denied = toolPolicyFor(role, opts).disallowedTools ?? [];
      // POSTING through a Slack connector arrives under the name of the human
      // who authorised it, not the bot's
      expect(denied).toContain("mcp__claude_ai_Slack__slack_send_message");
      expect(denied).toContain("mcp__claude_ai_Slack__slack_schedule_message");
      // and CloudWatch bills per GB scanned
      expect(denied).toContain("Bash(aws logs:*)");
      expect(denied).toContain("Bash(aws cloudwatch:*)");
    }
  });

  test("every role gets the Slack reader, including the sandboxed ones", () => {
    // a pal has no `curl` on purpose, so without this it cannot read a channel
    // the bot is sitting in - and it reported that as a Slack permission error
    const withReader = { ...opts, slackReadScript: "/bin/slack-read.sh" };
    for (const role of ["pal", "executer"] as const) {
      const allowed = toolPolicyFor(role, withReader).allowedTools ?? [];
      expect(allowed).toContain("Bash(/bin/slack-read.sh:*)");
    }
  });

  test("pal and executer get the Slack call helper behind $BOT_SLACK_CALL, and still no package manager", () => {
    // the system prompt tells every turn to call Slack through it; a sandboxed
    // turn that could not was refused and reported its whole shell as denied
    const withCall = { ...opts, slackCallScript: "/bin/slack-api.sh" };
    for (const role of ["pal", "executer"] as const) {
      const allowed = toolPolicyFor(role, withCall).allowedTools ?? [];
      expect(allowed).toContain("Bash(/bin/slack-api.sh:*)");
      for (const pm of ["pnpm", "npm", "yarn", "bun"]) {
        expect(allowed.some((t) => t.startsWith(`Bash(${pm} `) || t === `Bash(${pm}:*)`)).toBe(false);
      }
    }
    expect(toolPolicyFor("pal", opts).allowedTools ?? []).not.toContain("Bash(/bin/slack-api.sh:*)");
  });

  test("reading Slack is NOT denied - it impersonates nobody", () => {
    // the blanket ban refused the reads too, which was never its point: reading
    // is the only way to see a channel the bot was never invited to
    for (const role of ["owner", "admin", "executer", "pal"] as const) {
      const denied = toolPolicyFor(role, opts).disallowedTools ?? [];
      for (const read of [
        "mcp__claude_ai_Slack__slack_read_thread",
        "mcp__claude_ai_Slack__slack_read_channel",
        "mcp__claude_ai_Slack__slack_search_public",
      ]) {
        expect(denied).not.toContain(read);
      }
    }
  });

  test("pal is sandboxed, read-only, and cannot write", () => {
    const p = toolPolicyFor("pal", opts);
    expect(p.skipPermissions).toBe(false);
    expect(p.cwd).toBe("/scratch");
    expect(p.disallowedTools).toEqual([...SANDBOX_DISALLOW, ...READ_ONLY_REDIRECT_DENY, NOTION_MCP_SERVER, ...DATADOG_WRITE_TOOLS]); // below note's floor
    expect(p.allowedTools).not.toContain("Write");
  });

  test("pal can query grafana, read only", () => {
    const tools = toolPolicyFor("pal", opts).allowedTools ?? [];
    expect(tools).toContain("Bash(gcx logs query:*)");
    expect(tools).toContain("Bash(gcx logs labels:*)");
    expect(tools).toContain("Bash(gcx metrics query:*)");
    expect(tools).toContain("Bash(gcx datasources list:*)");
    expect(tools).toContain("Bash(gcx agent skills:*)"); // so it can load the investigation skill
    // `gcx logs adaptive` and `gcx dev` write, so the family is never granted wholesale
    expect(tools).not.toContain("Bash(gcx:*)");
    expect(tools).not.toContain("Bash(gcx logs:*)");
    expect(tools.some((t) => /gcx (dev|resources|setup|cloud|alert)/.test(t))).toBe(false);
  });

  test("a sandboxed role reads grafana through the helper, never `gcx api`", () => {
    const withHelper = { ...opts, grafanaGetScript: "/opt/jarvis/bin/grafana-get.sh" };
    for (const role of ["pal", "executer"] as const) {
      const tools = toolPolicyFor(role, withHelper).allowedTools ?? [];
      expect(tools).toContain("Bash(/opt/jarvis/bin/grafana-get.sh:*)");
      // `gcx api` can POST/PUT/DELETE, so it is never granted
      expect(tools).not.toContain("Bash(gcx api:*)");
    }
  });

  test("cloudwatch is denied to sandboxed roles - it bills per query", () => {
    for (const role of ["pal", "executer"] as const) {
      const denied = toolPolicyFor(role, opts).disallowedTools ?? [];
      expect(denied).toContain("Bash(aws logs:*)");
      expect(denied).toContain("Bash(aws cloudwatch:*)");
    }
  });

  test("an executer queries the read-only databases, a pal queries none", () => {
    const exe = toolPolicyFor("executer", opts);
    for (const db of ["mcp__pg-prod", "mcp__pg-staging", "mcp__ch-ro"]) {
      expect(exe.allowedTools).toContain(db);
      expect(exe.disallowedTools).not.toContain(db);
    }
    // a write user, and an org-wide management key, so both stay denied
    for (const db of ["mcp__ch-rw", "mcp__ch-cloud"]) {
      expect(exe.allowedTools).not.toContain(db);
      expect(exe.disallowedTools).toContain(db);
    }
    // and an assigned list does not drop them
    const assigned = toolPolicyFor("executer", { ...opts, executerTools: ["Read"] }).allowedTools;
    expect(assigned).toContain("mcp__pg-prod");

    const pal = toolPolicyFor("pal", opts);
    for (const db of DB_MCP_SERVERS) expect(pal.disallowedTools).toContain(db);
    expect(DB_MCP_SERVERS).toContain("mcp__ch-rw");
  });

  test("names are normalised to whole mcp__ servers, trimmed and de-duplicated", () => {
    expect(dbServerTools([" pg-prod ", "mcp__pg-prod", "", "ch-ro"])).toEqual(["mcp__pg-prod", "mcp__ch-ro"]);
    expect(dbServerTools([])).toEqual([]);
  });

  test("nothing configured denies nothing and grants an executer nothing", () => {
    const bare = { sandboxCwd: "/scratch" };
    expect(toolPolicyFor("pal", bare).disallowedTools?.some((t) => t.startsWith("mcp__pg"))).toBe(false);
    expect(toolPolicyFor("executer", bare).allowedTools?.some((t) => t.startsWith("mcp__pg"))).toBe(false);
    expect(noTools([])).not.toContain("mcp__pg-prod");
    expect(executerDisallow([], [], [])).not.toContain("mcp__pg-prod");
  });

  test("pal can read github, notion and the web", () => {
    const tools = toolPolicyFor("pal", opts).allowedTools ?? [];
    // github
    expect(tools).toContain("Bash(gh pr view:*)");
    expect(tools).toContain("Bash(gh issue list:*)");
    expect(tools).toContain("Bash(gh repo view:*)");
    expect(tools).toContain("Bash(gh api:*)");
    // notion, read only - no create/update/delete tool is granted
    expect(tools).toContain("mcp__claude_ai_Notion__notion-search");
    expect(tools).toContain("mcp__claude_ai_Notion__notion-fetch");
    expect(tools.some((t) => /notion-(create|update|delete|move|duplicate)/.test(t))).toBe(false);
    // the web
    expect(tools).toContain("WebSearch");
    expect(tools).toContain("WebFetch");
  });

  test("every sandboxed role may react and fetch a shared file, and nothing wider", () => {
    const withHelpers = { ...opts, fileScript: "/opt/jarvis/bin/slack-file.sh" };
    for (const role of ["pal", "executer"] as const) {
      const tools = toolPolicyFor(role, withHelpers).allowedTools ?? [];
      expect(tools).toContain(`Bash(${REACT}:*)`);
      expect(tools).toContain("Bash(/opt/jarvis/bin/slack-file.sh:*)");
      // a general curl would be an outbound channel for the bot token
      expect(tools).not.toContain("Bash(curl:*)");
    }
  });

  test("an executer's assigned list still gets reactions appended", () => {
    const tools = toolPolicyFor("executer", { ...opts, executerTools: ["Read", "Bash(gh pr view:*)"] }).allowedTools;
    expect(tools).toEqual([
      "Read", "Bash(gh pr view:*)", ...EXECUTER_DB_SERVERS, ...EXECUTER_CODE_TOOLS,
      "Bash(screencapture:*)", "Bash(sips:*)", ...DATADOG_READ_TOOLS, `Bash(${REACT}:*)`,
    ]);
  });

  test("an executer may run agent-desktop by its path, a pal may not", () => {
    const withBin = { ...opts, agentDesktop: "/opt/homebrew/bin/agent-desktop" };
    expect(toolPolicyFor("executer", withBin).allowedTools).toContain("Bash(/opt/homebrew/bin/agent-desktop:*)");
    expect(toolPolicyFor("pal", withBin).allowedTools).not.toContain("Bash(/opt/homebrew/bin/agent-desktop:*)");
  });

  test("with the lock wrapper, an executer reaches the drivers only through it", () => {
    const withLock = { ...opts, macUiScript: "/x/mac-ui.js", agentDesktop: "/opt/homebrew/bin/agent-desktop", desktopScript: "/x/desktop.ts" };
    const tools = toolPolicyFor("executer", withLock).allowedTools;
    expect(tools).toContain("Bash(/x/desktop.ts:*)");
    expect(tools).not.toContain("Bash(/x/mac-ui.js:*)");
    expect(tools).not.toContain("Bash(/opt/homebrew/bin/agent-desktop:*)");
    expect(toolPolicyFor("pal", withLock).allowedTools).not.toContain("Bash(/x/desktop.ts:*)");
  });

  test("an executer writes code and opens a PR, a pal does not", () => {
    const exe = toolPolicyFor("executer", { ...opts, protectedPaths: ["/opt/jarvis"] });
    for (const t of ["Write", "Edit", "Bash(git commit:*)", "Bash(git push:*)", "Bash(gh pr create:*)", "Bash(gh repo clone:*)"]) {
      expect(exe.allowedTools).toContain(t);
      expect(exe.disallowedTools).not.toContain(t);
    }
    // an assigned list does not drop them
    expect(toolPolicyFor("executer", { ...opts, executerTools: ["Read"] }).allowedTools).toContain("Write");
    // merging and force pushes stay human
    expect(exe.allowedTools).not.toContain("Bash(gh pr merge:*)");
    expect(exe.disallowedTools).toContain("Bash(git push --force:*)");
    expect(exe.disallowedTools).toContain("Bash(git push -f:*)");
    // the bot's own source and the CLI config are not a normal codebase
    expect(exe.disallowedTools).toContain("Edit(//opt/jarvis/**)");
    expect(exe.disallowedTools).toContain("Write(//opt/jarvis/**)");
    expect(exe.disallowedTools).toContain("Edit(~/.claude/**)");
    // secrets stay denied
    expect(exe.disallowedTools).toContain("Bash(aws secretsmanager:*)");

    const pal = toolPolicyFor("pal", opts);
    for (const t of ["Write", "Edit", "MultiEdit"]) expect(pal.disallowedTools).toContain(t);
    expect(pal.allowedTools).not.toContain("Bash(gh pr create:*)");
    expect(pal.allowedTools).not.toContain("Bash(git push:*)");
  });

  test("without a helper path nothing extra is granted", () => {
    const tools = toolPolicyFor("pal", { fullCwd: "/work", sandboxCwd: "/scratch" }).allowedTools;
    expect(tools).toEqual([...PAL_TOOLS, ...DATADOG_READ_TOOLS]);
    expect(tools?.some((t) => t.includes("slack-react"))).toBe(false);
  });
});

describe("model per role", () => {
  test("a role can be put on a cheaper model", () => {
    const withModels = { ...opts, models: { pal: "haiku" } };
    expect(toolPolicyFor("pal", withModels).model).toBe("haiku");
    // everyone else stays on the adapter default
    expect(toolPolicyFor("executer", withModels).model).toBeUndefined();
    expect(toolPolicyFor("admin", withModels).model).toBeUndefined();
    expect(toolPolicyFor("owner", withModels).model).toBeUndefined();
  });

  test("any role may be pinned, not just pal", () => {
    const withModels = { ...opts, models: { executer: "sonnet", owner: "opus" } };
    expect(toolPolicyFor("executer", withModels).model).toBe("sonnet");
    expect(toolPolicyFor("owner", withModels).model).toBe("opus");
  });

  test("a channel model beats the role's, for every role", () => {
    const both = { ...opts, models: { pal: "haiku", owner: "opus" }, channelModel: "sonnet" };
    for (const role of ["pal", "executer", "admin", "owner"] as const) {
      expect(toolPolicyFor(role, both).model).toBe("sonnet");
    }
  });

  test("a blank channel model falls through to the role", () => {
    const p = toolPolicyFor("pal", { ...opts, models: { pal: "haiku" }, channelModel: "   " });
    expect(p.model).toBe("haiku");
  });

  test("no models configured means no override at all", () => {
    for (const role of ["pal", "executer", "admin", "owner"] as const) {
      expect(toolPolicyFor(role, opts).model).toBeUndefined();
    }
  });

  test("a cheaper model does not loosen the sandbox", () => {
    const p = toolPolicyFor("pal", { ...opts, models: { pal: "haiku" } });
    expect(p.skipPermissions).toBe(false);
    expect(p.cwd).toBe("/scratch");
    expect(p.disallowedTools).toEqual([...SANDBOX_DISALLOW, ...READ_ONLY_REDIRECT_DENY, NOTION_MCP_SERVER, ...DATADOG_WRITE_TOOLS]); // below note's floor
  });
});


describe("database MCP servers", () => {
  test("a sandboxed role is DENIED them, not merely not granted them", () => {
    // absence from an allow-list is not a denial - the allow-list does not
    // restrict at all, measured against the CLI
    const pal = toolPolicyFor("pal", { sandboxCwd: "/tmp/box", dbServers: DB_NAMES });
    for (const server of DB_MCP_SERVERS) expect(pal.disallowedTools).toContain(server);
    // an executer is granted the read-only ones and denied the rest
    const exe = toolPolicyFor("executer", { sandboxCwd: "/tmp/box", dbServers: DB_NAMES, executerDbServers: EXEC_DB_NAMES });
    for (const server of DB_MCP_SERVERS.filter((s) => !EXECUTER_DB_SERVERS.includes(s))) {
      expect(exe.disallowedTools).toContain(server);
    }
  });

  test("the owner keeps them - investigate is the reason they are here; admin is denied", () => {
    const owner = toolPolicyFor("owner", { fullCwd: "/tmp/full", dbServers: DB_NAMES });
    for (const server of DB_MCP_SERVERS) expect(owner.disallowedTools ?? []).not.toContain(server);
    const admin = toolPolicyFor("admin", { sandboxCwd: "/tmp/box", dbServers: DB_NAMES });
    for (const server of DB_MCP_SERVERS) expect(admin.disallowedTools).toContain(server);
  });

  test("a side question cannot run a production query", () => {
    for (const server of DB_MCP_SERVERS) expect(NO_TOOLS).toContain(server);
  });

  test("each entry names a whole server, because a bare prefix denies nothing", () => {
    // `--disallowedTools mcp__` was measured and the query still ran
    for (const server of DB_MCP_SERVERS) {
      expect(server.startsWith("mcp__")).toBe(true);
      expect(server).not.toBe("mcp__");
      expect(server.length).toBeGreaterThan("mcp__".length);
    }
  });
});

describe("orca is the owner's alone", () => {
  const roles = ["pal", "executer", "admin", "owner"] as const;

  test("every role but owner is denied orca by name, owner is not", () => {
    for (const role of roles) {
      const denied = toolPolicyFor(role, opts).disallowedTools ?? [];
      for (const rule of ORCA_DENY) {
        if (role === "owner") expect(denied).not.toContain(rule);
        else expect(denied).toContain(rule);
      }
    }
    expect(mayUseOrca("owner")).toBe(true);
    for (const role of ["admin", "executer", "pal"] as const) expect(mayUseOrca(role)).toBe(false);
  });

  test("the denial covers the bare name and the installed paths", () => {
    expect(ORCA_DENY).toContain("Bash(orca:*)");
    expect(ORCA_DENY).toContain("Bash(/opt/homebrew/bin/orca:*)");
    expect(ORCA_DENY.some((r) => r.includes("Orca.app/Contents/Resources/bin/orca"))).toBe(true);
  });

  test("an executer's tool list from the dashboard cannot grant it back", () => {
    const p = toolPolicyFor("executer", { ...opts, executerTools: ["Read", "Bash(orca:*)"] });
    // allowed on the list, but the denial is what refuses
    expect(p.disallowedTools).toContain("Bash(orca:*)");
  });

  test("a role's extra denied tool is added next to the orca denial, not instead of it", () => {
    const p = toolPolicyFor("admin", { ...opts, roles: bookWith((r) => (r.name === "admin" ? { ...r, deniedTools: ["WebSearch"] } : r)) });
    expect(p.disallowedTools).toContain("WebSearch");
    expect(p.disallowedTools).toContain("Bash(orca:*)");
  });
});

describe("an executer runs code jobs in its own process", () => {
  test("Agent and Task are allowed in code, with or without a dashboard tool list", () => {
    expect(EXECUTER_CODE_TOOLS).toContain("Agent");
    expect(EXECUTER_CODE_TOOLS).toContain("Task");
    for (const executerTools of [undefined, [], ["Read"]]) {
      const tools = toolPolicyFor("executer", { ...opts, executerTools }).allowedTools ?? [];
      expect(tools).toContain("Agent");
      expect(tools).toContain("Task");
    }
  });

  test("and they are not denied, nor granted to a pal", () => {
    const exe = toolPolicyFor("executer", opts);
    expect(exe.disallowedTools).not.toContain("Agent");
    expect(exe.disallowedTools).not.toContain("Task");
    expect(toolPolicyFor("pal", opts).allowedTools).not.toContain("Agent");
  });
});

describe("the host's Notion MCP server", () => {
  test("defaults to the floor of `note`: admin and above only", () => {
    expect(mayUseNotion("owner")).toBe(true);
    expect(mayUseNotion("admin")).toBe(true);
    expect(mayUseNotion("executer")).toBe(false);
    expect(mayUseNotion("pal")).toBe(false);
  });

  test("full-access roles at the floor get it unrestricted; sandboxed ones are denied by name", () => {
    expect(toolPolicyFor("admin", opts).disallowedTools).not.toContain(NOTION_MCP_SERVER);
    expect(toolPolicyFor("owner", opts).disallowedTools).not.toContain(NOTION_MCP_SERVER);
    for (const role of ["executer", "pal"] as const) {
      const p = toolPolicyFor(role, opts);
      expect(p.disallowedTools).toContain(NOTION_MCP_SERVER);
      expect(p.allowedTools).not.toContain(NOTION_MCP_SERVER);
    }
  });

  test("granting the Notion server pre-approves it for a sandboxed role", () => {
    for (const role of ["executer", "pal"] as const) {
      const p = toolPolicyFor(role, { ...opts, roles: notionHeldBy(["pal", "executer", "admin"]) });
      expect(p.allowedTools).toContain(NOTION_MCP_SERVER);
      expect(p.disallowedTools).not.toContain(NOTION_MCP_SERVER);
    }
    const exe = toolPolicyFor("executer", { ...opts, roles: notionHeldBy(["executer", "admin"]) });
    expect(exe.allowedTools).toContain(NOTION_MCP_SERVER);
    expect(toolPolicyFor("pal", { ...opts, roles: notionHeldBy(["executer", "admin"]) }).disallowedTools).toContain(NOTION_MCP_SERVER);
  });

  test("withdrawing the Notion grant takes it from admin", () => {
    expect(toolPolicyFor("admin", { ...opts, roles: notionHeldBy([]) }).disallowedTools).toContain(NOTION_MCP_SERVER);
    expect(toolPolicyFor("owner", { ...opts, roles: notionHeldBy([]) }).disallowedTools).not.toContain(NOTION_MCP_SERVER);
  });

  test("a side question never gets it, and Slack posting stays denied to everyone", () => {
    expect(NO_TOOLS).toContain(NOTION_MCP_SERVER);
    for (const role of ["owner", "admin", "executer", "pal"] as const) {
      expect(toolPolicyFor(role, { ...opts, roles: notionHeldBy(["pal", "executer", "admin"]) }).disallowedTools).toContain("mcp__claude_ai_Slack__slack_send_message");
    }
  });
});

describe("the host's Datadog MCP server", () => {
  test("every sandboxed role is pre-approved the read tools, with no floor", () => {
    for (const role of ["executer", "pal"] as const) {
      const tools = toolPolicyFor(role, opts).allowedTools ?? [];
      for (const t of DATADOG_READ_TOOLS) expect(tools).toContain(t);
      expect(tools).toContain("mcp__datadog__search_datadog_logs");
      expect(tools).toContain("mcp__datadog__search_datadog_rum_events");
      expect(tools).toContain("mcp__datadog__search_datadog_spans");
      expect(tools).toContain("mcp__datadog__get_datadog_metric");
      // never the whole server: that would pre-approve the writers
      expect(tools).not.toContain(DATADOG_MCP_SERVER);
    }
  });

  test("the allow-list holds nothing that mutates", () => {
    expect(DATADOG_READ_TOOLS.some((t) => /create|edit|delete|recover|upsert|execute|submit/.test(t))).toBe(false);
    for (const w of DATADOG_WRITE_TOOLS) expect(DATADOG_READ_TOOLS).not.toContain(w);
  });

  test("writers and execute_code are denied by name to EVERY role, full access included", () => {
    for (const role of ["owner", "admin", "executer", "pal"] as const) {
      const denied = toolPolicyFor(role, opts).disallowedTools ?? [];
      for (const w of DATADOG_WRITE_TOOLS) expect(denied).toContain(w);
      expect(denied).toContain("mcp__datadog__upsert_datadog_dashboard");
      expect(denied).toContain("mcp__datadog__execute_code");
      expect(denied).not.toContain(DATADOG_MCP_SERVER); // reads stay open
    }
    // a lowered Notion floor does not change it
    expect(toolPolicyFor("pal", { ...opts, roles: notionHeldBy(["pal", "executer", "admin"]) }).disallowedTools).toContain("mcp__datadog__create_datadog_notebook");
  });

  test("a role's extra denied tools still stack on top", () => {
    const p = toolPolicyFor("pal", { ...opts, roles: bookWith((r) => (r.name === "pal" ? { ...r, deniedTools: ["WebFetch"] } : r)) });
    expect(p.disallowedTools).toContain("WebFetch");
    expect(p.disallowedTools).toContain("mcp__datadog__execute_code");
  });

  test("a side question gets none of it", () => {
    expect(NO_TOOLS).toContain(DATADOG_MCP_SERVER);
  });
});

describe("the shell is gated by the caller's role", () => {
  const strict = ["pal"] as const;
  const viaSandboxList = ["pal", "admin"] as const;

  test("the owner gets bypass and no allow-list", () => {
    const p = toolPolicyFor("owner", opts);
    expect(p.skipPermissions).toBe(true);
    expect(p.allowedTools).toBeUndefined();
  });

  test("every other role drops bypass and runs on an allow-list in the scratch dir", () => {
    for (const role of ["pal", "admin", "executer"] as const) {
      const p = toolPolicyFor(role, opts);
      expect(p.skipPermissions).toBe(false);
      expect(p.cwd).toBe("/scratch");
      expect(p.allowedTools?.length).toBeGreaterThan(0);
    }
  });

  test("an unknown role falls to the strict side, never to full access", () => {
    for (const odd of ["nobody", "", "OWNER", "owner "]) {
      const p = toolPolicyFor(odd as UserRole, opts);
      expect(isFullAccess(odd as UserRole)).toBe(false);
      expect(p.skipPermissions).toBe(false);
      expect(p.allowedTools).toBeDefined();
      expect(p.disallowedTools).toContain("Bash(*>*)");
    }
    const lost = toolPolicyFor(undefined as unknown as UserRole, opts);
    expect(lost.skipPermissions).toBe(false);
  });

  test("the default allow-list has no shell reader, but the bot's helpers and the read tools", () => {
    const withHelpers = {
      ...opts,
      slackReadScript: "/bin/slack-read.sh",
      fileScript: "/bin/slack-file.sh",
      runScript: "/bin/jarvis-run.sh",
      githubAppScript: "/bin/github-app.sh",
    };
    for (const role of strict) {
      const tools = toolPolicyFor(role, withHelpers).allowedTools ?? [];
      // no shell reader is explicitly allowed: that would match any path and read the
      // secrets `Read` is denied. The CLI's built-in cat/ls/head/grep are auto-allowed
      // inside the scratch cwd only. sed/find/rg/jq can write, run code or print the
      // environment: opt-in through SANDBOX_TOOLS, never the default.
      for (const cmd of ["cat", "grep", "ls", "head", "tail", "jq", "sed", "find", "rg", "wc"]) {
        expect(tools).not.toContain(`Bash(${cmd}:*)`);
      }
      for (const t of ["Read", "Grep", "Glob", "WebFetch", "WebSearch", "Bash(git log:*)", "Bash(gh pr view:*)"]) {
        expect(tools).toContain(t);
      }
      for (const h of ["slack-read", "slack-file", "jarvis-run", "github-app"]) {
        expect(tools).toContain(`Bash(/bin/${h}.sh:*)`);
      }
      // nothing that writes, runs arbitrary code or leaves the machine
      for (const t of ["Bash", "Bash(*)", "Bash(curl:*)", "Bash(rm:*)", "Bash(git push:*)", "Write", "Edit", "Bash(bash:*)"]) {
        expect(tools).not.toContain(t);
      }
    }
  });

  test("an off-list command is not on the allow-list and no role gets a bare Bash", () => {
    for (const role of ["pal", "admin", "executer"] as const) {
      const tools = toolPolicyFor(role, opts).allowedTools ?? [];
      expect(tools).not.toContain("Bash");
      expect(tools.some((t) => /^Bash\((curl|wget|ssh|bash|sh|osascript|rm|env|printenv)[: ]/.test(t))).toBe(false);
    }
  });

  test("the ways out of the read-only commands are denied, to every sandboxed role", () => {
    const denied = toolPolicyFor("pal", opts).disallowedTools ?? [];
    for (const d of [...SHELL_ESCAPE_DENY, ...READ_ONLY_REDIRECT_DENY]) expect(denied).toContain(d);
    expect(toolPolicyFor("admin", opts).disallowedTools).toContain("Bash(sed *-*i*)");
    // substring patterns, so a quote or a combined flag does not get past them
    for (const d of ["Bash(sed *-*i*)", "Bash(find *exec*)", "Bash(rg *--pre*)", "Bash(jq *env*)", "Bash(jq *ENV*)"]) {
      expect(SHELL_ESCAPE_DENY).toContain(d);
    }
    expect(denied).toContain("Read(**/.env)");
    // an executer commits with messages that carry `>`, so only the read-only roles lose redirects
    const exe = toolPolicyFor("executer", opts).disallowedTools ?? [];
    expect(exe).toContain("Bash(sed *-*i*)");
    expect(exe).not.toContain("Bash(*>*)");
    expect(toolPolicyFor("admin", opts).disallowedTools).not.toContain("Bash(*>*)");
  });

  test("admin never has fewer tools than an executer, and is not bypassed", () => {
    const admin = toolPolicyFor("admin", opts);
    const exe = toolPolicyFor("executer", opts);
    expect(admin.skipPermissions).toBe(false);
    expect(admin.allowedTools).toEqual(expect.arrayContaining([...(exe.allowedTools ?? [])]));
    expect(admin.allowedTools).not.toContain("Bash");
    expect(admin.disallowedTools).toEqual(expect.arrayContaining([...ORCA_DENY]));
  });

  test("SANDBOX_TOOLS replaces the default list, and every denial still applies", () => {
    const custom = ["Read", "Bash(cat:*)"];
    expect(sandboxToolsOf(custom)).toEqual(custom);
    expect(sandboxToolsOf([])).toBe(PAL_TOOLS);
    expect(sandboxToolsOf(undefined)).toBe(PAL_TOOLS);
    for (const role of viaSandboxList) {
      const p = toolPolicyFor(role, { ...opts, sandboxTools: custom });
      expect(p.allowedTools).toEqual(expect.arrayContaining(custom));
      expect(p.allowedTools).not.toContain("WebFetch");
      expect(p.disallowedTools).toContain("Bash(sed *-*i*)");
      expect(p.skipPermissions).toBe(false);
    }
  });

  test("the owner is unaffected by SANDBOX_TOOLS", () => {
    const p = toolPolicyFor("owner", { ...opts, sandboxTools: ["Read"] });
    expect(p.skipPermissions).toBe(true);
    expect(p.allowedTools).toBeUndefined();
  });
});

/**
 * A model of how the CLI matches a Bash line against `--allowedTools` under
 * `dontAsk`: a chained line is split on `&&`, `||`, `;`, `|` and newlines, and
 * every part must start with an allowed `Bash(<prefix>:*)` prefix. Shell syntax
 * such as `cd` or a `for` loop matches no entry, so it denies the whole line.
 */
const bashAllowed = (allowed: readonly string[], line: string): boolean => {
  const prefixes = allowed.flatMap((t) => {
    const m = /^Bash\((.+):\*\)$/.exec(t);
    return m?.[1] ? [m[1]] : [];
  });
  const parts = line.split(/&&|\|\||;|\||\n/).map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => prefixes.some((x) => p === x || p.startsWith(`${x} `)));
};

describe("sandboxed shell: one plain command per call", () => {
  // The line a sandboxed turn once sent to check two PRs; it was denied whole
  // and the turn answered with a stale "not merged" instead of retrying.
  const compound =
    "cd /scratch && for n in 101 102; do gh pr view $n -R acme/app --json state,mergedAt; done; curl -s https://api.github.com/repos/acme/app/pulls/101";

  test("the compound line is denied", () => {
    expect(bashAllowed(PAL_TOOLS, compound)).toBe(false);
  });

  test("the same check split into plain commands is allowed", () => {
    for (const n of [101, 102]) {
      expect(bashAllowed(PAL_TOOLS, `gh pr view ${n} -R acme/app --json state,mergedAt`)).toBe(true);
    }
    expect(bashAllowed(PAL_TOOLS, "gh api repos/acme/app/pulls/101")).toBe(true);
  });

  test("chaining two allowed commands is the only compound form that passes", () => {
    expect(bashAllowed(PAL_TOOLS, "gh pr view 1 && gh pr view 2")).toBe(true);
    expect(bashAllowed(PAL_TOOLS, "cd /x && gh pr view 1")).toBe(false);
  });
});

describe("starting the Orca app (bug #108)", () => {
  // A rough model of how a `Bash(...)` rule reads a command: `*` is any text, the rest is literal.
  const matches = (rule: string, command: string): boolean => {
    const body = rule.replace(/^Bash\((.*)\)$/, "$1");
    const re = body.split("*").map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*");
    return new RegExp(`^${re}$`).test(command);
  };
  const denied = (command: string): boolean => ORCA_APP_LAUNCH_DENY.some((rule) => matches(rule, command));

  test("is denied to every role, the owner included", () => {
    for (const role of ["owner", "admin", "executer", "pal"] as const) {
      const disallowed = toolPolicyFor(role, opts).disallowedTools ?? [];
      for (const rule of ORCA_APP_LAUNCH_DENY) expect(disallowed).toContain(rule);
    }
    // the Orca CLI grant lifts ORCA_DENY, never this
    const granted = toolPolicyFor("executer", { ...opts, roles: bookWith((r) => (r.name === "executer" ? { ...r, grants: [...r.grants, "tools:orca"] } : r)) });
    expect(granted.disallowedTools).not.toContain("Bash(orca:*)");
    for (const rule of ORCA_APP_LAUNCH_DENY) expect(granted.disallowedTools).toContain(rule);
  });

  test("the usual forms are refused, the clean launcher and ordinary text are not", () => {
    for (const cmd of [
      "open -a Orca",
      "open -a /Applications/Orca.app",
      "open -g -a Orca",
      "/usr/bin/open -na Orca",
      "env FOO=1 open -a Orca",
      "cd /tmp && open /Applications/Orca.app",
      "open -b com.example.orca",
      "/Applications/Orca.app/Contents/MacOS/Orca &",
    ]) expect(denied(cmd)).toBe(true);
    for (const cmd of [
      "/repo/bin/orca-clean-launch.sh",
      '"$BOT_ORCA_LAUNCH"',
      "orca orchestration worker-start --run r --spec-file b.md",
      'git commit -m "keep the PR open while the Orca worker reviews"',
      "osascript -e 'quit app \"Orca\"'",
    ]) expect(denied(cmd)).toBe(false);
  });
});

describe("the feature list", () => {
  const page = "/opt/bot/docs/reference/features.md";
  test("every allow-listed role may read exactly that file, and nothing else of docs/", () => {
    for (const role of ["pal", "admin", "executer", "stranger"]) {
      const policy = toolPolicyFor(role as never, { ...opts, featuresPage: page });
      if (policy.skipPermissions) continue;
      expect((policy.allowedTools ?? []).filter((t) => t.includes("/docs"))).toEqual([`Read(/${page})`]);
      expect((toolPolicyFor(role as never, opts).allowedTools ?? []).some((t) => t.includes("/docs"))).toBe(false);
    }
    expect(toolPolicyFor("pal", { ...opts, featuresPage: page }).skipPermissions).toBe(false);
  });
});
