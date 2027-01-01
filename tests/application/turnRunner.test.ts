import { describe, expect, test } from "bun:test";
import type { InternalKind } from "../../src/domain/internalMessages.ts";
import type { HandleResult, InboundMessage } from "../../src/application/handleMessage.ts";
import { createTurnRunner } from "../../src/application/turnRunner.ts";
import type { LlmStreamSink } from "../../src/application/ports.ts";

type Posted = { channel: string; text: string; threadTs?: string; by?: string | null; trigger?: InternalKind };

const make = (result: HandleResult) => {
  const posted: Posted[] = [];
  const inbounds: InboundMessage[] = [];
  const runTurn = createTurnRunner({
    // Echoes the trigger the sender named, as `respond` -> `handleMessage` does.
    respond: async (inbound) => {
      inbounds.push(inbound);
      return result.kind === "reply" && inbound.trigger ? { ...result, trigger: inbound.trigger } : result;
    },
    post: async (channel, text, threadTs, by, _usage, trigger) => {
      posted.push({ channel, text, threadTs, by, trigger });
    },
    clock: () => 1_000,
    loopModel: () => "sonnet",
  });
  return { runTurn, posted, inbounds };
};

const req = { channelId: "C1", threadTs: "1.1", slackUserId: "U1" };

describe("createTurnRunner", () => {
  test("the trigger a sender names reaches respond, and the reply is posted with it", async () => {
    for (const trigger of ["watch", "tell", "nudge", "orca"] as const) {
      const { runTurn, posted, inbounds } = make({ kind: "reply", text: "done", by: "Jarvis" });
      await runTurn({ ...req, text: "x", unprompted: true, trigger });
      expect(inbounds[0]?.trigger).toBe(trigger);
      expect(posted).toEqual([{ channel: "C1", text: "done", threadTs: "1.1", by: "Jarvis", trigger }]);
    }
  });

  test("a turn whose sender names no trigger posts none, whatever its text looks like", async () => {
    const { runTurn, posted } = make({ kind: "reply", text: "done" });
    await runTurn({ ...req, text: "[loop 3] every 5m: check the queue" });
    expect(posted).toHaveLength(1);
    expect(posted[0]?.trigger).toBeUndefined();
  });

  test("a held loop fire hands its reply back to the loop runner instead of posting, on the loop model", async () => {
    const { runTurn, posted, inbounds } = make({ kind: "reply", text: "found 3" });
    expect(await runTurn({ ...req, text: "x", loop: true, hold: true, trigger: "loop" })).toEqual({ text: "found 3" });
    expect(posted).toHaveLength(0);
    expect(inbounds[0]).toMatchObject({ model: "sonnet", trigger: "loop" });
  });

  test("a held turn that reports whether it ran tells a reply and a silence (both ran) from an ignored turn (it did not)", async () => {
    const asked = { ...req, text: "x", loop: true, hold: true, reportRan: true, trigger: "loop" } as const;
    expect(await make({ kind: "reply", text: "found 3" }).runTurn(asked)).toEqual({ text: "found 3", ran: true });
    expect(await make({ kind: "reply", text: "NO_REPLY" }).runTurn(asked)).toEqual({ text: "", ran: true });
    expect(await make({ kind: "ignored" }).runTurn(asked)).toEqual({ text: "", ran: false });
  });

  test("the inbox row reaches respond, and a restart cut is told apart from an ignored turn", async () => {
    const cut = make({ kind: "ignored", cut: true });
    expect(await cut.runTurn({ ...req, text: "x", hold: true, reportRan: true, inboxRowId: 7 })).toEqual({ text: "", ran: false, cut: true });
    expect(cut.inbounds[0]?.inboxRowId).toBe(7);
    const plain = make({ kind: "reply", text: "ok" });
    await plain.runTurn({ ...req, text: "x" });
    expect(plain.inbounds[0]).not.toHaveProperty("inboxRowId");
  });

  test("a silence note or an ignored turn posts nothing", async () => {
    for (const result of [{ kind: "reply", text: "NO_REPLY" }, { kind: "ignored" }] as const) {
      const { runTurn, posted } = make(result);
      await runTurn({ ...req, text: "x", trigger: "watch" });
      expect(posted).toHaveLength(0);
    }
  });

  test("a held turn that reports whether it ran also hands back what it cost, and nothing when it was ignored", async () => {
    const usage = { model: "m", inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4, costUsd: 0.1, durationMs: 5 };
    const ran = make({ kind: "reply", text: "NO_REPLY", usage });
    expect(await ran.runTurn({ ...req, text: "x", hold: true, reportRan: true })).toEqual({ text: "", ran: true, usage });
    const ignored = make({ kind: "ignored" });
    expect(await ignored.runTurn({ ...req, text: "x", hold: true, reportRan: true })).toEqual({ text: "", ran: false });
  });

  test("reportCut says a restart cut the turn; a cut turn posts nothing", async () => {
    const cut = make({ kind: "ignored", cut: true });
    expect(await cut.runTurn({ ...req, text: "x", reportCut: true })).toEqual({ text: "", cut: true });
    expect(cut.posted).toHaveLength(0);
    expect(await make({ kind: "ignored", cut: true }).runTurn({ ...req, text: "x" })).toBeUndefined();
  });

  test("reportCut answers whether the turn ran and what it did, after posting the reply as usual", async () => {
    expect(await make({ kind: "ignored" }).runTurn({ ...req, text: "x", reportCut: true })).toEqual({ text: "", ran: false });
    const reply = make({ kind: "reply", text: "done" });
    expect(await reply.runTurn({ ...req, text: "x", reportCut: true })).toEqual({ text: "", ran: true });
    expect(reply.posted).toHaveLength(1);
    const acted = make({ kind: "reply", text: "done", acts: { workerStarted: true, buttons: false } });
    expect(await acted.runTurn({ ...req, text: "x", reportCut: true })).toEqual({ text: "", ran: true, acts: { workerStarted: true, buttons: false } });
    // NO_REPLY still ran: silence is no exemption from the stall guard
    const silent = make({ kind: "reply", text: "NO_REPLY" });
    expect(await silent.runTurn({ ...req, text: "x", reportCut: true })).toEqual({ text: "", ran: true });
    expect(silent.posted).toHaveLength(0);
    // without reportCut nothing changes
    expect(await make({ kind: "reply", text: "done" }).runTurn({ ...req, text: "x" })).toBeUndefined();
  });
});

