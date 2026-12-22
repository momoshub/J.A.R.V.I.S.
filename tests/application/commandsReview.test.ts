import { seededBook } from "../../src/domain/roleSeed.ts";
import { staticBook } from "../../src/domain/roles.ts";
import { describe, expect, test } from "bun:test";
import { createSettingsRepo } from "../../src/infrastructure/db/settingsRepo.ts";
import { createSelfIssueRepo } from "../../src/infrastructure/db/selfIssueRepo.ts";
import { dispatchCommand, isQuietCommand, listCommandInfo } from "../../src/application/commands.ts";
import { claudeAuthError } from "../../src/domain/threadSession.ts";
import type { ToolPolicy } from "../../src/domain/toolPolicy.ts";
import type { LlmPort } from "../../src/application/ports.ts";
import { db, actor, slackCalls, build } from "./commandsFixture.ts";

describe("reviews run on the bot's own default login", () => {
  const PR = "https://github.com/o/r/pull/1";

  const withLlm = () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    let calls = 0;
    let system = "";
    let hostLogin: boolean | undefined;
    deps.llm = {
      complete: async (p) => {
        calls++;
        system = p.system;
        hostLogin = p.useHostLogin;
        return "the review";
      },
    };
    return { deps, calls: () => calls, hostLogin: () => hostLogin, sys: () => system };
  };

  test("quick-review runs with no token stored for anyone, and asks for none", async () => {
    const { deps, calls, hostLogin } = withLlm();
    const lines: string[] = [];
    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`, {
      reply: async (t: string) => {
        lines.push(t);
      },
      threadTs: "111.1",
    });

    expect(calls()).toBe(1); // the brain started
    expect(hostLogin()).toBeUndefined(); // on the bot's own credential, like every other turn
    const everything = [...lines, ...slackCalls.posts.map((p) => p.text)].join("\n");
    expect(everything).not.toContain("setup-token");
    expect(everything.toLowerCase()).not.toContain("your own claude code token");
    expect(slackCalls.buttons).toHaveLength(0); // no "paste my token" button
  });

  test("quick-review takes its task's model and effort, and runs as before with none set", async () => {
    const { deps } = withLlm();
    const policies: (ToolPolicy | undefined)[] = [];
    deps.toolPolicy = () => ({ skipPermissions: true, model: "global-model" });
    deps.llm = {
      complete: async (p) => {
        policies.push(p.policy);
        return "the review";
      },
    };
    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(policies[0]).toMatchObject({ model: "global-model" });
    expect(policies[0]?.effort).toBeUndefined();

    deps.settings!.set("task_model:quick-review", "opus");
    deps.settings!.set("task_effort:quick-review", "xhigh");
    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(policies[1]).toMatchObject({ skipPermissions: true, model: "opus", effort: "xhigh" });
    expect(policies[1]?.timeoutMs).toBeGreaterThan(0);

    deps.settings!.set("task_effort:quick-review", "bogus");
    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(policies[2]?.effort).toBeUndefined();
  });

  test("it runs the same with no Slack to post into", async () => {
    const { deps, calls } = withLlm();
    deps.slack = undefined;
    const out = await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(calls()).toBe(1);
    expect(out).toContain("the review");
    expect(out).not.toContain("setup-token");
  });

  test("a pal's review runs on the bot's login as well", async () => {
    const { deps, calls } = withLlm();
    const pal = actor({ slackId: "U0PAL0004", role: "pal" });
    deps.users.upsert(pal);
    // `command:quick-review` is a role grant: with it, nothing else is needed
    const book = seededBook({ commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })) });
    deps.roles = staticBook(book.list().filter((r) => r.name !== "owner").map((r) => (r.name === "pal" ? { ...r, grants: [...r.grants, "command:quick-review"] } : r)));
    await dispatchCommand(deps, pal, "C1", `rv ${PR}`, { reply: async () => {}, threadTs: "111.1" });
    expect(calls()).toBe(1);
    expect(slackCalls.buttons).toHaveLength(0);
  });

  test("the per-user token command is gone", () => {
    expect(listCommandInfo().map((c) => c.name)).not.toContain("token");
  });

  test("read is a tool: no reply wired means the content comes back", async () => {
    // it is one step of a larger job, so the brain gets the document to work
    // with rather than the thread getting the document posted into it
    const { deps } = withLlm();
    deps.llm = { complete: async () => "the page says X" };
    const lines: string[] = [];
    // no `reply` - the shape the command bridge now uses for tool-like commands
    const out = await dispatchCommand(deps, actor(), "C1", "read https://x/p1");
    expect(out).toBe("the page says X");
    expect(lines).toHaveLength(0);
  });

  test("and is marked quiet, so the bridge waits for it instead of posting", () => {
    expect(isQuietCommand("read https://x/p1")).toBe(true);
    expect(isQuietCommand("summarise https://x/p1")).toBe(true);
    // the long-running announcers stay as they are: nobody is holding a line
    // open for a review, and it reports into the thread itself
    expect(isQuietCommand("review https://github.com/o/r/pull/1")).toBe(false);
    expect(isQuietCommand("ticket something broke")).toBe(false);
    expect(isQuietCommand("investigate why")).toBe(false);
  });

  test("spend, users and rm-msg are quiet: the brain relays them, nothing tags the thread", () => {
    expect(isQuietCommand("spend 30d")).toBe(true);
    expect(isQuietCommand("users")).toBe(true);
    expect(isQuietCommand("rm-msg https://x.slack.com/archives/C1/p1700000000000100")).toBe(true);
  });

  test("adapter is quiet except refine, so export/import do not litter the thread", () => {
    expect(isQuietCommand("adapter export")).toBe(true);
    expect(isQuietCommand("adapter import /tmp/x")).toBe(true);
    expect(isQuietCommand("adapter")).toBe(true);
    expect(isQuietCommand("memory status")).toBe(true);
    expect(isQuietCommand("adapter refine tidy up")).toBe(false);
  });

  test("tell is quiet", () => {
    expect(isQuietCommand("tell https://x.slack.com/archives/C1/p1700000000000100 hi")).toBe(true);
  });

  test("users lists names and ids without tagging anyone", async () => {
    const { deps } = withLlm();
    const out = await dispatchCommand(deps, actor(), "C1", "users");
    expect(out).not.toContain("<@");
  });

  test("watch is quiet too: its confirmation goes back to the brain, not the thread", () => {
    expect(isQuietCommand("watch checks https://github.com/o/r/pull/1 post the result")).toBe(true);
    expect(isQuietCommand("watch list")).toBe(true);
  });

  test("any command's help is quiet, so the brain reads it without posting it", () => {
    expect(isQuietCommand("bomb help")).toBe(true);
    expect(isQuietCommand("quick-review help")).toBe(true);
    expect(isQuietCommand("ticket --help")).toBe(true);
    expect(isQuietCommand("help")).toBe(true);
    expect(isQuietCommand("ticket help me the page is broken")).toBe(false);
  });

  test("read is a grant, and a refusal names the roles that hold it", async () => {
    // owner-only made it useless for the case it exists for: a teammate asking
    // it to follow a document the team shares - so who may run it is the owner's to grant
    const { deps } = withLlm();
    const pal = actor({ slackId: "U0PAL77", role: "pal" });
    deps.users.upsert(pal);
    const link = "https://app.notion.com/p/handbook-1a2b3c4d5e6f7081920a1b2c3d4e5f61";

    const refused = await dispatchCommand(deps, pal, "C1", `read ${link}`);
    expect(refused).toContain("needs *admin* access"); // where the old default floor started

    // `read access` no longer sets anything: it says whose grant it is and how to change it
    const how = await dispatchCommand(deps, actor(), "C1", "read access");
    expect(how).toContain("command:read");
    expect(how).toContain("role grant|revoke");
    expect(deps.settings!.get("read_min_role")).toBeUndefined();

    // the owner grants it to the pal's role, and the pal gets through
    const book = seededBook({ commands: listCommandInfo().map((c) => ({ name: c.name, minRole: c.minRole })) });
    const opened = staticBook(book.list().filter((r) => r.name !== "owner").map((r) => (r.name === "pal" ? { ...r, grants: [...r.grants, "command:read"] } : r)));
    expect(await dispatchCommand({ ...deps, roles: opened }, pal, "C1", "read")).toContain("Read what?");
  });

  test("read runs on the host login, and is open to admins by default", async () => {
    // it reads with the authorising human's Slack access, so anyone who can run
    // it can read anything that person can
    const { deps } = withLlm();
    let seen: { useHostLogin?: boolean; system?: string } = {};
    deps.llm = {
      complete: async (p) => {
        seen = { useHostLogin: p.useHostLogin, system: p.system };
        return "here is the gist";
      },
    };
    const out = await dispatchCommand(deps, actor(), "C1", "read https://x.slack.com/archives/C1/p1792422356053559 just the decisions");
    expect(seen.useHostLogin).toBe(true);
    expect(seen.system).toContain("just the decisions");
    expect(out).toBe("here is the gist");

    // an admin is above the default floor, so it reaches the brain
    const admin = actor({ slackId: "U0ADMIN99", role: "admin" });
    deps.users.upsert(admin);
    await dispatchCommand(deps, admin, "C1", "read https://x.slack.com/archives/C1/p1");
    expect(seen.useHostLogin).toBe(true);
  });

  test("read needs something to read", async () => {
    const { deps } = withLlm();
    expect(await dispatchCommand(deps, actor(), "C1", "read")).toContain("Read what?");
  });

  test("investigate runs on the host login, where the connectors are", async () => {
    // Datadog and its RUM data come from the account's connectors, which a
    // setup token carries none of
    const { deps } = withLlm();
    let seen: { useHostLogin?: boolean; system?: string } = {};
    deps.llm = {
      complete: async (p) => {
        seen = { useHostLogin: p.useHostLogin, system: p.system };
        return "here is what happened";
      },
    };
    const out = await dispatchCommand(deps, actor(), "C1", "investigate why did /home crash");
    expect(seen.useHostLogin).toBe(true);
    expect(seen.system).toContain("why did /home crash");
    expect(out).toBe("here is what happened");
  });

  test("investigate needs a question, and somewhere to look", async () => {
    const { deps } = withLlm();
    expect(await dispatchCommand(deps, actor(), "C1", "investigate")).toContain("What should I look into?");

    deps.settings!.set("log_sources", "");
    const noSources = { ...deps, settings: { ...deps.settings!, get: () => "" } } as typeof deps;
    expect(await dispatchCommand(noSources, actor(), "C1", "investigate why")).not.toContain("What should I look into?");
  });

  test("fanout hands the job to the coordinator prompt", async () => {
    const { deps } = withLlm();
    let system = "";
    deps.llm = {
      complete: async (p) => {
        system = p.system ?? "";
        return "two workers done";
      },
    };
    const out = await dispatchCommand(deps, actor(), "C1", "fanout fix the flaky login tests");
    expect(system).toContain("fix the flaky login tests");
    expect(system).toContain("orca worktree create");
    expect(out).toBe("two workers done");
  });

  test("fanout needs a job", async () => {
    const { deps } = withLlm();
    expect(await dispatchCommand(deps, actor(), "C1", "fanout")).toContain("What should the agents work on?");
  });

  test("fanout is not open to a pal, since workers bill the host login", async () => {
    const { deps } = withLlm();
    let called = false;
    deps.llm = { complete: async () => { called = true; return "x"; } };
    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    deps.users.upsert(pal);
    await dispatchCommand(deps, pal, "C1", "fanout do things");
    expect(called).toBe(false);
  });

  test("a ticket runs on the host login, never on a setup token", async () => {
    // tickets need Notion, and no setup token carries
    // any claude.ai connector authorisation
    const { deps } = withLlm();
    deps.settings!.set("ticket_tracker", "https://notion.so/tracker");
    let seen: { useHostLogin?: boolean } = {};
    deps.llm = {
      complete: async (p) => {
        seen = { useHostLogin: p.useHostLogin };
        return "raised";
      },
    };
    await dispatchCommand(deps, actor(), "C1", "ticket the webhook retries are dropping");
    expect(seen.useHostLogin).toBe(true);
  });

  test("a lapsed host login is named, not reported as a failed ticket", async () => {
    const { deps } = withLlm();
    deps.settings!.set("ticket_tracker", "https://notion.so/tracker");
    deps.llm = {
      complete: async () => {
        throw claudeAuthError();
      },
    };
    const lines: string[] = [];
    await dispatchCommand(deps, actor(), "C1", "ticket something broke", {
      reply: async (t: string) => {
        lines.push(t);
      },
    });
    const last = lines[lines.length - 1] ?? "";
    expect(last).toContain("login on my host has lapsed");
    expect(last).toContain("sign in again");
  });

  test("a word that is not a PR never reaches the brain", async () => {
    // the bug: `review help` ran a full review of a pull request called "help"
    const { deps, calls } = withLlm();
    for (const line of ["rv the", "rv acme-api", "rv please have a look"]) {
      const out = await dispatchCommand(deps, actor(), "C1", line);
      expect(out).toContain("Which PR?");
    }
    expect(calls()).toBe(0); // nothing expensive was spawned
  });

  test("review help explains itself instead of reviewing something called help", async () => {
    const { deps, calls } = withLlm();
    const out = await dispatchCommand(deps, actor(), "C1", "rv help");
    expect(out).toContain("How I review a PR");
    expect(out).toContain("runs on my own Claude login");
    expect(out).not.toContain("token");
    expect(calls()).toBe(0);

    const prompt = await dispatchCommand(deps, actor(), "C1", "rv prompt");
    expect(prompt).toContain("doing a real code review");
    expect(calls()).toBe(0);
  });

  test("a shorthand the brain can resolve is still allowed through", async () => {
    const { deps, sys } = withLlm();
    await dispatchCommand(deps, actor(), "C1", "rv acme/acme-api#13600");
    expect(sys()).toContain("acme/acme-api#13600");
  });
});

describe("review fan-out cap", () => {
  const PR = "https://github.com/o/r/pull/1";

  const withBrain = () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    let system = "";
    deps.llm = {
      complete: async (p) => {
        system = p.system;
        return "the review";
      },
    };
    return { deps, sys: () => system };
  };

  test("the default cap reaches the brain's prompt", async () => {
    const { deps, sys } = withBrain();
    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(sys()).toContain("at most 3 child agents");
  });

  test("words typed next to the url become guidance, not a review target", async () => {
    const { deps, sys } = withBrain();
    const lines: string[] = [];
    await dispatchCommand(deps, actor(), "C1", `rv ${PR} focus on the sql migration`, {
      reply: async (t: string) => {
        lines.push(t);
      },
    });
    expect(sys()).toContain("focus on the sql migration");
    expect(sys()).toContain("What the person asking wants you to look at");
    // the note is not mistaken for a second PR
    expect(sys()).toContain(PR);
    expect(lines.some((l) => l.includes("_looking at: focus on the sql migration_"))).toBe(true);
  });

  test("no note, no guidance section", async () => {
    const { deps, sys } = withBrain();
    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(sys()).not.toContain("in their words");
  });

  test("a configured cap replaces it", async () => {
    const { deps, sys } = withBrain();
    await dispatchCommand(deps, actor(), "C1", "review-agents 5");
    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(sys()).toContain("at most 5 child agents");
  });

  test("admins set it, anyone reads it, junk is refused", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const pal = actor({ slackId: "U0PAL0002", role: "pal" });

    expect(await dispatchCommand(deps, pal, "C1", "review-agents 2")).toContain("You are not allowed");
    expect(await dispatchCommand(deps, actor(), "C1", "review-agents 0")).toContain("A number from 1");
    expect(await dispatchCommand(deps, actor(), "C1", "review-agents 99")).toContain("A number from 1");
    expect(await dispatchCommand(deps, actor(), "C1", "review-agents lots")).toContain("A number from 1");

    expect(await dispatchCommand(deps, actor(), "C1", "review-agents 2")).toContain("at most *2* child agents");
    expect(await dispatchCommand(deps, pal, "C1", "review-agents")).toContain("at most *2*");
    expect(deps.settings.get("review_agents")).toBe("2");

    await dispatchCommand(deps, actor(), "C1", "review-agents default");
    expect(await dispatchCommand(deps, pal, "C1", "review-agents")).toContain("the default");
  });

  test("a second comment is announced as a follow-up, not as the review again", async () => {
    // the late-finding case: an agent reports back after the review is posted
    const streamed: LlmPort = {
      complete: async () => "unused",
      stream: async (_p, sink) => {
        const emit = (id: string, command: string) =>
          sink({ type: "tool", id, title: command, command, status: "complete" });
        emit("t1", `gh pr comment ${PR} --body "the review"`);
        emit("t2", `gh pr comment ${PR} --body "one more thing, blocking"`);
        return "done";
      },
    };
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const lines: string[] = [];
    await dispatchCommand({ ...deps, llm: streamed }, actor(), "C1", `rv ${PR}`, {
      reply: async (t: string) => {
        lines.push(t);
      },
    });
    expect(lines.some((l) => l.startsWith(`📝 posted the review on ${PR}`))).toBe(true);
    expect(lines.some((l) => l.startsWith(`📝 posted a follow-up on ${PR}`))).toBe(true);
  });

  test("a review cut off mid-run is reported as unfinished, not posted as the review", async () => {
    // the failure this exists for: the 10-minute timeout reaped a run whose
    // streamed narration then went out as if it were the finished review
    const streamed: LlmPort = {
      complete: async () => "unused",
      stream: async (_p, sink) => {
        sink({ type: "aborted", reason: "it ran out of time" });
        return "waiting on the agents";
      },
    };
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.github = {
      whoami: async () => undefined,
      reviewDecision: async () => undefined,
      approve: async () => ({ ok: true }),
    };
    const lines: string[] = [];
    await dispatchCommand({ ...deps, llm: streamed }, actor(), "C1", `rv ${PR}`, {
      reply: async (t: string) => {
        lines.push(t);
      },
    });
    const last = lines[lines.length - 1] ?? "";
    expect(last).toContain("did not finish");
    expect(last).toContain("ran out of time");
    expect(last).toContain("how far it got");
  });

  test("an approve-after repo is not approved when the run is cut off", async () => {
    const streamed: LlmPort = {
      complete: async () => "unused",
      stream: async (_p, sink) => {
        sink({ type: "aborted", reason: "it ran out of time" });
        return "partial";
      },
    };
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const approved: string[] = [];
    deps.github = {
      whoami: async () => undefined,
      reviewDecision: async () => undefined,
      approve: async (url) => {
        approved.push(url);
        return { ok: true };
      },
    };
    await dispatchCommand(deps, actor(), "C1", "review-agents default");
    await dispatchCommand(deps, actor(), "C1", "review-policy o/r after");
    await dispatchCommand({ ...deps, llm: streamed }, actor(), "C1", `rv ${PR}`, {
      reply: async () => {},
    });
    expect(approved).toEqual([]); // no review came back, so nothing is clean
  });
});

describe("per-repo review policy", () => {
  const PR = "https://github.com/acme/report-exports/pull/905";
  const OTHER = "https://github.com/acme/acme-api/pull/1";

  const withPolicy = (decision?: string) => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const calls: string[] = [];
    deps.github = {
      whoami: async () => undefined,
      reviewDecision: async () => decision,
      approve: async (url) => {
        calls.push(url);
        return { ok: true };
      },
    };
    let system = "";
    deps.llm = {
      complete: async (p) => {
        system = p.system;
        return "the review";
      },
    };
    const lines: string[] = [];
    const reply = async (t: string) => {
      lines.push(t);
    };
    return { deps, calls, lines, reply, sys: () => system };
  };

  test("by default nothing is approved before the review: reviewing -> review -> approved, only if clean", async () => {
    // Regression: the approval used to land ~2s after the command, before any
    // review ran, and was posted ahead of "reviewing".
    const { deps, calls, lines, reply } = withPolicy();
    const order: string[] = [];
    const approve = deps.github!.approve;
    deps.github!.approve = async (url) => {
      order.push("approve");
      return approve(url);
    };
    const llm = deps.llm!;
    deps.llm = {
      complete: async (p) => {
        order.push("review");
        expect(calls).toEqual([]); // not approved while the review runs
        return llm.complete(p);
      },
    };
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER}`, { reply });
    expect(order).toEqual(["review", "approve"]);
    expect(calls).toEqual([OTHER]);
    expect(lines[0]).toContain("reviewing");
    expect(lines[1]).toBe("the review");
    expect(lines[lines.length - 1]).toContain("the review came back clean");
    expect(lines.findIndex((l) => l.startsWith("✅ approved"))).toBeGreaterThan(lines.indexOf("the review"));
  });

  test("a PR that conflicts with its base is never approved: the thread says why, with the link", async () => {
    const { deps, calls, lines, reply } = withPolicy();
    deps.github!.mergeability = async () => ({ mergeable: false, state: "dirty" });
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER}`, { reply });
    expect(calls).toEqual([]);
    expect(lines).toContain(`⏭️ not approving ${OTHER} - conflicts with base`);
    expect(lines.some((l) => l.startsWith("✅ approved"))).toBe(false);
  });

  test("approve-first: a conflicting PR is skipped up front too, with the reason in the thread", async () => {
    const { deps, calls, lines, reply } = withPolicy();
    deps.github!.mergeability = async () => ({ mergeable: false, state: "dirty" });
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER} --policy first`, { reply });
    expect(calls).toEqual([]);
    expect(lines).toContain(`⏭️ not approving ${OTHER} - conflicts with base`);
  });

  test("an up-front approval has an empty GitHub body and the reason only in the thread line", async () => {
    const { deps, lines, reply } = withPolicy();
    const bodies: unknown[][] = [];
    deps.github!.approve = async (...a) => (bodies.push(a.slice(1)), { ok: true });
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER} --policy first`, { reply });
    expect(bodies).toEqual([[]]);
    expect(lines.some((l) => l.startsWith(`✅ approved ${OTHER} - policy approves up front`))).toBe(true);
  });

  test("an after-review approval has an empty GitHub body and the reason only in the thread line", async () => {
    const { deps, lines, reply } = withPolicy();
    const bodies: unknown[][] = [];
    deps.github!.approve = async (...a) => (bodies.push(a.slice(1)), { ok: true });
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER} --policy after`, { reply });
    expect(bodies).toEqual([[]]);
    expect(lines).toContain(`✅ approved ${OTHER} - the review came back clean`);
  });

  test("on approve-after nothing is approved up front", async () => {
    const { deps, calls, lines, reply, sys } = withPolicy(undefined);
    await dispatchCommand(deps, actor(), "C1", "review-policy acme/report-exports after");

    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`, { reply });
    expect(lines[0]).toContain("reviewing"); // no approval line first
    // and the brain is told there is no approval to lean on
    expect(sys()).toContain("NOT approved, and not yours to approve");
    // approved only once the review came back clean
    expect(calls).toEqual([PR]);
    expect(lines[lines.length - 1]).toContain("the review came back clean");
  });

  test("--policy after holds the approval back for one run, without writing it down", async () => {
    const { deps, calls, lines, reply } = withPolicy(undefined);
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER} --policy after`, { reply });

    expect(lines[0]).toContain("reviewing"); // no approval up front
    expect(lines[0]).toContain("approve-after");
    expect(lines[lines.length - 1]).toContain("the review came back clean");
    expect(calls).toEqual([OTHER]); // approved only after
    // and the repo is still on its own policy for the next one
    expect(deps.settings!.get("review_policy:acme/acme-api")).toBeUndefined();
  });

  test("the flag is not mistaken for a PR or for the steering note", async () => {
    const { deps, lines, reply, sys } = withPolicy(undefined);
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER} --policy after check the migration`, { reply });
    expect(sys()).toContain("check the migration");
    expect(sys()).not.toContain("--policy");
    expect(lines.some((l) => l.includes("_looking at: check the migration_"))).toBe(true);
  });

  test("loosening an approve-after repo takes an admin; tightening does not", async () => {
    const { deps, calls, reply } = withPolicy(undefined);
    await dispatchCommand(deps, actor(), "C1", "review-policy acme/report-exports after");
    const pal = actor({ slackId: "U0PAL0006", role: "pal" });
    deps.users.upsert(pal);

    // a pal has no say in the policy at all, not even for one run
    const refused = await dispatchCommand(deps, pal, "C1", `rv ${PR} --policy first`, { reply });
    expect(refused).toContain("not a pal's to set");
    expect(calls).toEqual([]); // nothing approved

    // an executer may ask for the stricter run, but not the looser one
    const exec = actor({ slackId: "U0EXE0006", role: "executer" });
    deps.users.upsert(exec);
    expect(await dispatchCommand(deps, exec, "C1", `rv ${PR} --policy first`, { reply })).toContain("only someone who manages settings");
    await dispatchCommand(deps, exec, "C1", `rv ${OTHER} --policy after`, { reply });
    expect(calls).toEqual([OTHER]); // approved after the review, not before
  });

  test("a pal cannot see or set review policy", async () => {
    const { deps } = withPolicy(undefined);
    const pal = actor({ slackId: "U0PAL0009", role: "pal" });
    deps.users.upsert(pal);
    expect(await dispatchCommand(deps, pal, "C1", "review-policy")).toContain("needs *admin*");
    expect(await dispatchCommand(deps, pal, "C1", "review-policy acme/acme-api first")).toContain("needs *admin*");
    expect(deps.settings!.get("review_policy:acme/acme-api")).toBeUndefined();
  });

  test("a pal's review never approves up front, whatever the repo is on", async () => {
    const { deps, calls, lines, reply } = withPolicy(undefined);
    const pal = actor({ slackId: "U0PAL0007", role: "pal" });
    deps.users.upsert(pal);

    await dispatchCommand(deps, pal, "C1", `rv ${OTHER}`, { reply });
    expect(lines[0]).toContain("reviewing"); // no approval line first
    expect(lines[lines.length - 1]).toContain("the review came back clean");
    expect(calls).toEqual([OTHER]); // approved only after

    const refused = await dispatchCommand(deps, pal, "C1", `rv ${OTHER} --policy first`, { reply });
    expect(refused).toContain("not a pal's to set");
    expect(calls).toEqual([OTHER]); // nothing more approved
  });

  test("an executer's review approves up front only when asked with --policy first", async () => {
    const { deps, calls, lines, reply } = withPolicy(undefined);
    const exec = actor({ slackId: "U0EXE0007", role: "executer" });
    deps.users.upsert(exec);
    await dispatchCommand(deps, exec, "C1", `rv ${OTHER} --policy first`, { reply });
    expect(lines[0]).toContain("reviewing");
    expect(lines[1]).toStartWith(`✅ approved ${OTHER} - `);
    expect(calls).toEqual([OTHER]);
  });

  test("several PRs share the run's policy, and the note is not eaten", async () => {
    const { deps, calls, lines, reply, sys } = withPolicy(undefined);
    const second = "https://github.com/acme/acme-api/pull/2";
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER} --policy after ${second} check the migration`, {
      reply,
    });
    expect(calls).toEqual([OTHER, second]); // both approved only after the review
    expect(lines[0]).toContain(OTHER);
    expect(lines[0]).toContain(second);
    expect(sys()).toContain("check the migration");
  });

  test("a note that merely looks like the flag does not stop the review", async () => {
    const { deps, sys, lines, reply } = withPolicy(undefined);
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER} check the policy:handler code`, { reply });
    expect(sys()).toContain("check the policy:handler code");
    expect(lines.some((l) => l.includes("is not a policy"))).toBe(false);
  });

  test("a policy that is not one is refused rather than quietly ignored", async () => {
    const { deps } = withPolicy(undefined);
    expect(await dispatchCommand(deps, actor(), "C1", `rv ${PR} --policy sometimes`)).toContain(
      "is not a policy",
    );
  });

  test("a blocked review is not approved at all", async () => {
    const { deps, calls, lines, reply } = withPolicy("CHANGES_REQUESTED");
    await dispatchCommand(deps, actor(), "C1", "review-policy acme/report-exports after");

    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`, { reply });
    expect(calls).toEqual([]); // never approved
    expect(lines[lines.length - 1]).toContain("not approving");
    expect(lines[lines.length - 1]).toContain("changes are requested");
  });

  test("the policy is per repo, so others are untouched", async () => {
    const { deps, calls, lines, reply } = withPolicy();
    await dispatchCommand(deps, actor(), "C1", "review-policy acme/report-exports after");
    await dispatchCommand(deps, actor(), "C1", "review-policy acme/acme-api first");

    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER}`, { reply });
    expect(lines[1]).toStartWith(`✅ approved ${OTHER} - `); // still approved up front, after "reviewing"
    expect(calls).toEqual([OTHER]);
  });

  test("admins set and read it, a pal gets neither, junk is refused", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const pal = actor({ slackId: "U0PAL0001", role: "pal" });

    expect(await dispatchCommand(deps, pal, "C1", "review-policy acme/x after")).toContain("needs *admin*");
    expect(await dispatchCommand(deps, actor(), "C1", "review-policy notarepo after")).toContain("Which repo?");
    expect(await dispatchCommand(deps, actor(), "C1", "review-policy acme/x sometimes")).toContain(
      "First or after?",
    );

    await dispatchCommand(deps, actor(), "C1", "review-policy acme/x after");
    expect(await dispatchCommand(deps, pal, "C1", "review-policy acme/x")).toContain("needs *admin*");
    expect(await dispatchCommand(deps, actor(), "C1", "review-policy acme/x")).toContain("approve-after");
    expect(await dispatchCommand(deps, actor(), "C1", "review-policy")).toContain("acme/x");

    await dispatchCommand(deps, actor(), "C1", "review-policy acme/x default");
    expect(await dispatchCommand(deps, actor(), "C1", "review-policy acme/x")).toContain("uses the default");
  });

  test("an author on approve-after is reviewed first, whatever the repo is on", async () => {
    const { deps, calls, lines, reply } = withPolicy(undefined);
    deps.github!.author = async (url) => (url === PR ? "app/morcela-agent" : "kai");
    // the API spelling of the same app, so either one sets it
    await dispatchCommand(deps, actor(), "C1", "review-policy author:morcela-agent[bot] after");

    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`, { reply });
    expect(lines[0]).toContain("reviewing"); // no approval up front
    expect(calls).toEqual([PR]); // approved only once the review came back clean

    // someone else's PR is still on the repo's policy (opted in to approve-first here)
    await dispatchCommand(deps, actor(), "C1", "review-policy acme/acme-api first");
    lines.length = 0;
    await dispatchCommand(deps, actor(), "C1", `rv ${OTHER}`, { reply });
    expect(lines[1]).toStartWith(`✅ approved ${OTHER} - `);
  });

  test("an author hold blocks an executer's --policy first", async () => {
    const { deps, calls, reply } = withPolicy(undefined);
    deps.github!.author = async () => "app/morcela-agent";
    await dispatchCommand(deps, actor(), "C1", "review-policy @morcela-agent after");
    const exec = actor({ slackId: "U0EXE0007", role: "executer" });
    deps.users.upsert(exec);

    expect(await dispatchCommand(deps, exec, "C1", `rv ${PR} --policy first`, { reply })).toContain("only someone who manages settings");
    expect(calls).toEqual([]);
  });

  test("author policies are listed, read back, and reset", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    await dispatchCommand(deps, actor(), "C1", "review-policy author:app/morcela-agent after");
    expect(deps.settings.get("review_policy_author:morcela-agent")).toBe("approve-after");
    expect(await dispatchCommand(deps, actor(), "C1", "review-policy")).toContain("author `morcela-agent`");
    expect(await dispatchCommand(deps, actor(), "C1", "review-policy author:morcela-agent")).toContain(
      "approve-after",
    );
    expect(await dispatchCommand(deps, actor(), "C1", "review-policy author:-bad-")).toContain("Which author?");
    await dispatchCommand(deps, actor(), "C1", "review-policy author:morcela-agent default");
    expect(await dispatchCommand(deps, actor(), "C1", "review-policy author:morcela-agent")).toContain(
      "uses the default",
    );
  });

  test("a PR url works as the repo argument too", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    await dispatchCommand(deps, actor(), "C1", `review-policy ${PR} after`);
    expect(deps.settings.get("review_policy:acme/report-exports")).toBe("approve-after");
  });
});

