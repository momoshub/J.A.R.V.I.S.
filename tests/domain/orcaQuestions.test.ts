import { describe, expect, test } from "bun:test";
import {
  answeredIn,
  freshAskIn,
  questionsAnywhere,
  ORCA_QUESTION_TAG,
  QUESTION_CHARS,
  questionsIn,
  questionTurnText,
  workerLinksIn,
} from "../../src/domain/orcaQuestions.ts";

const START = `RUN=run_2543a633a2dc
{"ok":true,"result":{"dispatchId":"ctx_0b5c88964b58","taskId":"task_d57f65182ca2","runId":"run_2543a633a2dc","state":"ready"}}`;

const mailbox = (messages: object[]): string => JSON.stringify({ id: "x", ok: true, result: { messages, count: messages.length } });

const question = (over: Record<string, unknown> = {}) => ({
  id: "msg_56b31ec3a799",
  run_id: "run_ba4d4d4f68dc",
  type: "question",
  from_handle: "dispatch:ctx_1388304a35aa",
  to_handle: "run:run_ba4d4d4f68dc",
  subject: "Question",
  body: "preview",
  thread_id: "msg_56b31ec3a799",
  payload: JSON.stringify({ taskId: "task_e73159fe7f3c", dispatchId: "ctx_1388304a35aa", question: "stop or post?", options: ["stop", "post"] }),
  ...over,
});

describe("workerLinksIn", () => {
  test("pairs the dispatch and Run a worker-start printed", () => {
    expect(workerLinksIn(START)).toEqual([{ runId: "run_2543a633a2dc", dispatchId: "ctx_0b5c88964b58" }]);
  });

  test("either key order, each worker once", () => {
    const out = `{"runId":"run_aaaaaa","dispatchId":"ctx_bbbbbb"}\n{"dispatchId":"ctx_bbbbbb","runId":"run_aaaaaa"}\n{"dispatchId":"ctx_cccccc","runId":"run_aaaaaa"}`;
    expect(workerLinksIn(out)).toEqual([
      { runId: "run_aaaaaa", dispatchId: "ctx_bbbbbb" },
      { runId: "run_aaaaaa", dispatchId: "ctx_cccccc" },
    ]);
  });

  test("ids in different objects are never paired", () => {
    expect(workerLinksIn(`{"dispatchId":"ctx_bbbbbb"} {"runId":"run_aaaaaa"}`)).toEqual([]);
    expect(workerLinksIn("dispatch ctx_bbbbbb on run_aaaaaa")).toEqual([]);
  });
});

describe("questionsIn", () => {
  test("reads a question addressed to the Run, oldest first", () => {
    const older = question({ id: "msg_old", payload: JSON.stringify({ dispatchId: "ctx_1388304a35aa", question: "first" }) });
    const out = questionsIn(mailbox([question(), older]), "run_ba4d4d4f68dc");
    expect(out?.map((q) => q.id)).toEqual(["msg_old", "msg_56b31ec3a799"]);
    expect(out?.[1]).toEqual({
      id: "msg_56b31ec3a799",
      runId: "run_ba4d4d4f68dc",
      dispatchId: "ctx_1388304a35aa",
      taskId: "task_e73159fe7f3c",
      question: "stop or post?",
      options: ["stop", "post"],
    });
  });

  test("skips other types, other Runs, and falls back to the sender and body", () => {
    const out = questionsIn(
      mailbox([
        question({ type: "worker_done" }),
        question({ id: "msg_other", to_handle: "run:run_other" }),
        question({ id: "msg_bare", payload: null }),
      ]),
      "run_ba4d4d4f68dc",
    );
    expect(out).toEqual([
      { id: "msg_bare", runId: "run_ba4d4d4f68dc", dispatchId: "ctx_1388304a35aa", taskId: "", question: "preview", options: [] },
    ]);
  });

  test("output that is not a mailbox is no answer, not an empty one", () => {
    expect(questionsIn("", "run_x")).toBeUndefined();
    expect(questionsIn(JSON.stringify({ ok: false, error: { code: "x" } }), "run_x")).toBeUndefined();
    expect(questionsIn(mailbox([]), "run_x")).toEqual([]);
  });
});

describe("answeredIn", () => {
  test("a message threaded on the question is its answer; the question itself is not", () => {
    expect(answeredIn(mailbox([question()]), "msg_56b31ec3a799")).toBe(false);
    expect(answeredIn(mailbox([question(), { id: "msg_r", thread_id: "msg_56b31ec3a799" }]), "msg_56b31ec3a799")).toBe(true);
    expect(answeredIn("nope", "msg_56b31ec3a799")).toBeUndefined();
  });
});

