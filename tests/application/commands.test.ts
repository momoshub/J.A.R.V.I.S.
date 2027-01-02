import { describe, expect, test } from "bun:test";
import { createModelCatalog } from "../../src/application/modelCatalog.ts";
import { createModelCatalogRepo } from "../../src/infrastructure/db/modelCatalogRepo.ts";
import { createSettingsRepo } from "../../src/infrastructure/db/settingsRepo.ts";
import { createUsageRepo } from "../../src/infrastructure/db/usageRepo.ts";
import { createTurnLogRepo } from "../../src/infrastructure/db/turnLogRepo.ts";
import { createWatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import { createMuteRepo } from "../../src/infrastructure/db/muteRepo.ts";
import { createFollowRepo } from "../../src/infrastructure/db/followRepo.ts";
import { createReminderRepo } from "../../src/infrastructure/db/reminderRepo.ts";
import { DEFAULT_SNUB_REPLY } from "../../src/domain/snub.ts";
import { createReviewGuard } from "../../src/application/reviewGuard.ts";
import { commandLineOf, dispatchCommand, listCommandInfo, type CommandDeps } from "../../src/application/commands.ts";
import { respond, type RespondDeps } from "../../src/application/respond.ts";
import type { LlmPort } from "../../src/application/ports.ts";
import type { GitHubPort } from "../../src/application/github.ts";
import { BOMB_SIZE } from "../../src/domain/emoji.ts";
import { OWNER, db, actor, slackCalls, build } from "./commandsFixture.ts";
import { seededBook } from "../../src/domain/roleSeed.ts";
import { staticBook } from "../../src/domain/roles.ts";

describe("commandLineOf", () => {
  const P = "X/jarvis";
  test("plain chat is not a command", () => {
    expect(commandLineOf("hey what's up", P)).toBeUndefined();
  });
  test("configured prefix", () => {
    expect(commandLineOf("X/jarvis add @u1 admin", P)).toBe("add @u1 admin");
    expect(commandLineOf("X/jarvis", P)).toBe("");
  });
  test("legacy ! prefix always works", () => {
    expect(commandLineOf("!whoami", P)).toBe("whoami");
  });
  test("tolerates a leading mention", () => {
    expect(commandLineOf("<@UBOT> X/jarvis help", P)).toBe("help");
  });
  test("default prefix when none configured", () => {
    expect(commandLineOf("//bot help")).toBe("help");
  });
});

describe("dispatchCommand", () => {
  test("a role without the grant is refused the command, it leaves help, and the owner is untouched", async () => {
    const base = build();
    const book = seededBook({ commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })) });
    // the owner revoked `ping` from pal: the stored role simply lacks the grant
    const pal = book.get("pal")!;
    const deps = { ...base, roles: staticBook([{ ...pal, grants: pal.grants.filter((g) => g !== "command:ping") }, ...book.list().filter((r) => r.name !== "pal")]) };
    const asPal = actor({ slackId: "U3", role: "pal" });
    expect(await dispatchCommand(deps, asPal, "C1", "ping")).toBe("That command needs *executer or admin* access. You are *pal*.");
    const help = await dispatchCommand(deps, asPal, "C1", "help");
    expect(help).not.toContain("`ping`");
    expect(help).toContain("`whoami`");
    expect(await dispatchCommand(deps, actor(), "C1", "ping")).not.toContain("needs");
  });

  test("managing a member of a switched-off role sees their real record: remove, add, promote, users", async () => {
    const base = build();
    const raw = base.users;
    raw.upsert({ slackId: "U5", role: "executer", displayName: "Exe", addedBy: "UADM", createdAt: 7 });
    // U5's role is switched off: the enforced view hides them, the raw one does not.
    const enforced = { ...raw, get: (id: string) => (id === "U5" ? undefined : raw.get(id)), list: () => raw.list().filter((u) => u.slackId !== "U5") };
    const deps: CommandDeps = { ...base, users: enforced, rawUsers: raw };
    expect(await dispatchCommand(deps, actor(), "C1", "users")).toContain("*executer* (role switched off) `U5`");
    expect(await dispatchCommand(deps, actor(), "C1", "add <@U5> pal")).toContain("is now *pal*");
    expect(raw.get("U5")).toMatchObject({ role: "pal", addedBy: "UADM", createdAt: 7, displayName: "Exe" });
    expect(await dispatchCommand(deps, actor(), "C1", "promote <@U5>")).toContain("is now *admin*");
    expect(await dispatchCommand(deps, actor(), "C1", "remove <@U5>")).toContain("Access revoked");
    expect(raw.get("U5")).toBeUndefined();
  });

  test("help lists commands available to the role", async () => {
    const deps = build();
    const owner = await dispatchCommand(deps, actor(), "C1", "help");
    expect(owner).toContain("promote");
    const member = await dispatchCommand(deps, actor({ slackId: "U3", role: "pal" }), "C1", "help");
    expect(member).not.toContain("promote");
    expect(member).toContain("ask");
  });

  test("unknown command is reported", async () => {
    expect(await dispatchCommand(build(), actor(), "C1", "frobnicate")).toContain("do not recognise");
  });

  test("the removed workflow command (and its wf alias) is an unknown command", async () => {
    for (const line of ["workflow fix the build", "wf fix the build", "workflow stop", "workflow status"]) {
      expect(await dispatchCommand(build(), actor(), "C1", line, { threadTs: "1700000000.000001" }), line).toContain("do not recognise");
    }
  });

  test("a near miss is named instead of sending them to read the list", async () => {
    // every one of these is in the real command log, answered with nothing
    const deps = build();
    expect(await dispatchCommand(deps, actor(), "C1", "hel[")).toContain("help");
    expect(await dispatchCommand(deps, actor(), "C1", "who")).toContain("whoami");
    expect(await dispatchCommand(deps, actor(), "C1", "approvel https://github.com/o/r/pull/1")).toContain(
      "approve",
    );
  });

  test("a suggestion is never a door that turns out to be locked", async () => {
    // `promote` is owner-only, so a pal who nearly types it is not pointed at it
    const out = await dispatchCommand(build(), actor({ slackId: "U3", role: "pal" }), "C1", "promot");
    expect(out).not.toContain("Did you mean");
  });

  test("a bare PR url is not guessed into a review - it points at quick-review", async () => {
    const out = await dispatchCommand(build(), actor(), "C1", "https://github.com/o/r/pull/7");
    expect(out).toContain("do not recognise");
    expect(out).toContain("//bot quick-review <pr-url>");
    expect(slackCalls.posts).toEqual([]);
  });

  test("the retired `review` and `approve` are not commands: they point at quick-review and run nothing", async () => {
    const approved: string[] = [];
    const github: GitHubPort = {
      whoami: async () => undefined,
      reviewDecision: async () => undefined,
      approve: async (url) => {
        approved.push(url);
        return { ok: true };
      },
    };
    const deps = { ...build(), github };
    for (const word of ["approve", "review"]) {
      const out = await dispatchCommand(deps, actor(), "C1", `${word} https://github.com/o/r/pull/1`);
      expect(out).toContain(`do not recognise \`${word}\``);
      expect(out).toContain("//bot quick-review <pr-url>");
    }
    expect(approved).toEqual([]);
  });

  test("quick-review is not offered to, or run for, the brain's own run bridge", async () => {
    const out = await dispatchCommand(build(), actor(), "C1", "quick-review https://github.com/o/r/pull/1", {
      fromBrainRun: true,
    });
    expect(out).toContain("runs only when a person asks");
    expect(await dispatchCommand(build(), actor(), "C1", "rv https://github.com/o/r/pull/1", { fromBrainRun: true })).toContain(
      "runs only when a person asks",
    );
    // a typed line is the person's own ask, and still gets past the guard
    const typed = await dispatchCommand(build(), actor(), "C1", "quick-review https://github.com/o/r/pull/1");
    expect(typed).not.toContain("runs only when a person asks");
  });

  test("`<command> help` explains it instead of running it", async () => {
    const deps = build();
    const out = await dispatchCommand(deps, actor(), "C1", "ticket help");
    expect(out).toContain("ticket");
    expect(out).toContain("needs");
    // and nothing was spawned to answer it
    expect(slackCalls.posts).toEqual([]);
  });

  test("quick-review keeps its own, better help", async () => {
    const out = await dispatchCommand(build(), actor(), "C1", "quick-review help");
    expect(out).toContain("quick-review");
    expect(out).toContain("when a person asks");
    expect(out).toContain("review is requested from me on GitHub");
    expect(out).not.toContain("needs *pal* access");
  });

  test("role gate blocks under-privileged users", async () => {
    const deps = build();
    const out = await dispatchCommand(deps, actor({ slackId: "U3", role: "pal" }), "C1", "users");
    expect(out).toContain("admin");
    expect(out).toContain("access");
  });

  test("owner can add an admin; admin cannot", async () => {
    const deps = build();
    await dispatchCommand(deps, actor(), "C1", "add <@U1> admin");
    expect(deps.users.get("U1")?.role).toBe("admin");

    const deps2 = build();
    const admin = actor({ slackId: "U2", role: "admin" });
    const out = await dispatchCommand(deps2, admin, "C1", "add <@U1> admin");
    expect(out).toContain("rank below your own");
    expect(deps2.users.get("U1")).toBeUndefined();
  });

  test("a mention still reads after the transport has annotated it", async () => {
    // production sends `<@U1:Casey>`, not `<@U1>` - reading only the bare form
    // made every @user command silently target nobody
    const deps = build();
    await dispatchCommand(deps, actor(), "C1", "add <@U1:Casey> admin");
    expect(deps.users.get("U1")?.role).toBe("admin");

    await dispatchCommand(deps, actor(), "C1", "demote <@U1:Casey>");
    expect(deps.users.get("U1")?.role).toBe("pal");

    const limit = await dispatchCommand(deps, actor(), "C1", "limit <@U1:Casey> 25");
    expect(limit).toContain("<@U1>");
    expect(limit).toContain("25");
  });

  test("owner cannot be removed", async () => {
    const deps = build();
    deps.users.upsert(actor());
    const out = await dispatchCommand(deps, actor(), "C1", `remove <@${OWNER}>`);
    expect(out).toContain("cannot be removed");
  });

  test("promote and demote (owner only)", async () => {
    const deps = build();
    deps.users.upsert({ slackId: "U1", role: "pal", displayName: "", addedBy: "x", createdAt: 1 });
    await dispatchCommand(deps, actor(), "C1", "promote <@U1>");
    expect(deps.users.get("U1")?.role).toBe("admin");
    await dispatchCommand(deps, actor(), "C1", "demote <@U1>");
    expect(deps.users.get("U1")?.role).toBe("pal");
  });

  test("forget clears the channel", async () => {
    const deps = build();
    deps.messages.append({ channelId: "C1", slackUserId: OWNER, role: "user", content: "x" }, 1);
    expect(await dispatchCommand(deps, actor(), "C1", "forget")).toContain("Wiped 1");
  });

  test("learn / learnings / unlearn", async () => {
    const deps = build();
    const learned = await dispatchCommand(deps, actor(), "C1", "learn staging is at x.example.com");
    expect(learned).toContain("Learned");
    expect(deps.learnings!.list()[0]?.content).toBe("staging is at x.example.com");
    expect(await dispatchCommand(deps, actor(), "C1", "learnings")).toContain("staging is at x");
    const id = deps.learnings!.list()[0]!.id;
    await dispatchCommand(deps, actor(), "C1", `unlearn ${id}`);
    expect(deps.learnings!.list()).toHaveLength(0);
  });

  test("relearn rewords an existing learning", async () => {
    const deps = build();
    await dispatchCommand(deps, actor(), "C1", "learn staging is at old.example.com");
    const id = deps.learnings!.list()[0]!.id;

    const out = await dispatchCommand(deps, actor(), "C1", `relearn ${id} staging is at new.example.com`);
    expect(out).toContain(`#${id}`);
    expect(out).toContain("new.example.com");
    expect(deps.learnings!.list()[0]?.content).toBe("staging is at new.example.com");
    expect(deps.learnings!.list()).toHaveLength(1); // reworded, not duplicated
  });

  test("relearn needs an id that exists and something to say", async () => {
    const deps = build();
    await dispatchCommand(deps, actor(), "C1", "learn a fact");
    const id = deps.learnings!.list()[0]!.id;

    expect(await dispatchCommand(deps, actor(), "C1", "relearn")).toContain("Which one?");
    expect(await dispatchCommand(deps, actor(), "C1", "relearn notanumber hello")).toContain("Which one?");
    expect(await dispatchCommand(deps, actor(), "C1", `relearn ${id}`)).toContain("What should it say?");
    expect(await dispatchCommand(deps, actor(), "C1", "relearn 999 hello")).toContain("no learning #999");
    expect(deps.learnings!.list()[0]?.content).toBe("a fact"); // untouched throughout
  });

  test("relearn is executer-gated", async () => {
    const deps = build();
    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    expect(await dispatchCommand(deps, pal, "C1", "relearn 1 anything")).toContain("access");
  });

  test("an executer may follow, watch and curate learnings", async () => {
    const deps = build();
    const executer = actor({ slackId: "U0EXE0001", role: "executer" });
    for (const line of ["learn a fact", "learnings", "relearn 999 hello", "unlearn 999", "follow list", "mute list", "watch list"]) {
      expect(await dispatchCommand(deps, executer, "C1", line)).not.toContain("needs *admin* access");
    }
  });

  test("ask calls the brain", async () => {
    const deps = build();
    expect(await dispatchCommand(deps, actor(), "C1", "ask what is 2+2")).toBe("drafted answer");
  });

  test("ask is told where the feature list is; btw has no tools, so it is not", async () => {
    const systems: string[] = [];
    const deps = build();
    deps.featuresPage = "/repo/docs/reference/features.md";
    deps.llm = { complete: async (p) => (systems.push(p.system), "ok") };
    await dispatchCommand(deps, actor(), "C1", "ask can you hear audio");
    await dispatchCommand(deps, actor(), "C1", "btw can you hear audio");
    expect(systems.map((s) => s.includes("/repo/docs/reference/features.md"))).toEqual([true, false]);
  });

  test("ask and btw count as the person's own message only when typed, never from a brain run", async () => {
    const own: (boolean | undefined)[] = [];
    const deps = build();
    deps.llm = { complete: async (p) => (own.push(p.bill?.ownMessage), "ok") };
    for (const line of ["ask what is 2+2", "btw what is 2+2"]) {
      await dispatchCommand(deps, actor(), "C1", line);
      await dispatchCommand(deps, actor(), "C1", line, { fromBrainRun: true });
    }
    expect(own).toEqual([true, undefined, true, undefined]);
  });

  test("model reports the brain, and any per-role override", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    expect(await dispatchCommand(deps, actor(), "C1", "model")).toContain("claude-cli (opus)");

    await dispatchCommand(deps, actor(), "C1", "model pal haiku");
    const shown = await dispatchCommand(deps, actor(), "C1", "model");
    expect(shown).toContain("*pal*");
    expect(shown).toContain("haiku");
  });

  test("model shows what an alias means now, and refresh and rollback need the right to change a model", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    expect(await dispatchCommand(deps, actor(), "C1", "model refresh")).toContain("is off here (`MODEL_CATALOG`)");
    let page = "claude-opus-9-1";
    deps.modelCatalog = createModelCatalog({
      enabled: true,
      refreshMs: 1,
      clock: () => 1,
      store: createModelCatalogRepo(db),
      source: { models: async () => page, prices: async () => "" },
      probe: async (m) => (m === "opus" ? "claude-opus-5-5" : m.startsWith("claude-") ? m : `claude-${m}-5`),
      cliVersion: async () => "1",
      operator: {},
      tellOwner: async () => undefined,
      prefix: "//bot",
      log: () => {},
    });
    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    for (const line of ["model refresh", "model rollback opus"]) expect(await dispatchCommand(deps, pal, "C1", line)).toContain("You are not allowed");
    expect(deps.modelCatalog.rows()).toEqual([]);

    expect(await dispatchCommand(deps, actor(), "C1", "model refresh")).toContain("`opus` moved to `claude-opus-9-1`");
    await dispatchCommand(deps, actor(), "C1", "model pal opus");
    expect(await dispatchCommand(deps, actor(), "C1", "model")).toContain("`opus` (now `claude-opus-9-1`)");

    expect(await dispatchCommand(deps, actor(), "C1", "model rollback")).toContain("Which model family?");
    expect(await dispatchCommand(deps, actor(), "C1", "model rollback banana")).toContain("Which model family?");
    expect(await dispatchCommand(deps, actor(), "C1", "model rollback opus")).toContain("is back on `claude-opus-5-5`");
    expect(await dispatchCommand(deps, actor(), "C1", "model rollback opus")).toContain("no earlier model");
    expect(await dispatchCommand(deps, actor(), "C1", "model refresh")).toContain("(`claude-opus-9-1` was rolled back)");
    expect(await dispatchCommand(deps, actor(), "C1", "model refresh opus")).toContain("`opus` moved to `claude-opus-9-1`");
    page = "";
    expect(await dispatchCommand(deps, actor(), "C1", "model refresh")).toContain("Not everything worked: source:");
  });

  test("an admin sets a role's model; a pal cannot", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);

    const out = await dispatchCommand(deps, actor(), "C1", "model pal haiku");
    expect(out).toContain("haiku");
    expect(deps.settings.get("model:pal")).toBe("haiku");

    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    expect(await dispatchCommand(deps, pal, "C1", "model pal opus")).toContain("You are not allowed");
    expect(deps.settings.get("model:pal")).toBe("haiku");
    // but a pal may look
    expect(await dispatchCommand(deps, pal, "C1", "model pal")).toContain("haiku");
  });

  test("a channel can be pinned, here or by reference", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);

    const here = await dispatchCommand(deps, actor(), "C1", "model here sonnet");
    expect(here).toContain("<#C1>");
    expect(deps.settings.get("model:channel:C1")).toBe("sonnet");

    await dispatchCommand(deps, actor(), "C1", "model <#C2|general> haiku");
    expect(deps.settings.get("model:channel:C2")).toBe("haiku");

    expect(await dispatchCommand(deps, actor(), "C1", "model here")).toContain("sonnet");
    await dispatchCommand(deps, actor(), "C1", "model here default");
    expect(deps.settings.get("model:channel:C1")).toBe("");
  });

  test("a pal cannot pin a channel, and nonsense targets are refused", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const pal = actor({ slackId: "U0PAL0001", role: "pal" });

    expect(await dispatchCommand(deps, pal, "C1", "model here haiku")).toContain("You are not allowed");
    expect(deps.settings.get("model:channel:C1")).toBeUndefined();
    expect(await dispatchCommand(deps, actor(), "C1", "model banana haiku")).toContain("A role, an agent kind or a channel");
  });

  test("subagent, worker, plan and loop models show their defaults and are set like a role's", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    expect(await dispatchCommand(deps, actor(), "C1", "model")).toContain(
      "Handed-off work: subagent `sonnet`, worker `sonnet`, plan `opus`, loop `sonnet`, reviewer `opus`.",
    );
    expect(await dispatchCommand(deps, actor(), "C1", "model plan")).toContain("*plan* uses the default, `opus`");

    expect(await dispatchCommand(deps, actor(), "C1", "model worker haiku")).toContain("*worker* now runs on `haiku`");
    expect(deps.settings.get("model:worker")).toBe("haiku");
    expect(await dispatchCommand(deps, actor(), "C1", "model")).toContain("worker `haiku`");

    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    expect(await dispatchCommand(deps, pal, "C1", "model subagent opus")).toContain("You are not allowed");
    expect(deps.settings.get("model:subagent")).toBeUndefined();

    await dispatchCommand(deps, actor(), "C1", "model worker default");
    expect(deps.settings.get("model:worker")).toBe("");
    expect(await dispatchCommand(deps, actor(), "C1", "model worker")).toContain("uses the default, `sonnet`");

    expect(await dispatchCommand(deps, actor(), "C1", "model loop")).toContain("*loop* uses the default, `sonnet`");
    await dispatchCommand(deps, actor(), "C1", "model loop haiku");
    expect(deps.settings.get("model:loop")).toBe("haiku");
  });

  test("model default clears the override, and junk is refused", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    await dispatchCommand(deps, actor(), "C1", "model pal haiku");

    expect(await dispatchCommand(deps, actor(), "C1", "model pal not a model")).toContain("Which model?");
    expect(deps.settings.get("model:pal")).toBe("haiku");

    await dispatchCommand(deps, actor(), "C1", "model pal default");
    expect(deps.settings.get("model:pal")).toBe("");
    expect(await dispatchCommand(deps, actor(), "C1", "model pal")).toContain("uses the default");
  });

  const LINK = "https://team.slack.com/archives/C0TEST00001/p1787122692303399";

  test("rv reviews a PR via the brain", async () => {
    const out = await dispatchCommand(build(), actor(), "C1", "rv https://github.com/o/r/pull/1");
    expect(out).toBe("drafted answer");
  });

  test("watch stores the wait instead of holding the turn open", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    const out = await dispatchCommand(
      { ...deps, watches },
      actor(),
      "C1",
      "watch --every 1m --until 30m promote be US then SG -- gh run view 1 | grep -q completed",
      { threadTs: "9.9" },
    );
    expect(out).toContain("watching");
    const [w] = watches.waiting();
    expect(w?.note).toBe("promote be US then SG");
    expect(w?.check).toBe("gh run view 1 | grep -q completed");
    expect(w?.threadTs).toBe("9.9");
    // the first check waits an interval - the thing has only just started
    expect(w?.nextAt).toBe(deps.clock() + 60_000);
  });

  test("a pal may watch a PR or set a timer, but not schedule a shell", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    const pal = actor({ slackId: "U0PAL0010", role: "pal" });
    deps.users.upsert(pal);
    const run = (line: string) => dispatchCommand({ ...deps, watches }, pal, "C1", line, { threadTs: "9.8" });

    const shell = await run("watch promote it -- rm -rf ~");
    expect(shell).toContain("needs the *watch:shell* permission");
    // naming a wait does not smuggle the shell past the gate either
    expect(await run("watch pr https://github.com/o/r/pull/9 promote it -- uname -a")).toContain("needs the *watch:shell* permission");
    expect(watches.waiting()).toEqual([]);

    expect(await run("watch pr https://github.com/o/r/pull/9 promote it")).toContain("following it until it is merged or closed");
    expect(await run("watch --until 30m look again")).toContain("pick this up again");
    expect(watches.waiting()).toHaveLength(2);

    // list shows a pal only their own watches
    await dispatchCommand({ ...deps, watches }, actor(), "C2", "watch --until 1h someone else's", { threadTs: "7.7" });
    const listed = await run("watch list");
    expect(listed).not.toContain("<#C2>");
    expect(await dispatchCommand({ ...deps, watches }, actor(), "C1", "watch list")).toContain("<#C2>");
  });

  test("a quoted watch note is one note through the command, and a check lost inside it is said out loud (bug #116)", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    const pal = actor({ slackId: "U0PAL0011", role: "pal" });
    deps.users.upsert(pal);
    const run = (line: string) => dispatchCommand({ ...deps, watches }, pal, "C1", line, { threadTs: "9.9" });

    // a pal has no shell watch: had the ` -- ` been the separator, this would be refused as a shell check
    const pr = await run(`watch pr https://github.com/o/r/pull/9 "on green: post --to the thread (and merge) -- then close"`);
    expect(pr).toContain("following it until it is merged or closed");
    expect(pr).not.toContain("Nothing is checked");
    expect(watches.waiting().at(-1)?.note).toBe("on green: post --to the thread (and merge) -- then close");

    const timer = await run(`watch --until 30m "re-arm it -- gh pr checks 9 | grep -q pass"`);
    expect(timer).toContain("pick this up again");
    expect(timer).toContain("Nothing is checked: the ` -- ` is inside the note");
    expect(await run("watch --until 30m look again")).not.toContain("Nothing is checked");
  });

  test("watch pr builds its own predicate - no shell to invent", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    const out = await dispatchCommand(
      { ...deps, watches },
      actor(),
      "C1",
      "watch pr <https://github.com/o/r/pull/9|o/r#9> promote it",
      { threadTs: "9.9" },
    );
    expect(out).toContain("a CI result, red or green, a review, a comment, a push");
    expect(out).toContain("following it until it is merged or closed");
    expect(out).toContain("you can still talk to me");
    const [w] = watches.waiting();
    expect(w?.check).toBe(`'/b/bun' '/x/pr-watch-wait.ts' 'https://github.com/o/r/pull/9' '--since=${deps.clock()}'`);
    expect(w?.note).toBe("promote it");
  });

  test("watch reply waits for an answer in a thread, from now on", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    const out = await dispatchCommand(
      { ...deps, watches, slackWaitScript: "/x/slack-wait.sh" },
      actor(),
      "C1",
      "watch reply https://x.slack.com/archives/C7/p1793700990971739 from <@U2> use what they say",
      { threadTs: "9.9" },
    );
    expect(out).toContain("a reply in that thread");
    expect(out).toContain("<@U2>");
    const [w] = watches.waiting();
    expect(w?.check).toContain("/x/slack-wait.sh 'C7' '1793700990.971739'");
    expect(w?.check).toContain("'U2'");
  });

  test("watch reply names its thread for the Slack event, skips the bot's own post and starts after the ts it is told", async () => {
    const deps = { ...build(), slackWaitScript: "/x/slack-wait.sh", botUserId: async () => "UBOT" };
    const watches = createWatchRepo(db);
    const link = "https://x.slack.com/archives/C7/p1793700990971739";
    await dispatchCommand({ ...deps, watches, clock: () => 1_793_800_000_000 }, actor(), "C1", `watch reply ${link} use what they say`, { threadTs: "9.9" });
    const [first] = watches.waiting();
    expect([first?.replyChannel, first?.replyRoot, first?.replyFrom]).toEqual(["C7", "1793700990.971739", ""]);
    expect(first?.check).toMatch(/slack-wait.sh 'C7' '1793700990.971739' '\d+\.\d+' '' 'UBOT'$/);
    expect(first?.replyAfter).not.toBe("");
    // an instruction typed after a fire does not become the answer: without --after only what is said from now counts
    watches.claim(first!.id, Date.now(), "1793701000.000500");
    await dispatchCommand({ ...deps, watches, clock: () => 1_793_800_000_000 }, actor(), "C1", `watch reply ${link} use what they say`, { threadTs: "9.9" });
    const [plain] = watches.waiting();
    expect(plain?.replyAfter).toBe("1793800000.000000");
    // the fired turn names the message that fired, and the next watch starts after exactly that
    watches.cancel(plain!.id, 1);
    await dispatchCommand({ ...deps, watches, clock: () => 1_793_800_000_000 }, actor(), "C1", `watch reply ${link} --after 1793701000.000500 use what they say`, { threadTs: "9.9" });
    const [next] = watches.waiting();
    expect(next?.replyAfter).toBe("1793701000.000500");
    expect(next?.check).toContain("'C7' '1793700990.971739' '1793701000.000500' '' 'UBOT'");
    // a link to a reply in a thread names the thread, not the reply
    await dispatchCommand({ ...deps, watches, clock: () => 1_793_800_000_000 }, actor(), "C1", `watch reply ${link}?thread_ts=1793700000.000100&cid=C7 do it`, { threadTs: "9.9" });
    expect(watches.waitingReply("C7", "1793700000.000100")).toHaveLength(1);
  });

  test("a broken shell check is refused at creation with the reason, and no watch is set", async () => {
    const watches = createWatchRepo(db);
    const checked: string[] = [];
    const deps = {
      ...build(),
      watches,
      validateCheck: async (cmd: string) => (checked.push(cmd), cmd.includes("bad") ? "sh -n rejects it: syntax error" : undefined),
    };
    const before = watches.waiting().length;
    const out = await dispatchCommand(deps, actor(), "C1", "watch promote it -- bad (", { threadTs: "9.9" });
    expect(out).toContain("Not set");
    expect(out).toContain("sh -n rejects it: syntax error");
    expect(watches.waiting()).toHaveLength(before);
    const ok = await dispatchCommand(deps, actor(), "C1", "watch promote it -- true", { threadTs: "9.9" });
    expect(ok).toContain("watching");
    expect(watches.waiting()).toHaveLength(before + 1);
    expect(checked).toEqual(["bad (", "true"]);
  });

  test("a named wait is validated too, and a plain timer has nothing to validate", async () => {
    const watches = createWatchRepo(db);
    const checked: string[] = [];
    const deps = { ...build(), watches, validateCheck: async (cmd: string) => (checked.push(cmd), "a dry run of it failed: exit 2: thread_not_found") };
    const before = watches.waiting().length;
    const out = await dispatchCommand(deps, actor(), "C1", "watch url https://x.test/ promote it", { threadTs: "9.9" });
    expect(out).toContain("thread_not_found");
    expect(checked).toHaveLength(1);
    expect(watches.waiting()).toHaveLength(before);
    await dispatchCommand(deps, actor(), "C1", "watch --until 5m look again", { threadTs: "9.9" });
    expect(checked).toHaveLength(1);
    expect(watches.waiting()).toHaveLength(before + 1);
  });

  test("watch worker waits on an Orca dispatch, every 30s for 3h", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    const out = await dispatchCommand(
      { ...deps, watches, orcaWorkerWait: ["/b/bun", "/x/orca-worker-wait.ts"] },
      actor(),
      "C1",
      "watch worker ctx_b3290a07f606 merge its PR",
      { threadTs: "9.9" },
    );
    expect(out).toContain("Orca worker `ctx_b3290a07f606` to finish, die, stop for input or sit idle");
    expect(out).toContain("checking every 30s and giving up after 3h00m");
    const [w] = watches.waiting();
    expect(w?.check).toBe("'/b/bun' '/x/orca-worker-wait.ts' 'ctx_b3290a07f606'");
    expect(w?.everyMs).toBe(30_000);
    expect(w?.note).toBe("merge its PR");

    const past = await dispatchCommand(
      { ...deps, watches, orcaWorkerWait: ["/b/bun", "/x/orca-worker-wait.ts"] },
      actor(),
      "C1",
      "watch worker ctx_b3290a07f606 --past-wait merge its PR",
      { threadTs: "8.8" },
    );
    expect(past).toContain("to finish, die or sit idle");
    expect(past).not.toContain("stop for input");
  });

  test("watch review waits on a PR's review on GitHub, from the arm time, and is held to the shell-check bar", async () => {
    const deps = { ...build(), watches: createWatchRepo(db), prReviewWait: ["/b/bun", "/x/pr-review-wait.ts"] };
    const url = "https://github.com/o/r/pull/7";
    const out = await dispatchCommand(deps, actor(), "C1", `watch review ${url} ping the reviewer in this thread`, { threadTs: "5.5" });
    expect(out).toContain(`waiting for the review on ${url} to move`);
    const w = deps.watches.waiting().at(-1);
    expect(w?.check).toBe(`'/b/bun' '/x/pr-review-wait.ts' '${url}' '--since=${deps.clock()}'`);
    // it asks reviewers again with the bot's gh login: a pal may not arm one
    const pal = await dispatchCommand(deps, actor({ slackId: "U3", role: "pal" }), "C1", `watch review ${url} tell me`, { threadTs: "4.4" });
    expect(pal).toContain("needs the");
    expect(deps.watches.waiting().filter((x) => x.threadTs === "4.4")).toEqual([]);
  });

  test("watch worker --est outlives its look and a successor inherits the respawn count without --respawns", async () => {
    const deps = { ...build(), watches: createWatchRepo(db), orcaWorkerWait: ["/b/bun", "/x/orca-worker-wait.ts"] };
    const now = deps.clock();
    const dead = deps.watches.add(
      { channelId: "C1", threadTs: "7.7", slackUserId: "U1", note: "x", check: "true", everyMs: 30_000, deadlineAt: now + 3_600_000, createdAt: now },
      now,
    );
    deps.watches.claim(dead.id, now);
    deps.watches.noteRespawn(dead.id, 2, now);
    await dispatchCommand(deps, actor(), "C1", "watch worker ctx_b3290a07f606 --est 3h merge its PR", { threadTs: "7.7" });
    const [w] = deps.watches.waiting();
    expect(w?.check).toContain("'--respawns=2'");
    expect(w?.deadlineAt).toBeGreaterThan(now + Math.ceil(3 * 3_600_000 * 1.2));
    // The note was taken: an unrelated job on the thread starts at zero.
    await dispatchCommand(deps, actor(), "C1", "watch worker ctx_c3290a07f606 --est 1h other job", { threadTs: "7.7" });
    expect(deps.watches.waiting().at(-1)?.check).toContain("'--respawns=0'");
    // A count the model passes is never lowered below what is passed.
    await dispatchCommand(deps, actor(), "C1", "watch worker ctx_d3290a07f606 --est 1h --respawns 1 again", { threadTs: "6.6" });
    expect(deps.watches.waiting().at(-1)?.check).toContain("'--respawns=1'");
  });

  test("a named wait with the wrong sort of target is refused", async () => {
    const out = await dispatchCommand(
      { ...build(), watches: createWatchRepo(db) },
      actor(),
      "C1",
      "watch pr the-big-one do it",
      { threadTs: "9.9" },
    );
    expect(out).toContain("needs a GitHub pull request url");
  });

  test("remind stores a reminder for whoever asked, in this thread", async () => {
    const reminders = createReminderRepo(db);
    const out = await dispatchCommand(
      { ...build(), reminders, tzOffsetMinutes: () => 0 },
      actor(),
      "C1",
      "remind me in 2h check the deploy",
      { threadTs: "9.9" },
    );
    expect(out).toContain("I will remind you");
    expect(out).toContain("remind cancel");
    const [r] = reminders.waiting();
    expect(r?.dueAt).toBe(42 + 7_200_000);
    expect(r?.targets).toEqual([OWNER]);
    expect(r?.threadTs).toBe("9.9");
    expect(r?.text).toBe("check the deploy");
  });

  test("remind with no time explains itself and stores nothing", async () => {
    const reminders = createReminderRepo(db);
    const out = await dispatchCommand({ ...build(), reminders }, actor(), "C1", "remind me something");
    expect(out).toContain("say when");
    expect(reminders.waiting()).toHaveLength(0);
  });

  test("remind list and cancel, and only your own", async () => {
    const reminders = createReminderRepo(db);
    const deps = { ...build(), reminders, tzOffsetMinutes: () => 0 };
    await dispatchCommand(deps, actor(), "C1", "remind <@U2> in 1h ship it");
    const [r] = reminders.waiting();
    expect(await dispatchCommand(deps, actor(), "C1", "remind list")).toContain(`#${r?.id}`);
    const stranger = actor({ slackId: "U9", role: "pal" });
    expect(await dispatchCommand(deps, stranger, "C1", `remind cancel ${r?.id}`)).toContain("not yours");
    expect(await dispatchCommand(deps, actor(), "C1", `remind cancel ${r?.id}`)).toContain("cancelled");
    expect(reminders.waiting()).toHaveLength(0);
  });

  test("a watch needs a thread to come back to", async () => {
    const out = await dispatchCommand(
      { ...build(), watches: createWatchRepo(db) },
      actor(),
      "C1",
      "watch do the thing -- true",
    );
    expect(out).toContain("belongs to a thread");
  });

  test("setting a shell check on a timer is executer and up", async () => {
    const out = await dispatchCommand(
      { ...build(), watches: createWatchRepo(db) },
      actor({ slackId: "U3", role: "pal" }),
      "C1",
      "watch do it -- true",
      { threadTs: "9.9" },
    );
    expect(out).toContain("needs the *watch:shell* permission");
  });

  test("watch cancel ends the ones on this thread", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    const d = { ...deps, watches };
    await dispatchCommand(d, actor(), "C1", "watch promote it -- true", { threadTs: "9.9" });
    const out = await dispatchCommand(d, actor(), "C1", "watch cancel", { threadTs: "9.9" });
    expect(out).toContain("stopped 1 watch");
    expect(watches.waiting()).toHaveLength(0);
  });

  test("watch cancel <id> ends only that watch, and says when it had already fired", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    const d = { ...deps, watches };
    await dispatchCommand(d, actor(), "C1", "watch first -- true", { threadTs: "9.9" });
    await dispatchCommand(d, actor(), "C1", "watch second -- true", { threadTs: "9.9" });
    const [a, b] = watches.waiting();
    expect(await dispatchCommand(d, actor(), "C1", `watch cancel ${a?.id}`, { threadTs: "9.9" })).toContain(`stopped watch #${a?.id}`);
    expect(watches.waiting().map((w) => w.id)).toEqual([b?.id ?? -1]);
    watches.settle(b?.id ?? -1, "fired", 1);
    // The bug: this used to answer "nothing was being watched here".
    expect(await dispatchCommand(d, actor(), "C1", `watch cancel #${b?.id}`, { threadTs: "9.9" })).toContain("had already fired");
    expect(await dispatchCommand(d, actor(), "C1", "watch cancel 99999", { threadTs: "9.9" })).toContain("no watch #99999");
  });

  test("watch cancel <id> of someone else's watch in another thread needs watch:shell", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    const d = { ...deps, watches };
    await dispatchCommand(d, actor(), "C1", "watch it -- true", { threadTs: "9.9" });
    const [w] = watches.waiting();
    const stranger = actor({ slackId: "U9", role: "pal" });
    expect(await dispatchCommand(d, stranger, "C1", `watch cancel ${w?.id}`, { threadTs: "1.1" })).toContain("not yours");
    expect(watches.waiting()).toHaveLength(1);
  });

  test("watch list says what it is waiting for, or that it is not", async () => {
    const deps = build();
    const watches = createWatchRepo(db);
    expect(await dispatchCommand({ ...deps, watches }, actor(), "C1", "watch list")).toContain(
      "not waiting for anything",
    );
    await dispatchCommand({ ...deps, watches }, actor(), "C1", "watch promote it -- true", { threadTs: "9.9" });
    expect(await dispatchCommand({ ...deps, watches }, actor(), "C1", "watch list")).toContain("every 1m");
  });

  test("mindful leads with what is stuck, not with what is busy", async () => {
    const deps = build();
    const turns = createTurnLogRepo(db);
    turns.add({
      runId: "r1", channelId: "C9", threadTs: "5.5", slackUserId: "U7", kind: "chat",
      request: "why is form-analytics slow", outcome: "failed", error: "disk I/O error",
      startedAt: 1, endedAt: 2,
    });
    const out = await dispatchCommand({ ...deps, turns }, actor(), "C1", "mindful");
    expect(out).toContain("stuck");
    expect(out).toContain("why is form-analytics slow");
    expect(out).toContain("disk I/O error");
    expect(out).toContain("mindful continue"); // tells you what to do about it
  });

  test("mindful is admin and up only - it quotes people across every channel", async () => {
    const out = await dispatchCommand(build(), actor({ slackId: "U3", role: "pal" }), "C1", "mindful");
    expect(out).toContain("needs *admin*");
  });

  test("mindful continue runs the dead turn again, as whoever asked for it", async () => {
    const deps = build();
    const turns = createTurnLogRepo(db);
    turns.add({
      runId: "r1", channelId: "C9", threadTs: "1793700990.971739", slackUserId: "U7", kind: "chat",
      request: "fix the view", outcome: "failed", error: "boom", startedAt: 1, endedAt: 2,
    });
    const ran: unknown[] = [];
    const out = await dispatchCommand(
      { ...deps, turns, runTurn: async (r) => void ran.push(r) },
      actor(),
      "C1",
      "mindful continue https://x.slack.com/archives/C9/p1793700990971739",
    );
    expect(ran).toEqual([
      { channelId: "C9", threadTs: "1793700990.971739", slackUserId: "U7", text: "fix the view" },
    ]);
    expect(out).toContain("<@U7>");
  });

  test("mindful continue refuses a thread that is fine, rather than repeating work", async () => {
    const deps = build();
    const turns = createTurnLogRepo(db);
    turns.add({
      runId: "r", channelId: "C9", threadTs: "1793700990.971739", slackUserId: "U7", kind: "chat",
      request: "done already", outcome: "ok", error: "", startedAt: 1, endedAt: 2,
    });
    const ran: unknown[] = [];
    const out = await dispatchCommand(
      { ...deps, turns, runTurn: async (r) => void ran.push(r) },
      actor(),
      "C1",
      "mindful continue https://x.slack.com/archives/C9/p1793700990971739",
    );
    expect(ran).toHaveLength(0);
    expect(out).toContain("finished fine");
  });

  test("mindful reply nudges a thread, and says nothing is guaranteed", async () => {
    const ran: { text: string }[] = [];
    const out = await dispatchCommand(
      { ...build(), runTurn: async (r) => void ran.push(r) },
      actor(),
      "C1",
      "mindful reply https://x.slack.com/archives/C9/p1793700990971739",
    );
    expect(ran[0]?.text).toContain("reply only if you have something");
    expect(out).toContain("only if it has something");
  });

  test("mindful reply carries what you told it to say", async () => {
    const ran: { text: string }[] = [];
    await dispatchCommand(
      { ...build(), runTurn: async (r) => void ran.push(r) },
      actor(),
      "C1",
      "mindful reply https://x.slack.com/archives/C9/p1793700990971739 ask Bea about the mirror",
    );
    expect(ran[0]?.text).toBe("ask Bea about the mirror");
  });

  test("note with a page url updates that page instead of making another", async () => {
    const PAGE = "https://notion.so/Runbook-1a2b3c4d5e6f7081920a1b2c3d4e5f60";
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.settings.set("notion_parent", "https://notion.so/parent");
    let system = "";
    const llm: LlmPort = {
      complete: async (p) => {
        system = p.system;
        return PAGE;
      },
    };
    await dispatchCommand({ ...deps, llm }, actor(), "C1", `note /tmp/doc.md <${PAGE}|Runbook>`);
    expect(system).toContain("updating a document in Notion");
    expect(system).toContain(PAGE);
    expect(system).toContain("do NOT create a new page");
  });

  test("note with no page url still just publishes one", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.settings.set("notion_parent", "https://notion.so/parent");
    let system = "";
    const llm: LlmPort = { complete: async (p) => ((system = p.system), "ok") };
    await dispatchCommand({ ...deps, llm }, actor(), "C1", "note /tmp/doc.md Deployment Runbook");
    expect(system).toContain("publishing a document into Notion");
    expect(system).toContain("Title: Deployment Runbook");
  });

  test("an update does not need a configured parent - it knows where it is going", async () => {
    const PAGE = "1a2b3c4d5e6f7081920a1b2c3d4e5f60";
    const deps = build();
    deps.settings = createSettingsRepo(db); // no notion_parent set
    let system = "";
    const llm: LlmPort = { complete: async (p) => ((system = p.system), "ok") };
    const out = await dispatchCommand({ ...deps, llm }, actor(), "C1", `note /tmp/doc.md --into ${PAGE}`);
    expect(out).not.toContain("nowhere to put it");
    expect(system).toContain("updating a document in Notion");
  });

  test("a target that is not a page is refused rather than published somewhere", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.settings.set("notion_parent", "https://notion.so/parent");
    const out = await dispatchCommand(deps, actor(), "C1", "note /tmp/doc.md --into the-runbook");
    expect(out).toContain("not a Notion page");
  });

  test("btw answers from the thread without joining it", async () => {
    const deps = build();
    deps.messages.append(
      { channelId: "C1", slackUserId: "U1", role: "user", content: "we are migrating the orders table", slackTs: "1.1", threadTs: "9.9" },
      1,
    );
    let seen: { system: string; messages: { content: string }[]; policy?: { disallowedTools?: readonly string[] }; session?: unknown } | undefined;
    const llm: LlmPort = {
      complete: async (p) => {
        seen = p as never;
        return "short answer";
      },
    };
    const out = await dispatchCommand({ ...deps, llm }, actor(), "C1", "btw what is a CTE again?", {
      threadTs: "9.9",
    });

    expect(out).toBe("short answer");
    // it READ the thread
    expect(seen?.messages.some((m) => m.content.includes("migrating the orders table"))).toBe(true);
    expect(seen?.messages[seen.messages.length - 1]?.content).toBe("what is a CTE again?");
    // and did not join it: no session to resume, nothing written back
    expect(seen?.session).toBeUndefined();
    expect(deps.messages.recentForThread("C1", "9.9", 10)).toHaveLength(1);
  });

  test("btw has no tools, by denial rather than by an allow-list", async () => {
    // an allow-list pre-approves what is on it and does not refuse what is off
    // it, measured against the CLI - so an empty one would deny nothing
    const deps = build();
    let policy: { disallowedTools?: readonly string[]; skipPermissions?: boolean } | undefined;
    const llm: LlmPort = {
      complete: async (p) => {
        policy = p.policy as never;
        return "answer";
      },
    };
    await dispatchCommand({ ...deps, llm }, actor(), "C1", "btw anything");
    expect(policy?.skipPermissions).toBe(false);
    expect(policy?.disallowedTools).toContain("Bash");
    expect(policy?.disallowedTools).toContain("Read");
    expect(policy?.disallowedTools).toContain("WebFetch");
  });

  test("btw with no question asks for one rather than spending a turn", async () => {
    const out = await dispatchCommand(build(), actor(), "C1", "btw");
    expect(out).toContain("side question");
  });

  test("spend says who spent it and on what, at list price", async () => {
    const deps = build();
    const usage = createUsageRepo(db);
    const add = (slackUserId: string, kind: string, costUsd: number) =>
      usage.add(
        {
          slackUserId,
          kind,
          channelId: "C1",
          model: "claude-opus-5-5",
          payer: "bot",
          inputTokens: 1,
          outputTokens: 1,
          cacheRead: 0,
          cacheWrite: 0,
          costUsd,
          durationMs: 1000,
        },
        40, // deps.clock() is 42, so this is inside any window
      );
    add(OWNER, "review", 3);
    add("U3", "chat", 1);
    deps.users.upsert(actor());

    const out = await dispatchCommand({ ...deps, usage }, actor(), "C1", "spend");
    expect(out).toContain("list price");
    expect(out).toContain("$4.00");
    expect(out).toContain("review");
    expect(out).toContain("Kai"); // the owner's display name, not a raw id
  });

  test("spend without a recorder says so instead of reporting zero", async () => {
    const out = await dispatchCommand(build(), actor(), "C1", "spend");
    expect(out).toContain("not recording");
  });

  test("investigate and forget are closed to a pal", async () => {
    const deps = build();
    const pal = actor({ slackId: "U0PAL0008", role: "pal" });
    deps.users.upsert(pal);
    expect(await dispatchCommand(deps, pal, "C1", "investigate why")).toContain("needs *executer or admin*");
    expect(await dispatchCommand(deps, pal, "C1", "forget")).toContain("needs *executer or admin*");
  });

  test("rv --policy first approves in code before the brain runs, announced after 'reviewing'", async () => {
    const PR = "https://github.com/o/r/pull/1";
    const order: string[] = [];
    const github: GitHubPort = {
      whoami: async () => ({ login: "kai-at-acme", name: "Kai" }),
      reviewDecision: async () => undefined,
      approve: async (url) => {
        order.push(`approve:${url}`);
        return { ok: true };
      },
    };
    let system = "";
    const slow: LlmPort = {
      complete: async (p) => {
        order.push("brain");
        system = p.system;
        return "the review";
      },
    };
    const lines: string[] = [];
    // Slack-wrapped link: the bare url must be what gets approved and prompted.
    await dispatchCommand({ ...build(), github, llm: slow }, actor(), "C1", `rv <${PR}|o/r#1> --policy first`, {
      reply: async (t: string) => {
        lines.push(t);
      },
    });

    expect(order).toEqual([`approve:${PR}`, "brain"]); // approved before the model starts
    // "reviewing" always opens the run, even when the approval was made first
    expect(lines[0]).toContain(`🔍 reviewing ${PR}`);
    expect(lines[1]).toStartWith(`✅ approved ${PR} - `);
    expect(lines[lines.length - 1]).toBe("the review");
    // the resolved account reaches the prompt, so the brain need not look it up
    expect(system).toContain("first person as Kai (posted as kai-at-acme)");
    expect(system).toContain("kai-at-acme");
  });

  test("a PR already under review is pointed at, not reviewed twice", async () => {
    // a GitHub review request and a typed `review` landed together on #8436
    const PR = "https://github.com/o/r/pull/1";
    const approved: string[] = [];
    const github: GitHubPort = {
      whoami: async () => undefined,
      reviewDecision: async () => undefined,
      approve: async (url) => {
        approved.push(url);
        return { ok: true };
      },
    };
    let brains = 0;
    let finish: (v: string) => void = () => {};
    const slow: LlmPort = {
      complete: () => {
        brains++;
        return new Promise<string>((r) => {
          finish = r;
        });
      },
    };
    const base = build();
    const deps: CommandDeps = {
      ...base,
      github,
      llm: slow,
      reviewGuard: createReviewGuard(() => 0),
      slack: { ...base.slack!, permalink: async (c, ts) => `https://x.slack.com/archives/${c}/p${ts}` },
    };
    const first = dispatchCommand(deps, actor(), "C1", `rv ${PR} --policy first`, { threadTs: "1.1", reply: async () => {} });
    await new Promise((r) => setTimeout(r, 0));
    const lines: string[] = [];
    const second = await dispatchCommand(deps, actor(), "C2", `rv ${PR}`, {
      threadTs: "2.2",
      reply: async (t: string) => {
        lines.push(t);
      },
    });
    expect(second).toBe(`👯 ${PR} is already being reviewed <https://x.slack.com/archives/C1/p1.1|in this thread>`);
    expect(lines).toEqual([]);
    expect(brains).toBe(1);
    expect(approved).toEqual([PR]);
    finish("the review");
    await first;
    // still fresh right after it lands, so a late GitHub request does not redo it
    expect(await dispatchCommand(deps, actor(), "C2", `rv ${PR}`, { threadTs: "2.2" })).toContain("was just reviewed");
  });

  test("rv reports a refused approval and reviews anyway", async () => {
    const PR = "https://github.com/o/r/pull/1";
    const github: GitHubPort = {
      whoami: async () => undefined,
      reviewDecision: async () => undefined,
      approve: async () => ({ ok: false, error: "can not approve your own PR" }),
    };
    const lines: string[] = [];
    await dispatchCommand({ ...build(), github }, actor(), "C1", `rv ${PR} --policy first`, {
      reply: async (t: string) => {
        lines.push(t);
      },
    });
    expect(lines[0]).toContain("reviewing");
    expect(lines[1]).toBe(`⚠️ could not approve ${PR} - can not approve your own PR`);
    expect(lines[lines.length - 1]).toBe("drafted answer"); // review still ran
  });

  test("rv does not repeat the approve line if the brain approves too", async () => {
    const PR = "https://github.com/o/r/pull/1";
    const github: GitHubPort = {
      whoami: async () => undefined,
      reviewDecision: async () => undefined,
      approve: async () => ({ ok: true }),
    };
    const streamed: LlmPort = {
      complete: async () => "unused",
      stream: async (_p, sink) => {
        const command = `gh pr review ${PR} --approve`;
        sink({ type: "tool", id: "t1", title: command, command, status: "complete" });
        return "done";
      },
    };
    const lines: string[] = [];
    await dispatchCommand({ ...build(), github, llm: streamed }, actor(), "C1", `rv ${PR} --policy first`, {
      reply: async (t: string) => {
        lines.push(t);
      },
    });
    expect(lines.filter((l) => l.startsWith("✅ approved"))).toHaveLength(1);
  });

  test("rv announces every gh action to the thread, even from a long heredoc command", async () => {
    const PR = "https://github.com/o/r/pull/1";
    // What the CLI really emits: a short approve, then one shell call that writes
    // the body with a heredoc and only then runs gh - past the card's 200 chars.
    const body = "the review prose ".repeat(30).trim();
    const heredoc = `cat > /tmp/r.md <<'EOF'\n${body}\nEOF\ngh pr comment ${PR} --body-file /tmp/r.md`;
    const streamed: LlmPort = {
      complete: async () => "unused",
      stream: async (_p, sink) => {
        const emit = (id: string, command: string) => {
          const title = "Running a command";
          sink({ type: "tool", id, title, command, status: "in_progress" });
          sink({ type: "tool", id, title, command, status: "complete" });
        };
        emit("t1", `gh pr review ${PR} --approve 2>&1`);
        emit("t2", `gh pr review ${PR} --request-changes --body "requested changes"`);
        emit("t3", heredoc);
        return "final review text";
      },
    };
    const deps = { ...build(), llm: streamed };
    const lines: string[] = [];
    const out = await dispatchCommand(deps, actor(), "C1", `rv ${PR}`, {
      reply: async (text: string) => {
        lines.push(text);
      },
    });

    expect(out).toBe(""); // delivered to the thread, not returned
    expect(lines[0]).toContain("reviewing");
    expect(lines.some((l) => l.startsWith(`✅ approved ${PR}`))).toBe(true);
    expect(lines[lines.length - 1]).toBe("final review text");
    // the comment carries the body that went to GitHub, recovered from the heredoc
    expect(lines.find((l) => l.startsWith("📝"))).toBe(`📝 posted the review on ${PR}\n\n${body}`);
    // the change request is a state flip - its static marker is not echoed back
    expect(lines.find((l) => l.startsWith("⚠️"))).toBe(`⚠️ requested changes on ${PR}`);
  });

  test("rv does not announce actions that only appear as prose in a body", async () => {
    const PR = "https://github.com/o/r/pull/1";
    const streamed: LlmPort = {
      complete: async () => "unused",
      stream: async (_p, sink) => {
        const command = `gh pr comment ${PR} --body "flipping to request-changes next, and my --approve stands"`;
        sink({ type: "tool", id: "t1", title: command, command, status: "complete" });
        return "done";
      },
    };
    const lines: string[] = [];
    await dispatchCommand({ ...build(), llm: streamed }, actor(), "C1", `rv ${PR}`, {
      reply: async (text: string) => {
        lines.push(text);
      },
    });
    expect(lines.some((l) => l.startsWith(`📝 posted the review on ${PR}`))).toBe(true);
    // the prose lives in the relayed body, but must not have fired its own line
    expect(lines.some((l) => l.startsWith("⚠️"))).toBe(false);
    expect(lines.some((l) => l.startsWith("✅"))).toBe(false);
  });

  test("investigate and ticket announce MCP steps from their `MCP: 🔌 <server> <tool>` titles", async () => {
    const mcp = (title: string): LlmPort => ({
      complete: async () => "unused",
      stream: async (_p, sink) => {
        sink({ type: "tool", id: "t1", title, status: "complete" });
        return "done";
      },
    });
    const run = async (line: string, title: string, settle?: (d: ReturnType<typeof build>) => Promise<void>) => {
      const deps = { ...build(), llm: mcp(title) };
      deps.settings = createSettingsRepo(db);
      await settle?.(deps);
      const lines: string[] = [];
      await dispatchCommand(deps, actor(), "C1", line, { reply: async (t: string) => void lines.push(t) });
      return lines;
    };
    expect(await run("investigate why", "MCP: 🔌 datadog search_datadog_rum_events")).toContain("📊 reading RUM in Datadog");
    expect(await run("investigate why", "MCP: 🔌 datadog search_datadog_logs")).toContain("🐶 querying Datadog");
    expect(
      await run("ticket the inbox will not load", "MCP: 🔌 Notion notion-create-pages", async (d) => {
        await dispatchCommand(d, actor(), "C1", "ticket config tracker https://notion.so/roadmap");
      }),
    ).toContain("📝 created the ticket");
  });

  test("rv needs a PR url", async () => {
    expect(await dispatchCommand(build(), actor(), "C1", "rv")).toContain("Which PR");
  });

  test("br bombs a linked message with a full burst by default", async () => {
    const deps = build();
    const out = await dispatchCommand(deps, actor(), "C1", `br party ${LINK}`);
    expect(out).toContain("party");
    expect(slackCalls.reactions).toHaveLength(BOMB_SIZE);
  });

  test("br combines categories and honours a count", async () => {
    const deps = build();
    const out = await dispatchCommand(deps, actor(), "C1", `br money,face,negative 9 ${LINK}`);
    expect(slackCalls.reactions).toHaveLength(9);
    expect(new Set(slackCalls.reactions).size).toBe(9); // pooled, not repeated
    expect(out).toContain("money, face, negative");
  });

  test("br takes the count in either position and never exceeds the cap", async () => {
    const deps = build();
    await dispatchCommand(deps, actor(), "C1", `br 4 heart ${LINK}`);
    expect(slackCalls.reactions).toHaveLength(4);

    const deps2 = build();
    await dispatchCommand(deps2, actor(), "C1", `br heart 999 ${LINK}`);
    expect(slackCalls.reactions).toHaveLength(BOMB_SIZE);
  });

  test("br defaults to positive when no category is named", async () => {
    const deps = build();
    const out = await dispatchCommand(deps, actor(), "C1", `br ${LINK}`);
    expect(out).toContain("positive");
    expect(slackCalls.reactions).toHaveLength(BOMB_SIZE);
  });

  test("br fires the known categories and names the unknown one", async () => {
    const deps = build();
    const out = await dispatchCommand(deps, actor(), "C1", `br face,nope 5 ${LINK}`);
    expect(slackCalls.reactions).toHaveLength(5);
    expect(out).toContain("no such category: nope");
  });

  test("jrp runs a real turn in the linked thread instead of posting a blind draft", async () => {
    const ran: { channelId: string; threadTs: string; slackUserId: string; text: string }[] = [];
    const deps = { ...build(), runTurn: async (r: (typeof ran)[number]) => void ran.push(r) };
    const out = await dispatchCommand(deps, actor(), "C1", `jrp ${LINK}`);
    expect(out).toContain("on it");
    expect(slackCalls.posts).toHaveLength(0);
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({ channelId: "C0TEST00001", threadTs: "1787122692.303399" });
    expect(ran[0]?.text).toContain("ts 1787122692.303399");
    expect(ran[0]?.text).toContain("attachment");
  });

  test("jrp on a reply link answers in its thread, and passes on what to say", async () => {
    const ran: { threadTs: string; text: string }[] = [];
    const deps = { ...build(), runTurn: async (r: { threadTs: string; text: string }) => void ran.push(r) };
    const reply = "<https://team.slack.com/archives/C0TEST00001/p1787122699000001?thread_ts=1787122692.303399&amp;cid=C0TEST00001>";
    await dispatchCommand(deps, actor(), "C1", `jrp ${reply} it is fixed now`);
    expect(ran[0]?.threadTs).toBe("1787122692.303399");
    expect(ran[0]?.text).toContain("ts 1787122699.000001");
    expect(ran[0]?.text).toContain("What to tell them: it is fixed now");
  });

  test("jrp says so when it cannot start a turn", async () => {
    expect(await dispatchCommand(build(), actor(), "C1", `jrp ${LINK}`)).toContain("cannot start a turn");
  });

  test("tell hands the message to that thread's session as an internal steer, posting nothing in Slack", async () => {
    const ran: { channelId: string; threadTs: string; slackUserId: string; text: string; keepSession?: boolean; unprompted?: boolean }[] = [];
    const deps = { ...build(), runTurn: async (r: (typeof ran)[number]) => void ran.push(r) };
    const out = await dispatchCommand(deps, actor(), "C1", `tell ${LINK} reset main and open a PR for phase 0`, {
      threadTs: "1700000000.000001",
    });
    expect(out).toContain("sent");
    expect(ran).toHaveLength(1);
    expect(ran[0]).toMatchObject({
      channelId: "C0TEST00001",
      threadTs: "1787122692.303399",
      slackUserId: OWNER,
      keepSession: true,
      unprompted: true,
    });
    // marked as an internal steer, carrying the message, and telling the session not to ack it
    expect(ran[0]?.text).toContain("[tell from another thread]");
    expect(ran[0]?.text).toContain("reset main and open a PR for phase 0");
    expect(ran[0]?.text).toContain("Do NOT acknowledge");
    expect(ran[0]?.text).toContain("NO_REPLY");
    // nothing is posted in the target thread
    expect(slackCalls.posts).toHaveLength(0);
  });

  test("tell needs a thread link and a message, and not this same thread", async () => {
    const deps = { ...build(), runTurn: async () => {} };
    expect(await dispatchCommand(deps, actor(), "C1", "tell nope hello")).toContain("thread link");
    expect(await dispatchCommand(deps, actor(), "C1", `tell ${LINK}`)).toContain("what to tell");
    const here = await dispatchCommand(deps, actor(), "C0TEST00001", `tell ${LINK} hi`, { threadTs: "1787122692.303399" });
    expect(here).toContain("this thread");
    expect(slackCalls.posts).toHaveLength(0);
  });

  test("tell is admin-gated", async () => {
    const pal = actor({ slackId: "U9", role: "pal" });
    expect(await dispatchCommand({ ...build(), runTurn: async () => {} }, pal, "C1", `tell ${LINK} hi`)).toContain("access");
  });

  test("rm-msg deletes the linked message", async () => {
    const deps = build();
    const out = await dispatchCommand(deps, actor(), "C1", `rm-msg ${LINK}`);
    expect(out).toContain("deleted");
    expect(slackCalls.removed).toEqual([{ channel: "C0TEST00001", ts: "1787122692.303399" }]);
  });

  test("rm-msg needs a link", async () => {
    expect(await dispatchCommand(build(), actor(), "C1", "rm-msg")).toContain("message link");
  });

  test("rm-msg explains when the message is not the bot's own", async () => {
    const deps = build();
    slackCalls.removeError = new Error("An API error occurred: cant_delete_message");
    const out = await dispatchCommand(deps, actor(), "C1", `rm-msg ${LINK}`);
    expect(out).toContain("only delete messages I posted myself");
  });

  test("rm-msg is admin-gated", async () => {
    const pal = actor({ slackId: "U9", role: "pal" });
    expect(await dispatchCommand(build(), pal, "C1", `rm-msg ${LINK}`)).toContain("access");
  });

  test("pal can review but not bomb/reply", async () => {
    const pal = actor({ slackId: "U9", role: "pal" });
    // review is pal-accessible (runs the brain), bomb/reply are admin-gated
    expect(await dispatchCommand(build(), pal, "C1", "rv https://github.com/o/r/pull/1")).toBe("drafted answer");
    expect(await dispatchCommand(build(), pal, "C1", `br party ${LINK}`)).toContain("access");
    expect(await dispatchCommand(build(), pal, "C1", `jrp ${LINK}`)).toContain("access");
  });
});

