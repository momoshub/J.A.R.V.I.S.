import { describe, expect, test } from "bun:test";
import { dispatchCommand, startReview, type CommandDeps } from "../../src/application/commands.ts";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createPlaygroundRepo } from "../../src/infrastructure/db/playgroundRepo.ts";
import { OWNER, actor, build, db } from "./commandsFixture.ts";
import { SETTING_KEYS, createSettingsRepo } from "../../src/infrastructure/db/settingsRepo.ts";
import { toolPolicyFor } from "../../src/domain/toolPolicy.ts";
import { createWorkflowRepo } from "../../src/infrastructure/db/workflowRepo.ts";
import { playgroundWorkflowRefusal, runFrontTurn, runWorkflowTurn, type WorkflowDeps } from "../../src/application/workflow.ts";
import type { LlmCompleteParams } from "../../src/application/ports.ts";
import { bridgeUser } from "../../src/application/commandTickets.ts";
import { PLAYGROUND_BRIDGE_COMMANDS, PLAYGROUND_ROLE_CEILING, playgroundHelpText, playgroundRoleRefusal } from "../../src/domain/playground.ts";
import { SCHEDULE_COMMANDS } from "../../src/application/commands/schedule.ts";
import type { WebClient } from "@slack/web-api";
import { createSlackAdmin } from "../../src/infrastructure/slack/adminClient.ts";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { staticBook } from "../../src/domain/roles.ts";
import { seededBook } from "../../src/domain/roleSeed.ts";

const HOUR = 3_600_000;
const withPlayground = (ready: () => Promise<string | undefined> = async () => undefined, clock = () => 1_000_000) => {
  const repo = createPlaygroundRepo(openDatabase(":memory:"));
  const deps: CommandDeps = { ...build(), clock, playground: { ...repo, ready } };
  return { deps, repo };
};
const inThread = { threadTs: "5.5" };