describe("questionTurnText", () => {
  test("names the exact reply and never waits on the thread", () => {
    const [q] = questionsIn(mailbox([question()]), "run_ba4d4d4f68dc") ?? [];
    if (!q) throw new Error("no question");
    const text = questionTurnText(q);
    expect(text.startsWith(ORCA_QUESTION_TAG)).toBe(true);
    expect(text).toContain("orca orchestration reply --id msg_56b31ec3a799 --run run_ba4d4d4f68dc");
    expect(text).toContain("stop or post?");
    expect(text).toContain("stop | post");
    expect(text).toContain("pick the safe option");
  });

  test("the sender line follows the real env: set with a handle, plainly not set without one", () => {
    const [q] = questionsIn(mailbox([question()]), "run_ba4d4d4f68dc") ?? [];
    if (!q) throw new Error("no question");
    const set = questionTurnText(q, { handle: "term_bot", note: "live: term_bot" });
    expect(set).toContain("ORCA_TERMINAL_HANDLE is set to `term_bot`");
    expect(set).toContain("add `--from term_bot`");
    expect(set).not.toContain("is NOT set");
    // the reply goes out once: a sent reply is never repeated, and the thread hears one line about it
    expect(set).toContain("run the reply exactly once");
    expect(set).toContain("never repeat a reply that returned a messageId");
    expect(set).toContain("tell the thread in one line what was asked and answered");
    // both branches end in a stop, never a retry loop
    expect(set).toContain("do not retry in a loop");
    const none = questionTurnText(q, { note: "unavailable: Orca is not running" });
    expect(none).toContain("ORCA_TERMINAL_HANDLE is NOT set");
    expect(none).toContain("[unavailable: Orca is not running]");
    expect(none).toContain("--from <bot terminal handle>");
    expect(none).not.toContain("is set to");
    expect(none).toContain("do not retry in a loop");
    // no terminal information at all is the same as no handle, never a claim that it is set
    expect(questionTurnText(q)).toContain("is NOT set");
  });

  test("a huge question is clipped", () => {
    const text = questionTurnText({ id: "m", runId: "r", dispatchId: "d", taskId: "", question: "x".repeat(QUESTION_CHARS + 50), options: [] });
    expect(text).toContain("[clipped 50 chars]");
  });
});

describe("questionsAnywhere", () => {
  test("every question to any Run, oldest first, each with its Run; other mail is skipped", () => {
    const a = question({ id: "msg_a" });
    const b = question({ id: "msg_b", to_handle: "run:run_other", from_handle: "dispatch:ctx_other", payload: JSON.stringify({ dispatchId: "ctx_other", question: "q" }) });
    const note = question({ id: "msg_c", type: "status", to_handle: "dispatch:ctx_other" });
    const out = questionsAnywhere(mailbox([b, a, note]));
    expect(out?.map((q) => [q.id, q.runId])).toEqual([
      ["msg_a", "run_ba4d4d4f68dc"],
      ["msg_b", "run_other"],
    ]);
    expect(questionsAnywhere("nope")).toBeUndefined();
    // a payload naming a dispatch other than the sender is dropped
    const forged = question({ id: "msg_f", from_handle: "dispatch:ctx_sender" });
    expect(questionsAnywhere(mailbox([forged]))).toEqual([]);
  });
});

describe("freshAskIn", () => {
  const CTX = "ctx_1388304a35aa";
  const at = (iso: string) => Date.parse(iso);
  const ask = (over: Record<string, unknown> = {}) => question({ created_at: "2026-12-15T03:24:39Z", ...over });

  test("an unanswered question asked after the arm time is returned", () => {
    expect(freshAskIn(mailbox([ask()]), CTX, at("2026-12-15T03:00:00Z"))).toBe("stop or post?");
  });

  test("a question asked before the arm time is the wait that was skipped", () => {
    expect(freshAskIn(mailbox([ask()]), CTX, at("2026-12-15T03:30:00Z"))).toBeUndefined();
  });

  test("an answered question, another worker's question and a non-mailbox give nothing", () => {
    const reply = { id: "msg_r", type: "status", thread_id: "msg_56b31ec3a799", from_handle: "run:run_ba4d4d4f68dc" };
    expect(freshAskIn(mailbox([ask(), reply]), CTX, 0)).toBeUndefined();
    expect(freshAskIn(mailbox([ask()]), "ctx_other", 0)).toBeUndefined();
    expect(freshAskIn("garbage", CTX, 0)).toBeUndefined();
  });
});
