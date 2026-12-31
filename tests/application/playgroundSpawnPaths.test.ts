import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * The owner's playground is only as good as the list of places that start a model. This test enumerates them from the source: every
 * file outside `infrastructure/llm` that calls the LLM port (`.complete(` / `.stream(`, with `?`/`!`, or any `llm.complete` /
 * `llm.stream` reference) or builds a role's tool policy (`toolPolicy(`, `toolPolicyFor(`), or that imports `LlmPort` / `ToolPolicy`
 * (so an aliased port is still a candidate), must be classified below with the reason it is safe in a playground thread, AND with the
 * number of model starts it has today. A NEW start in a file already on the list changes the count and fails here until someone
 * decides what it is, instead of quietly running on the host in a thread the owner marked as contained. A file whose commands are
 * contained by `dispatchCommand` ("dispatch") must also stay reachable only through it: its only importer is `application/commands.ts`
 * and it exports only its `*_COMMANDS` table, so no module can call a runner of it with raw deps (the shape of the round 4 blocker).
 */
const SRC = join(import.meta.dir, "..", "..", "src");
const walk = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });
const rel = (p: string): string => p.slice(SRC.length + 1);
const raw = (file: string): string => readFileSync(join(SRC, file), "utf8");
/** Source without comments, so a doc line that mentions `llm.complete` is not a model start. */
const read = (file: string): string => raw(file).replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

