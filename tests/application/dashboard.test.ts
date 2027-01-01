import { describe, expect, test } from "bun:test";
import { DEFAULT_THINKING_LABELS } from "../../src/domain/thinkingLabels.ts";
import { createDashboardService, usageWindowMs, type DashboardPorts, type MemoryAdapterPort } from "../../src/application/dashboard.ts";
import type { AllowedUser } from "../../src/domain/types.ts";
import { SETTING_KEYS } from "../../src/infrastructure/db/settingsRepo.ts";
import { MODEL_PATTERN } from "../../src/domain/taskTuning.ts";
import { createNameResolver } from "../../src/application/nameResolver.ts";
import { listCommandInfo } from "../../src/application/commands.ts";
import { seedRoles } from "../../src/application/roles.ts";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createRoleRepo } from "../../src/infrastructure/db/roleRepo.ts";
import { readLegacyPolicies } from "../../src/infrastructure/db/rolePolicyRepo.ts";
import { createSettingsRepo } from "../../src/infrastructure/db/settingsRepo.ts";
import type { SlackAdminPort } from "../../src/application/slackAdmin.ts";
import { createLearningsRepo } from "../../src/infrastructure/db/learningsRepo.ts";

const OWNER = "UOWNER1";

/** In-memory ports: the use cases need nothing but these shapes. */
const ports = (over: Partial<DashboardPorts> = {}) => {
  const users = new Map<string, AllowedUser>();
  const settings = new Map<string, string>();
  const learnings: { id: number; content: string; createdBy: string }[] = [];
  const cleared: string[] = [];
  const p: DashboardPorts = {
    ownerSlackId: OWNER,
    clock: () => 1_000_000,
    profile: () => ({ name: "Bot", thinkingLabels: ["thinking"] }) as ReturnType<DashboardPorts["profile"]>,
    users: {
      get: (id) => users.get(id),
      list: () => [...users.values()],
      upsert: (u) => users.set(u.slackId, u),
      setDisplayName: (id, displayName) => {
        const u = users.get(id);
        if (u) users.set(id, { ...u, displayName });
      },
      rename: (from, to) => {
        const u = users.get(from);
        if (!u || users.has(to)) return false;
        users.delete(from);
        users.set(to, { ...u, slackId: to });
        return true;
      },
      remove: (id) => void users.delete(id),
    },
    messages: {
      channels: () => [{ channelId: "C1", count: 4, lastAt: 9 }],
      count: () => 3,
      threads: (c) => [{ threadTs: `${c}.1`, count: 2, lastAt: 7 }],
      clearThread: (c, t) => cleared.push(`${c}/${t}`),
      clearChannel: (c) => cleared.push(c),
    },
    learnings: {
      list: () => learnings,
      remove: (id) => void learnings.splice(learnings.findIndex((x) => x.id === id), 1),
    },
    settings: {
      get: (k) => settings.get(k),
      set: (k, v) => void settings.set(k, v),
      remove: (k) => void settings.delete(k),
      list: () => [...settings].map(([key, value]) => ({ key, value })),
    },
    dbMcpServers: ["pg-prod"],
    ...over,
  };
  return { p, users, settings, learnings, cleared, app: createDashboardService(p) };
};

const adapter = (over: Partial<MemoryAdapterPort> = {}): MemoryAdapterPort => ({
  status: () => "ok",
  view: () => ({ policy: "", notes: "", skills: [], people: [], channels: [], revisions: [], items: 7 }),
  revert: () => ({ ok: true }),
  files: () => [{ path: "a.md", content: "x" }],
  edit: () => ({ ok: true }),
  ...over,
});