describe("owner copy of slash commands", () => {
  const slashFrom = async (deps: CommandDeps & RespondDeps, user: string, line: string) =>
    respond(deps, {
      channelId: "C1",
      slackUserId: user,
      text: `X/jarvis ${line}`,
      viaSlash: true,
    });

  const withUsers = () => {
    const deps = build() as CommandDeps & RespondDeps;
    deps.commandPrefix = "X/jarvis";
    deps.slashCommand = "/jarvis";
    deps.users.upsert({ slackId: OWNER, role: "owner", displayName: "Kai", addedBy: "x", createdAt: 1 });
    deps.users.upsert({ slackId: "Upal", role: "pal", displayName: "Casey", addedBy: "x", createdAt: 1 });
    return deps;
  };

  test("the owner gets one DM thread per run, headed with who ran what", async () => {
    const deps = withUsers();
    await slashFrom(deps, "Upal", "ask what is 2+2");

    const toOwner = slackCalls.posts.filter((p) => p.channel === OWNER);
    const header = toOwner[0];
    expect(header?.text).toContain("<@Upal> ran");
    expect(header?.text).toContain("/jarvis ask what is 2+2");
    expect(header?.threadTs).toBeUndefined(); // the header opens the thread

    // everything else hangs off it rather than landing as its own DM
    const rest = toOwner.slice(1);
    expect(rest.map((p) => p.text)).toContain("drafted answer");
    expect(rest.every((p) => p.threadTs === "dm-1")).toBe(true);
  });

  test("with a mirror channel the run lands there, not in the owner's DM", async () => {
    const deps = withUsers();
    deps.slashMirrorChannel = "CMIRROR";
    const posted = slackCalls.posts.length;
    deps.slack = {
      ...deps.slack!,
      post: async (channel, text, threadTs) => {
        slackCalls.posts.push({ channel, text, threadTs });
        return threadTs ? undefined : { channel, ts: `ch-${slackCalls.posts.length}` };
      },
    };
    await slashFrom(deps, "Upal", "ask what is 2+2");

    const all = slackCalls.posts.slice(posted);
    expect(all.filter((p) => p.channel === OWNER)).toHaveLength(0);
    const mirrored = all.filter((p) => p.channel === "CMIRROR");
    expect(mirrored[0]?.text).toContain("<@Upal> ran");
    expect(mirrored[0]?.threadTs).toBeUndefined();
    const ts = mirrored[0] ? `ch-${posted + all.indexOf(mirrored[0]) + 1}` : "";
    expect(mirrored.slice(1).map((p) => p.text)).toContain("drafted answer");
    expect(mirrored.slice(1).every((p) => p.threadTs === ts)).toBe(true);
  });

  test("two runs are two threads, not one pile", async () => {
    const deps = withUsers();
    await slashFrom(deps, "Upal", "ask what is 2+2");
    await slashFrom(deps, "Upal", "ask what is 3+3");

    const toOwner = slackCalls.posts.filter((p) => p.channel === OWNER);
    const headers = toOwner.filter((p) => p.threadTs === undefined);
    expect(headers).toHaveLength(2);
    expect(new Set(toOwner.filter((p) => p.threadTs).map((p) => p.threadTs)).size).toBe(2);
  });

  test("the owner is not copied on their own slash commands", async () => {
    const deps = withUsers();
    await slashFrom(deps, OWNER, "ask what is 2+2");
    const toOwner = slackCalls.posts.filter((p) => p.channel === OWNER);
    expect(toOwner.map((t) => t.text).some((t) => t.includes("ran"))).toBe(false);
  });

  test("trivial commands are not worth a DM", async () => {
    const deps = withUsers();
    await slashFrom(deps, "Upal", "ping");
    await slashFrom(deps, "Upal", "whoami");
    expect(slackCalls.posts.filter((p) => p.channel === OWNER)).toHaveLength(0);
  });

  test("a message command in a thread is public already, so nothing is mirrored", async () => {
    const deps = withUsers();
    await respond(deps, { channelId: "C1", slackUserId: "Upal", text: "X/jarvis ask hi", threadTs: "1.1" });
    expect(slackCalls.posts.filter((p) => p.channel === OWNER)).toHaveLength(0);
  });

  test("a failed owner DM never breaks the caller's command", async () => {
    const deps = withUsers();
    const good = deps.slack!.postDm;
    deps.slack = {
      ...deps.slack!,
      postDm: async (userId: string, text: string) => {
        if (userId === OWNER) throw new Error("channel_not_found");
        return good(userId, text);
      },
    };
    const res = await slashFrom(deps, "Upal", "ask what is 2+2");
    expect(res).toEqual({ kind: "reply", text: "drafted answer", by: "command" });
  });
});

