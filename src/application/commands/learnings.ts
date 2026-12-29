/** Learned facts: learn, learnings, relearn, unlearn. */

import { isBlank } from "../../domain/adapter.ts";
import { commandPerm } from "../../domain/permissions.ts";
import { factOfLine, listedFacts, rememberShown } from "../adapterMemory.ts";
import { FORGET_ARG, forgetByQuery } from "../forgetNote.ts";
import { SIGNATURES } from "../../domain/messageFooter.ts";
import { AGENT_SOURCE, agentApprovalAudit, parseLearnArgs, pendingReply, refusalText, scopeLabel } from "../../domain/learning.ts";
import { decideLearning, proposeLearning, rewordLearning, saveActive } from "../learningApproval.ts";
import { type CommandDef, adapterDepsOf } from "./shared.ts";

/** The notes as `learnings` shows them: each fact a forget can drop carries its `nN`, from the same parser as `listedFacts`. */
const numberedNotes = (notes: string): string => {
  let n = 0;
  return notes
    .split("\n")
    .map((line) => {
      const fact = factOfLine(line);
      if (fact === undefined) return line;
      n += 1;
      return `- n${n} ${fact}`;
    })
    .join("\n");
};

export const LEARNINGS_COMMANDS: readonly CommandDef[] = [
  {
    name: "learn",
    minRole: "executer",
    usage: "<fact>|pending|approve <id> [global|<channel ids>]|reject <id>",
    summary: "teach me a durable fact (the owner's is saved, anyone else's waits for the owner's approval; I approve only inside a turn the owner's own message started, and tell them)",
    run: async ({ deps, actor, rest, prefix, fromBrainRun, ownerTurn, channelId, threadTs, messageTs }) => {
      const la = deps.learningApproval;
      if (!la) return "Learnings are not available.";
      const owner = actor.role === "owner";
      const args = parseLearnArgs(rest);

      // The owner's side of it. A member typing these is refused rather than
      // saving "approve 3" as a fact. So is the brain, except in a turn the
      // owner's own message started (the run ticket's owner bit, set by the bot, never by text): there the owner has
      // allowed it to decide for them, and the owner's DM gets an audit line (below). A watch, a worker, a tell or a
      // loop turn has no such bit and stays refused.
      if (args.kind === "pending") {
        if (!owner) return refusalText("not-owner");
        const waiting = la.learnings.pending();
        if (waiting.length === 0) return "No learnings are waiting for approval.";
        return [
          ...waiting.map((l) => `- #${l.id} (${l.createdBy === AGENT_SOURCE ? "from a turn" : `<@${l.createdBy}>`}${l.scope.length > 0 ? `, ${scopeLabel(l.scope)}` : ""}) ${l.content}`),
          `_\`${prefix} learn approve <id> [global|<channel ids>]\` or \`${prefix} learn reject <id>\`_`,
        ].join("\n");
      }
      if (args.kind === "usage") {
        return owner ? `Which one? \`${prefix} learn ${args.verb} <id>\` (see \`${prefix} learn pending\`)` : refusalText("not-owner");
      }
      if (args.kind === "approve" || args.kind === "reject") {
        if (!owner) return refusalText("not-owner");
        const viaAgent = fromBrainRun;
        if (viaAgent && (!ownerTurn || actor.slackId !== deps.ownerSlackId)) return refusalText("from-turn");
        // The audit line is the guard rail: no way to send it, no approval from a turn.
        if (viaAgent && args.kind === "approve" && !la.slack) return "I cannot DM you the audit line from here, so I did not approve it. Nothing changed.";
        const r = await decideLearning(la, args.id, args.kind, actor.slackId, {
          ...(args.kind === "approve" && args.scope ? { scope: args.scope } : {}),
          ...(viaAgent ? { viaAgent: true } : {}),
        });
        if (r.kind === "refused") return refusalText(r.why, args.id);
        if (r.kind === "failed") return `I could not keep that, so it is still pending:\n${r.violations.map((v) => `- ${v}`).join("\n")}`;
        if (r.kind === "rejected") return `Rejected #${args.id}. It will never be part of my memory.`;
        const nag =
          r.warnings.length > 0
            ? `\n:warning: my always-on memory is over budget - \`${prefix} adapter refine\` will tidy it.`
            : "";
        if (viaAgent) {
          const here = threadTs ?? messageTs;
          const link = here ? await la.slack?.permalink?.(channelId, here).catch(() => undefined) : undefined;
          const sent = await la.slack
            ?.postDm(
              deps.ownerSlackId,
              agentApprovalAudit({ id: args.id, content: r.learning.content, scope: r.learning.scope, ...(link ? { link } : {}), inAdapter: !!la.adapter?.(), prefix }),
              SIGNATURES.learning,
            )
            .catch(() => undefined);
          return `Approved #${args.id} (${scopeLabel(r.learning.scope)}) by me in the owner's own turn and logged.${sent ? " The owner was told in their DM and can take it back." : " The audit DM to the owner did not go out: say so."} I will keep that in mind.${nag}`;
        }
        return `Approved #${args.id} (${scopeLabel(r.learning.scope)}). I will keep that in mind.${nag}`;
      }

      const fact = args.text;
      if (!fact) return `Teach me something: \`${prefix} learn <fact>\``;

      // Only the owner's own typing is saved active. A member's line, and any
      // `learn` the brain runs for itself (even in the owner's turn: the turn
      // may have read something hostile), wait for the owner's approval.
      if (owner && !fromBrainRun) {
        // Teaching stays instant and is never refused for size - the moment
        // "remember this" can fail, people stop telling me things - so the
        // adapter's budget is reported here rather than enforced.
        const saved = saveActive(la, fact, actor.slackId);
        if (!saved.ok) return `I could not keep that:\n${saved.violations.map((v) => `- ${v}`).join("\n")}`;
        const nag =
          saved.warnings.length > 0
            ? `\n:warning: my always-on memory is over budget - \`${prefix} adapter refine\` will tidy it.`
            : "";
        return `Learned it${saved.id === undefined ? "" : ` (#${saved.id})`}. I will keep that in mind.${nag}`;
      }
      const proposed = await proposeLearning(
        la,
        fact,
        fromBrainRun ? AGENT_SOURCE : actor.slackId,
        { channel: channelId, threadTs: threadTs ?? messageTs ?? "", runId: "" },
      );
      return proposed.ok ? pendingReply(proposed.learning.id, prefix) : proposed.error;
    },
  },
  {
    name: "learnings",
    minRole: "executer",
    usage: "",
    summary: "list what I have learned",
    run: ({ deps, actor, prefix, fromBrainRun, can }) => {
      // Only the owner can decide them, so only the owner is told.
      const waiting = actor.role === "owner" ? (deps.learningApproval?.learnings.pending().length ?? 0) : 0;
      const nudge = waiting > 0 ? `\n\n_${waiting} waiting for your approval: \`${prefix} learn pending\`_` : "";
      const a = adapterDepsOf(deps);
      if (a) {
        const adapter = a.store.load();
        // The numbers just shown are the ones a later `forget nN` resolves against. A brain run is
        // not shown to the person (a hidden run posts nothing), so it must never refresh their list:
        // a stale number would then resolve against a list nobody saw.
        if (!fromBrainRun) rememberShown(a, actor.slackId, listedFacts(a));
        // Only point at a door this person can open: `unlearn` needs the adapter grant too.
        const footer = can(commandPerm("adapter"))
          ? `_\`${prefix} adapter forget <number or words>\` drops a note (\`n2\`, or a few words of it); \`${prefix} adapter\` for the sizes_`
          : "_Forgetting a note needs the `adapter` command, which your role does not have._";
        const blocks = [
          isBlank(adapter.policy) ? "" : `*Policy*\n${adapter.policy}`,
          isBlank(adapter.notes) ? "" : `*Notes*\n${numberedNotes(adapter.notes)}`,
          adapter.skills.length === 0
            ? ""
            : `*In depth*\n${adapter.skills.map((sk) => `- ${sk.name}: ${sk.description}`).join("\n")}`,
          adapter.people.size + adapter.channels.size === 0
            ? ""
            : `_plus ${adapter.people.size} people and ${adapter.channels.size} channels I keep separate notes on_`,
        ].filter(Boolean);
        return blocks.length === 0
          ? `I have not learned anything yet.${nudge}`
          : `${blocks.join("\n\n")}\n\n${footer}${nudge}`;
      }
      if (!deps.learnings) return "Learnings are not available.";
      const list = deps.learnings.list();
      if (list.length === 0) return `I have not learned anything yet.${nudge}`;
      return `${list.map((l) => `- #${l.id}${l.scope.length > 0 ? ` (${scopeLabel(l.scope)})` : ""} ${l.content}`).join("\n")}${nudge}`;
    },
  },
  {
    name: "relearn",
    aliases: ["edit-learning"],
    minRole: "executer",
    usage: "<id> <new wording>",
    summary: "reword something I have learned",
    run: async ({ deps, actor, args, rest, prefix, fromBrainRun }) => {
      if (adapterDepsOf(deps)) {
        return `My memory is an adapter now, so there are no learning ids to reword. Teach the new wording with \`${prefix} learn <fact>\`, drop the old one with \`${prefix} adapter forget ${FORGET_ARG}\`, or curate everything with \`${prefix} adapter refine\`.`;
      }
      if (!deps.learnings || !deps.learningApproval) return "Learnings are not available.";
      const id = Number(args[0]);
      if (!Number.isInteger(id)) return `Which one? \`${prefix} relearn <id> <new wording>\` (see \`${prefix} learnings\`)`;
      const content = rest.slice(String(args[0]).length).trim();
      if (!content) return `What should it say? \`${prefix} relearn ${id} <new wording>\``;
      // Any status: the owner may reword one that waits for them before approving it.
      const before = deps.learnings.get(id);
      if (!before) return `I have no learning #${id}. Check \`${prefix} learnings\` or \`${prefix} learn pending\`.`;
      // Rewording is a write like any other: only the owner's own typing keeps it live.
      const r = await rewordLearning(deps.learningApproval, id, content, {
        slackId: fromBrainRun ? "" : actor.slackId,
        owner: actor.role === "owner" && !fromBrainRun,
      });
      if (!r.ok) return r.error;
      return r.pending
        ? `Reworded #${id}, but it is pending again: the owner has to approve the new wording (\`${prefix} learn approve ${id}\`) and until then it is not part of my memory.\n~${before.content}~\n${content}`
        : `Updated #${id}.\n~${before.content}~\n${content}`;
    },
  },
  {
    name: "unlearn",
    minRole: "executer",
    usage: "<id> (with a memory adapter: <nN|words>)",
    summary: "make me forget a learning (with a memory adapter, the same as `adapter forget`)",
    run: (ctx) => {
      const { deps, args, prefix } = ctx;
      const a = adapterDepsOf(deps);
      if (a) {
        // The same door as `adapter forget`, never a lower one: a typed line only,
        // and only for a role that may run `adapter` too.
        if (ctx.fromBrainRun) return "Forgetting a fact is a typed line, not something a turn runs for itself.";
        if (!ctx.can(commandPerm("adapter"))) return `Forgetting a note from my memory needs the \`adapter\` command, which your role does not have.`;
        const typed = ctx.rest.trim();
        if (!typed) return `Which one? \`${prefix} unlearn ${FORGET_ARG}\` (see \`${prefix} learnings\`)`;
        return forgetByQuery(a, typed, ctx.actor.slackId, prefix, "unlearn");
      }
      if (!deps.learnings) return "Learnings are not available.";
      const id = Number(args[0]);
      if (!Number.isInteger(id)) return `Which one? \`${prefix} unlearn <id>\` (see \`${prefix} learnings\`)`;
      deps.learnings.remove(id);
      return `Forgotten learning #${id}.`;
    },
  },
];