describe("playground command", () => {
  test("on marks this thread for 2h as the ordinary role and says so in one line", async () => {
    const { deps, repo } = withPlayground();
    const out = await dispatchCommand(deps, actor(), "C7", "playground on", inThread);
    expect(out).toContain("Playground ON");
    expect(out).toContain("*pal*");
    expect(out.split("\n")).toHaveLength(1);
    expect(repo.active("C7", "5.5", 1_000_000)).toMatchObject({ role: "pal", startedBy: OWNER, expiresAt: 1_000_000 + 2 * HOUR });
    // a different thread and a different channel are not playgrounds
    expect(repo.active("C7", "6.6", 1_000_000)).toBeUndefined();
    expect(repo.active("C8", "5.5", 1_000_000)).toBeUndefined();
  });

  test("--ttl and --as are honoured, an existing non-owner role may be picked", async () => {
    const { deps, repo } = withPlayground();
    await dispatchCommand(deps, actor(), "C7", "playground on --ttl 90m --as executer", inThread);
    expect(repo.active("C7", "5.5", 1_000_000)).toMatchObject({ role: "executer", expiresAt: 1_000_000 + 90 * 60_000 });
  });

  test("only the owner: every other role is refused with the role that can, and nothing is stored", async () => {
    const { deps, repo } = withPlayground();
    for (const role of ["pal", "executer", "admin"]) {
      const out = await dispatchCommand(deps, actor({ slackId: "U9", role }), "C7", "playground on", inThread);
      expect(out).toContain("needs *owner* access");
      expect(out).toContain(`You are *${role}*`);
    }
    expect(repo.list(1_000_000)).toEqual([]);
  });

  test("a role named owner but not the owner's own id is refused too", async () => {
    const { deps, repo } = withPlayground();
    const out = await dispatchCommand(deps, actor({ slackId: "U0OTHER" }), "C7", "playground on", inThread);
    expect(out).toContain("owner's");
    expect(repo.list(1_000_000)).toEqual([]);
  });

  test("--as owner, admin, unknown or a full-access role is refused and nothing is switched on", async () => {
    const { deps, repo } = withPlayground();
    for (const role of ["owner", "admin", "ghost"]) {
      const out = await dispatchCommand(deps, actor(), "C7", `playground on --as ${role}`, inThread);
      expect(out).toContain("Nothing was switched on");
    }
    expect(repo.list(1_000_000)).toEqual([]);
  });

  test("over the cap is refused", async () => {
    const { deps, repo } = withPlayground();
    const out = await dispatchCommand(deps, actor(), "C7", "playground on --ttl 9h", inThread);
    expect(out).toContain("longest playground is 8h");
    expect(repo.list(1_000_000)).toEqual([]);
  });

  test("with the container mode off or its service down `on` refuses with the reason and stores nothing", async () => {
    const { deps, repo } = withPlayground(async () => "TURN_SANDBOX is `off`, not `container`: there is no container sandbox to play in.");
    const out = await dispatchCommand(deps, actor(), "C7", "playground on", inThread);
    expect(out).toContain("Not switched on");
    expect(out).toContain("TURN_SANDBOX is `off`");
    expect(out).toContain("never runs on the host");
    expect(repo.list(1_000_000)).toEqual([]);
    const down = withPlayground(async () => "container sandbox unavailable: the service is down");
    expect(await dispatchCommand(down.deps, actor(), "C7", "playground on", inThread)).toContain("the service is down");
    expect(down.repo.list(1_000_000)).toEqual([]);
  });

  test("it needs a thread: a slash call or a top-level line is told where to run it", async () => {
    const { deps, repo } = withPlayground();
    expect(await dispatchCommand(deps, actor(), "C7", "playground on")).toContain("inside the thread");
    expect(repo.list(1_000_000)).toEqual([]);
  });

  test("off ends it, status shows thread, role and expiry, help explains", async () => {
    let now = 1_000_000;
    const { deps, repo } = withPlayground(async () => undefined, () => now);
    expect(await dispatchCommand(deps, actor(), "C7", "playground status", inThread)).toContain("OFF");
    await dispatchCommand(deps, actor(), "C7", "playground on --ttl 1h", inThread);
    now += 20 * 60_000;
    const status = await dispatchCommand(deps, actor(), "C7", "playground status", inThread);
    expect(status).toContain("5.5");
    expect(status).toContain("*pal*");
    expect(status).toContain("40m left");
    expect(await dispatchCommand(deps, actor(), "C7", "playground off", inThread)).toContain("Playground OFF");
    expect(repo.active("C7", "5.5", now)).toBeUndefined();
    expect(await dispatchCommand(deps, actor(), "C7", "playground off", inThread)).toContain("was not a playground");
    const help = await dispatchCommand(deps, actor(), "C7", "playground help", inThread);
    expect(help).toContain("on [--ttl 2h] [--as <role>]");
    expect(help).toContain("TURN_SANDBOX=container");
    expect(help).toContain("owner's power through the broker");
  });

  test("an expired playground reads as off", async () => {
    let now = 1_000_000;
    const { deps } = withPlayground(async () => undefined, () => now);
    await dispatchCommand(deps, actor(), "C7", "playground on --ttl 1h", inThread);
    now += 2 * HOUR;
    expect(await dispatchCommand(deps, actor(), "C7", "playground status", inThread)).toContain("OFF");
  });
});

describe("a playground turn's commands fail closed where the owner's id is compared", () => {
  const owner = { slackId: OWNER, role: "owner", displayName: "Kai" };
  const asPlayground = bridgeUser(owner, { role: "pal" }) as ReturnType<typeof actor>;

  test("coordinator and claim --force refuse the playground actor and still serve the owner", async () => {
    const deps: CommandDeps = {
      ...build(),
      coordinator: { status: () => "coordinator status" } as unknown as CommandDeps["coordinator"],
      writerClaims: { release: () => ({ ok: true }) } as unknown as CommandDeps["writerClaims"],
    };
    const run = (who: ReturnType<typeof actor>, line: string) => dispatchCommand(deps, who, "C7", line, { fromBrainRun: true, threadTs: "5.5" });
    expect(await run(actor(), "coordinator status")).toBe("coordinator status");
    expect(await run(asPlayground, "coordinator status")).toContain("does not run from a contained playground turn");
    expect(await run(actor(), "claim release bug:1 --force")).toContain("Released");
    expect(await run(asPlayground, "claim release bug:1 --force")).toContain("Only the owner force-releases");
  });
});