describe("dashboard use cases", () => {
  test("saveUser refuses a bad id and the owner, keeps name and date on update", () => {
    const { app, users } = ports();
    expect(app.saveUser("nope", "admin")).toEqual({ ok: false, error: "Invalid Slack id", status: 400 });
    expect(app.saveUser(OWNER, "pal").ok).toBe(false);
    users.set("U1", { slackId: "U1", role: "pal", displayName: "Ann", addedBy: "x", createdAt: 5 });
    expect(app.saveUser(" U1 ", "admin").ok).toBe(true);
    expect(users.get("U1")).toEqual({ slackId: "U1", role: "admin", displayName: "Ann", addedBy: "dashboard", createdAt: 5 });
    // Bad input is refused, never quietly turned into pal.
    expect(app.saveUser("U2", "owner")).toEqual({ ok: false, error: "Pick one of the roles on the Roles page", status: 400 });
    expect(users.has("U2")).toBe(false);
  });

  test("removeUser never removes the owner", () => {
    const { app } = ports();
    expect(app.removeUser(OWNER)).toEqual({ ok: false, error: "The owner cannot be removed", status: 400 });
    expect(app.removeUser("U9").ok).toBe(true);
  });

  test("listUsers fills names from Slack only where none is stored, and survives a failed lookup", async () => {
    const asked: string[][] = [];
    const { app, users } = ports({
      resolveNames: async (ids) => {
        asked.push([...ids]);
        return { U2: "Bea" };
      },
    });
    users.set("U1", { slackId: "U1", role: "pal", displayName: "Ann", addedBy: "x", createdAt: 1 });
    users.set("U2", { slackId: "U2", role: "pal", displayName: "", addedBy: "x", createdAt: 1 });
    expect((await app.listUsers()).map((u) => u.name)).toEqual(["Ann", "Bea"]);
    expect(asked).toEqual([["U2"]]);
    const failing = ports({ resolveNames: () => Promise.reject(new Error("down")) });
    failing.users.set("U2", { slackId: "U2", role: "pal", displayName: "", addedBy: "x", createdAt: 1 });
    expect((await failing.app.listUsers())[0]?.name).toBe("");
  });

  test("teach never saves: it stores pending, tells the caller so, and asks the owner", async () => {
    const db = openDatabase(":memory:");
    const repo = createLearningsRepo(db);
    const dms: string[] = [];
    const app = createDashboardService(
      ports({
        learningApproval: {
          learnings: repo,
          clock: () => 5,
          ownerSlackId: OWNER,
          slack: { postDmInteractive: async (u: string, text: string) => (dms.push(`${u}:${text}`), { channel: `D-${u}`, ts: "9.1" }) } as unknown as SlackAdminPort,
        },
      }).p,
    );
    expect((await app.teach("  ")).ok).toBe(false);
    const out = await app.teach(" a short fact ");
    expect(out).toMatchObject({ ok: true, value: { status: "pending" } });
    expect(repo.list()).toEqual([]);
    expect(repo.pending()[0]).toMatchObject({ content: "a short fact", createdBy: "agent", noticeTs: "9.1" });
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain(OWNER);

    // an adapter changes nothing here: the fact only reaches it when the owner approves
    const withAdapter = ports({ adapter: adapter(), learningApproval: { learnings: repo, clock: () => 5, ownerSlackId: OWNER } });
    expect((await createDashboardService(withAdapter.p).teach("another real fact")).ok).toBe(true);
    expect(repo.pending().map((l) => l.content)).toEqual(["a short fact", "another real fact"]);
  });

  test("teach takes an optional scope: channel needs the turn's source, a list is validated, the default is global", async () => {
    const repo = createLearningsRepo(openDatabase(":memory:"));
    const app = createDashboardService(ports({ learningApproval: { learnings: repo, clock: () => 5, ownerSlackId: OWNER } }).p);
    const source = { channel: "C0TEAM00001", threadTs: "1.1", runId: "" };
    expect((await app.teach("a fact about billing only", source, "channel")).ok).toBe(true);
    expect((await app.teach("a fact about two channels", source, ["C0TEAM00001", "C0OTHER001"])).ok).toBe(true);
    expect((await app.teach("a fact about everything here", source)).ok).toBe(true);
    expect((await app.teach("a fact with no ticket at all", undefined, "channel")).ok).toBe(false);
    expect((await app.teach("a fact with a bad scope", source, "billing")).ok).toBe(false);
    expect(repo.pending().map((l) => [l.content, l.scope])).toEqual([
      ["a fact about billing only", ["C0TEAM00001"]],
      ["a fact about two channels", ["C0TEAM00001", "C0OTHER001"]],
      ["a fact about everything here", []],
    ]);
  });

  test("teach is refused when approval is not wired", async () => {
    expect(await ports().app.teach("x")).toEqual({ ok: false, error: "Learnings are not wired up", status: 503 });
  });

  test("overview counts adapter items instead of the empty table", () => {
    expect(ports().app.overview()).toMatchObject({ learnings: 0, memory: false, messages: 3, conversations: 1 });
    expect(ports({ adapter: adapter() }).app.overview()).toMatchObject({ learnings: 7, memory: true });
  });

  test("adapter use cases refuse without an adapter and pass base through", () => {
    const none = ports().app;
    expect(none.adapterFiles()).toEqual({ ok: false, error: "No memory adapter is configured", status: 404 });
    expect(none.revertAdapter(1).ok).toBe(false);
    expect(none.adapterView()).toEqual({ configured: false });

    const bases: (string | undefined)[] = [];
    const app = ports({ adapter: adapter({ edit: (_p, _c, _b, base) => (bases.push(base), { ok: true }) }) }).app;
    expect(app.editAdapterFile("", "x", "").ok).toBe(false);
    expect(app.editAdapterFile("a.md", 5, "").ok).toBe(false);
    expect(app.editAdapterFile("a.md", "", "old")).toEqual({ ok: true, value: { warnings: [] } });
    app.editAdapterFile("a.md", "y", 3);
    expect(bases).toEqual(["old", undefined]);
    expect(app.revertAdapter("x")).toEqual({ ok: false, error: "A revision id is required", status: 400 });
  });

  test("saveIdentity requires a name, clears blank labels, keeps the prompt when blank", () => {
    const { app, settings } = ports();
    expect(app.saveIdentity({ name: " ", thinkingLabels: "", prompt: "" }).ok).toBe(false);
    settings.set(SETTING_KEYS.thinkingLabel, "old");
    settings.set(SETTING_KEYS.systemPrompt, "kept");
    app.saveIdentity({ name: "Jay", thinkingLabels: " \n ", prompt: "" });
    expect(settings.get(SETTING_KEYS.botName)).toBe("Jay");
    expect(settings.has(SETTING_KEYS.thinkingLabel)).toBe(false);
    expect(settings.get(SETTING_KEYS.systemPrompt)).toBe("kept");
    expect(app.identity()).toMatchObject({ persona: "kept", usingDefault: false });
    app.saveIdentity({ name: "Jay", thinkingLabels: DEFAULT_THINKING_LABELS.join("\n"), prompt: "" });
    expect(settings.has(SETTING_KEYS.thinkingLabel)).toBe(false);
    app.saveIdentity({ name: "Jay", thinkingLabels: "a\n\nb\na", prompt: "" });
    expect(settings.get(SETTING_KEYS.thinkingLabel)).toBe("a\nb");
    app.resetPrompt();
    expect(app.identity().usingDefault).toBe(true);
  });

  test("tasks lists every task with what is pinned; saveTask validates and blank clears", () => {
    const { app, settings } = ports();
    const row = (id: string) => app.tasks().tasks.find((t) => t.id === id);
    expect(app.tasks().efforts).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect(row("quick-review")).toMatchObject({ model: "", effort: "" });
    expect(row("chat")).toBeDefined();
    expect(app.saveTask("quick-review", " opus ", "high")).toEqual({ ok: true, value: null });
    expect(settings.get("task_model:quick-review")).toBe("opus");
    expect(row("quick-review")).toMatchObject({ model: "opus", effort: "high" });
    // unknown task, flag-looking model, unknown effort: refused, nothing changes
    expect(app.saveTask("nope", "opus", "high").ok).toBe(false);
    expect(app.saveTask("quick-review", "--dangerous", "high").ok).toBe(false);
    expect(app.saveTask("quick-review", "opus", "ultra").ok).toBe(false);
    expect(row("quick-review")).toMatchObject({ model: "opus", effort: "high" });
    expect(app.saveTask("quick-review", "", "").ok).toBe(true);
    expect(settings.has("task_model:quick-review")).toBe(false);
    expect(settings.has("task_effort:quick-review")).toBe(false);
  });

  test("the Model card: stored default, effective model, pins that win over it, and the newest main turn", () => {
    const runs = [
      { model: "claude-sonnet-5-5", kind: "chat", at: 10 },
      { model: "claude-haiku-4-5-20251001", kind: "gate", at: 20 },
    ];
    const newest = (kind?: string) => [...runs].reverse().find((r) => kind === undefined || r.kind === kind);
    const { app, settings } = ports({
      model: { provider: "claude-cli", envDefault: "opus", rolePins: () => [{ role: "pal", model: "haiku" }] },
      usage: { totals: () => ({}), byUser: () => [], byKind: () => [], newest },
    });
    const card = app.model();
    expect(card).toMatchObject({ provider: "claude-cli", editable: true, default: "", envDefault: "opus", effective: "opus" });
    expect(card.options.aliases).toContain("fable");
    expect(card.options.ids).toContain("claude-fable-5-2");
    expect(card.pins).toEqual({ chatTask: "", roles: [{ role: "pal", model: "haiku" }], channels: 0 });
    expect(card.lastChat).toEqual({ model: "claude-sonnet-5-5", kind: "chat", at: 10 });
    expect(card.lastRun).toEqual({ model: "claude-haiku-4-5-20251001", kind: "gate", at: 20 });

    expect(app.saveModel(" claude-opus-5-6 ")).toEqual({ ok: true, value: null });
    expect(settings.get(SETTING_KEYS.defaultModel)).toBe("claude-opus-5-6");
    expect(app.model()).toMatchObject({ default: "claude-opus-5-6", effective: "claude-opus-5-6" });
    // the chat task and a channel pin a model above the default: the card says so
    settings.set("task_model:chat", "sonnet");
    settings.set("model:channel:C1", "haiku");
    expect(app.model().pins).toMatchObject({ chatTask: "sonnet", channels: 1 });

    // flag-looking, spaced, or option-injecting values: refused, nothing changes
    for (const bad of ["--model x", "a b", "-m", "opus;rm"]) expect([bad, app.saveModel(bad).ok]).toEqual([bad, false]);
    expect(settings.get(SETTING_KEYS.defaultModel)).toBe("claude-opus-5-6");
    // a missing model (malformed or empty body) or a non-string is refused and does not clear the default
    for (const bad of [undefined, null, 42, true, ["opus"]]) expect([bad, app.saveModel(bad).ok]).toEqual([bad, false]);
    expect(settings.get(SETTING_KEYS.defaultModel)).toBe("claude-opus-5-6");
    expect(app.saveModel("").ok).toBe(true);
    expect(settings.has(SETTING_KEYS.defaultModel)).toBe(false);
    expect(app.model()).toMatchObject({ default: "", effective: "opus" });
  });

  test("the Model card with the catalog: the id an alias means now, the ids it knows, and a pin as it is", () => {
    const { app } = ports({
      model: {
        provider: "claude-cli",
        envDefault: "opus",
        rolePins: () => [],
        known: () => ({ defaults: { opus: "claude-opus-9-1", lyric: "claude-lyric-1" }, ids: ["claude-opus-9-1", "claude-lyric-1"] }),
        catalog: () => ({ okAt: 5, error: "source: HTTP 503" }),
      },
    });
    const card = app.model();
    expect(card).toMatchObject({ default: "", effective: "claude-opus-9-1", catalog: { okAt: 5, error: "source: HTTP 503" } });
    expect(card.options.resolved).toMatchObject({ opus: "claude-opus-9-1" });
    expect(card.options.ids).toContain("claude-opus-9-1");
    app.saveModel("claude-opus-5-5");
    expect(app.model().effective).toBe("claude-opus-5-5");
  });

  test("the Model card is claude-cli only: the API provider refuses a save and stores nothing", () => {
    const { app, settings } = ports({ model: { provider: "anthropic", envDefault: "claude-opus-5-5", rolePins: () => [] } });
    expect(app.model()).toMatchObject({ provider: "anthropic", editable: false, effective: "claude-opus-5-5", lastChat: null });
    const r = app.saveModel("sonnet");
    expect(r.ok).toBe(false);
    expect(settings.has(SETTING_KEYS.defaultModel)).toBe(false);
  });

  test("tasks serves the model options and the pattern the web validates with", () => {
    const { app } = ports();
    expect(app.tasks().models.pattern).toBe(MODEL_PATTERN.source);
    expect(app.tasks().models.aliases).toEqual(["opus", "sonnet", "haiku", "fable"]);
  });

  test("toggleCommand keeps the disabled list as csv", () => {
    const { app, settings } = ports();
    expect(app.toggleCommand("", false).ok).toBe(false);
    app.toggleCommand("bomb", false);
    app.toggleCommand("ping", false);
    app.toggleCommand("bomb", true);
    expect(settings.get(SETTING_KEYS.disabledCommands)).toBe("ping");
    expect(app.commands().disabled).toEqual(["ping"]);
  });

  test("a disabled `review` saved before the rename shows as quick-review and the toggle clears it", () => {
    const { app, settings } = ports();
    settings.set(SETTING_KEYS.disabledCommands, "review,approve,bomb");
    // `approve` was a different command and is dropped; `review` is quick-review now
    expect(app.commands().disabled).toEqual(["quick-review", "bomb"]);
    app.toggleCommand("quick-review", true);
    expect(settings.get(SETTING_KEYS.disabledCommands)).toBe("bomb");
    expect(app.commands().disabled).toEqual(["bomb"]);
  });

  test("memory lists what the DB holds per channel and thread, and clear scopes to a thread when asked", () => {
    const { app, cleared } = ports();
    expect(app.memoryChannels()).toEqual([{ channelId: "C1", count: 4, lastAt: 9 }]);
    expect(app.memoryThreads("")).toEqual([]);
    expect(app.memoryThreads(" C1 ")).toEqual([{ threadTs: "C1.1", count: 2, lastAt: 7 }]);
    expect(app.clearConversation("  ")).toMatchObject({ ok: false });
    app.clearConversation(" C1 ");
    app.clearConversation("C1", " 10.5 ");
    expect(cleared).toEqual(["C1", "C1/10.5"]);
  });

  test("clearing drops the thread sessions too, and a blank thread never widens to the channel", () => {
    const drops: string[] = [];
    const { app, cleared } = ports({
      threadSessions: { drop: (c, t) => drops.push(`${c}/${t}`), dropChannel: (c) => drops.push(c) },
    });
    expect(app.clearConversation("C1", "10.5")).toEqual({ ok: true, value: null });
    expect(app.clearConversation("C1")).toEqual({ ok: true, value: null });
    expect(drops).toEqual(["C1/10.5", "C1"]);
    for (const blank of ["", "  ", null]) {
      expect(app.clearConversation("C1", blank)).toMatchObject({ ok: false });
    }
    expect(app.clearConversation("  ", "10.5")).toMatchObject({ ok: false });
    // nothing beyond the two real clears ran
    expect(cleared).toEqual(["C1/10.5", "C1"]);
    expect(drops).toHaveLength(2);
  });

  test("usage reports not recording without a store, and clamps its window", async () => {
    expect(await ports().app.usage("24")).toEqual({ recording: false });
    expect(usageWindowMs(null)).toBe(24 * 3_600_000);
    expect(usageWindowMs("-1")).toBe(24 * 3_600_000);
    expect(usageWindowMs("abc")).toBe(24 * 3_600_000);
    expect(usageWindowMs("99999")).toBe(24 * 365 * 3_600_000);
  });

  test("saveKitView needs the store and a valid view", () => {
    expect(ports().app.saveKitView({}).ok).toBe(false);
    const app = ports({ kitViews: { save: () => "abc" } }).app;
    expect(app.saveKitView({ nope: true }).ok).toBe(false);
  });

  test("saveUser hands out executer too, never owner", () => {
    const { app, users } = ports();
    app.saveUser("U3", "executer");
    expect(users.get("U3")?.role).toBe("executer");
  });
});

