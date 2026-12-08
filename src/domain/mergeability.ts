/**
 * Whether a PR may be approved at all: one that conflicts with its base is
 * never approved, and one whose mergeability GitHub has not worked out yet is
 * treated as not approvable rather than guessed. Pure: no I/O.
 */

/** GitHub's `mergeable` (null while still computing) and `mergeable_state` / `mergeStateStatus`, lower-cased. */
export type Mergeability = {
  readonly mergeable: boolean | null;
  readonly state: string;
};

export const CONFLICT_REASON = "conflicts with base";
export const UNKNOWN_MERGEABILITY_REASON = "could not tell whether it conflicts with base";

export type Approvability = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** True while GitHub has not decided yet: worth asking again in a moment. */
export const mergeabilityPending = (m: Mergeability): boolean =>
  m.mergeable !== false && m.state !== "dirty" && (m.mergeable === null || m.state === "unknown");

export const approvabilityOf = (m: Mergeability): Approvability => {
  if (m.mergeable === false || m.state === "dirty") return { ok: false, reason: CONFLICT_REASON };
  if (m.mergeable === null || m.state === "unknown") return { ok: false, reason: UNKNOWN_MERGEABILITY_REASON };
  return { ok: true };
};

/** `gh pr view --json mergeable,mergeStateStatus` values read into a `Mergeability`. */
export const mergeabilityFromGh = (mergeable: unknown, mergeStateStatus: unknown): Mergeability => ({
  mergeable: mergeable === "MERGEABLE" ? true : mergeable === "CONFLICTING" ? false : null,
  state: typeof mergeStateStatus === "string" && mergeStateStatus ? mergeStateStatus.toLowerCase() : "unknown",
});