describe("a command the owner types in a playground thread starts its models contained", () => {
  const NOW = 1_000_000;
  const policyOpts = { fullCwd: "/work", sandboxCwd: "/scratch" };
  const setup = (on: boolean) => {
    const calls: LlmCompleteParams[] = [];
    const repo = createPlaygroundRepo(openDatabase(":memory:"));
    if (on) repo.start({ channelId: "C7", threadTs: "5.5", role: "pal", startedBy: OWNER, startedAt: NOW - 1, expiresAt: NOW + HOUR });
    const deps: CommandDeps = {
      ...build(),
      clock: () => NOW,
      playground: { ...repo, ready: async () => undefined },
      toolPolicy: (role) => toolPolicyFor(role, policyOpts),
      llm: { complete: async (p) => (calls.push(p), "answer") },
    };
    return { deps, calls };
  };

  test("`ask` runs under the reduced, container-required policy, without the owner bit on its bill", async () => {
    const { deps, calls } = setup(true);
    expect(await dispatchCommand(deps, actor(), "C7", "ask what is up", { threadTs: "5.5" })).toBe("answer");
    expect(calls[0]?.policy).toMatchObject({ skipPermissions: false, requireContainer: true, cwd: "/scratch" });
    expect(calls[0]?.bill?.ownMessage).toBeUndefined();
    expect(calls[0]?.bill?.actor).toBe(OWNER);
  });

  test("a command that builds the OWNER's policy itself (the errands, quick-review, adapter) still gets the reduced one", async () => {
    const { deps, calls } = setup(true);
    // what every such command does: `deps.toolPolicy?.("owner")`, and a model call that spreads it
    const guardedDeps = (await import("../../src/application/playgroundGuard.ts")).containedDeps(deps, actor(), "C7", "5.5");
    const full = guardedDeps.toolPolicy!("owner");
    await guardedDeps.llm!.complete({ system: "s", messages: [], assistantName: "x", policy: { ...full, skipPermissions: true, cwd: "/work", timeoutMs: 9 } });
    await guardedDeps.llm!.complete({ system: "s", messages: [], assistantName: "x" }); // no policy at all would default to full access
    for (const c of calls) expect(c.policy).toMatchObject({ skipPermissions: false, requireContainer: true });
    expect(calls[0]?.policy?.cwd).toBe("/scratch");
    expect(calls[0]?.policy?.timeoutMs).toBe(9);
  });

  test("outside a playground, another thread, another person: untouched (full access for the owner)", async () => {
    const off = setup(false);
    await dispatchCommand(off.deps, actor(), "C7", "ask hi", { threadTs: "5.5" });
    expect(off.calls[0]?.policy?.skipPermissions).toBe(true);
    expect(off.calls[0]?.policy?.requireContainer).toBeUndefined();
    const on = setup(true);
    await dispatchCommand(on.deps, actor(), "C7", "ask hi", { threadTs: "6.6" });
    expect(on.calls[0]?.policy?.skipPermissions).toBe(true);
    await dispatchCommand(on.deps, actor({ slackId: "U0OTHER", role: "executer" }), "C7", "ask hi", { threadTs: "5.5" });
    expect(on.calls[1]?.policy?.requireContainer).toBeUndefined();
  });

  test("a role that stopped qualifying, or no policy builder, makes the command's model call throw instead of running", async () => {
    const lost = setup(true);
    lost.deps.playground!.start({ channelId: "C7", threadTs: "5.5", role: "admin", startedBy: OWNER, startedAt: NOW - 1, expiresAt: NOW + HOUR });
    expect(await dispatchCommand(lost.deps, actor(), "C7", "ask hi", { threadTs: "5.5" })).toContain("no longer qualifies");
    expect(lost.calls).toEqual([]);
    const bare = setup(true);
    delete (bare.deps as { toolPolicy?: unknown }).toolPolicy;
    expect(await dispatchCommand(bare.deps, actor(), "C7", "ask hi", { threadTs: "5.5" })).toContain("cannot build the contained policy");
    expect(bare.calls).toEqual([]);
  });
});