/** Stored roles over a real in-memory database, seeded the way the bot seeds them at boot. */
const roleStore = () => {
  const db = openDatabase(":memory:");
  const repo = createRoleRepo(db);
  const input = () => ({
    commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })),
    dbServers: ["pg-prod"],
    executerDbServers: [] as string[],
    extraMcpServers: [] as string[],
  });
  seedRoles({ repo, settings: createSettingsRepo(db), clock: () => 1, legacyPolicies: () => readLegacyPolicies(db), input });
  return repo;
};

describe("dashboard roles", () => {
  const withRoles = () => {
    const repo = roleStore();
    const env = ports({ roleRepo: repo, dbMcpServers: ["pg-prod"] });
    env.users.set(OWNER, { slackId: OWNER, role: "owner", displayName: "Kai", addedBy: "system", createdAt: 1 });
    env.users.set("U1", { slackId: "U1", role: "pal", displayName: "Ann", addedBy: "x", createdAt: 1 });
    return { ...env, repo };
  };

  test("roles lists every role with members and grants, and everything that can be granted", () => {
    const { app } = withRoles();
    const view = app.roles();
    expect(view.roles.map((r) => r.name)).toEqual(["owner", "admin", "executer", "pal"]);
    const owner = view.roles.find((r) => r.name === "owner")!;
    const pal = view.roles.find((r) => r.name === "pal")!;
    expect(owner.locked).toBe(true);
    expect(owner.members).toEqual([{ slackId: OWNER, name: "Kai" }]);
    expect(pal.members).toEqual([{ slackId: "U1", name: "Ann" }]);
    expect(pal.locked).toBe(false);
    expect(pal.grants).toContain("command:ping");
    expect(pal.grants).not.toContain("command:tell");
    expect(view.catalogue.map((c) => c.id)).toEqual(expect.arrayContaining(["command:tell", "github:pr-merge", "mcp:pg-prod", "tools:orca"]));
    // managing roles is never a permission anyone can be granted
    expect(view.catalogue.map((c) => c.id)).not.toContain("command:role");
    expect(view.tools).toContain("Bash");
    expect(view.mcpServers).toContain("pg-prod");
    expect(view.editable).toBe(true);
    expect(view.defaultRole).toBe("pal");
  });

  test("saveRole creates a custom role, edits a built-in, and refuses the owner, bad names and unknown permissions", () => {
    const { app, repo } = withRoles();
    const save = (over: Record<string, unknown>) =>
      app.saveRole({ name: "qa", rank: 1, description: "tests", enabled: true, grants: ["command:ping"], deniedTools: [], ...over });
    expect(save({ name: "owner" }).ok).toBe(false);
    expect(save({ name: "Not A Name" }).ok).toBe(false);
    expect(save({ name: "list" }).ok).toBe(false);
    expect(save({ grants: ["command:nope"] }).ok).toBe(false);
    expect(save({ grants: ["command:role"] }).ok).toBe(false);
    expect(save({ rank: -1 }).ok).toBe(false);
    expect(save({ deniedTools: ["rm -rf /"] }).ok).toBe(false);
    expect(save({ grants: ["command:ping", "github:pr-create", "mcp:pg-prod"], deniedTools: ["Bash(rm:*)"] }).ok).toBe(true);
    expect(repo.book.get("qa")).toMatchObject({ rank: 1, description: "tests", enabled: true, deniedTools: ["Bash(rm:*)"] });
    expect([...(repo.book.get("qa")?.grants ?? [])].sort()).toEqual(["command:ping", "github:pr-create", "mcp:pg-prod"]);
    // a built-in is data like any other: take a grant away, give another
    const pal = repo.book.get("pal")!;
    expect(save({ name: "pal", rank: 0, grants: pal.grants.filter((g) => g !== "command:ping").concat("github:comment") }).ok).toBe(true);
    expect(repo.book.get("pal")?.grants).toContain("github:comment");
    expect(repo.book.get("pal")?.grants).not.toContain("command:ping");
    expect(repo.book.get("pal")?.seed).toBe("pal");
    // Without a store nothing can be saved, and roles still read as the seeded defaults.
    expect(ports().app.saveRole({ name: "qa", grants: [] })).toMatchObject({ ok: false, status: 503 });
    expect(ports().app.roles().editable).toBe(false);
  });

  test("create never overwrites an existing role, so the Create form cannot wipe a built-in's grants", () => {
    const { app, repo } = withRoles();
    const before = repo.book.get("admin")!.grants.length;
    expect(before).toBeGreaterThan(10);
    expect(app.saveRole({ name: "admin", create: true, from: "", description: "", rank: "", enabled: true }).ok).toBe(false);
    expect(repo.book.get("admin")!.grants.length).toBe(before);
    expect(app.saveRole({ name: "fresh", create: true, from: "admin" }).ok).toBe(true);
    expect(repo.book.get("fresh")!.grants.length).toBe(before);
  });

  test("deleteRole refuses while people hold it and names them; renameRole moves them along", () => {
    const { app, repo, users } = withRoles();
    app.saveRole({ name: "qa", rank: 1, grants: ["command:ping"] });
    users.set("U1", { ...users.get("U1")!, role: "qa" });
    const refused = app.deleteRole("qa");
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.error).toContain("U1");
    expect(app.renameRole("qa", "tester").ok).toBe(true);
    expect(repo.book.get("qa")).toBeUndefined();
    expect(repo.book.get("tester")?.grants).toEqual(["command:ping"]);
    app.assignRole("U1", "pal");
    expect(app.deleteRole("tester").ok).toBe(true);
    expect(repo.book.get("tester")).toBeUndefined();
    expect(app.deleteRole("owner").ok).toBe(false);
    // the role an approved request lands on cannot be deleted
    expect(app.deleteRole("pal").ok).toBe(false);
    expect(app.setDefaultRole("executer").ok).toBe(true);
    expect(app.roles().defaultRole).toBe("executer");
  });

  test("assignRole moves an existing user into any role, never the owner and never into owner", () => {
    const { app, users } = withRoles();
    app.saveRole({ name: "qa", rank: 1, grants: [] });
    expect(app.assignRole("U1", "qa").ok).toBe(true);
    expect(users.get("U1")?.role).toBe("qa");
    expect(app.assignRole("U1", "executer").ok).toBe(true);
    expect(app.assignRole("U1", "owner").ok).toBe(false);
    expect(app.assignRole("U1", "nobody").ok).toBe(false);
    expect(app.assignRole(OWNER, "pal").ok).toBe(false);
    expect(app.assignRole("U404", "pal")).toMatchObject({ ok: false, status: 404 });
  });

  test("a user saved with a custom role keeps it; no role means the default one", () => {
    const { app, users } = withRoles();
    app.saveRole({ name: "qa", rank: 1, grants: [] });
    expect(app.saveUser("U7", "qa").ok).toBe(true);
    expect(users.get("U7")?.role).toBe("qa");
    expect(app.saveUser("U8", undefined).ok).toBe(true);
    expect(users.get("U8")?.role).toBe("pal");
  });
});

