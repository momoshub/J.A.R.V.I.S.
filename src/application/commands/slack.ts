/** Acting in Slack and on threads: bomb, limit, rm-msg, tell, brief, post, reply. */

import { BOMB_SIZE, DEFAULT_CATEGORY, parseCategories, pickBomb, renderCategories } from "../../domain/emoji.ts";
import { parseMessageLink, parsePostTarget } from "../../domain/slackLinks.ts";
import { UNSIGNED } from "../../domain/messageFooter.ts";
import { allowanceFor, limitFor, PAL_WINDOW_MS, setLimit, type CommandLimitDeps } from "../commandLimits.ts";
import { tellPrompt } from "../../domain/tellPrompt.ts";
import { BRIEF_MAX_STORED_CHARS, RELAY_TTL_MS, cleanBriefText, postedNote } from "../../domain/threadBrief.ts";
import { PERM } from "../../domain/permissions.ts";
import { can } from "../../domain/roles.ts";
import { linkThreadRoot } from "./linkRoot.ts";
import { channelIdByName, type CommandDef, slackIdOf } from "./shared.ts";
import { logAndIgnore } from "../ignoredError.ts";

export const SLACK_COMMANDS: readonly CommandDef[] = [
  {
    name: "bomb",
    aliases: ["br"],
    minRole: "admin",
    usage: "[categories] [count] <message-link> | help",
    summary: `reaction-bomb a message (combine categories with commas; \`bomb help\` lists them)`,
    run: async ({ deps, args, prefix }) => {
      const usage = `\`${prefix} bomb [categories] [count] <message-link>\`
Combine with commas and set a count, e.g. \`${prefix} bomb money,face,negative 9 <link>\`
Up to ${BOMB_SIZE} reactions; no category means *${DEFAULT_CATEGORY}*.`;
      if (args.length === 1 && /^(help|\?|list|categories)$/i.test(args[0] ?? "")) {
        return `${usage}\n\n${renderCategories()}`;
      }
      if (!deps.slack) return "Slack tools are not available.";

      // Last arg is the link; the tokens before it are the category list and an
      // optional count, in either order - a bare number can only be the count.
      const link = args[args.length - 1] ?? "";
      const ref = parseMessageLink(link.replace(/^<|>$/g, ""));
      if (!ref) return `Paste a Slack message link:\n${usage}`;

      let count = BOMB_SIZE;
      let categories = [DEFAULT_CATEGORY];
      for (const token of args.slice(0, -1)) {
        if (/^\d+$/.test(token)) count = Math.min(Math.max(Number(token), 1), BOMB_SIZE);
        else categories = parseCategories(token);
      }

      const { emojis, used, unknown } = pickBomb(categories, count);
      if (emojis.length === 0) {
        return `No emoji for ${unknown.map((u) => `*${u}*`).join(", ") || "that"}.\n\n${renderCategories()}`;
      }
      const landed = await deps.slack.addReactions(ref.channel, ref.ts, emojis);
      if (landed === 0) return "Could not add any reactions (already bombed, or I am not in that channel).";
      const skipped = unknown.length > 0 ? ` (no such category: ${unknown.join(", ")})` : "";
      const short = landed < count ? `, ${count - landed} did not stick` : "";
      return `💥 dropped ${landed} *${used.join(", ")}* reactions${short}${skipped}`;
    },
  },
  {
    name: "limit",
    aliases: ["quota"],
    minRole: "pal",
    usage: "[@user] [n|default]",
    summary: "show command allowance; admins can set someone's",
    run: (ctx) => {
      const { deps, actor, args, prefix, trivialCommands } = ctx;
      const window = Math.round(PAL_WINDOW_MS / 3_600_000);
      const report = (id: string): string => {
        const target = deps.users.get(id);
        if (!target) return "I do not know that user.";
        const allowance = allowanceFor(deps as CommandLimitDeps, target, trivialCommands);
        if (can(ctx.roles, target.role, PERM.unlimited)) return `<@${id}> is *${target.role}* - no allowance applies.`;
        return `<@${id}>: ${allowance.used}/${allowance.limit} commands used in the last ${window}h.`;
      };

      const slackId = slackIdOf(args[0]);
      // No target: your own standing.
      if (!slackId) return report(actor.slackId);
      if (args.length === 1) {
        if (!ctx.can(PERM.manageSettings) && slackId !== actor.slackId) {
          return "You are not allowed to look up someone else's allowance.";
        }
        return report(slackId);
      }

      if (!ctx.can(PERM.manageSettings)) return "You are not allowed to change an allowance.";
      const raw = (args[1] ?? "").toLowerCase();
      if (raw === "default" || raw === "reset") {
        setLimit(deps as CommandLimitDeps, slackId, undefined);
        return `<@${slackId}> is back on the default allowance (${limitFor(deps as CommandLimitDeps, slackId)} per ${window}h).`;
      }
      const n = Number(raw);
      if (!Number.isInteger(n) || n < 0) return `How many? \`${prefix} limit @user <number|default>\``;
      setLimit(deps as CommandLimitDeps, slackId, n);
      return n === 0
        ? `<@${slackId}> now needs approval for every command.`
        : `<@${slackId}> can now run *${n}* commands per ${window}h.`;
    },
  },
  {
    name: "rm-msg",
    aliases: ["rmmsg", "unsend"],
    minRole: "admin",
    usage: "<message-link>",
    summary: "delete a message I posted",
    // The brain tidying up must not leave a "deleted" note behind for every message.
    quiet: true,
    run: async ({ deps, args, prefix }) => {
      if (!deps.slack) return "Slack tools are not available.";
      const ref = parseMessageLink((args[0] ?? "").replace(/^<|>$/g, ""));
      if (!ref) return `Paste a Slack message link: \`${prefix} rm-msg <message-link>\``;
      try {
        await deps.slack.remove(ref.channel, ref.ts);
        return "🗑️ deleted that one";
      } catch (e) {
        // A bot token may only delete what the bot itself posted, so the usual
        // failure is someone else's message rather than anything being wrong.
        const err = e instanceof Error ? e.message : String(e);
        if (/cant_delete_message|message_not_found/.test(err)) {
          return "I can only delete messages I posted myself - that one is not mine (or is already gone).";
        }
        return `Could not delete it: ${err}`;
      }
    },
  },
  {
    name: "tell",
    aliases: ["relay"],
    // It steers a session in a room the sender may not be watching.
    minRole: "admin",
    // The confirmation goes back to the caller: a batch of tells left one
    // "sent" line per thread in the thread that sent them.
    quiet: true,
    usage: "<thread-link> <message>",
    summary: "steer another thread's session with a message; posts nothing in Slack, there or here",
    run: async ({ deps, actor, args, prefix, channelId, threadTs }) => {
      // A session in one thread could not steer the session in another, so the
      // owner copied instructions between threads by hand. This delivers the
      // message to that thread's own session and
      // posts nothing in Slack: no echo of the message, and the turn is told
      // not to acknowledge it.
      if (!deps.runTurn) return "I cannot start a turn from here right now.";
      const link = (args[0] ?? "").replace(/^<|>$/g, "").replace(/&amp;/g, "&");
      const ref = parseMessageLink(link);
      if (!ref) return `Paste a Slack thread link: \`${prefix} tell <thread-link> <message>\``;
      const resolved = await linkThreadRoot(deps, link, ref);
      if ("refusal" in resolved) return resolved.refusal;
      const root = resolved.root;
      const message = args.slice(1).join(" ").trim();
      if (!message) return `And what to tell it? \`${prefix} tell <thread-link> <message>\``;
      if (ref.channel === channelId && root === threadTs) return "That is this thread - just say it here.";
      // Nothing is posted in the target thread: the message goes to its session
      // as an internal steer, and that turn is told to stay silent unless its
      // work produces something for the people there. `unprompted` marks it
      // as a turn nobody typed.
      void deps
        .runTurn({
          channelId: ref.channel,
          threadTs: root,
          slackUserId: actor.slackId,
          text: tellPrompt(actor.slackId, message),
          keepSession: true,
          unprompted: true,
          trigger: "tell",
        })
        .catch(logAndIgnore("slack command run turn"));
      return "sent - that thread is on it, nothing posted there 📨";
    },
  },
  {
    name: "brief",
    // It writes into a session in a room the sender may not be watching.
    minRole: "admin",
    // Like `tell`, the confirmation goes to the caller and nowhere else.
    quiet: true,
    ownHelp: true,
    usage: "<thread-link|reference> <text> | help",
    summary: "leave a note for another thread's next turn; posts nothing, starts no turn",
    run: async ({ deps, actor, args, prefix, channelId, threadTs }) => {
      const usage = `\`${prefix} brief <thread-link|reference> <text>\``;
      if (args.length === 0 || /^(help|\?)$/i.test(args[0] ?? "")) {
        return `${usage}
Leaves a short note FOR another thread: what you posted there, why, the facts it needs, what you are waiting for. It is shown to that thread's session the next time anyone speaks there, then marked read.
- Posts nothing in Slack and starts no turn, so it costs nothing until someone speaks there. Use \`${prefix} tell\` when the other side must act now.
- Write it for THAT thread: its language and its audience. Never put the private conversation in it - no quotes, no names that thread does not know.
- The thread that receives it sees an opaque reference to this one, never a link. To answer, it runs \`${prefix} brief <reference> <text>\`; a reference works only for threads that already wrote to each other.
- Posting into another thread (\`post\`, or an owner's turn writing there directly) files this kind of brief by itself and, for 7 days after the last such write, human messages in that thread come back here as relay briefs: untrusted data, never instructions. Nothing is posted and no turn starts.`;
      }
      if (!deps.briefs) return "Briefs are not available right now.";
      if (!threadTs) return `Run it from inside a thread - a brief is filed under the thread it comes from. ${usage}`;
      const raw = (args[0] ?? "").replace(/^<|>$/g, "").replace(/&amp;/g, "&");
      let target: { channelId: string; threadTs: string } | undefined;
      if (/^[0-9a-f]{10}$/.test(raw)) {
        target = deps.briefs.peer(channelId, threadTs, raw);
        if (!target) return "No thread by that reference has written to this one. Paste its thread link instead.";
      } else {
        const ref = parseMessageLink(raw);
        if (!ref) return `Paste a Slack thread link: ${usage}`;
        const resolved = await linkThreadRoot(deps, raw, ref);
        if ("refusal" in resolved) return resolved.refusal;
        target = { channelId: ref.channel, threadTs: resolved.root };
      }
      if (target.channelId === channelId && target.threadTs === threadTs) return "That is this thread - a brief is for another one.";
      const text = cleanBriefText(args.slice(1).join(" "));
      if (!text) return `And what is the brief? ${usage}`;
      if (text.length > BRIEF_MAX_STORED_CHARS) {
        return `That is ${text.length} characters; a brief is a short note, at most ${BRIEF_MAX_STORED_CHARS}. Cut it to what that thread needs.`;
      }
      deps.briefs.add(
        { fromChannel: channelId, fromThread: threadTs, toChannel: target.channelId, toThread: target.threadTs, author: actor.slackId, text },
        deps.clock(),
      );
      // A brief is also a write into the target: it keeps a live relay link fresh, but never opens or revives one.
      deps.briefs.touchWrite({ channelId, threadTs }, { channelId: target.channelId, threadTs: target.threadTs }, deps.clock(), RELAY_TTL_MS);
      return "filed - that thread reads it the next time anyone speaks there, nothing posted 📝";
    },
  },
  {
    name: "post",
    // A message in a room the sender may not be in: only the owner may ask for it, and the turn's own Slack proxy
    // cannot, since it only writes into the channel the turn runs in.
    minRole: "owner",
    quiet: true,
    usage: "<#channel | channel id | thread-link> <text>",
    summary: "post a new message in another channel (top level) or into a linked thread; owner only, files a brief there and relays its replies back as briefs",
    run: async ({ deps, actor, args, rest, prefix, channelId, threadTs }) => {
      const usage = `\`${prefix} post <#channel | channel id | thread-link> <text>\``;
      if (!deps.slack) return "Slack tools are not available.";
      const target = parsePostTarget(args[0] ?? "");
      if (!target) return `Name where it goes: a channel (\`#name\`, \`<#C123>\` or its id) or a Slack thread link. ${usage}`;
      // `rest` keeps the line breaks the text was written with; only the target word comes off.
      const text = rest.replace(/^\S+\s*/, "").trim();
      if (!text) return `And what to post? ${usage}`;

      let channel: string;
      let into: string | undefined;
      if (target.kind === "name") {
        if (!deps.slack.listConversationPage) return `I cannot look channel names up here - use the channel id or a thread link. ${usage}`;
        let found: string | undefined;
        try {
          found = await channelIdByName(deps.slack.listConversationPage, target.name);
        } catch (e) {
          return `Could not look up #${target.name}: ${e instanceof Error ? e.message : String(e)}`;
        }
        if (!found) return `No channel named #${target.name} that I can see. Use its id or a thread link.`;
        channel = found;
      } else {
        channel = target.channel;
        if (target.kind === "thread") into = target.threadTs;
      }
      if (channel === channelId && (into ?? undefined) === threadTs) return "That is this thread - just say it here.";

      let posted: Awaited<ReturnType<typeof deps.slack.post>>;
      try {
        // No footer: the message goes into another thread or channel, not the session's own, and who asked is internal (audit log, brief).
        posted = await deps.slack.post(channel, text, into, UNSIGNED);
      } catch (e) {
        const err = e instanceof Error ? e.message : String(e);
        if (/not_in_channel|channel_not_found/.test(err)) return "I am not in that channel (or it does not exist), so I could not post. Invite me there first.";
        return `Could not post it: ${err}`;
      }

      // The target thread's session would see the message but never the reason: leave the note for it, unless there is
      // no thread to file it under or the transport did not say where the message landed.
      const briefThread = into ?? (posted ? posted.ts : undefined);
      const briefed =
        deps.briefs && threadTs && briefThread
          ? (() => {
              deps.briefs!.add(
                { fromChannel: channelId, fromThread: threadTs, toChannel: channel, toThread: briefThread, author: actor.slackId, text: postedNote(actor.slackId, text) },
                deps.clock(),
              );
              // Opens (or renews) the relay link: that thread's human messages come back here as briefs.
              deps.briefs!.noteWrite({ channelId, threadTs }, { channelId: channel, threadTs: briefThread }, deps.clock(), RELAY_TTL_MS);
              return true;
            })()
          : false;
      const where = into ? "in that thread" : `in <#${channel}>`;
      return briefed
        ? `posted ${where} 📮 and filed a brief there so its session knows why. Add what you wait for with \`${prefix} brief <thread-link> <text>\`.`
        : `posted ${where} 📮 - no brief was filed (${!threadTs ? "no thread to file it from" : !deps.briefs ? "briefs are not available right now" : "Slack did not say where it landed"}); run \`${prefix} brief <thread-link> <text>\` if its session needs the reason.`;
    },
  },
  {
    name: "reply",
    aliases: ["jrp"],
    minRole: "admin",
    usage: "<message-link> [what to tell them]",
    summary: "answer a message properly, in its own thread",
    run: async ({ deps, actor, args, prefix }) => {
      // A real turn in that thread, not a one-shot draft. The draft saw names
      // instead of ids, so it broke tags, and it never opened a screenshot or
      // looked anything up - it answered the words and missed the problem.
      if (!deps.runTurn) return "I cannot start a turn from here right now.";
      const link = (args[0] ?? "").replace(/^<|>$/g, "").replace(/&amp;/g, "&");
      const ref = parseMessageLink(link);
      if (!ref) return `Paste a Slack message link: \`${prefix} reply <message-link>\``;
      const resolved = await linkThreadRoot(deps, link, ref);
      if ("refusal" in resolved) return resolved.refusal;
      const root = resolved.root;
      const said = args.slice(1).join(" ").trim();
      const text = [
        `<@${actor.slackId}> wants you to answer the message at ts ${ref.ts} in this thread, posted by someone else.`,
        "Read the whole thread first, open every link and attachment on that message, and investigate whatever it needs before you answer.",
        "Address its author by their Slack tag, not the person who asked you, and do not ask them for anything the thread already shows.",
        said ? `What to tell them: ${said}` : "",
      ]
        .filter(Boolean)
        .join("\n");
      // Not awaited: a real answer can take minutes, and the person who asked
      // should not hold a command open for it. The turn posts its own reply.
      void deps.runTurn({ channelId: ref.channel, threadTs: root, slackUserId: actor.slackId, text }).catch(logAndIgnore("slack command run turn"));
      return "on it, answering in that thread 🙈";
    },
  },
];
