import { describe, expect, test } from "bun:test";
import { dispatchCommand, listCommandInfo, type CommandDeps } from "../../src/application/commands.ts";
import { claimFindings, claimsCoveringTicket, PR_CLAIM_MS } from "../../src/domain/writerClaim.ts";
import { createWriterClaims, releaseClaimsOnWorkerEnd } from "../../src/application/writerClaims.ts";
import type { LlmStreamEvent } from "../../src/application/ports.ts";
import { seededBook } from "../../src/domain/roleSeed.ts";
import { createSettingsRepo } from "../../src/infrastructure/db/settingsRepo.ts";
import { createWriterClaimRepo } from "../../src/infrastructure/db/writerClaimRepo.ts";
import { OWNER, actor, build, db } from "./commandsFixture.ts";

const setup = () => {
  const base = build();
  const clock = { t: 1_000_000_000 };
  const repo = createWriterClaimRepo(db);
  const writerClaims = createWriterClaims(() => clock.t, repo);
  const deps: CommandDeps = {
    ...base,
    writerClaims,
    clock: () => clock.t,
    roles: seededBook({ commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })) }),
  };
  return { deps, repo, writerClaims, clock };
};

const run = (deps: CommandDeps, line: string, thread = "1.1", who = actor(), channel = "C1", fromBrainRun = true) =>
  dispatchCommand(deps, who, channel, line, { fromBrainRun, threadTs: thread });

describe("claim: one writer per job", () => {
  test("the first thread takes a job, the second is refused with the holder's dispatch id and thread", async () => {
    const { deps } = setup();
    expect(await run(deps, "claim take bug:23 branch:fix/x")).toContain("Claimed bug:23, branch:fix/x");
    expect(await run(deps, "claim bind ctx_aaa bug:23 branch:fix/x")).toContain("Bound bug:23, branch:fix/x to ctx_aaa");
    const refused = await run(deps, "claim take bug:23", "9.9", actor(), "C2");
    expect(refused).toContain("bug:23 is held by worker ctx_aaa");
    expect(refused).toContain("thread C1 1.1");
    expect(refused).toContain("Do not start a second writer");
    // the branch name is a job too
    expect(await run(deps, "claim take branch:fix/x", "9.9", actor(), "C2")).toContain("held by worker ctx_aaa");
  });

  test("a take is every key or none: one held key leaves the others free", async () => {
    const { deps, repo } = setup();
    await run(deps, "claim take bug:1");
    await run(deps, "claim bind ctx_a bug:1");
    expect(await run(deps, "claim take bug:2 bug:1", "9.9", actor(), "C2")).toContain("bug:1 is held");
    expect(repo.liveOfKey("bug:2")).toHaveLength(0);
  });

  test("the same thread asking again before its writer started refreshes its claim (a retry), after the bind it is refused", async () => {
    const { deps, repo } = setup();
    await run(deps, "claim take bug:3");
    expect(await run(deps, "claim take bug:3")).toContain("Claimed bug:3");
    expect(repo.liveOfKey("bug:3")).toHaveLength(1);
    await run(deps, "claim bind ctx_a bug:3");
    expect(await run(deps, "claim take bug:3")).toContain("is held by worker ctx_a");
  });

  test("bind needs the claim of this thread, and a bad key or dispatch id is told how it should look", async () => {
    const { deps } = setup();
    expect(await run(deps, "claim bind ctx_a bug:4")).toContain("not claimed by this thread");
    await run(deps, "claim take bug:4");
    expect(await run(deps, "claim bind ctx_a bug:4", "9.9", actor(), "C2")).toContain("not claimed by this thread");
    expect(await run(deps, "claim bind nope bug:4")).toContain("claim bind <ctx_...>");
    expect(await run(deps, "claim take pr:4")).toContain("is not a job key");
  });

  test("release: the holding thread may, another thread may not, and the owner may force it", async () => {
    const { deps, repo } = setup();
    await run(deps, "claim take bug:5");
    await run(deps, "claim bind ctx_a bug:5");
    expect(await run(deps, "claim release bug:5", "9.9", actor({ slackId: "U0ADMIN0001", role: "admin" }), "C2")).toContain("is held by worker ctx_a");
    expect(await run(deps, "claim release bug:5 --force", "9.9", actor({ slackId: "U0ADMIN0001", role: "admin" }), "C2")).toContain("Only the owner force-releases");
    expect(await run(deps, "claim release bug:5 --force", "9.9", actor(), "C2")).toContain("Released bug:5");
    expect(repo.liveOfKey("bug:5")).toHaveLength(0);
    await run(deps, "claim take bug:5");
    expect(await run(deps, "claim release bug:5")).toContain("Released bug:5");
    expect(await run(deps, "claim release bug:5")).toContain("is not claimed");
  });

  test("list shows who holds what; it is the brain's own command, never a typed line", async () => {
    const { deps } = setup();
    expect(await run(deps, "claim list")).toBe("No live claims.");
    await run(deps, "claim take journey:7");
    await run(deps, "claim bind ctx_j journey:7");
    expect(await run(deps, "claim list")).toContain("journey:7: worker ctx_j");
    expect(await run(deps, "claim take bug:9", "1.1", actor(), "C1", false)).not.toContain("Claimed");
  });

  test("without a claim table the command says nothing stops a second writer", async () => {
    const base = build();
    expect(await dispatchCommand(base, actor(), "C1", "claim take bug:1", { fromBrainRun: true })).toContain("keep no claims");
  });
});

