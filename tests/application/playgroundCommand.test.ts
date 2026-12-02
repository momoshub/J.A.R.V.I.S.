import { describe, expect, test } from "bun:test";
import { dispatchCommand, type CommandDeps } from "../../src/application/commands.ts";
import { openDatabase } from "../../src/infrastructure/db/client.ts";
import { createPlaygroundRepo } from "../../src/infrastructure/db/playgroundRepo.ts";
import { OWNER, actor, build } from "./commandsFixture.ts";
import { bridgeUser } from "../../src/application/commandTickets.ts";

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
    expect(await run(asPlayground, "coordinator status")).toContain("owner alone");
    expect(await run(actor(), "claim release bug:1 --force")).toContain("Released");
    expect(await run(asPlayground, "claim release bug:1 --force")).toContain("Only the owner force-releases");
  });
});
