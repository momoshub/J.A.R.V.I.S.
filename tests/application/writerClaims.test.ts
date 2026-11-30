import { describe, expect, test } from "bun:test";
import { dispatchCommand, listCommandInfo, type CommandDeps } from "../../src/application/commands.ts";
import { createWriterClaims, releaseClaimsOnWorkerEnd } from "../../src/application/writerClaims.ts";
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
