import { describe, expect, test } from "bun:test";
import { createSettingsRepo } from "../../src/infrastructure/db/settingsRepo.ts";
import { createWatchRepo } from "../../src/infrastructure/db/watchRepo.ts";
import { createThreadSessionRepo } from "../../src/infrastructure/db/threadSessionRepo.ts";
import { createRunRegistry } from "../../src/application/runRegistry.ts";
import { dispatchCommand, isKnownCommandLine, listCommandInfo } from "../../src/application/commands.ts";
import { OWNER, db, actor, build } from "./commandsFixture.ts";
import type { BackgroundAgentsPort } from "../../src/application/ports.ts";
import type { BackgroundStopResult } from "../../src/domain/threadBackground.ts";

describe("stop command", () => {
  const tracked = (runs: ReturnType<typeof createRunRegistry>, over: Record<string, unknown> = {}) =>
    runs.track({
      id: "r1",
      key: "C1:900.1",
      channelId: "C1",
      threadTs: "900.1",
      actor: OWNER,
      what: "the long one",
      startedAt: 0,
      ...over,
    });

  test("stops the turn running in this thread", async () => {
    const deps = build();
    const runs = createRunRegistry();
    deps.runs = runs;
    const t = tracked(runs);
    t.running();

    const out = await dispatchCommand(deps, actor(), "C1", "stop", { threadTs: "900.1" });
    expect(out).toContain("stopped");
    expect(out).toContain("the long one");
    expect(t.signal.aborted).toBe(true);
  });

  test("says plainly when there is nothing to stop", async () => {
    // "nothing is running" and "I could not stop it" read very differently when
    // you are watching something misbehave
    const deps = build();
    deps.runs = createRunRegistry();
    expect(await dispatchCommand(deps, actor(), "C1", "stop", { threadTs: "900.1" })).toContain(
      "Nothing is running",
    );
  });

  test("someone else's turn takes an admin", async () => {
    const deps = build();
    const runs = createRunRegistry();
    deps.runs = runs;
    const t = tracked(runs, { actor: "U-other" });
    t.running();

    const pal = actor({ slackId: "U0PAL0007", role: "pal" });
    deps.users.upsert(pal);
    const refused = await dispatchCommand(deps, pal, "C1", "stop", { threadTs: "900.1" });
    expect(refused).toContain("Only they or someone allowed");
    expect(t.signal.aborted).toBe(false);

    await dispatchCommand(deps, actor(), "C1", "stop", { threadTs: "900.1" });
    expect(t.signal.aborted).toBe(true);
  });

  describe("background agents", () => {
    const bgAgent = { kind: "claude-bg" as const, id: "cfaf8d7a", actor: OWNER };
    const port = (result: BackgroundStopResult = { stopped: [bgAgent], failed: [], notYours: [], unchecked: [] }) => {
      const asked: Parameters<BackgroundAgentsPort["stopForThread"]>[0][] = [];
      const backgroundAgents: BackgroundAgentsPort = {
        stopForThread: async (q) => {
          asked.push(q);
          return result;
        },
      };
      return { backgroundAgents, asked };
    };

    test("stopping the turn also stops what it started, and says so", async () => {
      const deps = build();
      const runs = createRunRegistry();
      deps.runs = runs;
      const { backgroundAgents, asked } = port();
      deps.backgroundAgents = backgroundAgents;
      const t = tracked(runs);
      t.running();

      const out = await dispatchCommand(deps, actor(), "C1", "stop", { threadTs: "900.1" });
      expect(t.signal.aborted).toBe(true);
      expect(out).toContain("stopped *the long one*");
      expect(out).toContain("and 1 background agent it started (`cfaf8d7a`)");
      expect(asked).toEqual([{ channelId: "C1", threadTs: "900.1", actor: OWNER, mayStopOthers: true, beforeStop: expect.any(Function) }]);
    });

    test("with no turn running it still ends the earlier turns' agents", async () => {
      const deps = build();
      deps.runs = createRunRegistry();
      deps.backgroundAgents = port().backgroundAgents;
      const out = await dispatchCommand(deps, actor(), "C1", "stop", { threadTs: "900.1" });
      expect(out).toBe("⏹ stopped 1 background agent this thread started (`cfaf8d7a`)");
    });

    test("a stopped Orca worker takes its watches with it, so it is never reported dead", async () => {
      const deps = build();
      deps.runs = createRunRegistry();
      const watches = createWatchRepo(db);
      deps.watches = watches;
      const w = watches.add(
        { channelId: "C1", threadTs: "900.1", slackUserId: OWNER, note: "merge it", check: "'bun' '/x/bin/orca-worker-wait.ts' 'ctx_w1'", everyMs: 30_000, deadlineAt: 9e12, createdAt: 0 },
        0,
      );
      // The watch must already be cancelled when the stop itself runs, not after.
      let stateAtStop: string | undefined;
      deps.backgroundAgents = {
        stopForThread: async (q) => {
          const l = { kind: "orca-worker" as const, id: "ctx_w1", actor: OWNER };
          q.beforeStop?.(l);
          stateAtStop = watches.get(w.id)?.state;
          return { stopped: [l], failed: [], notYours: [], unchecked: [] };
        },
      };
      await dispatchCommand(deps, actor(), "C1", "stop", { threadTs: "900.1" });
      expect(stateAtStop).toBe("cancelled");
    });

    test("nothing in the background keeps the plain answer", async () => {
      const deps = build();
      deps.runs = createRunRegistry();
      deps.backgroundAgents = port({ stopped: [], failed: [], notYours: [], unchecked: [] }).backgroundAgents;
      expect(await dispatchCommand(deps, actor(), "C1", "stop", { threadTs: "900.1" })).toBe("Nothing is running in this thread.");
    });

    test("a turn that finished on its own keeps its sentence, the agents get their own line", async () => {
      const deps = build();
      const runs = createRunRegistry();
      deps.runs = runs;
      deps.backgroundAgents = port().backgroundAgents;
      const t = tracked(runs);
      t.running();
      // It finishes between the lookup and the stop.
      runs.stop = () => undefined;
      const out = await dispatchCommand(deps, actor(), "C1", "stop", { threadTs: "900.1" });
      expect(out).toBe("that one finished on its own just now.\n⏹ also stopped 1 background agent this thread started (`cfaf8d7a`)");
    });

    test("a pal refused the turn touches nothing, and only ever stops their own", async () => {
      const deps = build();
      const runs = createRunRegistry();
      deps.runs = runs;
      const { backgroundAgents, asked } = port();
      deps.backgroundAgents = backgroundAgents;
      const pal = actor({ slackId: "U0PAL0008", role: "pal" });
      deps.users.upsert(pal);

      const t = tracked(runs, { actor: "U-other" });
      t.running();
      expect(await dispatchCommand(deps, pal, "C1", "stop", { threadTs: "900.1" })).toContain("Only they or someone allowed");
      expect(asked).toEqual([]);

      t.done();
      await dispatchCommand(deps, pal, "C1", "stop", { threadTs: "900.1" });
      expect(asked).toEqual([{ channelId: "C1", threadTs: "900.1", actor: "U0PAL0008", mayStopOthers: false, beforeStop: expect.any(Function) }]);
    });

    test("a port that throws never takes the turn's stop down with it", async () => {
      const deps = build();
      const runs = createRunRegistry();
      deps.runs = runs;
      deps.backgroundAgents = { stopForThread: async () => Promise.reject(new Error("boom")) };
      const t = tracked(runs);
      t.running();
      const out = await dispatchCommand(deps, actor(), "C1", "stop", { threadTs: "900.1" });
      expect(out).toContain("stopped *the long one*");
      expect(t.signal.aborted).toBe(true);
    });
  });

  test("outside a thread there is nothing it could mean", async () => {
    const deps = build();
    deps.runs = createRunRegistry();
    expect(await dispatchCommand(deps, actor(), "C1", "stop")).toContain("inside a thread");
  });
});