describe("ticket", () => {
  const withSettings = () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    return deps;
  };

  test("refuses to raise one with nowhere to put it", async () => {
    const deps = withSettings();
    const out = await dispatchCommand(deps, actor(), "C1", "ticket the inbox will not load");
    expect(out).toContain("No ticket tracker is configured");
    expect(out).toContain("ticket config tracker");
  });

  test("an admin configures the sources; anyone can see them", async () => {
    const deps = withSettings();
    await dispatchCommand(deps, actor(), "C1", "ticket config tracker https://notion.so/roadmap");
    await dispatchCommand(deps, actor(), "C1", "ticket config repos acme/acme-api, acme/adhoc");
    expect(deps.settings!.get("ticket_tracker")).toBe("https://notion.so/roadmap");

    const shown = await dispatchCommand(deps, actor(), "C1", "ticket config");
    expect(shown).toContain("https://notion.so/roadmap");
    expect(shown).toContain("acme/acme-api");
  });

  test("a pal can raise one but cannot reconfigure where they go", async () => {
    const deps = withSettings();
    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    expect(await dispatchCommand(deps, pal, "C1", "ticket config tracker https://evil")).toContain("You are not allowed");
    expect(deps.settings!.get("ticket_tracker")).toBeUndefined();
  });

  test("raising one runs full access whoever asked, and reads the configured sources", async () => {
    const deps = withSettings();
    await dispatchCommand(deps, actor(), "C1", "ticket config tracker https://notion.so/roadmap");
    await dispatchCommand(deps, actor(), "C1", "ticket config pods https://notion.so/pods");

    let system = "";
    let policy: { skipPermissions?: boolean } | undefined;
    deps.llm = {
      complete: async (p) => {
        system = p.system;
        policy = p.policy;
        return "raised it";
      },
    };
    deps.toolPolicy = (role) => ({ skipPermissions: role === "owner" });

    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    const out = await dispatchCommand(deps, pal, "C1", "ticket surveys are not sending for Example Coffee");

    expect(out).toBe("raised it");
    expect(policy?.skipPermissions).toBe(true); // preset task, not the pal's sandbox
    expect(system).toContain("surveys are not sending for Example Coffee");
    expect(system).toContain("https://notion.so/pods");
  });

  test("needs to be told what is wrong", async () => {
    const deps = withSettings();
    await dispatchCommand(deps, actor(), "C1", "ticket config tracker https://notion.so/roadmap");
    expect(await dispatchCommand(deps, actor(), "C1", "ticket")).toContain("What is wrong?");
  });
});


