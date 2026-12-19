/**
 * Worker tickets: what an Orca worker may do as the GitHub App, and for how long.
 *
 * A turn ticket (`commandTickets`) ends with its turn (3 hours at most, `TICKET_TTL_MS`) and carries its caller's
 * whole role, which is right for a turn and useless for an Orca worker that
 * outlives it. A worker ticket is the narrow version: one repo, an explicit
 * allow-list of app actions, bound to one dispatch. Pure rules only; the store
 * is `application/workerTickets.ts`.
 */
import type { ActionName } from "./githubAppAction.ts";

/** Every worker token starts with this, so a redeem can tell it from a turn ticket without a lookup. */
export const WORKER_TOKEN_PREFIX = "jvwk_";
export const isWorkerToken = (v: string): boolean => v.startsWith(WORKER_TOKEN_PREFIX);

export const HOUR_MS = 60 * 60_000;
export const WORKER_TTL_DEFAULT_MS = 3 * HOUR_MS;
/** The most ONE grant or renewal may add: a longer `--ttl` is clamped to it and says so. */
export const WORKER_TTL_MAX_MS = 6 * HOUR_MS;
/**
 * Absolute lifetime, counted from the bind: renewals (by an admin or by the
 * worker itself) stop here, so no ticket lives forever however often it is renewed.
 */
export const WORKER_LIFETIME_MAX_MS = 24 * HOUR_MS;
/** The action a worker calls on `bin/github-app.sh` to extend its own live ticket (`ticket-renew`). */
export const RENEW_ACTION = "ticket-renew";
/** A minted ticket not yet bound to a dispatch: the gap between `worker-ticket` and `worker-start`. */
export const PENDING_TTL_MS = 10 * 60_000;

/**
 * Not an app action but a grant: the app's commit IDENTITY (name + email, no
 * token), what an executer already gets from `git-auth`. Every worker ticket
 * carries it, so `bin/github-app.sh git ... -- commit` always works as the app
 * (the org rule: every commit goes out as the app); without it a worker could
 * open a PR but not make the commit the PR needs. It cannot push or touch
 * GitHub. On the wire it is still a `git-auth` call; the ticket decides whether
 * that call comes back with a token (`git-auth` granted) or without (this only).
 */
export const COMMIT_IDENTITY = "git-commit";
/** What a worker ticket may list: an app action, the commit identity, or (alone with `comment`) a verdict role. */
export type WorkerGrant = ActionName | typeof COMMIT_IDENTITY | `role:${VerdictRole}`;

/**
 * What a worker gets when the brain names no actions: open the PR, talk on it,
 * edit it, and commit as the app (identity only). Not `git-auth` (a push-capable
 * token): a worker pushes with the one-shot human credential of the org's own
 * rule (where the app has contents:read it cannot push anyway). `push` (or
 * `git`/`git-auth`) stays an explicit opt-in.
 */
export const DEFAULT_WORKER_ACTIONS: readonly WorkerGrant[] = ["pr-create", "comment", "pr-edit", COMMIT_IDENTITY];
/**
 * The most a worker ticket can ever grant. No review (a worker approving its own
 * PR), no raw merge (`pr-merge`), no close/reopen, no label removal: those stay
 * with a turn. `merge-gate` is the one merge a worker may ask for, and only as
 * an explicit opt-in on a writer's ticket: the bot decides it in code (checks,
 * review, verify on the named sha), so the worker holds a request, not the power.
 * A reviewer's or verifier's ticket never names it.
 */
/**
 * Verdict roles. A role ticket is the only way to post a verdict as the app: minted by the bot (`worker-ticket <repo> <dispatch|pending>
 * role:<r>`), comment-only and bound to one dispatch; its comments are stamped by the bot (`domain/verdictStamp.ts`). It is stored as the
 * grant `role:<r>` next to `comment`. A writer's ticket (pr-create, push, merge-gate ...) can never carry one, and a dispatch holds at most
 * one ticket when one of them has a role.
 */
