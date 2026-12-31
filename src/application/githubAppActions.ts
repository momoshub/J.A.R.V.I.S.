/**
 * Acting on GitHub as the app, for a turn.
 *
 * The turn never names who it is: its ticket does, and the ticket resolves to
 * the Slack user the turn runs as. Only an admin or the owner may use the
 * app's identity, every attempt (allowed or refused) is written to the command
 * log, and the app's private key stays in the bot - a turn gets GitHub's JSON
 * back and nothing else. The installation is looked up for the target repo's
 * own owner, so an app installed on several orgs reaches each of them; GitHub's
 * refusal (not installed, missing permission) is returned as it came.
 */
import { ticketUser } from "./commandTickets.ts";
import {
  type ActionRequest,
  type GithubCall,
  deniedMessage,
  mayActAsApp,
  permissionFor,
  planAction,
  purposeOf,
  summarize,
} from "../domain/githubAppAction.ts";
import { can, type RoleBook } from "../domain/roles.ts";
import { commandPerm, githubPerm } from "../domain/permissions.ts";
import { seededBook } from "../domain/roleSeed.ts";
import { isAllowedOwner } from "../domain/githubApp.ts";
import type { AllowedUser } from "../domain/types.ts";
import type { CommandLogRepo } from "../infrastructure/db/commandLogRepo.ts";
import type { VerdictRole } from "../domain/workerTicket.ts";
import { isWorkerToken, parseTtl, RENEW_ACTION, WORKER_TTL_DEFAULT_MS } from "../domain/workerTicket.ts";
import { bodyHashOf, kindOf, MARKER_WORD, stampBody, type VerdictStamp } from "../domain/verdictStamp.ts";
import { logAndIgnore } from "./ignoredError.ts";
import { type MergeGateConfig, runMergeGate } from "./mergeGate.ts";
import type { Clock } from "./ports.ts";
import { type WorkerRedeem, type WorkerRenewal, renewalSummary } from "./workerTickets.ts";

export type GithubActionDeps = {
  clock: Clock;
  /** Resolve a turn's ticket to who it runs as; throws with a plain message if it will not. */
  resolve: (ticket: string) => { actor: string; channel: string; threadTs?: string; role?: string };
  /**
   * Resolve a worker ticket (`jvwk_...`, see `workerTickets.ts`) for ONE call:
   * it checks the action and the repo against what the ticket grants. Absent
   * means worker tickets are not accepted here.
   */
  resolveWorker?: (token: string, call: { action: string; repo: string }) => WorkerRedeem;
  /** A worker extends its own live ticket (`ticket-renew`, see `workerTickets.renewSelf`). Absent means it cannot. */
  renewWorker?: (token: string, ttlMs: number) => WorkerRenewal;
  users: { get: (slackId: string) => AllowedUser | undefined };
  /** The stored roles; each action needs its own `github:<action>` grant. Absent means the seeded defaults. */
  roles?: RoleBook;
  github: {
    installationOfRepo: (repo: string) => Promise<number>;
    installationToken: (installationId: number) => Promise<string>;
    /**
     * A token for one worker ticket: uncached, limited to the repo and to what
     * git needs (see `appClient.mintWorkerToken`).
     */
    mintWorkerToken: (installationId: number, repo: string) => Promise<{ token: string; expiresAt: number }>;
    /** Make GitHub stop honouring a token now (`DELETE /installation/token`). */
    revokeInstallationToken: (token: string) => Promise<void>;
    request: (installationId: number, method: string, path: string, body?: unknown) => Promise<unknown>;
  };
  audit: Pick<CommandLogRepo, "add">;
  /**
   * A PR was opened from a Slack thread (a turn's, or its worker's): remember
   * which, so the stuck-work report can link the thread whoever ran the command.
   */
  onPrCreated?: (pr: { url: string; channelId: string; threadTs: string }) => void;
  /**
   * Owners the app may act on (`GITHUB_APP_ALLOWED_OWNERS`). The app is public,
   * so anybody can install it; acting as it is limited to the same owners the
   * webhook listens to.
   */
  allowedOwners: readonly string[];
  /** The app's slug (`GITHUB_APP_SLUG`); its commit identity is `<slug>[bot]`. */
  slug: string;
  /** The `merge-gate` action's rules (`MERGE_GATE*`). Absent = off: the action answers `disabled` and the script keeps its old path. */
  mergeGate?: Omit<MergeGateConfig, "botLogin">;
  /**
   * `MERGE_GATE_ROLE_TICKETS`: a role ticket's comment is stamped (role, ticket id, dispatch, the head sha it declared) and audited
   * in `stamps`. Absent = off: a role ticket is refused every call, so none can be minted into use.
   */
  roleTickets?: boolean;
  /** The bot's audit rows of stamped verdicts (`verdict_stamps`); the merge gate reads them back. */
  stamps?: { add: (stamp: VerdictStamp) => void; ofPr: (repo: string, number: number) => VerdictStamp[] };
};

