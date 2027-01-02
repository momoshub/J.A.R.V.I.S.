/** Everyday chat commands: vitals, ping, whoami, model, ask, btw, forget, snub. */

import { buildSystemPrompt } from "../../domain/personality.ts";
import { trendOf } from "../../domain/systemStatus.ts";
import { systemReport } from "../../domain/systemBlocks.ts";
import { summarizeOrca } from "../../domain/orcaStatus.ts";
import { blockKitReply } from "../../domain/blockKit.ts";
import { noTools, type ToolPolicy } from "../../domain/toolPolicy.ts";
import { btwRules } from "../../domain/btwPrompt.ts";
import { buildContextWindow } from "../../domain/conversation.ts";
import { DEFAULT_SNUB_REPLY, formatSnubbed, parseSnubbed } from "../../domain/snub.ts";
import { modelKey, SETTING_KEYS } from "../../infrastructure/db/settingsRepo.ts";
import { AGENT_MODEL_KINDS, DEFAULT_AGENT_MODELS, agentModelKindOf, agentModelsOf } from "../../domain/agentModels.ts";
import { type CommandDef, type Context, roleOf, botNameOf, recordsOf } from "./shared.ts";
import { PERM } from "../../domain/permissions.ts";
import { roleNames } from "../../domain/rolePolicy.ts";
import { OWNER_RANK, OWNER_ROLE } from "../../domain/roles.ts";

/**
 * A side question has no tools and is told to answer in two sentences, so it
 * is over in seconds. A minute is already generous, and the point of the
 * command is that it comes back while the real work is still going.
 */
const BTW_TIMEOUT_MS = 90_000;

/** How much of the thread a side question is shown. Context, not a transcript. */
const BTW_WINDOW = 12;

/** `<#C123|name>` or a bare channel id, as a channel argument can arrive either way. */
const channelRefOf = (token?: string): string | undefined => {
  const m = token?.match(/^<#([A-Z0-9]+)(?:\|[^>]*)?>$/);
  if (m?.[1]) return m[1];
  return token && /^[CDG][A-Z0-9]+$/.test(token) ? token : undefined;
};

/** `model refresh [family]` and `model rollback <family>`: the model catalog by hand. Neither asks the brain. */
const modelCatalogCommand = async ({ deps, args, prefix, can }: Context, what: "refresh" | "rollback"): Promise<string> => {
  if (!can(PERM.manageSettings)) return "You are not allowed to change a model.";
  const catalog = deps.modelCatalog;
  if (!catalog?.enabled) return "The model catalog is off here (`MODEL_CATALOG`), so an alias means what the claude CLI says.";
  const family = (args[1] ?? "").toLowerCase();
  const row = catalog.rows().find((r) => r.family === family);
  const families = catalog.rows().map((r) => `\`${r.family}\``).join(", ") || "none yet";
  if (args.length > 2 || (family && !row) || (what === "rollback" && !family)) {
    return `Which model family? \`${prefix} model ${what} ${what === "refresh" ? "[family]" : "<family>"}\`. I know: ${families}.`;
  }
  if (what === "rollback") {
    const done = catalog.rollback(family);
    return done
      ? `\`${family}\` is back on \`${done.to}\` from the next turn, and \`${done.from}\` is not picked again by itself. \`${prefix} model refresh ${family}\` lifts that.`
      : `There is no earlier model to go back to for \`${family}\`.`;
  }
  if (family) catalog.unblock(family);
  const { moves, error } = await catalog.refresh();
  const now = catalog.rows().map((r) => `- \`${r.family}\`: \`${r.id}\`${r.blocked ? ` (\`${r.blocked}\` was rolled back)` : ""}`);
  return [
    moves.length ? moves.map((m) => `\`${m.family}\` moved to \`${m.to}\`.`).join(" ") : "Nothing newer.",
    ...now,
    ...(error ? [`Not everything worked: ${error}`] : []),
  ].join("\n");
};