const START = /\.(?:complete|stream)\b(?=[?!]?\.?\()|\bllm[?!]?\.(?:complete|stream)\b|\btoolPolicy(?:For)?[?!]?\.?\(/g;
const TYPE_IMPORT = /\b(?:LlmPort|ToolPolicy)\b/;
const starts = (file: string): number => read(file).match(START)?.length ?? 0;

type Kind = "turn" | "dispatch" | "refused" | "background" | "wiring" | "types";
const CLASSIFIED: Record<string, { kind: Kind; starts: number; why: string }> = {
  "application/handleMessage.ts": { kind: "turn", starts: 7, why: "chat turns, watches, loops, reminders, tell, hand-backs (including the routed small-context run, which takes the same policy with only its model swapped), bug-report and journey turns all end here (runTurn): the owner's identity in a playground thread gets the reduced role and requireContainer; the playground actor fails decideAccess" },
  "application/commands/chat.ts": { kind: "dispatch", starts: 3, why: "ask, btw: reached through dispatchCommand, whose deps are containedDeps" },
  "application/commands/errands.ts": { kind: "dispatch", starts: 30, why: "read, investigate, fanout, ticket, note, close: toolPolicy(\"owner\") + host login, replaced by containedDeps" },
  "application/commands/adapter.ts": { kind: "dispatch", starts: 4, why: "the adapter commands: toolPolicy(\"owner\"), replaced by containedDeps" },
  "application/commands/runtime.ts": { kind: "dispatch", starts: 1, why: "reads only the tier of a policy, starts no model" },
  "application/commands/review.ts": { kind: "refused", starts: 5, why: "a quick review and its later rounds (startReview, the review inbox) run outside dispatchCommand's deps: playgroundRefusal" },
  "application/draftReply.ts": { kind: "background", starts: 1, why: "the dashboard's reply draft, no thread, no tools policy of an owner turn" },
  "application/followGateModel.ts": { kind: "background", starts: 1, why: "the follow gate: a no-tools check of a followed thread's text" },
  "application/innerChild.ts": { kind: "background", starts: 1, why: "the bot's own issue queue, not a person's thread" },
  "application/learningHarvest.ts": { kind: "background", starts: 1, why: "the learning harvest over finished turns, no thread" },
  "application/playgroundGuard.ts": { kind: "wiring", starts: 4, why: "the guard itself: wraps the policy builder and the LLM port" },
  "index.ts": { kind: "wiring", starts: 1, why: "builds the policy builder (toolPolicyFor) handed to the layers above" },
  "application/timers.ts": { kind: "wiring", starts: 1, why: "starts ONE model itself: the stale-promise classifier, a no-tools pal call on the sandbox cwd (the turn it then nudges goes through runTurn)" },
  "infrastructure/slack/handler.ts": { kind: "wiring", starts: 1, why: "streams handleMessage's turns (the follow gate's model is built in app.ts and is not counted as a start)" },
  "infrastructure/slack/appShared.ts": { kind: "types", starts: 0, why: "the adapter's Deps type, which names ToolPolicy" },
  "application/ports.ts": { kind: "types", starts: 0, why: "the LlmPort type" },
  "application/commands/shared.ts": { kind: "types", starts: 0, why: "CommandDeps types" },
  "application/taskTuning.ts": { kind: "types", starts: 0, why: "lays a task's model and effort over a policy; starts nothing" },
  "domain/taskTuning.ts": { kind: "types", starts: 0, why: "the task table and the ToolPolicy type it tunes" },
  "domain/toolPolicy.ts": { kind: "types", starts: 0, why: "the ToolPolicy type and builders" },
};

describe("every place a model starts is classified for the owner's playground", () => {
  const candidates = walk(SRC)
    .map(rel)
    .filter((f) => !f.startsWith("infrastructure/llm/") && (starts(f) > 0 || TYPE_IMPORT.test(read(f))))
    .sort();

  test("no model start outside this list (a new file must be classified here)", () => {
    expect(candidates).toEqual(Object.keys(CLASSIFIED).sort());
  });

  test("the number of model starts per file is pinned (a new start in a listed file must be classified here)", () => {
    const counts = Object.fromEntries(candidates.map((f) => [f, starts(f)]));
    const pinned = Object.fromEntries(Object.entries(CLASSIFIED).map(([f, c]) => [f, c.starts]));
    expect(counts).toEqual(pinned);
  });

  test("the pattern sees the ordinary forms of a model start", () => {
    const hits = (line: string): number => line.match(START)?.length ?? 0;
    expect(hits("await deps.llm!.complete(p)")).toBe(1);
    expect(hits("await deps.llm?.stream?.(p, sink)")).toBe(1);
    expect(hits("const { llm: brain } = deps; await brain.complete(p)")).toBe(1);
    expect(hits('deps.toolPolicy!("owner")')).toBe(1);
    expect(hits('deps.toolPolicy?.("owner")')).toBe(1);
    expect(hits('toolPolicyFor("owner", opts)')).toBe(1);
    expect(hits("const run = deps.llm.complete")).toBe(1);
    expect(hits("const answer = completeness(x)")).toBe(0);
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

  test("a dispatch file is reachable only through dispatchCommand: one importer, and it exports only its command table", () => {
    const all = walk(SRC);
    for (const [file, c] of Object.entries(CLASSIFIED)) {
      if (c.kind !== "dispatch") continue;
      const exported = read(file).match(/^export\b.*$/gm) ?? [];
      expect(exported.length).toBe(1);
      expect(exported[0]).toMatch(/^export const [A-Z_]+_COMMANDS\b/);
      const target = join(SRC, file);
      const importers = all
        .filter((f) => f !== target)
        .filter((f) => {
          const specs = [...read(rel(f)).matchAll(/\bfrom\s+["'](\.[^"']*)["']|\bimport\(\s*["'](\.[^"']*)["']\s*\)/g)].map((m) => m[1] ?? m[2] ?? "");
          return specs.some((s) => resolve(dirname(f), s) === target || resolve(dirname(f), `${s}.ts`) === target);
        })
        .map(rel);
      expect(importers).toEqual(["application/commands.ts"]);
    }
  });

  test("what runs outside dispatchCommand's deps refuses in a playground thread", () => {
    expect(read("application/commands/review.ts")).toContain('playgroundRefusal(deps, channelId, ctx.threadTs, actor, "a quick review")');
  });

  test("the bridge's own actor is contained, so a contained turn cannot start what the owner could not", () => {
    const guard = read("application/playgroundGuard.ts");
    expect(guard).toContain("isPlaygroundActor(deps.ownerSlackId, actor.slackId)");
    expect(read("application/dashboardWiring.ts")).toContain("bridgeUser(stored, ctx)");
    // fail closed: the bridged actor runs an allowlist, checked in dispatchCommand before any grant
    const cmds = read("application/commands.ts");
    expect(cmds).toContain("playgroundBridgeRefusal(command.name)");
    expect(cmds.indexOf("playgroundBridgeRefusal(command.name)")).toBeLessThan(cmds.indexOf("mayRun(book, actor.role, command.name)"));
  });

  test("a command that starts a turn from a pasted link keys it on the resolved thread root, never on the link's own thread_ts or ts", () => {
    expect(read("application/commands/slack.ts")).not.toContain("thread_ts=");
    expect(read("application/commands/slack.ts").match(/linkThreadRoot\(/g)?.length).toBe(3);
    expect(read("application/commands/schedule.ts").match(/linkThreadRoot\(/g)?.length).toBe(1);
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