describe("logsource", () => {
  const withSettings = () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    return deps;
  };

  test("anyone can see where I look, grafana first by default", async () => {
    const deps = withSettings();
    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    const out = await dispatchCommand(deps, pal, "C1", "logsource");
    expect(out).toContain("*grafana* → *datadog*");
    expect(out).toContain("Never by hand: *cloudwatch*");
  });

  test("an admin reorders it", async () => {
    const deps = withSettings();
    const out = await dispatchCommand(deps, actor(), "C1", "logsource datadog,grafana");
    expect(out).toContain("*datadog* → *grafana*");
    expect(deps.settings!.get("log_sources")).toBe("datadog,grafana");
  });

  test("default puts it back", async () => {
    const deps = withSettings();
    await dispatchCommand(deps, actor(), "C1", "logsource grafana");
    await dispatchCommand(deps, actor(), "C1", "logsource default");
    expect(deps.settings!.get("log_sources")).toBe("");
    expect(await dispatchCommand(deps, actor(), "C1", "logsource")).toContain("*grafana* → *datadog*");
  });

  test("a backend I cannot reach is refused, not silently dropped", async () => {
    const deps = withSettings();
    const out = await dispatchCommand(deps, actor(), "C1", "logsource grafana,cloudwatch");
    expect(out).toContain("*cloudwatch*");
    expect(out).toContain("Pick from");
    expect(deps.settings!.get("log_sources")).toBeUndefined(); // nothing half-applied
  });

  test("a pal cannot change it", async () => {
    const deps = withSettings();
    const pal = actor({ slackId: "U0PAL0001", role: "pal" });
    expect(await dispatchCommand(deps, pal, "C1", "logsource datadog")).toContain("You are not allowed");
    expect(deps.settings!.get("log_sources")).toBeUndefined();
  });
});

