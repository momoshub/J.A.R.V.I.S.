import { expect, test } from "bun:test";
import { join } from "node:path";
import { agentGuardArgs } from "../../src/infrastructure/llm/claudeCli.ts";

const script = join(import.meta.dir, "..", "..", "bin", "agent-guard-hook.ts");

const run = async (stdin: string): Promise<string> => {
  const proc = Bun.spawn({ cmd: [process.execPath, script], stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.trim();
};

test("refuses a foreground PR writer as a PreToolUse deny", async () => {
  const out = JSON.parse(
    await run(JSON.stringify({ tool_name: "Agent", tool_input: { prompt: "gh pr checks 3390 --watch", run_in_background: false } })),
  );
  expect(out.hookSpecificOutput.permissionDecision).toBe("deny");
});

test("prints nothing for a short search, and for input it cannot read", async () => {
  expect(await run(JSON.stringify({ tool_name: "Agent", tool_input: { prompt: "find the config loader" } }))).toBe("");
  expect(await run("not json")).toBe("");
});

test("every turn is spawned with the hook in its --settings", () => {
  const args = agentGuardArgs("/usr/bin/bun", "/x/agent-guard-hook.ts");
  expect(args[0]).toBe("--settings");
  expect(JSON.parse(args[1]!).hooks.PreToolUse[0].hooks[0].command).toBe('"/usr/bin/bun" "/x/agent-guard-hook.ts"');
});
