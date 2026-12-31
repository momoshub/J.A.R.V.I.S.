// Every kind of steering path the risk classifier knows (src/domain/riskClass.ts), one or more of each: shared by the classifier's
// table test and the verifier brief's, so both are held to the same list.
export const STEERING_PATHS: readonly string[] = [
  "CLAUDE.md", "AGENTS.md", "GEMINI.md", "CLAUDE.local.md", "AGENTS.override.md", "sub/claude.md", "sub/Agents.md", "src/claude.md",
  "data/prompt-guides/self-fix-1.md", "data/prompt-guides/x.json", "data/adapter-mirror/skills/x/SKILL.md", "data/adapter-mirror/skills/x/notes.txt",
  ".claude/skills/verify/SKILL.md", ".claude/skills/verify/run.sh", ".claude/agents/a.md", ".claude/commands/c.md", ".claude/rules/git.md", ".claude/output-styles/x.md",
  ".claude/settings.json", ".claude/settings.local.json", "settings.json", "sub/settings.local.json", ".claude/hooks/pre.sh",
  ".mcp.json", "sub/.mcp.json", "mcp.json", "mcp-config.json", "config/mcp_servers.json", ".cursor/mcp.json",
  ".github/copilot-instructions.md", ".github/instructions/a.instructions.md", ".github/prompts/a.prompt.md", ".github/agents/a.agent.md", ".github/chatmodes/a.chatmode.md",
  ".cursor/rules/a.md", ".clinerules/a.md", "docs/probe-cases/06-x.json", "skills/x/SKILL.md", "hooks/pre-commit", ".husky/pre-push",
  // round 16 (review 6098494977): the verifier brief pastes SECURITY.md and ARCHITECTURE.md as policy; the memory adapter loads ADAPTER.md and CARD.md; other agents' rule folders
  "SECURITY.md", "INVARIANTS.md", "ARCHITECTURE.md", "sub/SECURITY.md", "ADAPTER.md", "CARD.md", "AGENT.md", ".windsurf/rules/a.md", ".roo/rules/a.md", ".kiro/steering/a.md", ".junie/guidelines.md", ".gemini/styleguide.md", "commands/c.md", "agents/a.md",
  // round 17: more agents' rule folders; round 21 (review 6099522684): a folder name with a space
  ".amazonq/rules/a.md", ".continue/rules/a.md", ".augment/rules/a.md", ".trae/rules/a.md", ".agent/rules/a.md", "CONVENTIONS.md", "output-styles/x.md",
  "docs/agents/mcp.md", "my app/CLAUDE.md", "pkg a/AGENTS.md", "x y/SKILL.md", "my app/SECURITY.md", "a b/settings.local.json", "a b/.mcp.json",
];