describe("dashboard user edits", () => {
  const seeded = () => {
    const env = ports();
    env.users.set(OWNER, { slackId: OWNER, role: "owner", displayName: "Kai", addedBy: "system", createdAt: 1 });
    env.users.set("U1", { slackId: "U1", role: "pal", displayName: "Ann", addedBy: "x", createdAt: 1 });
    env.users.set("U2", { slackId: "U2", role: "pal", displayName: "Bea", addedBy: "x", createdAt: 1 });
    return env;
  };

  test("edits name, GitHub logins and role, through the same github_login links the bot reads", async () => {
    const { app, users, settings } = seeded();
    settings.set("github_login:old-ann", "U1");
    expect(app.updateUser({ slackId: "U1", displayName: " Annie ", githubLogins: "@Ann-GH, ann2", role: "executer" }).ok).toBe(true);
    expect(users.get("U1")).toMatchObject({ displayName: "Annie", role: "executer" });
    expect(settings.has("github_login:old-ann")).toBe(false);
    expect(settings.get("github_login:ann-gh")).toBe("U1");
    expect(settings.get("github_login:ann2")).toBe("U1");
    expect((await app.listUsers()).find((u) => u.slackId === "U1")?.githubLogins).toEqual(["ann-gh", "ann2"]);
  });

  test("a corrected Slack id moves the record and its GitHub links", () => {
    const { app, users, settings } = seeded();
    settings.set("github_login:ann", "U1");
    expect(app.updateUser({ slackId: "U1", newSlackId: "U9" }).ok).toBe(true);
    expect(users.has("U1")).toBe(false);
    expect(users.get("U9")?.displayName).toBe("Ann");
    expect(settings.get("github_login:ann")).toBe("U9");
  });

  test("refuses collisions, bad input, and any change to the owner's id or role", () => {
    const { app, settings } = seeded();
    settings.set("github_login:bea", "U2");
    expect(app.updateUser({ slackId: "U1", newSlackId: "U2" }).ok).toBe(false);
    expect(app.updateUser({ slackId: "U1", newSlackId: OWNER }).ok).toBe(false);
    expect(app.updateUser({ slackId: "U1", newSlackId: "nope" }).ok).toBe(false);
    expect(app.updateUser({ slackId: "U1", githubLogins: "bad login!" }).ok).toBe(false);
    const taken = app.updateUser({ slackId: "U1", githubLogins: "bea" });
    expect(taken).toMatchObject({ ok: false, error: "bea is already linked to Bea (U2)" });
    expect(app.updateUser({ slackId: "U1", role: "owner" })).toMatchObject({ ok: false, error: "Pick one of the roles on the Roles page" });
    expect(app.updateUser({ slackId: "U1", role: "admn" }).ok).toBe(false);
    expect(app.updateUser({ slackId: OWNER, newSlackId: "U7" }).ok).toBe(false);
    expect(app.updateUser({ slackId: OWNER, role: "pal" }).ok).toBe(false);
    expect(app.updateUser({ slackId: OWNER, displayName: "Kai K", githubLogins: "kai" }).ok).toBe(true);
    expect(app.updateUser({ slackId: "U404", displayName: "x" })).toMatchObject({ ok: false, status: 404 });
  });
});