export const CHAT_COMMANDS: readonly CommandDef[] = [
  {
    name: "sys",
    aliases: ["vitals"],
    // Host metrics describe the machine the bot runs on, which is somebody's
    // actual computer. `ping` is the one anybody can ask.
    minRole: "admin",
    usage: "",
    summary: "how the host, I and Orca are doing, and whether anything is abnormal",
    run: async ({ deps }) => {
      if (!deps.system) return "I cannot read the system from here.";
      // Read together: the Orca read is bounded by its own deadline and never
      // throws, so a slow or missing Orca costs its section, not the reply.
      const [reading, orca] = await Promise.all([deps.system.read(), deps.orca?.read()]);
      const report = systemReport(reading, {
        botName: botNameOf(deps),
        trend: trendOf(deps.system.history()),
        ...(orca ? { orca: summarizeOrca(orca, deps.clock()) } : {}),
      });
      return blockKitReply(report.text, report.blocks);
    },
  },
  {
    name: "ping",
    trivial: true,
    // The brain pings to check itself; a pong in the thread is pure noise. A person typing it still sees the answer.
    quiet: true,
    minRole: "pal",
    usage: "",
    summary: "check I am awake",
    run: () => "pong 🏓 still here, at your service.",
  },
  {
    name: "whoami",
    trivial: true,
    // Asked by the brain to work out who it is talking to. A person typing it still sees the answer.
    quiet: true,
    minRole: "pal",
    usage: "",
    summary: "show your access level",
    run: ({ actor, roles, prefix }) => {
      const role = roles.get(actor.role);
      const detail = role
        ? `${role.description ? ` ${role.description}` : ""} (rank ${role.rank === OWNER_RANK ? "highest" : role.rank}, ${actor.role === OWNER_ROLE ? "every permission" : `${role.grants.length} permissions - \`${prefix} role show ${role.name}\` lists them`})`
        : " (that role no longer exists, so you hold nothing)";
      return `You are <@${actor.slackId}>, role: *${actor.role}*.${detail}`;
    },
  },
  {
    name: "model",
    trivial: true,
    aliases: ["status"],
    minRole: "pal",
    usage: "[role|subagent|worker|plan|loop|reviewer|here|#channel] [name|default] | refresh [family] | rollback <family>",
    summary: "show my brain and model; admins set one per role, channel, or for subagents, Orca workers, reviewers, planning and loop fires, look for newer models (`refresh`) or go back to the one before (`rollback`)",
    run: (ctx) => {
      const { deps, channelId, args, prefix } = ctx;
      const roles = roleNames(ctx.roles);
      const info = deps.botInfo?.();
      if (!info) return "Model info is unavailable.";
      const get = (key: string) => deps.settings?.get(key)?.trim() || undefined;

      // What is being set: a role, this channel, or a named one.
      const first = (args[0] ?? "").toLowerCase();
      const role = roleOf(ctx.roles, first);
      if (!role && (first === "refresh" || first === "rollback")) return modelCatalogCommand(ctx, first);
      const kind = role ? undefined : agentModelKindOf(first);
      const channel =
        role || kind || !first
          ? undefined
          : first === "here" || first === "channel"
            ? channelId
            : channelRefOf(args[0]);
      if (!role && !kind && !channel && first) {
        return `A role, an agent kind or a channel, please: \`${prefix} model <${[...roles, ...AGENT_MODEL_KINDS].join("|")}|here|#channel> [name|default]\``;
      }

      const key = role ? modelKey(role) : kind ? modelKey(kind) : modelKey(`channel:${channel}`);
      const label = role ? `*${role}*` : kind ? `*${kind}*` : `<#${channel}>`;

      if (!role && !kind && !channel) {
        const named = (m: string): string => {
          const id = deps.modelCatalog?.resolve(m) ?? m;
          return id === m ? `\`${m}\`` : `\`${m}\` (now \`${id}\`)`;
        };
        const overrides = [
          ...roles.map((r) => [`*${r}*`, get(modelKey(r))] as const),
          [`this channel`, get(modelKey(`channel:${channelId}`))] as const,
        ].filter(([, m]) => m);
        const extra = overrides.length ? `\n${overrides.map(([l, m]) => `- ${l}: ${named(m ?? "")}`).join("\n")}` : "";
        const agents = agentModelsOf((k) => get(modelKey(k)));
        const handoff = AGENT_MODEL_KINDS.map((k) => `${k} ${named(agents[k])}`).join(", ");
        return `I am *${info.botName}*, running on \`${info.model}\`.${extra}\nHanded-off work: ${handoff}.`;
      }

      if (args.length === 1) {
        const own = get(key);
        const fallback = kind ? DEFAULT_AGENT_MODELS[kind] : info.model;
        return own ? `${label} runs on \`${own}\`.` : `${label} uses the default, \`${fallback}\`.`;
      }
      if (!ctx.can(PERM.manageSettings)) return "You are not allowed to change a model.";

      const name = (args[1] ?? "").trim();
      if (name === "default" || name === "reset") {
        deps.settings?.set(key, "");
        return `${label} is back on the default model.`;
      }
      // A model name is one token; taking the first word of a sentence would
      // quietly pin something nobody asked for.
      if (args.length > 2 || !/^[\w.:-]+$/.test(name)) {
        return `Which model? \`${prefix} model ${role ?? kind ?? "here"} <name|default>\``;
      }
      deps.settings?.set(key, name);
      return `${label} now runs on \`${name}\`.${channel ? " That beats any role model here." : ""}`;
    },
  },
  {
    name: "ask",
    minRole: "pal",
    usage: "<question>",
    summary: "ask me something in one shot",
    run: async ({ deps, actor, channelId, rest, prefix, threadTs, fromBrainRun }) => {
      const question = rest.trim();
      if (!question) return `Ask me something: \`${prefix} ask <question>\``;
      if (!deps.llm) return "My brain is not wired up right now.";
      const ctx = deps.promptContext?.(channelId) ?? { learnings: [] };
      const system = buildSystemPrompt({ botName: ctx.botName, base: ctx.base, learnings: ctx.learnings, slackExtraMethods: ctx.slackExtraMethods, featuresPage: deps.featuresPage });
      const reply = await deps.llm.complete({
        system,
        messages: [{ role: "user", content: question }],
        assistantName: ctx.botName,
        policy: deps.toolPolicy?.(actor.role, channelId),
        bill: { actor: actor.slackId, kind: "ask", channel: channelId, threadTs, ...(fromBrainRun ? {} : { ownMessage: true as const }) },
      });
      return reply.trim() || "I do not have anything useful to add there.";
    },
  },
  {
    name: "btw",
    aliases: ["side"],
    minRole: "pal",
    usage: "<question>",
    summary: "a quick side question - answered without disturbing the work in this thread",
    run: async ({ deps, actor, channelId, threadTs, rest, prefix, fromBrainRun }) => {
      const question = rest.trim();
      if (!question) return `What is the side question? \`${prefix} btw <question>\``;
      if (!deps.llm) return "My brain is not wired up right now.";
      const ctx = deps.promptContext?.(channelId) ?? { learnings: [] };
      // Read the thread, do NOT join it: stored history, never the session.
      // Resuming would put the aside into the context the real work runs in,
      // which is the one thing this command exists to avoid.
      const history = threadTs
        ? deps.messages.recentForThread(channelId, threadTs, BTW_WINDOW)
        : deps.messages.recentForChannel(channelId, BTW_WINDOW);
      const system =
        buildSystemPrompt({ botName: ctx.botName, base: ctx.base, learnings: ctx.learnings, slackExtraMethods: ctx.slackExtraMethods }) + btwRules();
      // No tools, by DENIAL. An allow-list pre-approves what is on it and does
      // not refuse what is off it (measured), so an empty allow-list would be
      // no restriction at all - and the running turn shares this machine.
      const sandboxCwd = deps.sandboxCwd;
      const policy: ToolPolicy = {
        skipPermissions: false,
        disallowedTools: deps.noTools ?? noTools([]),
        timeoutMs: BTW_TIMEOUT_MS,
        ...(sandboxCwd ? { cwd: sandboxCwd } : {}),
      };
      const reply = await deps.llm.complete({
        system,
        messages: [
          ...buildContextWindow(history, BTW_WINDOW),
          { role: "user" as const, content: question, speakerId: actor.slackId },
        ],
        assistantName: ctx.botName,
        policy,
        bill: { actor: actor.slackId, kind: "btw", channel: channelId, threadTs, ...(fromBrainRun ? {} : { ownMessage: true as const }) },
      });
      // Nothing is appended to `messages` on the way out, so the thread's next
      // real turn never sees this exchange in its unseen turns.
      return reply.trim() || "Nothing useful to add on that one.";
    },
  },
  {
    name: "forget",
    // Wipes the channel for everyone in it, not just the asker.
    minRole: "executer",
    destructive: true,
    usage: "",
    summary: "wipe my memory of this channel",
    run: ({ deps, channelId }) => {
      const removed = deps.messages.clearChannel(channelId);
      return removed > 0 ? `Forgotten. Wiped ${removed} turns from this channel.` : "Nothing to forget here.";
    },
  },
  {
    name: "snub",
    minRole: "admin",
    usage: "[@user] | off <@user> | reply <what to tell them> | list",
    summary: "turn someone away for good, so their asking stops reaching the deciders",
    run: ({ deps, args, rest, prefix }) => {
      if (!deps.settings) return "I have nowhere to keep that right now.";
      const current = parseSnubbed(deps.settings.get(SETTING_KEYS.snubbed));
      const sub = (args[0] ?? "").toLowerCase();

      if (!sub || sub === "list") {
        const line = deps.settings.get(SETTING_KEYS.snubReply)?.trim() || DEFAULT_SNUB_REPLY;
        return current.length === 0
          ? `Nobody is snubbed. \`${prefix} snub @user\` to add one.`
          : `${current.map((id) => `- <@${id}>`).join("\n")}\n\nthey are told: _${line}_`;
      }

      if (sub === "reply") {
        const line = rest.slice(rest.indexOf(args[0] ?? "") + (args[0] ?? "").length).trim();
        if (!line) return `What should they be told? \`${prefix} snub reply <line>\``;
        deps.settings.set(SETTING_KEYS.snubReply, line);
        return `they will be told: _${line}_`;
      }

      const off = sub === "off" || sub === "remove" || sub === "un";
      const who = parseSnubbed(off ? (args[1] ?? "") : (args[0] ?? ""))[0];
      if (!who) return `Which person? \`${prefix} snub ${off ? "off " : ""}@user\``;

      if (off) {
        if (!current.includes(who)) return "they were not snubbed.";
        deps.settings.set(SETTING_KEYS.snubbed, formatSnubbed(current.filter((id) => id !== who)));
        return `<@${who}> can ask again.`;
      }
      // Snubbing someone on the allowlist would be a contradiction: they are
      // already in, and the snub only ever answers a REQUEST for access.
      if (recordsOf(deps).get(who)) return `<@${who}> is already on the list - \`${prefix} kick\` is what you want.`;
      if (current.includes(who)) return "they are already snubbed.";
      deps.settings.set(SETTING_KEYS.snubbed, formatSnubbed([...current, who]));
      return `<@${who}> will be turned away without troubling anyone 😏`;
    },
  },
];
