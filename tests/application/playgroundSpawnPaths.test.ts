import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * The owner's playground is only as good as the list of places that start a model. This test enumerates them from the source: every
 * file outside `infrastructure/llm` that calls the LLM port (`llm.complete` / `llm.stream`) or builds a role's tool policy
 * (`toolPolicy(`) must be classified below, with the reason it is safe in a playground thread. A NEW file that starts a model fails
 * here until someone decides which it is, instead of quietly running on the host in a thread the owner marked as contained.
 */
const SRC = join(import.meta.dir, "..", "..", "src");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
const rel = (p: string): string => p.slice(SRC.length + 1);
const read = (file: string): string => readFileSync(join(SRC, file), "utf8");

const STARTS_A_MODEL = /\bllm\??\.(complete|stream)\b|\btoolPolicy\??\.?\(/;

type Kind = "turn" | "dispatch" | "refused" | "background" | "wiring";
const CLASSIFIED: Record<string, { kind: Kind; why: string }> = {
  "application/handleMessage.ts": { kind: "turn", why: "chat turns, watches, loops, reminders, tell, hand-backs, bug-report and journey turns all end here (runTurn): the owner's identity in a playground thread gets the reduced role and requireContainer; the playground actor fails decideAccess" },
  "application/commands/chat.ts": { kind: "dispatch", why: "ask, btw: reached through dispatchCommand, whose deps are containedDeps" },
  "application/commands/errands.ts": { kind: "dispatch", why: "read, investigate, fanout, ticket, note, close: toolPolicy(\"owner\") + host login, replaced by containedDeps" },
  "application/commands/adapter.ts": { kind: "dispatch", why: "the adapter commands: toolPolicy(\"owner\"), replaced by containedDeps" },
  "application/commands/runtime.ts": { kind: "dispatch", why: "reads only the tier of a policy, starts no model" },
  "application/workflow.ts": { kind: "refused", why: "worker and front turns are not reached through dispatchCommand: playgroundWorkflowRefusal" },
  "application/commands/review.ts": { kind: "refused", why: "a quick review and its later rounds (startReview, the review inbox) run outside dispatchCommand's deps: playgroundRefusal" },
  "application/draftReply.ts": { kind: "background", why: "the dashboard's reply draft, no thread, no tools policy of an owner turn" },
  "application/followGateModel.ts": { kind: "background", why: "the follow gate: a no-tools check of a followed thread's text" },
  "application/innerChild.ts": { kind: "background", why: "the bot's own issue queue, not a person's thread" },
  "application/learningHarvest.ts": { kind: "background", why: "the learning harvest over finished turns, no thread" },
  "application/playgroundGuard.ts": { kind: "wiring", why: "the guard itself" },
  "index.ts": { kind: "wiring", why: "hands the policy builder and the LLM port to the layers above" },
  "infrastructure/slack/app.ts": { kind: "wiring", why: "streams handleMessage's turns and builds the follow gate's model" },
};

describe("every place a model starts is classified for the owner's playground", () => {
  const found = walk(SRC)
    .map(rel)
    .filter((f) => !f.startsWith("infrastructure/llm/") && STARTS_A_MODEL.test(read(f)))
    .sort();

  test("no model start outside this list (a new file must be classified here)", () => {
    expect(found).toEqual(Object.keys(CLASSIFIED).sort());
  });

  test("a turn is contained where it is built", () => {
    const hm = read("application/handleMessage.ts");
    expect(hm).toContain("requireContainer: true");
    expect(hm).toContain("playgroundRoleRefusal");
    expect(hm).toContain("role: playground.role");
  });

  test("a command's models are contained by dispatchCommand, and only dispatchCommand hands commands their deps", () => {
    const cmds = read("application/commands.ts");
    expect(cmds).toContain("deps: containedDeps(deps, actor, channelId, opts.threadTs)");
    // no other `command.run(` call site, or a command could be run with raw deps
    expect(cmds.match(/command\.run\(/g)?.length).toBe(1);
    for (const [file, c] of Object.entries(CLASSIFIED)) {
      if (c.kind !== "dispatch") continue;
      expect(read(file)).not.toMatch(/startReview|reviewRounds\.execute/);
    }
  });

  test("what runs outside dispatchCommand's deps refuses in a playground thread", () => {
    expect(read("application/workflow.ts").match(/playgroundWorkflowRefusal\(deps/g)?.length).toBe(2);
    expect(read("application/commands/slack.ts")).toContain("playgroundWorkflowRefusal(");
    expect(read("application/commands/review.ts")).toContain('playgroundRefusal(deps, channelId, ctx.threadTs, actor, "a quick review")');
  });

  test("the bridge's own actor is contained, so a contained turn cannot start what the owner could not", () => {
    const guard = read("application/playgroundGuard.ts");
    expect(guard).toContain("isPlaygroundActor(deps.ownerSlackId, actor.slackId)");
    expect(read("index.ts")).toContain("bridgeUser(stored, ctx)");
  });

  test("the background starters take no thread of the owner's: none reads a playground, an owner policy or a thread session", () => {
    for (const [file, c] of Object.entries(CLASSIFIED)) {
      if (c.kind !== "background") continue;
      const src = read(file);
      expect(src).not.toMatch(/toolPolicy\??\.?\(\s*["']owner["']/);
      expect(src).not.toContain("useHostLogin");
    }
  });
});
