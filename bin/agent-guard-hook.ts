#!/usr/bin/env bun
//
// PreToolUse hook for the Agent tool (see src/domain/agentGuard.ts). The CLI pipes the call as JSON on stdin;
// a foreground Agent call whose job is a writer, a PR, CI waiting or a review loop is refused with a message
// that names the Orca worker path, anything else prints nothing and goes through. A hook that cannot read its
// input lets the call through: a broken guard must never stop a turn.
import { guardAgentCall, hookOutput } from "../src/domain/agentGuard.ts";

try {
  const out = hookOutput(guardAgentCall(JSON.parse(await Bun.stdin.text())));
  if (out) console.log(out);
} catch {
  // allow
}