describe("follow", () => {
  test("a thread it did not start can be opted in, and out again", async () => {
    const deps = build();
    const follows = createFollowRepo(db);
    const d = { ...deps, follows };

    expect(follows.isFollowed("C7", "5.5")).toBe(false);
    const on = await dispatchCommand(d, actor(), "C7", "follow", { threadTs: "5.5" });
    expect(on).toContain("following that thread now");
    expect(on).toContain("staying quiet"); // it is judgement, not narration
    expect(follows.isFollowed("C7", "5.5")).toBe(true);

    const off = await dispatchCommand(d, actor(), "C7", "follow off", { threadTs: "5.5" });
    expect(off).toContain("stopped following");
    expect(follows.isFollowed("C7", "5.5")).toBe(false);
  });

  test("a link follows that thread rather than the one you typed in", async () => {
    const deps = build();
    const follows = createFollowRepo(db);
    await dispatchCommand(
      { ...deps, follows },
      actor(),
      "C1",
      "follow https://x.slack.com/archives/C9/p1793844324845749",
      { threadTs: "1.1" },
    );
    expect(follows.isFollowed("C9", "1793844324.845749")).toBe(true);
    expect(follows.isFollowed("C1", "1.1")).toBe(false);
  });

  test("'follow thread <link>' as people type it follows the linked thread", async () => {
    // "follow thread <url|label>" was refused as not a link, so the ask fell
    // through to chat and the thread never got followed
    const deps = build();
    const follows = createFollowRepo(db);
    const out = await dispatchCommand(
      { ...deps, follows },
      actor(),
      "C1",
      "follow thread <https://x.slack.com/archives/C9/p1793972359573329|https://x.slack.com/archives/C9/p1793972359573329>",
      { threadTs: "1.1" },
    );
    expect(out).toContain("following that thread now");
    expect(follows.isFollowed("C9", "1793972359.573329")).toBe(true);
    expect(follows.isFollowed("C1", "1.1")).toBe(false);

    await dispatchCommand({ ...deps, follows }, actor(), "C7", "follow this thread", { threadTs: "5.5" });
    expect(follows.isFollowed("C7", "5.5")).toBe(true);
    await dispatchCommand({ ...deps, follows }, actor(), "C7", "follow off this thread", { threadTs: "5.5" });
    expect(follows.isFollowed("C7", "5.5")).toBe(false);
  });

  test("a reply's permalink follows the thread it sits in, not the reply", async () => {
    const follows = createFollowRepo(db);
    await dispatchCommand(
      { ...build(), follows },
      actor(),
      "C1",
      "follow https://x.slack.com/archives/C9/p1793844399000001?thread_ts=1793844324.845749&cid=C9",
    );
    expect(follows.isFollowed("C9", "1793844324.845749")).toBe(true);
    expect(follows.isFollowed("C9", "1793844399.000001")).toBe(false);
  });

  test("it needs a thread, and says so rather than following nothing", async () => {
    const out = await dispatchCommand({ ...build(), follows: createFollowRepo(db) }, actor(), "C1", "follow");
    expect(out).toContain("Which thread?");
  });

  test("a bad link is refused, not treated as the current thread", async () => {
    const out = await dispatchCommand(
      { ...build(), follows: createFollowRepo(db) },
      actor(),
      "C1",
      "follow https://example.com/nope",
      { threadTs: "1.1" },
    );
    expect(out).toContain("not a Slack thread link");
  });

  test("turning it off when it was never on says so", async () => {
    const out = await dispatchCommand(
      { ...build(), follows: createFollowRepo(db) },
      actor(),
      "C1",
      "follow off",
      { threadTs: "1.1" },
    );
    expect(out).toContain("was not following");
  });

  test("it is executer and up - the bot speaks in a shared room unprompted", async () => {
    const out = await dispatchCommand(
      { ...build(), follows: createFollowRepo(db) },
      actor({ slackId: "U3", role: "pal" }),
      "C1",
      "follow",
      { threadTs: "1.1" },
    );
    expect(out).toContain("needs *executer or admin*");
  });

  test("list names what it is keeping up with", async () => {
    const deps = build();
    const follows = createFollowRepo(db);
    const d = { ...deps, follows };
    expect(await dispatchCommand(d, actor(), "C1", "follow list")).toContain("not following any");
    await dispatchCommand(d, actor(), "C7", "follow", { threadTs: "5.5" });
    expect(await dispatchCommand(d, actor(), "C1", "follow list")).toContain("<#C7>");
  });
});