describe("a workflow never runs in the owner's playground thread", () => {
  const NOW = 1_000_000;
  const setup = () => {
    const calls: LlmCompleteParams[] = [];
    const repo = createPlaygroundRepo(openDatabase(":memory:"));
    repo.start({ channelId: "C7", threadTs: "5.5", role: "pal", startedBy: OWNER, startedAt: NOW - 1, expiresAt: NOW + HOUR });
    const base = build();
    const deps: CommandDeps & WorkflowDeps = {
      ...base,
      clock: () => NOW,
      playground: { ...repo, ready: async () => undefined },
      workflows: createWorkflowRepo(db),
      llm: { complete: async (p) => (calls.push(p), "step done") },
    };
    return { deps, calls };
  };

  test("`workflow <task>` is refused before anything is recorded or started", async () => {
    const { deps, calls } = setup();
    const out = await dispatchCommand(deps, actor(), "C7", "workflow fix the bug", { threadTs: "5.5" });
    expect(out).toContain("playground");
    expect(out).toContain("Nothing ran");
    expect(calls).toEqual([]);
    expect(deps.workflows!.activeFor("C7", "5.5")).toBeUndefined();
    // another thread still starts one
    expect(await dispatchCommand(deps, actor(), "C7", "workflow fix the bug", { threadTs: "6.6" })).not.toContain("Nothing ran");
  });

  test("a workflow already there (started before `on`): the worker step, its auto-continue and the front turn all stand down", async () => {
    const { deps, calls } = setup();
    const wf = deps.workflows!.start({ channelId: "C7", threadTs: "5.5", sessionId: "s1", task: "t", startedBy: OWNER }, NOW);
    const who = actor();
    expect(await runWorkflowTurn(deps, wf, who, "go", false)).toMatchObject({ wantsContinue: false, text: expect.stringContaining("Nothing ran") });
    expect(await runFrontTurn(deps, wf, who, "hi", "digest")).toMatchObject({ steers: [], text: expect.stringContaining("Nothing ran") });
    expect(calls).toEqual([]);
    expect(playgroundWorkflowRefusal(deps, "C7", "5.5", actor({ slackId: "U0OTHER" }))).toBeUndefined();
  });
});

describe("a contained turn's own bridged commands are contained too (the playground actor)", () => {
  const NOW = 1_000_000;
  const policyOpts = { fullCwd: "/work", sandboxCwd: "/scratch" };
  const configured = (deps: CommandDeps): CommandDeps => {
    const settings = createSettingsRepo(db);
    // `ticket` needs a tracker and `investigate` a log source before they start a model at all
    settings.set(SETTING_KEYS.ticketTracker, "https://tracker.example/board");
    settings.set(SETTING_KEYS.logSources, "grafana");
    return { ...deps, settings };
  };
  const bridged = (role = "pal") => bridgeUser({ slackId: OWNER, role: "owner", displayName: "Kai" }, { role }) as ReturnType<typeof actor>;
  const setup = (live: boolean) => {
    const calls: LlmCompleteParams[] = [];
    const repo = createPlaygroundRepo(openDatabase(":memory:"));
    if (live) repo.start({ channelId: "C7", threadTs: "5.5", role: "pal", startedBy: OWNER, startedAt: NOW - 1, expiresAt: NOW + HOUR });
    const deps: CommandDeps & WorkflowDeps = {
      ...build(),
      clock: () => NOW,
      playground: { ...repo, ready: async () => undefined },
      toolPolicy: (role) => toolPolicyFor(role, policyOpts),
      workflows: createWorkflowRepo(db),
      llm: { complete: async (p) => (calls.push(p), "ok") },
    };
    return { deps, calls };
  };

  test("`ticket` and `investigate` through the bridge never get the owner's policy: reduced, container-required", async () => {
    for (const [line, role] of [["ticket the thing is broken", "pal"], ["investigate why it is slow", "executer"]] as const) {
      const { deps: bare, calls } = setup(true);
      const deps = configured(bare);
      await dispatchCommand(deps, bridged(role), "C7", line, { fromBrainRun: true, threadTs: "5.5" });
      expect(calls.length).toBeGreaterThan(0); // the command did start a model, so the checks below are about it
      for (const c of calls) {
        expect(c.policy?.skipPermissions).toBe(false);
        expect(c.policy?.requireContainer).toBe(true);
      }
    }
  });

  test("it holds after the playground expired or was switched off: the turn's ticket outlives it, its role is the ticket's", async () => {
    const { deps: bare, calls } = setup(false);
    const deps = configured(bare);
    await dispatchCommand(deps, bridged("executer"), "C7", "investigate why it is slow", { fromBrainRun: true, threadTs: "5.5" });
    expect(calls.length).toBeGreaterThan(0);
    for (const c of calls) expect(c.policy).toMatchObject({ skipPermissions: false, requireContainer: true });
  });

  test("a bridged `workflow` is refused", async () => {
    const { deps, calls } = setup(true);
    const out = await dispatchCommand(deps, bridged("executer"), "C7", "workflow fix it", { fromBrainRun: true, threadTs: "5.5" });
    expect(out).toContain("does not run from a contained playground turn");
    expect(calls).toEqual([]);
    expect(deps.workflows!.activeFor("C7", "5.5")).toBeUndefined();
  });
});