describe("review-inbox command", () => {
  test("admin sets the channel and starts from now", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const out = await dispatchCommand(deps, actor(), "C1", "review-inbox channel <#C0TEST00003|pull-requests>");
    expect(out).toContain("<#C0TEST00003>");
    expect(deps.settings.get("review_inbox_channel")).toBe("C0TEST00003");
    expect(deps.settings.get("review_inbox_cursor")).toBe(new Date(42).toISOString());
  });

  test("a pal links their own GitHub login, not someone else's", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const pal = actor({ slackId: "U0PAL0099", role: "pal" });
    await dispatchCommand(deps, pal, "C1", "review-inbox link pal-gh");
    expect(deps.settings.get("github_login:pal-gh")).toBe("U0PAL0099");
    expect(await dispatchCommand(deps, pal, "C1", "review-inbox link other-gh <@U0OTHER01>")).toContain("only someone who manages settings");
    expect(await dispatchCommand(deps, pal, "C1", "review-inbox channel <#C123>")).toContain("You are not allowed");
  });

  test("an admin links someone else", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    await dispatchCommand(deps, actor(), "C1", "review-inbox link Dev-GH <@U0DEV0001>");
    expect(deps.settings.get("github_login:dev-gh")).toBe("U0DEV0001");
    expect(await dispatchCommand(deps, actor(), "C1", "review-inbox")).toContain("`dev-gh` -> <@U0DEV0001>");
  });
});