export const VERDICT_ROLES = ["reviewer", "verifier", "flow-auditor"] as const;
export type VerdictRole = (typeof VERDICT_ROLES)[number];
export const ROLE_GRANT_PREFIX = "role:";
export const roleGrant = (role: VerdictRole): string => `${ROLE_GRANT_PREFIX}${role}`;
/** The verdict role a ticket's grants name, if any. */
export const roleOf = (actions: readonly string[]): VerdictRole | undefined => {
  const hit = actions.find((a) => a.startsWith(ROLE_GRANT_PREFIX))?.slice(ROLE_GRANT_PREFIX.length);
  return (VERDICT_ROLES as readonly string[]).includes(hit ?? "") ? (hit as VerdictRole) : undefined;
};
/** What a role ticket may do on GitHub: comment, and nothing else (no commit identity, no push, no review, no merge). */
export const ROLE_TICKET_ACTIONS: readonly string[] = ["comment"];
/** Why a grant list is not a valid role ticket, or undefined when it is (one role, exactly `comment`) or has no role at all. */
export const roleGrantProblem = (actions: readonly string[]): string | undefined => {
  const roles = actions.filter((a) => a.startsWith(ROLE_GRANT_PREFIX));
  if (roles.length === 0) return undefined;
  if (roles.length > 1) return "a ticket carries one role at most";
  if (roleOf(actions) === undefined) return `unknown role \`${roles[0]}\`; one of ${VERDICT_ROLES.join(", ")}`;
  const other = actions.filter((a) => !a.startsWith(ROLE_GRANT_PREFIX) && !ROLE_TICKET_ACTIONS.includes(a));
  if (other.length > 0) return `a role ticket is comment-only; it cannot also carry ${other.join(", ")} (a writer's ticket never carries a verdict role)`;
  return undefined;
};

export const WORKER_ACTION_CEILING: readonly WorkerGrant[] = [...DEFAULT_WORKER_ACTIONS, "git-auth", "labels-add", "reviewers-request", "merge-gate"];

/** The brain says `git` / `push`; on the wire both are the `git-auth` action (a push-capable token). */
const ALIASES: Readonly<Record<string, WorkerGrant>> = { git: "git-auth", push: "git-auth" };

/** Whether a ticket's grants include a push-capable token, not just the commit identity. */
export const mayPush = (actions: readonly string[]): boolean => actions.includes("git-auth");

export type WorkerTicketRequest = {
  /** Set when the mint named `role:<r>`: the grants are then exactly `comment` and the role. */
  role?: VerdictRole;
  repo: string;
  /** `pending` = bind later with `worker-ticket bind`. */
  dispatchId: string | "pending";
  actions: readonly WorkerGrant[];
  ttlMs: number;
};

const REPO = /^[\w.-]+\/[\w.-]+$/;
const DISPATCH = /^ctx_[A-Za-z0-9_-]+$/;

/** `3h`, `90m`, `45` (minutes). Undefined when it is not a duration. */
export const parseTtl = (v: string): number | undefined => {
  const m = v.trim().match(/^(\d+(?:\.\d+)?)\s*(m|min|h|hr)?$/i);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = (m[2] ?? "m").toLowerCase();
  const ms = Math.round(n * (unit.startsWith("h") ? HOUR_MS : 60_000));
  return ms > 0 ? ms : undefined;
};

/** The repo as the store compares it: GitHub names are case-insensitive. */
export const normRepo = (repo: string): string => repo.trim().toLowerCase();

/**
 * `<owner/repo> <dispatchId|pending> [actions...] [--ttl 3h]`. Every plain
 * ticket carries `DEFAULT_WORKER_ACTIONS`; the actions named add to them (there
 * is no way to mint fewer). The TTL is clamped to `WORKER_TTL_MAX_MS` rather than refused, and says so; an action
 * outside the ceiling is refused, never dropped.
 */
