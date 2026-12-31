import { describe, expect, test } from "bun:test";
import { createTurnActs, TURN_ACTS_TTL_MS } from "../../src/application/turnActs.ts";
import { NO_ACTS } from "../../src/domain/stallGuard.ts";

const button = JSON.stringify([{ type: "actions", elements: [{ type: "button", action_id: "jv:go", value: "go" }] }]);

describe("turnActs", () => {
  test("notes a worker start and a jv: question per turn, and take clears it", () => {
    const acts = createTurnActs(() => 1);
    acts.noteCommand("t1", "orca orchestration worker-start --run r --json");
    acts.notePost("t2", { channel: "C1", thread_ts: "1.1", blocks: button });
    expect(acts.take("t1")).toEqual({ workerStarted: true, buttons: false });
    expect(acts.take("t1")).toEqual(NO_ACTS);
    expect(acts.take("t2")).toEqual({ workerStarted: false, buttons: true });
  });

  test("ignores other commands, posts with no jv: element and a missing ticket", () => {
    const acts = createTurnActs(() => 1);
    acts.noteCommand("t1", "orca orchestration worker-show --dispatch ctx_1");
    acts.notePost("t1", { channel: "C1", text: "jv: plain text" });
    acts.noteCommand(undefined, "orca orchestration worker-start --json");
    expect(acts.take("t1")).toEqual(NO_ACTS);
  });

  test("an entry older than the TTL is gone", () => {
    let now = 0;
    const acts = createTurnActs(() => now);
    acts.noteCommand("t1", "orca orchestration worker-start --json");
    now = TURN_ACTS_TTL_MS + 1;
    expect(acts.take("t1")).toEqual(NO_ACTS);
  });
});