describe("inner-child command", () => {
  const withRepo = () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.selfIssues = createSelfIssueRepo(db);
    return deps;
  };
  const run = (deps: ReturnType<typeof withRepo>, text: string, who = actor()) => dispatchCommand(deps, who, "C1", text);
  const pal = () => actor({ slackId: "U0PAL0099", role: "pal" });

  test("status with no channel says it is inactive", async () => {
    const out = await run(withRepo(), "inner-child");
    expect(out).toContain("inactive");
    expect(out).toContain("channel: none");
    expect(out).toContain("open issues (queued or being fixed): 0");
  });

  test("status shows on, the channel, the open count and the cursor", async () => {
    const deps = withRepo();
    deps.settings!.set("inner_child_channel", "C0TEST00001");
    deps.settings!.set("inner_child_cursor", "86400000");
    const repo = deps.selfIssues!;
    const a = repo.file({ fingerprint: "a", title: "a", severity: "bug", evidence: "e", channelId: "C1", threadTs: "1", hint: "" }, 1)!;
    repo.file({ fingerprint: "b", title: "b", severity: "bug", evidence: "e", channelId: "C1", threadTs: "2", hint: "" }, 2);
    const c = repo.file({ fingerprint: "c", title: "c", severity: "bug", evidence: "e", channelId: "C1", threadTs: "3", hint: "" }, 3)!;
    repo.startFix(a.id, "C0TEST00001", "9", 4);
    repo.settle(c.id, "stale", 5);
    const out = await run(deps, "inner-child status");
    expect(out).toContain("*on*");
    expect(out).toContain("<#C0TEST00001>");
    expect(out).toContain("open issues (queued or being fixed): 2");
    expect(out).toContain("1970-01-02T00:00:00.000Z");
  });

  test("status shows autofix (off by default) and the queued count", async () => {
    const deps = withRepo();
    deps.settings!.set("inner_child_channel", "C0TEST00001");
    deps.selfIssues!.file({ fingerprint: "q", title: "q", severity: "bug", evidence: "e", channelId: "C1", threadTs: "1", hint: "" }, 1);
    const out = await run(deps, "inner-child status");
    expect(out).toContain("autofix: off");
    expect(out).toContain("queued, waiting for a fix: 1");
    deps.settings!.set("inner_child_autofix", "on");
    expect(await run(deps, "inner-child status")).toContain("autofix: *on*");
  });

  test("SELF_FIX=off: status says autofix is off whatever the setting is, and turning it on says nothing will be fixed", async () => {
    const deps = withRepo();
    deps.selfFixOff = true;
    deps.settings!.set("inner_child_autofix", "on");
    expect(await run(deps, "inner-child status")).toContain("autofix: off - self-fix is off");
    expect(await run(deps, "inner-child autofix on")).toContain("nothing is fixed");
  });

  test("autofix on|off needs settings:manage and writes the setting", async () => {
    const deps = withRepo();
    expect(await run(deps, "inner-child autofix on", pal())).toContain("not allowed");
    expect(deps.settings!.get("inner_child_autofix")).toBeUndefined();
    expect(await run(deps, "inner-child autofix on")).toContain("autofix on");
    expect(deps.settings!.get("inner_child_autofix")).toBe("on");
    expect(await run(deps, "inner-child autofix off")).toContain("autofix off");
    expect(deps.settings!.get("inner_child_autofix")).toBe("off");
    expect(await run(deps, "inner-child autofix")).toContain("Usage");
    expect(await run(deps, "inner-child autofix maybe")).toContain("Usage");
  });

  test("on moves the cursor to now, so what happened while it was off is not read", async () => {
    const deps = withRepo();
    deps.settings!.set("inner_child_cursor", "86400000");
    const before = Date.now();
    await run(deps, "inner-child on");
    expect(Number(deps.settings!.get("inner_child_cursor"))).toBeGreaterThanOrEqual(before);
  });

  test("off pauses and keeps the channel; on resumes", async () => {
    const deps = withRepo();
    deps.settings!.set("inner_child_channel", "C0TEST00001");
    expect(await run(deps, "inner-child off")).toContain("inner child off");
    expect(deps.settings!.get("inner_child")).toBe("off");
    expect(deps.settings!.get("inner_child_channel")).toBe("C0TEST00001");
    expect(await run(deps, "inner-child")).toContain("*off*");
    expect(await run(deps, "inner-child on")).toContain("<#C0TEST00001>");
    expect(deps.settings!.get("inner_child")).toBe("on");
    expect(await run(deps, "inner-child")).toContain("*on*");
  });

  test("on without a channel stays inactive until one is set", async () => {
    const deps = withRepo();
    const out = await run(deps, "inner-child on");
    expect(out).toContain("stays inactive until a channel is set");
    expect(deps.settings!.get("inner_child")).toBe("on");
  });

  test("channel sets and clears the channel", async () => {
    const deps = withRepo();
    expect(await run(deps, "inner-child channel <#C0TEST00002|self>")).toContain("<#C0TEST00002>");
    expect(deps.settings!.get("inner_child_channel")).toBe("C0TEST00002");
    expect(await run(deps, "inner-child channel nonsense")).toContain("Which channel?");
    expect(deps.settings!.get("inner_child_channel")).toBe("C0TEST00002");
    await run(deps, "inner-child channel off");
    expect(deps.settings!.get("inner_child_channel")).toBeUndefined();
  });

  test("a pal can read the status but not change anything", async () => {
    const deps = withRepo();
    expect(await run(deps, "inner-child", pal())).toContain("inactive");
    expect(await run(deps, "inner-child on", pal())).toContain("You are not allowed");
    expect(await run(deps, "inner-child off", pal())).toContain("You are not allowed");
    expect(await run(deps, "inner-child channel <#C0TEST00002>", pal())).toContain("You are not allowed");
    expect(deps.settings!.get("inner_child")).toBeUndefined();
    expect(deps.settings!.get("inner_child_channel")).toBeUndefined();
  });

  test("an unknown option shows the usage", async () => {
    expect(await run(withRepo(), "inner-child maybe")).toContain("Usage:");
  });
});