describe("createTurnRunner status (the status message and stop button of a bot-started turn)", () => {
  type Ended = { discard: boolean };
  const withStatus = (respond: (inbound: InboundMessage, sink?: LlmStreamSink) => Promise<HandleResult>) => {
    const events: string[] = [];
    const asked: { channelId: string; threadTs: string; source?: string }[] = [];
    const ended: Ended[] = [];
    const sinks: (LlmStreamSink | undefined)[] = [];
    const sink: LlmStreamSink = () => {};
    const runTurn = createTurnRunner({
      respond: async (inbound, s) => {
        sinks.push(s);
        return respond(inbound, s);
      },
      post: async () => void events.push("post"),
      clock: () => 1_000,
      loopModel: () => "sonnet",
      turnStatus: (where) => {
        asked.push(where);
        return {
          sink,
          end: async (o) => {
            events.push("end");
            ended.push(o);
          },
        };
      },
    });
    return { runTurn, events, asked, ended, sinks, sink };
  };

  test("the status is told what started the turn: a worker row, a background hand-back, nothing named", async () => {
    const cases = [
      [{ trigger: "watch" as const, worker: true }, { channelId: "C1", threadTs: "1.1", source: "worker" }],
      [{ turnKind: "background" as const }, { channelId: "C1", threadTs: "1.1", source: "watch" }],
      [{}, { channelId: "C1", threadTs: "1.1" }],
    ] as const;
    for (const [extra, where] of cases) {
      const t = withStatus(async () => ({ kind: "reply", text: "done" }));
      await t.runTurn({ ...req, text: "x", unprompted: true, ...extra });
      expect(t.asked).toEqual([where]);
    }
  });

  test("a watch, tell, worker question or nudge turn shows its steps, and the reply is posted before the status ends", async () => {
    for (const trigger of ["watch", "tell", "orca", "nudge"] as const) {
      const t = withStatus(async () => ({ kind: "reply", text: "done" }));
      await t.runTurn({ ...req, text: "x", unprompted: true, trigger });
      expect(t.asked).toEqual([{ channelId: "C1", threadTs: "1.1", source: trigger }]);
      // the turn's tool steps reach the status message through the sink
      expect(t.sinks).toEqual([t.sink]);
      // a posted reply keeps its steps (collapsed to failures), and the status ends after the answer lands
      expect(t.events).toEqual(["post", "end"]);
      expect(t.ended).toEqual([{ discard: false }]);
    }
  });

  test("a loop's fire and a held turn show no status and run with no sink", async () => {
    for (const asked of [
      { ...req, text: "x", loop: true, hold: true, trigger: "loop" },
      { ...req, text: "x", loop: true, hold: true, reportRan: true, trigger: "loop" },
      { ...req, text: "x", hold: true },
      { ...req, text: "x", loop: true },
    ] as const) {
      const t = withStatus(async () => ({ kind: "reply", text: "found 3" }));
      await t.runTurn(asked);
      expect(t.asked).toHaveLength(0);
      expect(t.sinks).toEqual([undefined]);
      expect(t.ended).toHaveLength(0);
    }
  });

  test("the status ends on every path, its steps discarded when no reply was posted", async () => {
    const cases: { result: HandleResult; reportCut?: true }[] = [
      { result: { kind: "reply", text: "NO_REPLY" } },
      { result: { kind: "reply", text: "   " } },
      { result: { kind: "ignored" } },
      { result: { kind: "ignored" }, reportCut: true },
      { result: { kind: "ignored", cut: true }, reportCut: true },
    ];
    for (const c of cases) {
      const t = withStatus(async () => c.result);
      await t.runTurn({ ...req, text: "x", trigger: "watch", ...(c.reportCut ? { reportCut: true } : {}) });
      expect(t.events).toEqual(["end"]);
      expect(t.ended).toEqual([{ discard: true }]);
    }
  });

  test("a turn that throws still ends its status, discarded, and the error still reaches the caller", async () => {
    const t = withStatus(async () => {
      throw new Error("boom");
    });
    await expect(t.runTurn({ ...req, text: "x", trigger: "tell" })).rejects.toThrow("boom");
    expect(t.ended).toEqual([{ discard: true }]);
  });

  test("a status port that fails to end never breaks the turn", async () => {
    const runTurn = createTurnRunner({
      respond: async () => ({ kind: "reply", text: "done" }),
      post: async () => {},
      clock: () => 1_000,
      loopModel: () => undefined,
      turnStatus: () => ({
        sink: () => {},
        end: async () => {
          throw new Error("slack down");
        },
      }),
    });
    expect(await runTurn({ ...req, text: "x", reportCut: true })).toEqual({ text: "", ran: true });
  });
});
