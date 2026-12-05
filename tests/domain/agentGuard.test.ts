import { describe, expect, test } from "bun:test";
import { agentGuardSettings, foregroundAgentRefusal, guardAgentCall, hookOutput, longJobReason } from "../../src/domain/agentGuard.ts";

const agent = (input: Record<string, unknown>) => guardAgentCall({ tool_name: "Agent", tool_input: input });

describe("agent guard", () => {
  test("refuses a foreground writer that watches CI, and names the Orca path", () => {
    const d = agent({
      description: "PR writer for fe-v2",
      prompt: "make the change, git push, open a PR and run gh pr checks --watch until green",
      run_in_background: false,
    });
    expect(d.decision).toBe("deny");
    expect(d.decision === "deny" && d.reason).toContain("worker-start");
    expect(d.decision === "deny" && d.reason).toContain("run_in_background: true");
  });

  test.each([
    ["git push origin fix/x", "git push"],
    ["git -C /repo push -u origin x", "git push"],
    ["then gh pr create --fill", "gh pr create/checks/merge/review"],
    ["bin/github-app.sh pr-create momos/x", "pr-create"],
    ["please open a PR for it", "open a PR"],
    ["wait for CI to finish", "watching checks"],
    ["CI must be green before you stop", "CI green"],
    ["run the review loop until clean", "review loop"],
    ["bin/merge-when-green.sh 12", "pr-create"],
  ])("%s is a long job", (text, name) => {
    expect(longJobReason("", text)).toBe(name);
  });

  test("a short read-only search is never blocked, even when it mentions CI or a PR", () => {
    for (const prompt of [
      "find where the retry logic lives and list the files",
      "which file configures the CI workflow? read only",
      "search for the pull request template and summarise it",
      "what does the checks directory contain",
    ]) {
      expect(agent({ description: "search", prompt }).decision).toBe("allow");
      expect(agent({ description: "search", prompt, run_in_background: false }).decision).toBe("allow");
    }
  });

  test("a call that says it only reads, or is an Explore agent, is research and passes", () => {
    expect(agent({ prompt: "Summarise how the review loop works in selfUpdate.ts; read only" }).decision).toBe("allow");
    expect(agent({ subagent_type: "Explore", prompt: "how does gh pr checks get called" }).decision).toBe("allow");
  });

  test("read only never excuses a hard command: the bug-32 writer brief is still refused", () => {
    expect(agent({ prompt: "the main checkout is read-only; work in your worktree, git push, then gh pr checks --watch" }).decision).toBe("deny");
    expect(agent({ prompt: "read only: gh -R momoshub/x pr create --fill" }).decision).toBe("deny");
    expect(agent({ prompt: "gh api repos/a/b/pulls/3/merge -X PUT" }).decision).toBe("deny");
  });

  test("a background call is let through whatever it does", () => {
    expect(agent({ prompt: "git push and gh pr checks --watch", run_in_background: true }).decision).toBe("allow");
    expect(agent({ prompt: "git push", run_in_background: "true" }).decision).toBe("allow");
  });

  test("an unset run_in_background is guarded like false", () => {
    expect(agent({ prompt: "gh pr merge 5" }).decision).toBe("deny");
  });

  test("other tools and malformed calls pass", () => {
    expect(guardAgentCall({ tool_name: "Bash", tool_input: { command: "git push" } }).decision).toBe("allow");
    expect(guardAgentCall({}).decision).toBe("allow");
    expect(guardAgentCall({ tool_name: "Task", tool_input: "x" }).decision).toBe("allow");
    expect(guardAgentCall({ tool_name: "Task", tool_input: { prompt: "git push" } }).decision).toBe("deny");
  });

  test("the hook prints a deny JSON for a refusal and nothing otherwise", () => {
    expect(hookOutput({ decision: "allow" })).toBeUndefined();
    const out = JSON.parse(hookOutput({ decision: "deny", reason: foregroundAgentRefusal("x") })!);
    expect(out.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  });

  test("the settings attach the hook to Agent and Task", () => {
    const s = JSON.parse(agentGuardSettings('"bun" "hook.ts"'));
    expect(s.hooks.PreToolUse[0].matcher).toBe("Agent|Task");
    expect(s.hooks.PreToolUse[0].hooks[0]).toEqual({ type: "command", command: '"bun" "hook.ts"' });
  });
});