export const parseWorkerTicketArgs = (
  args: readonly string[],
): { ok: true; req: WorkerTicketRequest; clamped: boolean } | { ok: false; error: string } => {
  const words: string[] = [];
  let ttl: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--ttl") ttl = args[++i] ?? "";
    else if (a.startsWith("--ttl=")) ttl = a.slice("--ttl=".length);
    else words.push(a);
  }
  const [repo = "", dispatch = "", ...rest] = words;
  if (!REPO.test(repo)) return { ok: false, error: "the first argument must be owner/repo" };
  if (dispatch !== "pending" && !DISPATCH.test(dispatch)) {
    return { ok: false, error: "the second argument must be a ctx_... dispatch id, or `pending` to bind it after worker-start" };
  }
  const actions: WorkerGrant[] = [];
  const roleWords = rest.filter((w) => w.startsWith(ROLE_GRANT_PREFIX));
  if (roleWords.length > 0) {
    const asked = rest.filter((w) => !w.startsWith(ROLE_GRANT_PREFIX));
    const problem = roleGrantProblem([...roleWords, ...asked]);
    if (problem) return { ok: false, error: problem };
    return ttlOf(ttl, repo, dispatch, ["comment", roleWords[0] as WorkerGrant], roleOf(roleWords));
  }
  for (const raw of rest) {
    const name = ALIASES[raw] ?? raw;
    if (!(WORKER_ACTION_CEILING as readonly string[]).includes(name)) {
      return { ok: false, error: `a worker may not get \`${raw}\`; the most a worker ticket grants is ${WORKER_ACTION_CEILING.join(", ")}` };
    }
    if (!actions.includes(name as WorkerGrant)) actions.push(name as WorkerGrant);
  }
  // Named actions are opt-ins ON TOP of the defaults, never a replacement: `pending merge-gate` once dropped pr-create, comment and pr-edit (bug #36).
  return ttlOf(ttl, repo, dispatch, [...new Set<WorkerGrant>([...DEFAULT_WORKER_ACTIONS, ...actions])]);
};

/** The `--ttl` half of a mint, shared by the plain and the role forms (a role ticket gets no commit identity). */
const ttlOf = (
  ttl: string | undefined,
  repo: string,
  dispatch: string,
  actions: readonly WorkerGrant[],
  role?: VerdictRole,
): { ok: true; req: WorkerTicketRequest; clamped: boolean } | { ok: false; error: string } => {
  let ttlMs = WORKER_TTL_DEFAULT_MS;
  if (ttl !== undefined) {
    const parsed = parseTtl(ttl);
    if (parsed === undefined) return { ok: false, error: "--ttl wants a duration like 3h or 90m" };
    ttlMs = parsed;
  }
  const clamped = ttlMs > WORKER_TTL_MAX_MS;
  return {
    ok: true,
    clamped,
    req: { repo: normRepo(repo), dispatchId: dispatch, actions, ttlMs: Math.min(ttlMs, WORKER_TTL_MAX_MS), ...(role ? { role } : {}) },
  };
};

/** The dispatch a `watch worker` line says is over (finished or died, not merely waiting). */
export const endedWorkerOf = (output: string): string | undefined =>
  output.match(/^orca worker (ctx_[A-Za-z0-9_-]+) (?:finished|died|stalled):/m)?.[1];

/**
 * `renew <id|ctx_...> [--ttl 3h]`, the words after `worker-ticket`. The TTL
 * defaults to `WORKER_TTL_DEFAULT_MS`; clamping to `WORKER_TTL_MAX_MS` is the
 * store's job (it reports it), so a worker's own `ttl` field goes the same way.
 */
export const parseRenewArgs = (
  args: readonly string[],
): { ok: true; target: string; ttlMs: number } | { ok: false; error: string } => {
  const words: string[] = [];
  let ttl: string | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i] ?? "";
    if (a === "--ttl") ttl = args[++i] ?? "";
    else if (a.startsWith("--ttl=")) ttl = a.slice("--ttl=".length);
    else words.push(a);
  }
  const [target = "", ...extra] = words;
  if (!target || extra.length > 0 || !(DISPATCH.test(target) || /^[0-9a-f]{8}$/.test(target))) {
    return { ok: false, error: "name one ticket by its 8-hex id or by its ctx_... dispatch id" };
  }
  if (ttl === undefined) return { ok: true, target, ttlMs: WORKER_TTL_DEFAULT_MS };
  const parsed = parseTtl(ttl);
  return parsed === undefined ? { ok: false, error: "--ttl wants a duration like 3h or 90m" } : { ok: true, target, ttlMs: parsed };
};
