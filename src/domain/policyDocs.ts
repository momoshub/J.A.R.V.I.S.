/**
 * The policy docs by name. The verifier brief pastes them as the policy that
 * governs a diff (read at the merge base), and the risk classifier counts each
 * as a steering file. Its own module so the two can share it without importing
 * each other.
 */
export const POLICY_DOC_NAMES = ["SECURITY.md", "INVARIANTS.md", "ARCHITECTURE.md", "AGENTS.md", "CLAUDE.md"] as const;

/**
 * The folder of on-demand guides `AGENTS.md` points to. Every file in it is loaded as
 * instructions, so it is policy like the named docs: the verifier brief pastes it and the
 * risk classifier counts it as steering.
 */
export const POLICY_DOC_DIR = "docs/agents/";

/** A path inside the guides folder (at any depth of the repo, like the named docs). */
export const isPolicyDocDirPath = (p: string): boolean => p.startsWith(POLICY_DOC_DIR) || p.includes(`/${POLICY_DOC_DIR}`);

/** A policy doc by name or by folder. */
export const isPolicyDocPath = (p: string): boolean => (POLICY_DOC_NAMES as readonly string[]).includes(p) || isPolicyDocDirPath(p);