describe("dashboard GitHub links", () => {
  test("removing a user drops their links, and a link held by a non-member is free to take", () => {
    const { app, users, settings } = ports();
    users.set("U1", { slackId: "U1", role: "pal", displayName: "Ann", addedBy: "x", createdAt: 1 });
    users.set("U2", { slackId: "U2", role: "pal", displayName: "Bea", addedBy: "x", createdAt: 1 });
    settings.set("github_login:bea", "U2");
    settings.set("github_login:ghost", "UGONE");
    expect(app.removeUser("U2").ok).toBe(true);
    expect(settings.has("github_login:bea")).toBe(false);
    expect(app.updateUser({ slackId: "U1", githubLogins: "bea, ghost" }).ok).toBe(true);
    expect(settings.get("github_login:ghost")).toBe("U1");
    expect(settings.get("github_login:bea")).toBe("U1");
  });
});

describe("dashboard names", () => {
  test("the command log and spend never show a bare id", async () => {
    const names = createNameResolver({
      clock: () => 0,
      lookups: {
        conversation: async (id) =>
          id === "C1" ? { kind: "channel", name: "team-chat" } : id === "D1" ? { kind: "im", userId: "U2" } : undefined,
        users: async (ids) => Object.fromEntries(ids.map((id) => [id, id === "U2" ? "Bea" : id])),
      },
    });
    const { app } = ports({
      names,
      commandLog: { recent: () => [{ slackUserId: "U2", channelId: "D1" }], clear: () => undefined },
      usage: { totals: () => ({}), byUser: () => [{ key: "U2" }], byKind: () => [] },
    });
    expect(await app.commandLog()).toEqual([
      { slackUserId: "U2", channelId: "D1", userLabel: "Bea (U2)", channelLabel: "@Bea (D1)" },
    ]);
    expect(await app.usage("1")).toMatchObject({ names: { U2: "Bea (U2)" } });
  });
});

