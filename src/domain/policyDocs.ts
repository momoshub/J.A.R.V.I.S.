/**
 * The policy docs by name. The verifier brief pastes them as the policy that
 * governs a diff (read at the merge base), and the risk classifier counts each
 * as a steering file. Its own module so the two can share it without importing
 * each other.
 */
export const POLICY_DOC_NAMES = ["SECURITY.md", "ARCHITECTURE.md", "AGENTS.md", "CLAUDE.md"] as const;