describe("a quick review never starts in a playground thread, later rounds included", () => {
  const NOW = 1_000_000;
  const setup = () => {
    const calls: LlmCompleteParams[] = [];
    const repo = createPlaygroundRepo(openDatabase(":memory:"));
    repo.start({ channelId: "C7", threadTs: "5.5", role: "pal", startedBy: OWNER, startedAt: NOW - 1, expiresAt: NOW + HOUR });
    const deps: CommandDeps = {
      ...build(),
      clock: () => NOW,
      playground: { ...repo, ready: async () => undefined },
      llm: { complete: async (p) => (calls.push(p), "reviewed") },
    };
    return { deps, calls };
  };
  const url = "https://github.com/momoshub/x/pull/9";
  const start = (deps: CommandDeps, threadTs: string, who = actor()) =>
    startReview(deps, { actor: who, channelId: "C7", threadTs, url, identity: "human", botCredentialOk: true, reply: async () => {} });

  test("a round started by the review inbox (`startReview`, outside dispatchCommand) for the owner in a live playground thread is refused", async () => {
    const { deps, calls } = setup();
    const out = await start(deps, "5.5");
    expect(out).toContain("playground");
    expect(out).toContain("Nothing ran");
    expect(calls).toEqual([]);
  });

  test("so is the typed command and one a contained turn runs through the bridge", async () => {
    const { deps, calls } = setup();
    expect(await dispatchCommand(deps, actor(), "C7", `quick-review ${url}`, { threadTs: "5.5" })).toContain("Nothing ran");
    expect(await start(deps, "5.5", bridgeUser({ slackId: OWNER, role: "owner", displayName: "Kai" }, { role: "executer" }) as ReturnType<typeof actor>)).toContain("Nothing ran");
    expect(calls).toEqual([]);
  });

  test("another thread is not affected", async () => {
    const { deps } = setup();
    expect(await start(deps, "6.6")).not.toContain("Nothing ran");
  });
});

describe("a link to a reply is keyed on the thread's root, so it cannot dodge the playground", () => {
  const NOW = 1_000_000;
  const ROOT = "1793700990.971739";
  const REPLY_LINK = "https://x.slack.com/archives/C7/p1793700991000100"; // a reply, copied without ?thread_ts=
  const setup = (threadRoot: (channel: string, ts: string) => Promise<string | undefined>) => {
    const ran: { channelId: string; threadTs: string }[] = [];
    const repo = createPlaygroundRepo(openDatabase(":memory:"));
    repo.start({ channelId: "C7", threadTs: ROOT, role: "pal", startedBy: OWNER, startedAt: NOW - 1, expiresAt: NOW + HOUR });
    const base = build();
    const deps: CommandDeps = {
      ...base,
      clock: () => NOW,
      playground: { ...repo, ready: async () => undefined },
      slack: { ...base.slack, threadRoot } as CommandDeps["slack"],
      runTurn: async (r) => void ran.push({ channelId: r.channelId, threadTs: r.threadTs }),
    };
    return { deps, ran };
  };
  const slackSays = async () => ROOT;
  const slackBlind = async () => undefined;

  test("tell, reply and mindful reply|continue start the turn in the root's thread (where the playground is marked)", async () => {
    const { deps, ran } = setup(slackSays);
    await dispatchCommand(deps, actor(), "C1", `tell ${REPLY_LINK} hello`, { threadTs: "9.9" });
    await dispatchCommand(deps, actor(), "C1", `reply ${REPLY_LINK} hi`, { threadTs: "9.9" });
    await dispatchCommand(deps, actor(), "C1", `mindful reply ${REPLY_LINK} look again`, { threadTs: "9.9" });
    await Promise.resolve();
    expect(ran.length).toBeGreaterThanOrEqual(3);
    expect(ran.every((r) => r.channelId === "C7" && r.threadTs === ROOT)).toBe(true);
  });

  test("through the real admin client and Slack's real answer shape (the parent first), a reply link starts the turn at the root", async () => {
    const real = createSlackAdmin({
      conversations: { replies: async () => ({ ok: true, messages: [{ type: "message", ts: ROOT, thread_ts: ROOT, reply_count: 1 }] }) },
    } as unknown as WebClient);
    const { deps, ran } = setup(slackSays);
    await dispatchCommand({ ...deps, slack: { ...deps.slack, threadRoot: real.threadRoot } as CommandDeps["slack"] }, actor(), "C1", `tell ${REPLY_LINK} hello`, { threadTs: "9.9" });
    await Promise.resolve();
    expect(ran[0]).toEqual({ channelId: "C7", threadTs: ROOT });
  });

  test("Slack's answer wins over a thread_ts written into the link", async () => {
    const { deps, ran } = setup(slackSays);
    await dispatchCommand(deps, actor(), "C1", `tell ${REPLY_LINK}?thread_ts=1.1 hello`, { threadTs: "9.9" });
    await Promise.resolve();
    expect(ran[0]?.threadTs).toBe(ROOT);
  });

  test("when Slack cannot say which thread, a live playground in that channel makes the link refused: no turn starts", async () => {
    const { deps, ran } = setup(slackBlind);
    for (const text of [`tell ${REPLY_LINK} hello`, `reply ${REPLY_LINK} hi`, `mindful reply ${REPLY_LINK} x`, `mindful continue ${REPLY_LINK}`]) {
      expect(await dispatchCommand(deps, actor(), "C1", text, { threadTs: "9.9" })).toContain("playground is live in that channel");
    }
    await Promise.resolve();
    expect(ran).toEqual([]);
  });

  test("in a channel with no playground, an unresolved link behaves as before", async () => {
    const { deps, ran } = setup(slackBlind);
    await dispatchCommand(deps, actor(), "C1", "tell https://x.slack.com/archives/C8/p1793700991000100 hello", { threadTs: "9.9" });
    await Promise.resolve();
    expect(ran[0]).toEqual({ channelId: "C8", threadTs: "1793700991.000100" });
  });
});

