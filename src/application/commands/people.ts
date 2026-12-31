/** Who may talk to the bot and what they spend: spend, worker-cost, users, add, remove, promote, demote. */

import { validateRemoval, validateRoleChange } from "../../domain/access.ts";
import type { UserRole } from "../../domain/types.ts";
import { highestRole, lowestRole } from "../../domain/roles.ts";
import { defaultRoleOf } from "../roles.ts";
import { spendReport } from "../../domain/spendReport.ts";
import { workerCostReport } from "../workerCost.ts";
import { humanDuration } from "../../domain/watch.ts";
import { COMMIT_IDENTITY, parseRenewArgs, parseWorkerTicketArgs, WORKER_LIFETIME_MAX_MS, WORKER_TTL_MAX_MS } from "../../domain/workerTicket.ts";
import { renewalSummary } from "../workerTickets.ts";
import { type Context, type CommandDef, slackIdOf, roleOf, parseWindow, recordsOf } from "./shared.ts";
import { logAndIgnore } from "../ignoredError.ts";

const changeRole = (ctx: Context, slackId: string, next: UserRole, requireExisting: boolean): string => {
  const records = recordsOf(ctx.deps);
  const target = records.get(slackId);
  if (requireExisting && !target) return "I do not know that user - add them first.";
  const err = validateRoleChange(ctx.roles, ctx.actor.role, target?.role, next, slackId === ctx.deps.ownerSlackId);
  if (err) return err;
  if (target) records.setRole(slackId, next);
  else
    records.upsert({
      slackId,
      role: next,
      displayName: "",
      addedBy: ctx.actor.slackId,
      createdAt: ctx.deps.clock(),
    });
  return `Done. <@${slackId}> is now *${next}*.`;
};