describe("searching the Slack directory", () => {
  const member = (id: string, realName: string) => ({
    id, handle: realName.toLowerCase(), realName, displayName: "", title: "Engineer", email: "", avatar: "a.png",
    deleted: false, isBot: false,
  });

  test("refuses without a directory, so the page falls back to a pasted id", async () => {
    const { app } = ports();
    expect(await app.searchMembers("an")).toMatchObject({ ok: false, status: 503 });
  });

  test("marks people already on the list with their role", async () => {
    const { app, users } = ports({
      directory: { search: async () => [member("U1", "Ann"), member("U2", "Bea")] },
    });
    users.set("U2", { slackId: "U2", role: "admin", displayName: "Bea", addedBy: "x", createdAt: 1 });
    const out = await app.searchMembers(" a ");
    expect(out.ok && out.value.members).toEqual([
      { id: "U1", handle: "ann", realName: "Ann", displayName: "", title: "Engineer", avatar: "a.png", role: undefined },
      { id: "U2", handle: "bea", realName: "Bea", displayName: "", title: "Engineer", avatar: "a.png", role: "admin" },
    ]);
  });

  test("a directory that cannot be read is a 502, not an empty list", async () => {
    const { app } = ports({ directory: { search: async () => Promise.reject(new Error("missing_scope")) } });
    expect(await app.searchMembers("a")).toMatchObject({ ok: false, status: 502, error: expect.stringContaining("missing_scope") });
  });

  test("adding a picked person stores their name, but never overwrites one", () => {
    const { app, users } = ports();
    expect(app.saveUser("U5", "pal", "Cleo").ok).toBe(true);
    expect(users.get("U5")?.displayName).toBe("Cleo");
    app.saveUser("U5", "admin", "Someone Else");
    expect(users.get("U5")).toMatchObject({ displayName: "Cleo", role: "admin" });
  });
});