describe("the playground command does not echo raw arguments", () => {
  test("backticks, line breaks and length are cleaned from a bad option, form, duration and role", async () => {
    const { deps } = withPlayground();
    const long = "x".repeat(300);
    for (const text of ["playground on --b`ad", "playground wat`ever\nmore", `playground on --ttl ${long}`, `playground on --as ${long}`]) {
      const out = await dispatchCommand(deps, actor(), "C7", text, inThread);
      expect(out.length).toBeLessThan(400);
      expect(out.split("`").length % 2).toBe(1);
      expect(out).not.toContain(long);
    }
  });
});

describe("a contained turn's bridge runs an allowlist of commands, and a role may not hold more", () => {
  const owner = { slackId: OWNER, role: "owner", displayName: "Kai" };
  const asPlayground = (role: string) => bridgeUser(owner, { role }) as ReturnType<typeof actor>;

  test("every command outside the allowlist is refused with one line, whatever the role was granted", async () => {
    const { deps } = withPlayground();
    for (const line of ["mindful continue https://x.slack.com/archives/C7/p1793700990971739", "tell https://x.slack.com/archives/C7/p1793700990971739 hi", "role list", "post C7 hi", "promote U2", "fanout x", "workflow x", "remind me in 1h x", "watch pr https://github.com/o/r/pull/1 look", "quick-review https://github.com/o/r/pull/1", "playground off", "stop"]) {
      for (const role of ["pal", "executer", "admin"]) {
        const out = await dispatchCommand(deps, asPlayground(role), "C7", line, { fromBrainRun: true, threadTs: "5.5" });
        expect(out).toContain("does not run from a contained playground turn");
      }
    }
  });

  test("the allowed ones still run (help, whoami, ping)", async () => {
    const { deps } = withPlayground();
    for (const line of ["help", "whoami", "ping"]) {
      const out = await dispatchCommand(deps, asPlayground("pal"), "C7", line, { fromBrainRun: true, threadTs: "5.5" });
      expect(out).not.toContain("does not run from a contained playground turn");
    }
    expect(PLAYGROUND_BRIDGE_COMMANDS.has("mindful")).toBe(false);
    // what is set now and fires later (a reminder posts as the bot, a watch runs a turn) is not something a contained turn may set
    expect(PLAYGROUND_BRIDGE_COMMANDS.has("remind")).toBe(false);
    expect(PLAYGROUND_BRIDGE_COMMANDS.has("watch")).toBe(false);
  });

  test("the owner's own typed commands are not on the allowlist path", async () => {
    const { deps } = withPlayground();
    const out = await dispatchCommand(deps, actor(), "C7", "whoami", { threadTs: "5.5" });
    expect(out).not.toContain("does not run from a contained playground turn");
  });

  test("a role holding a grant to a command seeded at admin or owner is refused as the playground role, by name", async () => {
    const registry = [{ name: "ask", minRole: "pal" }, { name: "ticket", minRole: "pal" }, { name: "investigate", minRole: "executer" }, { name: "mindful", minRole: "admin" }, { name: "role", minRole: "owner" }];
    const custom = (name: string, grants: string[]) => ({ name, rank: 1, description: "", enabled: true, grants, deniedTools: [] });
    const roles = staticBook([
      ...seededBook({ commands: registry }).list(),
      custom("helper", ["command:ask", "command:mindful"]),
      custom("plain", ["command:ask", "command:investigate"]),
      custom("owned", ["command:role"]),
    ]);
    expect(playgroundRoleRefusal(roles, "helper")).toContain("`mindful`");
    expect(playgroundRoleRefusal(roles, "owned")).toContain("`role`");
    expect(playgroundRoleRefusal(roles, "plain")).toBeUndefined();
    expect(playgroundRoleRefusal(roles, "executer")).toBeUndefined();
  });

  test("the refusal says the rule the code enforces, and so do the docs: the ceiling is the CURRENT executer row, not the seeded meaning", async () => {
    const registry = [{ name: "ask", minRole: "pal" }, { name: "mindful", minRole: "admin" }];
    const base = seededBook({ commands: registry }).list();
    const custom = (name: string, grants: string[]) => ({ name, rank: 1, description: "", enabled: true, grants, deniedTools: [] });
    // an owner who gave executer `mindful` moves the ceiling up: a role holding it now qualifies
    const widened = staticBook([...base.map((r) => (r.seed === "executer" ? { ...r, grants: [...r.grants, "command:mindful"] } : r)), custom("m", ["command:mindful"])]);
    expect(playgroundRoleRefusal(widened, "m")).toBeUndefined();
    // and one that took `ask` away from executer moves it down: a role holding `ask` is refused, by the same wording
    const narrowed = staticBook([...base.map((r) => (r.seed === "executer" ? { ...r, grants: r.grants.filter((g) => g !== "command:ask") } : r)), custom("a", ["command:ask"])]);
    const why = playgroundRoleRefusal(narrowed, "a");
    expect(why).toContain(PLAYGROUND_ROLE_CEILING);
    expect(why).toContain("`ask`");
    // with no executer row the pal row is the ceiling
    const noExecuter = staticBook([...base.filter((r) => r.seed !== "executer"), custom("m", ["command:mindful"])]);
    expect(playgroundRoleRefusal(noExecuter, "m")).toContain(PLAYGROUND_ROLE_CEILING);
    // the help and every doc use the same words, and none still says "seeded above executer"
    const root = join(import.meta.dir, "..", "..");
    for (const f of ["README.md", "SECURITY.md", "AGENTS.md"]) {
      const text = readFileSync(join(root, f), "utf8");
      expect(text).toContain(PLAYGROUND_ROLE_CEILING);
      expect(text).not.toContain("seeded above executer");
    }
    expect(playgroundHelpText("//bot")).toContain(PLAYGROUND_ROLE_CEILING);
    expect(playgroundHelpText("//bot")).not.toContain("seeded above executer");
  });

  test("`mindful continue` run as the playground actor runs as that actor, never as whoever asked last time", async () => {
    const mindful = SCHEDULE_COMMANDS.find((c) => c.name === "mindful")!;
    const ran: { slackUserId: string }[] = [];
    const { deps } = withPlayground();
    const link = "https://x.slack.com/archives/C7/p1793700990971739";
    const turns = { latestInThread: () => ({ outcome: "failed", request: "again", slackUserId: OWNER }) } as unknown as CommandDeps["turns"];
    const who = asPlayground("pal");
    const out = await mindful.run({ deps: { ...deps, turns, runTurn: async (r: Parameters<NonNullable<CommandDeps["runTurn"]>>[0]) => void ran.push(r) }, actor: who, channelId: "C7", args: ["continue", link], rest: `continue ${link}`, prefix: "//bot", slash: false } as unknown as Parameters<typeof mindful.run>[0]);
    expect(ran).toEqual([expect.objectContaining({ slackUserId: who.slackId })]);
    expect(ran[0]!.slackUserId).not.toBe(OWNER);
    expect(out).toContain("running that one again");
  });
});