export const PEOPLE_COMMANDS: readonly CommandDef[] = [
  {
    name: "spend",
    aliases: ["cost", "tokens"],
    // It names people and what they cost, which is nobody's business at pal
    // level, and it describes the bill for somebody's own account.
    minRole: "admin",
    usage: "[hours|7d]",
    summary: "what the model has cost, by person and by command",
    // Asked by the brain, it relays the numbers itself: posted straight into
    // the thread it lands before the brain can shape it the way it was asked.
    quiet: true,
    run: async ({ deps, args }) => {
      if (!deps.usage) return "I am not recording what runs cost right now.";
      const windowMs = parseWindow(args[0]) ?? 24 * 60 * 60_000;
      const since = deps.clock() - windowMs;
      const byUser = deps.usage.byUser(since, 15);
      // Names, never tags: a cost report that pings everyone on it is a
      // report nobody asked to be notified of. People who spent but are no
      // longer on the list are looked up in Slack rather than tagged.
      const names = new Map(
        deps.users
          .list()
          .filter((u) => u.displayName)
          .map((u) => [u.slackId, u.displayName] as const),
      );
      const missing = byUser.map((u) => u.key).filter((k) => k && !names.has(k));
      if (missing.length > 0 && deps.slack) {
        const found = await deps.slack.resolveNames(missing).catch(logAndIgnore("resolve slack names", {} as Record<string, string>));
        for (const [id, name] of Object.entries(found)) if (name) names.set(id, name);
      }
      return spendReport(
        deps.usage.totals(since),
        byUser,
        deps.usage.byKind(since, 15),
        windowMs,
        names,
        deps.usage.byTurnKind(since),
      );
    },
  },
  {
    name: "worker-cost",
    aliases: ["wcost"],
    // Like spend: what somebody's account was billed at list price.
    minRole: "admin",
    usage: "<ctx_...|run_...>",
    summary: "tokens and list-price cost of an Orca worker (dispatch id) or a whole Run",
    quiet: true,
    run: async ({ deps, args, prefix }) => {
      if (!deps.workerUsage) return "I cannot read Orca workers' usage here.";
      const target = args[0] ?? "";
      if (!target) return `\`${prefix} worker-cost <ctx_...|run_...>\``;
      return workerCostReport(target, deps.workerUsage, deps.clock());
    },
  },
  {
    name: "worker-ticket",
    aliases: ["wticket"],
    // The `command:worker-ticket` grant (admin and up as seeded). The minter's own `github:*` grants are re-checked on every redeem, so a ticket can never carry more than its minter holds.
    minRole: "admin",
    usage: "<owner/repo> <ctx_...|pending> [push|labels-add|reviewers-request|merge-gate ... | role:reviewer|role:verifier] [--ttl 3h] | bind <id> <ctx_...> | revoke <id|ctx_...> | renew <id|ctx_...> [--ttl 3h]",
    summary: "mint a scoped GitHub App ticket for an Orca worker (one repo, the default writer actions pr-create/comment/pr-edit/git-commit plus any opt-ins named, hours, revoked when it ends; `renew` extends one, 24h at most; `role:<r>` is a comment-only verdict ticket whose comments the bot stamps)",
    // The token goes back to the brain and nowhere else.
    quiet: true,
    run: ({ deps, actor, args, prefix, fromBrainRun, channelId, threadTs }) => {
      const tickets = deps.workerTickets;
      if (!tickets) return "I cannot mint worker tickets here.";
      const sub = (args[0] ?? "").toLowerCase();

      if (sub === "bind") {
        const [, id = "", dispatch = ""] = args;
        if (!id || !/^ctx_[A-Za-z0-9_-]+$/.test(dispatch)) return `\`${prefix} worker-ticket bind <id> <ctx_...>\``;
        const r = tickets.bind(id, actor.slackId, dispatch);
        return r.ok ? `Ticket ${id} is bound to ${dispatch}; it now works until that worker ends or its TTL runs out.` : r.error;
      }
      if (sub === "revoke") {
        const target = args[1] ?? "";
        if (!target) return `\`${prefix} worker-ticket revoke <id|ctx_...>\``;
        const n = target.startsWith("ctx_") ? tickets.revoke(target) : tickets.revokeId(target, actor.slackId) ? 1 : 0;
        return n > 0 ? `Revoked ${n} worker ticket${n === 1 ? "" : "s"} for ${target}.` : `No live worker ticket for ${target}.`;
      }

      if (sub === "renew") {
        // Extends only (never grants), up to the absolute lifetime, so it is open to any admin like bind and revoke.
        const parsed = parseRenewArgs(args.slice(1));
        if (!parsed.ok) return `${parsed.error}. \`${prefix} worker-ticket renew <id|ctx_...> [--ttl 3h]\``;
        const now = deps.clock();
        return tickets
          .renew(parsed.target, parsed.ttlMs)
          .map((r) => (r.ok ? `Done: ${renewalSummary(r, now)}.` : `Not renewed: ${r.error}.`))
          .join("\n");
      }

      // Positive gate: only the brain's own run bridge (a turn ticket at /api/commands/run) may mint (bind and revoke only ever narrow, so anyone allowed may use them).
      // A schedule, an errand, the command menu or a typed line has no such marker.
      if (!fromBrainRun) return "I only mint a worker ticket for my own turn, never from a typed line, a schedule or a menu. Ask me for the work and I will mint it myself.";
      const parsed = parseWorkerTicketArgs(args);
      if (!parsed.ok) return `${parsed.error}. \`${prefix} worker-ticket <owner/repo> <ctx_...|pending> [push|labels-add|reviewers-request|merge-gate ...] [--ttl 3h]\` (pr-create, comment, pr-edit and git-commit are always granted; named words add to them)`;
      const { req, clamped } = parsed;
      if (req.role && !deps.roleTickets) return "Role tickets are off: set MERGE_GATE_ROLE_TICKETS=on (see docs/owner-setup.md, \"Verdict identity\") before minting a verdict role.";
      const { id, file } = tickets.issue({
        actor: actor.slackId,
        channel: channelId,
        threadTs,
        repo: req.repo,
        actions: req.actions,
        ttlMs: req.ttlMs,
      });
      const bound = req.dispatchId === "pending" ? undefined : tickets.bind(id, actor.slackId, req.dispatchId);
      if (bound && !bound.ok) {
        tickets.revokeId(id, actor.slackId);
        return bound.error;
      }
      return [
        `JARVIS_RUN_TICKET_FILE=${file}`,
        `Worker ticket ${id} for ${req.repo}: ${req.role ? `comment only, as the ${req.role} (the bot stamps each comment with the role, this ticket, the dispatch and the head sha the worker declares with --sha)` : req.actions.map((a) => (a === COMMIT_IDENTITY ? "git-commit (commit as the app, no push token)" : a === "git-auth" ? "git-auth (push-capable token)" : a)).join(", ")}; good for ${humanDuration(req.ttlMs)}${clamped ? " (capped)" : ""} from ${bound ? "now" : "the bind"}, revoked when the worker ends.`,
        `Renewal: a live worker extends its own ticket with \`bin/github-app.sh ticket-renew <owner/repo> [--ttl 3h]\` (at most ${humanDuration(WORKER_TTL_MAX_MS)} per renewal); after it lapsed an admin runs \`${prefix} worker-ticket renew ${id}\`. A ticket lives ${humanDuration(WORKER_LIFETIME_MAX_MS)} at most from its bind.`,
        bound
          ? `Bound to ${req.dispatchId}.`
          : `Not usable yet: after worker-start prints its dispatch id, run \`${prefix} worker-ticket bind ${id} <ctx_...>\` (pending tickets lapse in 10 minutes).`,
        "The token is in that file (mode 0600), not here. Put ONLY the path in the worker's brief, to export as JARVIS_RUN_TICKET_FILE before bin/github-app.sh; never read or print the file. It cannot run commands, other repos or other actions, and the file is deleted when the worker ends. Commits go out as the app by default (`bin/github-app.sh git <owner/repo> <dir> -- commit ...`: the app's name and email, no token); pushing is not part of it unless the mint named `push`, so the worker pushes with the one-shot human credential.",
      ].join("\n");
    },
  },
  {
    name: "users",
    aliases: ["list"],
    minRole: "admin",
    usage: "",
    summary: "list who I answer to",
    // Like spend: the brain reads it and answers, it is not dropped in the thread.
    quiet: true,
    run: ({ deps }) => {
      const users = recordsOf(deps).list();
      if (users.length === 0) return "Nobody on the list yet, oddly enough.";
      // Names and ids, never tags: listing everyone must not ping everyone.
      // A member hidden by the policy is still listed, marked, so it can be fixed.
      return users
        .map((u) => {
          const off = deps.rawUsers && !deps.users.get(u.slackId) ? " (role switched off)" : "";
          return `- ${u.displayName || "unnamed"} - *${u.role}*${off} \`${u.slackId}\``;
        })
        .join("\n");
    },
  },
  {
    name: "add",
    minRole: "admin",
    usage: "@user [role]",
    summary: "grant access (any role that ranks below yours, custom ones included; default role if none given)",
    run: (ctx) => {
      const slackId = slackIdOf(ctx.args[0]);
      if (!slackId) return `Who? \`${ctx.prefix} add @user [role]\` (\`${ctx.prefix} role list\` shows the roles)`;
      const named = ctx.args[1]?.toLowerCase();
      const next = named ? roleOf(ctx.roles, named) : defaultRoleOf(ctx.roles, ctx.deps.settings);
      if (!next) return named ? `There is no role called *${named}*. \`${ctx.prefix} role list\` shows them.` : "There is no role to give.";
      return changeRole(ctx, slackId, next, false);
    },
  },
  {
    name: "remove",
    aliases: ["kick"],
    minRole: "admin",
    usage: "@user",
    summary: "revoke access",
    run: (ctx) => {
      const slackId = slackIdOf(ctx.args[0]);
      if (!slackId) return `Who? \`${ctx.prefix} remove @user\``;
      const target = recordsOf(ctx.deps).get(slackId);
      if (!target) return "They are not on the list to begin with.";
      const err = validateRemoval(ctx.roles, ctx.actor.role, target.role, slackId === ctx.deps.ownerSlackId);
      if (err) return err;
      recordsOf(ctx.deps).remove(slackId);
      return `Access revoked for <@${slackId}>.`;
    },
  },
  {
    name: "promote",
    minRole: "owner",
    usage: "@user [role]",
    summary: "move someone up: to the named role, else to the highest role below owner",
    run: (ctx) => {
      const slackId = slackIdOf(ctx.args[0]);
      if (!slackId) return `Who? \`${ctx.prefix} promote @user [role]\``;
      const named = ctx.args[1]?.toLowerCase();
      const next = named ? roleOf(ctx.roles, named) : highestRole(ctx.roles)?.name;
      if (!next) return named ? `There is no role called *${named}*. \`${ctx.prefix} role list\` shows them.` : "There is no role to promote to.";
      return changeRole(ctx, slackId, next, true);
    },
  },
  {
    name: "demote",
    minRole: "owner",
    usage: "@user [role]",
    summary: "move someone down: to the named role, else to the lowest-ranked one",
    run: (ctx) => {
      const slackId = slackIdOf(ctx.args[0]);
      if (!slackId) return `Who? \`${ctx.prefix} demote @user [role]\``;
      const named = ctx.args[1]?.toLowerCase();
      const lowest = lowestRole(ctx.roles)?.name;
      const next = named ? roleOf(ctx.roles, named) : lowest;
      if (!next) return named ? `There is no role called *${named}*. \`${ctx.prefix} role list\` shows them.` : "There is no role to demote to.";
      return changeRole(ctx, slackId, next, true);
    },
  },
];