describe("a refused login on a review", () => {
  const PR = "https://github.com/o/r/pull/1";

  const failing = (): LlmPort => ({
    complete: async () => {
      throw claudeAuthError();
    },
    stream: async () => {
      throw claudeAuthError();
    },
  });

  test("live: one plain line about the bot's login, never the raw CLI error, and no token button", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.llm = failing();
    const lines: string[] = [];
    const out = await dispatchCommand(deps, actor(), "C1", `rv ${PR}`, {
      reply: async (t: string) => {
        lines.push(t);
      },
      threadTs: "111.1",
    });

    expect(out).toContain("my Claude login was refused");
    expect(out).not.toContain("Failed to authenticate");
    expect(out).not.toContain("401");
    expect(slackCalls.buttons).toHaveLength(0);
  });

  test("with nowhere to post, the returned text is the same line", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.llm = failing();
    const out = await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(out).toContain("my Claude login was refused");
    expect(out).not.toContain("Failed to authenticate");
  });

  // The real claudeCli stream rejects with the typed auth error on the CLI's own refusal.
  for (const aborted of [false, true]) {
    test(`live: a stream that REJECTS with the 401${aborted ? " after an aborted event" : ""} gets the plain line`, async () => {
      const deps = build();
      deps.settings = createSettingsRepo(db);
      deps.llm = {
        complete: async () => {
          throw claudeAuthError();
        },
        stream: async (_p, sink) => {
          if (aborted) sink({ type: "aborted", reason: "it exited with code 1" });
          throw claudeAuthError();
        },
      };
      const lines: string[] = [];
      const out = await dispatchCommand(deps, actor(), "C1", `rv ${PR}`, {
        reply: async (t: string) => {
          lines.push(t);
        },
        threadTs: "111.1",
      });

      expect(out).toContain("my Claude login was refused");
      const everything = [...lines, ...slackCalls.posts.map((p) => p.text)].join("\n");
      expect(everything).not.toContain("Failed to authenticate");
      expect(everything).not.toContain("did not finish");
      expect(slackCalls.buttons).toHaveLength(0);
    });
  }

  test("a short review that mentions 401/auth is posted as the review", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const review = `✅ approved ${PR} - no blockers. The middleware now returns 401 when the auth header is missing, and the new test covers it.`;
    deps.llm = { complete: async () => review, stream: async () => review };
    const lines: string[] = [];
    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`, {
      reply: async (t: string) => {
        lines.push(t);
      },
    });
    expect(lines.join("\n")).toContain("The middleware now returns 401");
    expect(lines.join("\n")).not.toContain("login was refused");
  });

  test("a long review that merely discusses authentication is posted as the review", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    const review = `${"The handler logs 'failed to authenticate' on a 401 auth error; fine. ".repeat(20)}`;
    deps.llm = { complete: async () => review, stream: async () => review };
    const lines: string[] = [];
    await dispatchCommand(deps, actor(), "C1", `rv ${PR}`, {
      reply: async (t: string) => {
        lines.push(t);
      },
    });
    expect(lines.join("\n")).toContain("The handler logs");
  });

  test("an error whose text merely reads like a 401 is not treated as a refused login", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.llm = {
      complete: async () => {
        throw new Error("Failed to authenticate. API Error: 401 OAuth access token is invalid.");
      },
    };
    const out = await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(out).not.toContain("login was refused");
  });

  test("an error that is not an auth failure still surfaces", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.llm = {
      complete: async () => {
        throw new Error("claude CLI exited with code 1: boom");
      },
    };
    const out = await dispatchCommand(deps, actor(), "C1", `rv ${PR}`);
    expect(out).not.toContain("login was refused");
    expect(out).toContain("boom");
  });
});

describe("coordinator and unblock commands with COORDINATOR=off", () => {
  test("both say the coordinator is off and change nothing", async () => {
    const deps = build();
    deps.coordinatorOff = true;
    const ask = { fromBrainRun: true } as const;
    expect(await dispatchCommand(deps, actor(), "C1", "coordinator status", ask)).toContain("COORDINATOR=off");
    expect(await dispatchCommand(deps, actor(), "C1", 'unblock --thread x --for U1 --need "y"', ask)).toContain("COORDINATOR=off");
  });
});