describe("snub", () => {
  const withSettings = () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    return deps;
  };

  test("adds, lists and removes, all in settings rather than source", async () => {
    const deps = withSettings();
    expect(await dispatchCommand(deps, actor(), "C1", "snub list")).toContain("Nobody is snubbed");

    const on = await dispatchCommand(deps, actor(), "C1", "snub <@U0NUISANCE>");
    expect(on).toContain("turned away");
    expect(deps.settings!.get("snubbed")).toBe("U0NUISANCE");

    expect(await dispatchCommand(deps, actor(), "C1", "snub list")).toContain("<@U0NUISANCE>");

    const off = await dispatchCommand(deps, actor(), "C1", "snub off <@U0NUISANCE>");
    expect(off).toContain("can ask again");
    expect(deps.settings!.get("snubbed")).toBe("");
  });

  test("the line they are told is configurable, and defaults to naming nobody", async () => {
    const deps = withSettings();
    await dispatchCommand(deps, actor(), "C1", "snub <@U0NUISANCE>");
    // with nothing configured they are turned away without anyone being named
    expect(await dispatchCommand(deps, actor(), "C1", "snub list")).toContain(DEFAULT_SNUB_REPLY);
    await dispatchCommand(deps, actor(), "C1", "snub reply ask me again next year 😏");
    expect(deps.settings!.get("snub_reply")).toBe("ask me again next year 😏");
  });

  test("snubbing somebody already on the allowlist is a contradiction", async () => {
    const deps = withSettings();
    deps.users.upsert(actor({ slackId: "U0FRIEND", role: "pal" }));
    expect(await dispatchCommand(deps, actor(), "C1", "snub <@U0FRIEND>")).toContain("already on the list");
  });

  test("it is admin and up", async () => {
    const out = await dispatchCommand(withSettings(), actor({ slackId: "U3", role: "pal" }), "C1", "snub list");
    expect(out).toContain("needs *admin*");
  });
});