describe("session command", () => {
  test("reports, resets, and is only switchable by admins", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.threadSessions = createThreadSessionRepo(db);
    deps.threadSessionsOn = () => deps.settings!.get("thread_sessions") !== "off";
    const pal = actor({ slackId: "U0PAL0004", role: "pal" });
    deps.users.upsert(pal);

    const inThread = { threadTs: "900.1" };
    expect(await dispatchCommand(deps, actor(), "C1", "session", inThread)).toContain("No session bound");

    deps.threadSessions.claim("C1", "900.1", "sandbox", "sess-1", "900.1", 1, "hash");
    expect(await dispatchCommand(deps, pal, "C1", "session", inThread)).toContain("1 turn in");

    expect(await dispatchCommand(deps, pal, "C1", "session reset", inThread)).toContain("Dropped it");
    expect(deps.threadSessions.find("C1", "900.1", "sandbox")).toBeUndefined();

    expect(await dispatchCommand(deps, pal, "C1", "session off", inThread)).toContain("You are not allowed");
    expect(await dispatchCommand(deps, actor(), "C1", "session off", inThread)).toContain("off");
    expect(deps.settings.get("thread_sessions")).toBe("off");
    expect(await dispatchCommand(deps, actor(), "C1", "session", inThread)).toContain("off");

    await dispatchCommand(deps, actor(), "C1", "session on", inThread);
    expect(deps.settings.get("thread_sessions")).toBe("");
  });

  test("outside a thread there is nothing to report", async () => {
    const deps = build();
    deps.settings = createSettingsRepo(db);
    deps.threadSessions = createThreadSessionRepo(db);
    expect(await dispatchCommand(deps, actor(), "C1", "session")).toContain("inside a thread");
  });
});

describe("2fa is gone", () => {
  test("neither 2fa nor its aliases are a command any more", () => {
    for (const name of ["2fa", "totp", "otp"]) {
      expect(isKnownCommandLine(`${name} demo`)).toBe(false);
      expect(listCommandInfo().some((c) => c.name === name)).toBe(false);
    }
  });
});