describe("overview stats", () => {
  test("not recording without a stats store", async () => {
    expect(await ports().app.stats(null)).toEqual({ recording: false });
  });

  test("fills every day, names the busiest people, counts live threads", async () => {
    const DAY = 86_400_000;
    const now = 20 * DAY + 3_600_000;
    const sinces: number[] = [];
    const { app } = ports({
      clock: () => now,
      timezoneOffset: () => 0,
      names: createNameResolver({ clock: () => now, knownName: (id) => (id === "U1" ? "Ann" : undefined) }),
      stats: {
        messagesPerDay: (since) => {
          sinces.push(since);
          return [{ day: 20, user: 2, assistant: 3 }];
        },
        turnsPerDay: () => [{ day: 19, ok: 4, failed: 1 }],
        spendPerDay: () => [],
        topCommands: () => [{ key: "review", runs: 3, failed: 1 }],
        topUsers: () => [{ key: "U1", turns: 5, commands: 2 }],
        activeThreads: (since) => (since === 20 * DAY ? 1 : since === 14 * DAY ? 4 : 6),
      },
    });
    const out = await app.stats("3");
    if (!out.recording) throw new Error("expected stats");
    expect(sinces).toEqual([18 * DAY]);
    expect(out.messages).toEqual([
      { date: "1970-01-19", user: 0, assistant: 0 },
      { date: "1970-01-20", user: 0, assistant: 0 },
      { date: "1970-01-21", user: 2, assistant: 3 },
    ]);
    expect(out.turns.map((d) => d.ok)).toEqual([0, 4, 0]);
    expect(out.spend.every((d) => d.runs === 0 && d.costUsd === 0)).toBe(true);
    expect(out.topUsers).toEqual([{ key: "U1", turns: 5, commands: 2, label: "Ann (U1)" }]);
    expect(out.activeThreads).toEqual({ day: 1, week: 4, window: 6 });
  });
});
