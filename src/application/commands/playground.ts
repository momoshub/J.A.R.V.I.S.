/** `playground`: the owner's try-out of the container sandbox, per thread. The rules are in domain/playground.ts. */

import {
  defaultPlaygroundRole,
  parsePlayground,
  playgroundHelpText,
  playgroundOffText,
  playgroundOnText,
  playgroundRoleRefusal,
  playgroundStatusText,
} from "../../domain/playground.ts";
import { roleNamesWith } from "../../domain/roles.ts";
import { type CommandDef } from "./shared.ts";

export const PLAYGROUND_COMMANDS: readonly CommandDef[] = [
  {
    name: "playground",
    // The owner's alone: it decides which of the owner's turns leave the host, and for how long.
    minRole: "owner",
    ownHelp: true,
    usage: "on [--ttl 2h] [--as <role>] | off | status | help",
    summary: "owner only: run my turns in THIS thread inside the container sandbox, as a non-owner role, for a limited time",
    run: async ({ deps, actor, args, prefix, threadTs, channelId, roles }) => {
      const parsed = parsePlayground(args);
      if (parsed.kind === "help") return playgroundHelpText(prefix);
      // Owner by role AND by id: a contained turn's commands run under a role of its own and an id no owner check matches, but say so plainly.
      if (actor.role !== "owner" || actor.slackId !== deps.ownerSlackId) {
        return `\`playground\` is the owner's: it needs *${roleNamesWith(roles, "command:playground")}* access. You are *${actor.role}*. Nothing changed.`;
      }
      const port = deps.playground;
      if (!port) return "The playground is not available here (no database to keep it in). Nothing changed.";
      if (parsed.kind === "error") return `${parsed.message}\n\`${prefix} playground help\``;
      const now = deps.clock();

      if (parsed.kind === "status") {
        const here = threadTs ? port.active(channelId, threadTs, now) : undefined;
        return playgroundStatusText(here, !!threadTs, now, port.list(now));
      }
      if (!threadTs) return `Run it inside the thread you want as the playground: a playground is one thread. \`${prefix} playground help\``;

      if (parsed.kind === "off") return port.stop(channelId, threadTs, now) ? playgroundOffText() : "This thread was not a playground.";

      // on: the role first (a refusal never switches anything on), then the container (it must be really there).
      const role = parsed.role ?? defaultPlaygroundRole(roles);
      if (!role) return "There is no ordinary role to run the playground as. Nothing was switched on.";
      const roleWhy = playgroundRoleRefusal(roles, role);
      if (roleWhy) return `${roleWhy} Nothing was switched on.`;
      const containerWhy = await port.ready();
      if (containerWhy) return `Not switched on: ${containerWhy} A playground turn never runs on the host as if it were contained.`;
      const entry = { channelId, threadTs, role, startedBy: actor.slackId, startedAt: now, expiresAt: now + parsed.ttlMs };
      port.start(entry);
      return playgroundOnText(entry, prefix, now);
    },
  },
];