export type GithubActionResult = { url?: string; number?: number; github: unknown };

/** What a local `git` needs to act as the app on one repo (action `git-auth`). */
export type GitAuth = { token: string; name: string; email: string };

export type GithubActions = {
  run: (req: { ticket: string } & ActionRequest) => Promise<GithubActionResult>;
  /**
   * A worker ticket ended (revoked or expired): revoke, at GitHub, the token
   * minted for it. Resolves when GitHub has answered; a failure is thrown so the
   * caller can log it.
   */
  endWorker: (ticketId: string) => Promise<void>;
};

/** Reuse a worker's held token until this close to its expiry. */
const WORKER_TOKEN_MARGIN_MS = 5 * 60_000;

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** The audit line: what was asked, never the body text. */
const list = (v: unknown): string => (Array.isArray(v) ? v.map(String).join(",").slice(0, 120) : "");
/** A request field as one short audit word, or "" when it is not a plain action, repo or number. */
const word = (v: unknown): string => {
  const s = typeof v === "number" ? String(v) : typeof v === "string" ? v.trim() : "";
  return /^[\w./-]{1,100}$/.test(s) ? s : "";
};
const describe = (req: ActionRequest): string =>
  [
    req.repo,
    req.number,
    req.head && `head=${String(req.head)}`,
    req.base && `base=${String(req.base)}`,
    req.event,
    req.method,
    (req.action === "merge-gate" || req.action === "comment") && typeof req.sha === "string" && `sha=${req.sha.slice(0, 7)}`,
    typeof req.ttl === "string" && req.ttl && `ttl=${req.ttl.slice(0, 12)}`,
    req.action === "pr-create" && `draft=${req.draft === true}`,
    typeof req.title === "string" && req.title && `title=${req.title.length}ch`,
    req.body !== undefined && req.action === "pr-edit" && "body=changed",
    list(req.labels) && `labels=${list(req.labels)}`,
    list(req.reviewers) && `reviewers=${list(req.reviewers)}`,
  ]
    .filter((x) => x !== undefined && x !== "" && x !== null && x !== false)
    .join(" ");

/** The seeded roles, for a caller with none wired: `worker-ticket` is admin and up as before. */
const DEFAULT_BOOK: RoleBook = seededBook({ commands: [{ name: "worker-ticket", minRole: "admin" }] });