describe("mute", () => {
  test("a thread can be muted from inside it, and unmuted again", async () => {
    const deps = build();
    const mutes = createMuteRepo(db);
    const d = { ...deps, mutes };

    const on = await dispatchCommand(d, actor(), "C7", "mute", { threadTs: "5.5" });
    expect(on).toContain("muted");
    expect(on).toContain("keeps running"); // work already bound to the thread is not stopped
    expect(on).toContain("mute off");
    expect(mutes.isMuted("C7", "5.5")).toBe(true);
    expect(await dispatchCommand(d, actor(), "C7", "mute", { threadTs: "5.5" })).toContain("already muted");

    expect(await dispatchCommand(d, actor(), "C7", "mute off", { threadTs: "5.5" })).toContain("unmuted");
    expect(mutes.isMuted("C7", "5.5")).toBe(false);
    expect(await dispatchCommand(d, actor(), "C7", "mute off", { threadTs: "5.5" })).toContain("not muted");
  });

  test("`mute on` mutes, and never lifts a mute", async () => {
    const deps = build();
    const mutes = createMuteRepo(db);
    const d = { ...deps, mutes };
    expect(await dispatchCommand(d, actor(), "C7", "mute on", { threadTs: "5.5" })).toContain("muted");
    expect(mutes.isMuted("C7", "5.5")).toBe(true);
    // typed again in the muted thread to make sure: still muted
    expect(await dispatchCommand(d, actor(), "C7", "mute on", { threadTs: "5.5" })).toContain("already muted");
    expect(mutes.isMuted("C7", "5.5")).toBe(true);
  });

  test("a link mutes that thread, and a reply's permalink names the thread", async () => {
    const deps = build();
    const mutes = createMuteRepo(db);
    const d = { ...deps, mutes };
    await dispatchCommand(d, actor(), "C1", "mute https://x.slack.com/archives/C9/p1793844324845749", { threadTs: "1.1" });
    expect(mutes.isMuted("C9", "1793844324.845749")).toBe(true);
    expect(mutes.isMuted("C1", "1.1")).toBe(false);
    await dispatchCommand(d, actor(), "C1", "mute off <https://x.slack.com/archives/C9/p1793844324999999?thread_ts=1793844324.845749&cid=C9|link>");
    expect(mutes.isMuted("C9", "1793844324.845749")).toBe(false);
  });

  test("outside a thread, with no link, it asks which one", async () => {
    const deps = build();
    const d = { ...deps, mutes: createMuteRepo(db) };
    expect(await dispatchCommand(d, actor(), "C1", "mute")).toContain("Which thread?");
    expect(await dispatchCommand(d, actor(), "C1", "mute not-a-link")).toContain("not a Slack thread link");
  });

  test("a mute outranks a follow: both lists say so, and the follow comes back with mute off", async () => {
    const deps = build();
    const mutes = createMuteRepo(db);
    const follows = createFollowRepo(db);
    const d = { ...deps, mutes, follows };
    expect(await dispatchCommand(d, actor(), "C7", "mute list")).toContain("not muted in any thread");
    await dispatchCommand(d, actor(), "C7", "follow", { threadTs: "5.5" });
    expect(await dispatchCommand(d, actor(), "C7", "follow list")).not.toContain("muted");

    const on = await dispatchCommand(d, actor(), "C7", "mute", { threadTs: "5.5" });
    expect(on).toContain("follow stays saved");
    expect(follows.isFollowed("C7", "5.5")).toBe(true);
    const muteList = await dispatchCommand(d, actor(), "C7", "mute list");
    expect(muteList).toContain("<#C7> `5.5`");
    expect(muteList).toContain("muted by <@U0OWNER0001>");
    expect(muteList).toContain("also followed, suppressed while muted");
    expect(await dispatchCommand(d, actor(), "C7", "follow list")).toContain("muted, so I stay silent");
    // following a muted thread says it will not be heard yet
    expect(await dispatchCommand(d, actor(), "C7", "follow", { threadTs: "5.5" })).toContain("that thread is muted");

    await dispatchCommand(d, actor(), "C7", "mute off", { threadTs: "5.5" });
    expect(await dispatchCommand(d, actor(), "C7", "follow list")).not.toContain("muted");
    expect(follows.isFollowed("C7", "5.5")).toBe(true);
  });

  test("it is executer and up, like follow", async () => {
    const deps = build();
    const d = { ...deps, mutes: createMuteRepo(db) };
    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    expect(await dispatchCommand(d, pal, "C1", "mute", { threadTs: "1.1" })).toContain("access");
    expect(d.mutes.isMuted("C1", "1.1")).toBe(false);
  });
});