describe("releaseClaimsOnWorkerEnd (the watcher's onFired)", () => {
  const helper = "/bin/orca-worker-wait.ts";
  const watch = { check: `'/bun' '${helper}' 'ctx_w1'` };
  const held = () => {
    const { writerClaims, repo } = setup();
    writerClaims.take(["bug:1", "branch:fix/a"], { channelId: "C1", threadTs: "1.1", actor: OWNER });
    writerClaims.bind(["bug:1", "branch:fix/a"], "ctx_w1", { channelId: "C1", threadTs: "1.1" });
    return { writerClaims, repo };
  };

  test("a worker that finished or died frees every claim it held", () => {
    for (const out of ["orca worker ctx_w1 finished: done", "orca worker ctx_w1 died: gone"]) {
      const { writerClaims, repo } = held();
      expect(releaseClaimsOnWorkerEnd(writerClaims, helper)(watch, out)).toBe(2);
      expect(repo.live()).toHaveLength(0);
    }
  });

  test("waiting frees nothing, nor does a shell watch printing the same line, nor another worker's end", () => {
    const { writerClaims, repo } = held();
    expect(releaseClaimsOnWorkerEnd(writerClaims, helper)(watch, "orca worker ctx_w1 waiting: input")).toBe(0);
    expect(releaseClaimsOnWorkerEnd(writerClaims, helper)({ check: "echo hi" }, "orca worker ctx_w1 finished: x")).toBe(0);
    expect(releaseClaimsOnWorkerEnd(writerClaims, helper)(watch, "orca worker ctx_other finished: x")).toBe(0);
    expect(repo.live()).toHaveLength(2);
  });

  test("a freed job can be claimed again", () => {
    const { writerClaims } = held();
    releaseClaimsOnWorkerEnd(writerClaims, helper)(watch, "orca worker ctx_w1 finished: done");
    expect(writerClaims.take(["bug:1"], { channelId: "C2", threadTs: "2.2", actor: OWNER })).toEqual({ ok: true });
  });
});