export const createGithubActions = (deps: GithubActionDeps): GithubActions => {
  // The bot's numeric user id never changes, so look it up once per slug.
  let botId: number | undefined;
  const botName = `${deps.slug}[bot]`;
  const botIdentity = async (installation: number): Promise<{ name: string; email: string }> => {
    if (botId === undefined) {
      const out = (await deps.github.request(installation, "GET", `users/${encodeURIComponent(botName)}`)) as
        | { id?: unknown }
        | undefined;
      if (typeof out?.id !== "number") throw new Error(`GitHub returned no user id for ${botName}`);
      botId = out.id;
    }
    return { name: botName, email: `${botId}+${botName}@users.noreply.github.com` };
  };
  const gitAuth = async (installation: number): Promise<GitAuth> => ({
    token: await deps.github.installationToken(installation),
    ...(await botIdentity(installation)),
  });
  // One GitHub token per worker ticket, held in memory only, reused until near its
  // expiry and revoked when the ticket ends. Never shared between tickets and
  // never written down: a restart loses the handle (see `endWorker`).
  const held = new Map<string, Promise<{ token: string; expiresAt: number }>>();
  const workerGitAuth = async (installation: number, repo: string, ticketId: string): Promise<GitAuth> => {
    const identity = await botIdentity(installation);
    const current = held.get(ticketId);
    if (current) {
      const t = await current.catch(() => undefined);
      if (t && t.expiresAt - WORKER_TOKEN_MARGIN_MS > deps.clock()) return { token: t.token, ...identity };
      held.delete(ticketId);
      if (t) await deps.github.revokeInstallationToken(t.token).catch(logAndIgnore("worker token rotate"));
    }
    const minted = deps.github.mintWorkerToken(installation, repo);
    held.set(ticketId, minted);
    try {
      return { token: (await minted).token, ...identity };
    } catch (e) {
      held.delete(ticketId);
      throw e;
    }
  };

  /**
   * What stamping a comment means. A role ticket's comment (needs MERGE_GATE_ROLE_TICKETS, a PR number and the declared head sha) goes out
   * with the marker the bot writes; everything else must carry no marker and no sha. A string is the refusal.
   */
  const stampPlan = (
    plan: Extract<ReturnType<typeof planAction>, { ok: true }>,
    req: ActionRequest,
    worker: { id: string; dispatchId: string; role?: VerdictRole } | undefined,
  ): string | { calls: GithubCall[]; row: Pick<VerdictStamp, "ticketId" | "role" | "dispatchId" | "sha"> } | undefined => {
    const body = typeof req.body === "string" ? req.body : "";
    if (MARKER_WORD.test(body)) return "a comment may not contain the bot's verdict marker: the bot writes it, for a role ticket only";
    if (!worker?.role) return req.sha === undefined ? undefined : "sha is only for a role ticket's verdict comment";
    if (deps.roleTickets !== true) return "role tickets are off (MERGE_GATE_ROLE_TICKETS)";
    if (!deps.stamps) return "role tickets are not wired here";
    const sha = typeof req.sha === "string" ? req.sha.trim().toLowerCase() : "";
    if (!/^[0-9a-f]{40}$/.test(sha)) return "a role ticket's comment must declare the full 40-hex head sha it judged (--sha)";
    const marker = { role: worker.role, ticketId: worker.id, dispatchId: worker.dispatchId, sha };
    return {
      calls: plan.calls.map((c) => ({ ...c, body: { body: stampBody(body, marker) } })),
      row: marker,
    };
  };

  /**
   * A turn ticket the bot will not resolve is refused with an audit row of its own (bug #107: a worker whose helper sent the
   * inherited turn ticket instead of its own file left no row at all, so the refusal read like a revoked worker ticket). The row
   * names what was asked and why it was refused, never the ticket, a part of it or a file path; a failed write never changes the
   * refusal. The hint is static: an Orca worker acts with its own ticket file.
   */
  const resolveTurn = (ticket: string, req: Omit<ActionRequest, "ticket">): ReturnType<GithubActionDeps["resolve"]> => {
    try {
      return deps.resolve(ticket);
    } catch (e) {
      const reason = errText(e);
      try {
        deps.audit.add(
          {
            slackUserId: "turn-ticket",
            command: "github-app",
            args: [...[req.action, req.repo, req.number].map(word).filter(Boolean), "turn-ticket=refused"].join(" "),
            channelId: "",
            ok: false,
            result: reason.slice(0, 300),
          },
          deps.clock(),
        );
      } catch {
        // an audit failure never changes the refusal
      }
      throw new Error(`${reason} (an Orca worker acts with its own worker ticket: export JARVIS_RUN_TICKET_FILE=<the path in its brief>)`);
    }
  };

  return {
    endWorker: async (ticketId) => {
      const p = held.get(ticketId);
      held.delete(ticketId);
      const t = await p?.catch(() => undefined);
      if (t) await deps.github.revokeInstallationToken(t.token);
    },
    run: async ({ ticket, ...req }) => {
      if (!ticket.trim()) throw new Error("no ticket - acting as the app only works from inside a turn");
      // A worker ticket is checked against what will RUN (the plan's action and
      // repo, not the raw request), and every outcome is audited with its
      // dispatch and a short id, never the token.
      const plan = planAction(req);
      const asWorker = isWorkerToken(ticket);
      // With the gate off the answer is `disabled` for any live ticket of the repo, whatever it grants: a writer minted
      // before the gate existed (or an executer turn) must fall back to the old path, not be locked out. The ticket is
      // still checked (live, bound, this repo) by asking for the grant every live ticket has, a renewal.
      const gateOff = plan.ok && plan.action === "merge-gate" && deps.mergeGate?.enabled !== true;
      const call = gateOff && plan.ok ? { action: RENEW_ACTION, repo: plan.repo } : plan.ok ? { action: plan.action, repo: plan.repo } : { action: String(req.action), repo: String(req.repo) };
      const worker = asWorker
        ? (deps.resolveWorker?.(ticket, call) ?? {
            ok: false as const,
            reason: "unknown" as const,
            message: "worker tickets are not accepted here",
          })
        : undefined;
      const ctx = worker?.ok ? worker : worker ? { actor: worker.actor ?? "worker-ticket", channel: worker.channel ?? "" } : resolveTurn(ticket, req);
      const role = worker?.ok ? worker.role : undefined;
      const tag = worker ? ` worker=${worker.dispatchId ?? "unbound"} t=${worker.id ?? "?"}${role ? ` role=${role}` : ""}` : "";
      // only a TURN ticket may carry a role of its own (the owner's playground): a worker ticket's `role` is its verdict role, not a standing
      const user = ticketUser(deps.users.get(ctx.actor), asWorker ? undefined : (ctx as { role?: string }).role);
      const log = (ok: boolean, result: string): void =>
        deps.audit.add(
          {
            slackUserId: ctx.actor,
            command: "github-app",
            args: `${String(req.action)} ${describe(req)}${tag}`.trim(),
            channelId: ctx.channel,
            ok,
            result: result.slice(0, 300),
          },
          deps.clock(),
        );
      const refuse = (message: string): never => {
        log(false, message);
        throw new Error(message);
      };

      if (worker && !worker.ok) refuse(worker.message);
      if (!user) refuse("whoever asked is not on the access list");
      if (!plan.ok) return refuse(plan.error);
      // With the gate on the bot merges only through it: a raw `pr-merge` would skip every rule (checks, review, verify).
      if (plan.action === "pr-merge" && deps.mergeGate?.enabled) return refuse("with MERGE_GATE on the bot merges only through merge-gate (bin/merge-when-green.sh): a raw pr-merge is refused");
      // Each action is its own grant, read from the stored role of whoever the ticket runs as. A worker ticket
      // is checked against its minter's role on every redeem, so demoting the minter stops the worker at once.
      const book = deps.roles ?? DEFAULT_BOOK;
      // A worker outlives the turn, so it keeps working (and renewing) only while its minter may still mint one.
      if (worker?.ok && user && !can(book, user.role, commandPerm("worker-ticket"))) refuse("a worker ticket only works while whoever minted it still holds the worker-ticket grant");
      if (user) {
        const perm = permissionFor(plan.action, purposeOf(req));
        const allowed = perm && !gateOff ? can(book, user.role, perm) : mayActAsApp(book, user.role);
        if (!allowed) refuse(deniedMessage(book, user.role, plan.action, purposeOf(req)));
      }
      const owner = plan.repo.split("/")[0] ?? "";
      if (!isAllowedOwner(owner, deps.allowedOwners)) {
        return refuse(`${owner} is not in GITHUB_APP_ALLOWED_OWNERS, so the app will not act there`);
      }

      if (plan.action === RENEW_ACTION) {
        // Not a GitHub call: the worker extends its own ticket. Only a worker ticket has one, and
        // `resolveWorker` already refused it if it is not live, bound, or for this repo.
        if (!worker?.ok || !deps.renewWorker) return refuse("only a worker can renew its own ticket, and only with its worker ticket");
        const asked = typeof req.ttl === "string" && req.ttl.trim() ? parseTtl(req.ttl) : WORKER_TTL_DEFAULT_MS;
        if (asked === undefined) return refuse("ttl wants a duration like 3h or 90m");
        const renewed = deps.renewWorker(ticket, asked);
        if (!renewed.ok) return refuse(renewed.error);
        const summary = renewalSummary(renewed, deps.clock());
        log(true, summary);
        return { github: { renewed: { id: renewed.id, expiresAt: renewed.expiresAt, ttlMs: renewed.ttlMs, clamped: renewed.clamped, capped: renewed.capped, message: summary } } };
      }

      if (gateOff) {
        log(true, "merge-gate disabled");
        return { number: Number(req.number), github: { decision: "disabled", reasons: ["the bot's merge gate is off (MERGE_GATE)"], sha: String(req.sha).trim() } };
      }
      try {
        const installation = await deps.github.installationOfRepo(plan.repo);
        if (plan.action === "git-auth") {
          // The token goes back to the helper only; the audit row never has it.
          // A worker's token is its own: one repo, git's permissions only, revoked with the ticket.
          // Only a role holding `github:push` is handed a token: without it a role gets the bot identity, so it commits as the app but cannot push with it.
          // A worker ticket follows the same rule (its minter must hold `github:push`) and also needs the `git-auth`/`push` word on the mint; without either it gets the identity only.
          const mayPush = !!user && can(book, user.role, githubPerm("push"));
          const auth = worker?.ok
            ? worker.push && mayPush
              ? await workerGitAuth(installation, plan.repo, worker.id)
              : { token: "", ...(await botIdentity(installation)) }
            : user && !mayPush
              ? { token: "", ...(await botIdentity(installation)) }
              : await gitAuth(installation);
          log(true, `git-auth ${plan.repo}`);
          return { github: auth };
        }
        if (plan.action === "merge-gate") {
          // The decision is the bot's, made here with the app's token; the caller gets the verdict, never the token.
          const outcome = await runMergeGate(
            { enabled: false, requiredChecks: [], attesters: [], ...deps.mergeGate, botLogin: botName },
            (method, path, body) => deps.github.request(installation, method, path, body),
            plan.repo,
            Number(req.number),
            String(req.sha).trim(),
            { stamps: deps.stamps?.ofPr, ...(worker?.ok && worker.dispatchId ? { writerDispatch: worker.dispatchId } : {}) },
          );
          log(outcome.decision === "merged", `merge-gate ${outcome.decision}${"reasons" in outcome ? `: ${outcome.reasons.join("; ")}` : ""}`);
          return { number: Number(req.number), github: outcome };
        }
        // A verdict is stamped by the bot, never by its writer: a body carrying the marker's opening is refused for every caller (prose that only mentions the name is fine), and only a role ticket's comment gets one.
        const stamp = plan.action === "comment" ? stampPlan(plan, req, worker?.ok ? worker : undefined) : undefined;
        if (typeof stamp === "string") return refuse(stamp);
        const outs: unknown[] = [];
        for (const c of stamp ? stamp.calls : plan.calls) outs.push(await deps.github.request(installation, c.method, c.path, c.body));
        if (stamp) {
          const commentId = Number((outs[0] as { id?: unknown } | undefined)?.id);
          if (Number.isInteger(commentId)) {
            try {
              // Hash what GitHub says it stored (the POST's answer), else what was sent.
              const posted = (outs[0] as { body?: unknown }).body;
              const sent = (stamp.calls[0]?.body as { body?: string } | undefined)?.body ?? "";
              deps.stamps?.add({ repo: plan.repo, number: Number(req.number), commentId, ...stamp.row, kind: kindOf(String(req.body)), createdAt: deps.clock(), bodyHash: bodyHashOf(typeof posted === "string" ? posted : sent) });
            } catch (e) {
              // The comment is posted without its audit row: the gate refuses a verdict-shaped comment with a stamp it has no row for.
              logAndIgnore("record verdict stamp")(e);
            }
          }
        }
        const out = outs.length === 1 ? outs[0] : outs;
        const summary = summarize(out);
        log(true, summary.url ?? `${plan.action} ok`);
        const threadTs = worker?.ok ? worker.threadTs : "threadTs" in ctx ? ctx.threadTs : undefined;
        if (plan.action === "pr-create" && summary.url && threadTs && ctx.channel) {
          try {
            deps.onPrCreated?.({ url: summary.url, channelId: ctx.channel, threadTs });
          } catch (e) {
            logAndIgnore("record PR thread")(e);
          }
        }
        return { ...summary, github: out ?? null };
      } catch (e) {
        log(false, errText(e));
        throw e;
      }
    },
  };
};