describe("ticket respects claims (bug #29)", () => {
  const ticketSetup = () => {
    const { deps, repo, writerClaims } = setup();
    deps.settings = createSettingsRepo(db);
    deps.settings.set("ticket_tracker", "https://notion.so/roadmap");
    deps.settings.set("ticket_repos", "acme/acme-api");
    deps.toolPolicy = () => ({ skipPermissions: true });
    const seen: { system: string; liveDuring: string[] }[] = [];
    deps.llm = {
      complete: async (p) => {
        seen.push({ system: p.system, liveDuring: repo.live().map((c) => c.key) });
        return "raised it";
      },
    };
    return { deps, repo, writerClaims, seen };
  };

  test("a claim held by the thread's worker: no fix PR, the ticket links the existing worker", async () => {
    const { deps, repo, writerClaims, seen } = ticketSetup();
    writerClaims.take(["bug:29"], { channelId: "C1", threadTs: "1.1", actor: OWNER });
    writerClaims.bind(["bug:29"], "ctx_writer1", { channelId: "C1", threadTs: "1.1" });

    expect(await run(deps, "ticket the inbox will not load")).toBe("raised it");

    expect(seen).toHaveLength(1);
    expect(seen[0]?.system).toContain("Do NOT open a PR: someone is already fixing this");
    expect(seen[0]?.system).toContain("worker ctx_writer1");
    expect(seen[0]?.system).toContain("linked to the existing fix");
    expect(seen[0]?.system).not.toContain("When it is small:");
    // it took no claim of its own and left the worker's alone
    expect(repo.live().map((c) => c.key)).toEqual(["bug:29"]);
  });

  test("a claim on a job key the report names, held by another thread, also skips the fix", async () => {
    const { deps, writerClaims, seen } = ticketSetup();
    writerClaims.take(["bug:29"], { channelId: "C2", threadTs: "9.9", actor: OWNER });
    writerClaims.bind(["bug:29"], "ctx_other", { channelId: "C2", threadTs: "9.9" });

    await run(deps, "ticket bug #29 again: the inbox will not load");

    expect(seen[0]?.system).toContain("worker ctx_other");
    expect(seen[0]?.system).toContain("Do NOT open a PR");
  });

  test("no claim: the fix proceeds, takes its own claim for the run and releases it after", async () => {
    const { deps, repo, writerClaims, seen } = ticketSetup();

    await run(deps, "ticket the inbox will not load");

    expect(seen[0]?.system).toContain("When it is small:");
    expect(seen[0]?.system).not.toContain("Do NOT open a PR: someone");
    expect(seen[0]?.liveDuring).toEqual(["branch:ticket-fix/C1-1.1"]);
    expect(repo.live()).toHaveLength(0);
    // once it is over the thread is free again
    expect(writerClaims.take(["bug:29"], { channelId: "C1", threadTs: "1.1", actor: OWNER })).toEqual({ ok: true });
  });

  test("the reverse race: while the ticket's fix runs, a writer in its thread is refused on any key, and cannot take or refresh the ticket's own", async () => {
    const { deps, repo, writerClaims } = ticketSetup();
    const same = { channelId: "C1", threadTs: "1.1", actor: OWNER };
    const during: { ok: boolean; error?: string }[] = [];
    deps.llm = {
      complete: async () => {
        for (const key of ["bug:29", "branch:fix/inbox", "branch:ticket-fix/C1-1.1"]) during.push(writerClaims.take([key], same));
        during.push(writerClaims.take(["bug:29"], { channelId: "C2", threadTs: "9.9", actor: OWNER }));
        return "raised it";
      },
    };
    await run(deps, "ticket the inbox will not load");
    expect(during.slice(0, 3).every((r) => !r.ok)).toBe(true);
    expect(during[0]?.error).toContain("branch:ticket-fix/C1-1.1 is held by a writer not started yet");
    expect(during[2]?.error).toContain("ticket command's own claim");
    // another thread's unrelated job is not blocked
    expect(during[3]).toEqual({ ok: true });
    expect(repo.live().map((c) => c.key)).toEqual(["bug:29"]);
    expect(repo.live()).toHaveLength(1);
  });

  test("a ticket fix in flight holds the thread: a second ticket there opens no PR, and a failed run still releases", async () => {
    const { deps, repo } = ticketSetup();
    const nested: string[] = [];
    deps.llm = {
      complete: async (p) => {
        if (nested.length === 0) {
          nested.push("started");
          nested.push(await run(deps, "ticket the inbox will not load again"));
        }
        return p.system;
      },
    };
    const outer = await run(deps, "ticket the inbox will not load");
    expect(outer).toContain("When it is small:");
    // the second ticket ran while the first held its claim, so its prompt said "someone is already fixing this"
    expect(nested[1]).toContain("Do NOT open a PR: someone is already fixing this");
    expect(nested[1]).toContain("branch:ticket-fix/C1-1.1");
    expect(repo.live()).toHaveLength(0);

    deps.llm = { complete: async () => Promise.reject(new Error("boom")) };
    expect(await run(deps, "ticket the inbox will not load")).toContain("boom");
    expect(repo.live()).toHaveLength(0);
  });

  test("two tickets raised at once in one thread (a slow whoami): exactly one may open a PR, and the claim outlives the first to end", async () => {
    const { deps, repo } = ticketSetup();
    deps.github = { ...deps.github, whoami: async () => (await new Promise((r) => setTimeout(r, 5)), undefined) } as typeof deps.github;
    const prompts: string[] = [];
    const gate: { open: () => void } = { open: () => {} };
    const slow = new Promise<void>((r) => (gate.open = r));
    let calls = 0;
    deps.llm = {
      complete: async (p) => {
        prompts.push(p.system);
        // the first run to reach the brain is held until the second one has finished
        if (calls++ === 0) await slow;
        else gate.open();
        return "raised it";
      },
    };
    const [a, b] = await Promise.all([run(deps, "ticket the inbox will not load"), run(deps, "ticket the inbox will not load, again")]);
    expect([a, b]).toEqual(["raised it", "raised it"]);
    expect(prompts).toHaveLength(2);
    expect(prompts.filter((p) => p.includes("Do NOT open a PR: someone is already fixing this"))).toHaveLength(1);
    expect(prompts.filter((p) => p.includes("When it is small:"))).toHaveLength(1);
    expect(repo.live()).toHaveLength(0);
  });

  test("the ticket's own claim is taken once: a second take of it is refused, not refreshed, and the first release frees it", () => {
    const { writerClaims, repo } = ticketSetup();
    const who = { channelId: "C1", threadTs: "1.1", actor: OWNER };
    expect(writerClaims.take(["branch:ticket-fix/C1-1.1"], who, { ticketFix: true })).toEqual({ ok: true });
    const again = writerClaims.take(["branch:ticket-fix/C1-1.1"], who, { ticketFix: true });
    expect(again.ok).toBe(false);
    expect(repo.live()).toHaveLength(1);
    // a writer still cannot get in while it is held
    expect(writerClaims.take(["bug:1"], who).ok).toBe(false);
    expect(writerClaims.release("branch:ticket-fix/C1-1.1", who, false)).toEqual({ ok: true });
    expect(repo.live()).toHaveLength(0);
  });
});

describe("ticket PR keeps its claim; a ticket in flight cannot open another (bug #29, fix round 8)", () => {
  const PR = "https://github.com/acme/acme-api/pull/9";
  const KEY = "branch:ticket-fix/C1-1.1";
  const thread = { channelId: "C1", threadTs: "1.1" };
  const NO_PR_RULES = [
    "Bash(gh pr create:*)", "Bash(gh pr edit:*)", "Bash(*github-app.sh pr-create*)", "Bash(*github-app.sh pr-edit*)",
    "Bash(gh api*/pulls -*)", "Bash(gh api*/pulls)", `Bash(*github-app.sh" pr-create*)`, `Bash(*github-app.sh" pr-edit*)`,
  ];

  const setupTicket = () => {
    const { deps, repo, writerClaims, clock } = setup();
    deps.settings = createSettingsRepo(db);
    deps.settings.set("ticket_tracker", "https://notion.so/roadmap");
    deps.settings.set("ticket_repos", "acme/acme-api");
    deps.toolPolicy = () => ({ skipPermissions: true, disallowedTools: ["mcp__claude_ai_Slack"] });
    return { deps, repo, writerClaims, clock };
  };
  const toolEvent = (command: string, output: string, status: "in_progress" | "complete" | "error" = "complete", id = "t1"): LlmStreamEvent => ({
    type: "tool", id, title: command.slice(0, 20), command, output, status,
  });
  /** A brain that streams these events and answers. */
  const streaming = (deps: CommandDeps, events: LlmStreamEvent[], policies: unknown[] = []) => {
    deps.llm = {
      complete: async () => "never",
      stream: async (p, on) => {
        policies.push(p.policy);
        for (const e of events) on(e);
        return "raised it";
      },
    };
  };
  const runWithReply = (deps: CommandDeps) => dispatchCommand(deps, actor(), "C1", "ticket the inbox will not load", { fromBrainRun: true, threadTs: "1.1", reply: async () => {} });

  test("a streamed `gh pr create` or `bin/github-app.sh pr-create` keeps the claim bound to the PR: a writer is refused and the ticket is covered", async () => {
    for (const command of [`gh pr create --title x --body y`, `JARVIS_RUN_TICKET_FILE=/t bin/github-app.sh pr-create acme/acme-api --head fix/x`, `/w/bin/github-app.sh pr-create acme/acme-api`, `"/w/bin/github-app.sh" pr-create acme/acme-api`, `'/w/bin/github-app.sh' pr-create acme/acme-api`]) {
      const { deps, repo, writerClaims } = setupTicket();
      streaming(deps, [toolEvent(command, `${PR}\n`)]);
      await runWithReply(deps);

      expect(repo.live().map((c) => [c.key, c.dispatchId])).toEqual([[KEY, `pr:${PR}`]]);
      const refused = writerClaims.take(["bug:29"], { ...thread, actor: OWNER });
      expect(refused.ok).toBe(false);
      expect(refused.ok ? "" : refused.error).toContain(`a ticket fix that opened ${PR}`);
      expect(claimsCoveringTicket(writerClaims.live(), thread, [])).toHaveLength(1);
    }
  });

  test("a run killed before the PR's result arrived (only the in_progress event) still keeps the claim; an errored `pr create` does not", async () => {
    const a = setupTicket();
    streaming(a.deps, [toolEvent("gh pr create --fill", "", "in_progress")]);
    await runWithReply(a.deps);
    expect(a.repo.live().map((c) => c.dispatchId)).toEqual(["pr:unknown"]);

    // the real order: the run announces the command (in_progress), then the error arrives under the same id
    const b = setupTicket();
    streaming(b.deps, [toolEvent("gh pr create --fill", "", "in_progress"), toolEvent("gh pr create --fill", "GraphQL: nope", "error")]);
    await runWithReply(b.deps);
    expect(b.repo.live()).toHaveLength(0);

    // a lone error (no announcement) opens nothing either
    const c = setupTicket();
    streaming(c.deps, [toolEvent("gh pr create --fill", "GraphQL: nope", "error")]);
    await runWithReply(c.deps);
    expect(c.repo.live()).toHaveLength(0);
  });

  test("in_progress -> complete with a url keeps the claim; a later errored retry does not clear a PR already seen; an error under another id clears nothing", async () => {
    const a = setupTicket();
    streaming(a.deps, [toolEvent("gh pr create --fill", "", "in_progress"), toolEvent("gh pr create --fill", PR, "complete")]);
    await runWithReply(a.deps);
    expect(a.repo.live().map((c) => c.dispatchId)).toEqual([`pr:${PR}`]);

    const b = setupTicket();
    streaming(b.deps, [
      toolEvent("gh pr create --fill", "", "in_progress", "t1"),
      toolEvent("gh pr create --fill", PR, "complete", "t1"),
      toolEvent("gh pr create --fill", "", "in_progress", "t2"),
      toolEvent("gh pr create --fill", "already exists", "error", "t2"),
    ]);
    await runWithReply(b.deps);
    expect(b.repo.live().map((c) => c.dispatchId)).toEqual([`pr:${PR}`]);

    // two openings in flight, one errors: the other is still pending, so the claim stays
    const c = setupTicket();
    streaming(c.deps, [
      toolEvent("gh pr create --fill", "", "in_progress", "t1"),
      toolEvent("gh pr create --fill", "", "in_progress", "t2"),
      toolEvent("gh pr create --fill", "nope", "error", "t1"),
    ]);
    await runWithReply(c.deps);
    expect(c.repo.live().map((x) => x.dispatchId)).toEqual(["pr:unknown"]);
  });

  test("a non-stream run (`complete`, no reply) that names its PR keeps the claim too; one that opens none releases it", async () => {
    const a = setupTicket();
    a.deps.llm = { complete: async () => `done: ${PR}` };
    expect(await run(a.deps, "ticket the inbox will not load")).toContain(PR);
    expect(a.repo.live().map((c) => [c.key, c.dispatchId])).toEqual([[KEY, `pr:${PR}`]]);
    expect(a.writerClaims.take(["bug:29"], { ...thread, actor: OWNER }).ok).toBe(false);

    const b = setupTicket();
    b.deps.llm = { complete: async () => "ticket only" };
    await run(b.deps, "ticket the inbox will not load");
    expect(b.repo.live()).toHaveLength(0);
    expect(b.writerClaims.take(["bug:29"], { ...thread, actor: OWNER })).toEqual({ ok: true });
  });

  test("a streamed run that opens no PR releases the claim; one that opened a PR and then failed keeps it", async () => {
    const a = setupTicket();
    streaming(a.deps, [toolEvent("gh pr list --search x", "none")]);
    await runWithReply(a.deps);
    expect(a.repo.live()).toHaveLength(0);

    const b = setupTicket();
    b.deps.llm = {
      complete: async () => "never",
      stream: async (_p, on) => {
        on(toolEvent("gh pr create --fill", PR));
        throw new Error("boom");
      },
    };
    await runWithReply(b.deps);
    expect(b.repo.live().map((c) => c.dispatchId)).toEqual([`pr:${PR}`]);
  });

  test("an unthreaded ticket has no thread to guard: it releases even when it opened a PR", async () => {
    const { deps, repo } = setupTicket();
    deps.llm = { complete: async () => `done: ${PR}` };
    await dispatchCommand(deps, actor(), "C1", "ticket the inbox will not load", { fromBrainRun: true });
    expect(repo.live()).toHaveLength(0);
  });

  test("the kept claim ends at the PR bound, by the tick's sweep, and a later ticket in the thread opens no second PR meanwhile", async () => {
    const { deps, repo, writerClaims, clock } = setupTicket();
    streaming(deps, [toolEvent("gh pr create --fill", PR)]);
    await runWithReply(deps);
    // just inside the PR bound, far past the 30 minute pending window: no sweep releases it
    const claimAt = repo.live()[0]!.createdAt;
    clock.t = claimAt + PR_CLAIM_MS - 1;
    expect(claimFindings(repo.live(), new Set(), clock.t)).toEqual([]);

    const policies: { disallowedTools?: readonly string[] }[] = [];
    const prompts: string[] = [];
    deps.llm = { complete: async (p) => (prompts.push(p.system), policies.push(p.policy ?? { skipPermissions: true }), "linked") };
    await run(deps, "ticket the inbox will not load again");
    expect(prompts[0]).toContain("Do NOT open a PR: someone is already fixing this");
    expect(prompts[0]).toContain(PR);
    for (const r of NO_PR_RULES) expect(policies[0]?.disallowedTools).toContain(r);
    // the second run took nothing and released nothing
    expect(repo.live().map((c) => c.dispatchId)).toEqual([`pr:${PR}`]);

    clock.t = claimAt + PR_CLAIM_MS;
    expect(claimFindings(repo.live(), new Set(), clock.t).map((f) => f.kind)).toEqual(["pr-expired"]);
    expect(writerClaims.release(KEY, thread, false)).toEqual({ ok: true });
    expect(writerClaims.take(["bug:29"], { ...thread, actor: OWNER })).toEqual({ ok: true });
  });

  test("the thread (or the owner) can end the kept claim by hand: `claim release` of the ticket's key", async () => {
    const { deps, repo } = setupTicket();
    deps.llm = { complete: async () => `done: ${PR}` };
    await run(deps, "ticket the inbox will not load");
    expect(await run(deps, `claim release ${KEY}`)).toContain(`Released ${KEY}`);
    expect(repo.live()).toHaveLength(0);
  });

  test("the policy of a run with a covering claim carries the PR denials, on stream and on complete; with no claim in flight it does not", async () => {
    const policies: { skipPermissions: boolean; disallowedTools?: readonly string[]; timeoutMs?: number }[] = [];
    // covering claim: a worker bound to the thread
    for (const viaStream of [true, false]) {
      const { deps, writerClaims } = setupTicket();
      writerClaims.take(["bug:29"], { ...thread, actor: OWNER });
      writerClaims.bind(["bug:29"], "ctx_writer1", thread);
      deps.llm = {
        complete: async (p) => (policies.push(p.policy!), "linked"),
        stream: async (p) => (policies.push(p.policy!), "linked"),
      };
      if (viaStream) await runWithReply(deps);
      else {
        delete deps.llm.stream;
        await run(deps, "ticket the inbox will not load");
      }
    }
    expect(policies).toHaveLength(2);
    for (const p of policies) {
      expect(p.skipPermissions).toBe(true);
      expect(p.timeoutMs).toBeGreaterThan(0);
      // the role's own denials stay
      expect(p.disallowedTools).toContain("mcp__claude_ai_Slack");
      for (const r of NO_PR_RULES) expect(p.disallowedTools).toContain(r);
    }

    // nothing in flight: the normal ticket keeps its right to open its PR
    const free = setupTicket();
    const seen: { disallowedTools?: readonly string[] }[] = [];
    free.deps.llm = { complete: async (p) => (seen.push(p.policy!), "ok") };
    await run(free.deps, "ticket the inbox will not load");
    expect(seen[0]?.disallowedTools).toEqual(["mcp__claude_ai_Slack"]);
  });

  test("ordering guard: when the ticket's own take is refused, that run carries the denials too", async () => {
    const { deps, writerClaims } = setupTicket();
    const seen: { disallowedTools?: readonly string[] }[] = [];
    const prompts: string[] = [];
    // a second take of the ticket's key lands between the covering lookup and the run's own take (two tickets at once)
    const real = deps.writerClaims!;
    deps.writerClaims = {
      ...real,
      take: (keys, who, opts) => {
        real.take(keys, { ...who, actor: "UOTHER" }, opts);
        return real.take(keys, who, opts);
      },
    };
    deps.llm = { complete: async (p) => (seen.push(p.policy!), prompts.push(p.system), "ok") };
    await run(deps, "ticket the inbox will not load");
    expect(prompts[0]).toContain("Do NOT open a PR: someone is already fixing this");
    for (const r of NO_PR_RULES) expect(seen[0]?.disallowedTools).toContain(r);
    // the run never held a claim of its own, so it released nothing of the first one's
    expect(writerClaims.live().map((c) => c.key)).toEqual([KEY]);
  });
});
