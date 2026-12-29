/** `write-target`: a watch-fired turn asks to post once somewhere its watch was not set to write. See domain/extraWriteTarget.ts. */

import { tokenize } from "../../domain/journey.ts";
import { parseWriteTargetArgs } from "../../domain/extraWriteTarget.ts";
import { type CommandDef } from "./shared.ts";

export const WRITE_TARGET_COMMANDS: readonly CommandDef[] = [
  {
    name: "write-target",
    // Mine alone: refused unless the brain runs it, and then only in a turn a watch the owner set has fired. Not owner-only, so
    // the run bridge's refusal of owner-only commands in a watch-fired turn stays as it is; the checks below are the gate.
    internal: true,
    minRole: "pal",
    usage: '<thread link | <#C..> | channel id> --purpose review|progress "<the exact message>"',
    summary: "in a watch-fired turn: ask to post one message once somewhere the watch was not set to write (approved by the coordinator or put to the owner)",
    run: async ({ deps, actor, channelId, threadTs, messageTs, args, rest, prefix, fromBrainRun, watchGrant, turnKey }) => {
      const owner = deps.ownerSlackId;
      // The same test the Slack ticket applies to a watch's grant: the owner set the watch and the turn runs as them.
      if (!fromBrainRun || !watchGrant || !turnKey || !owner || watchGrant.createdBy !== owner || actor.slackId !== owner) {
        return "`write-target` is only for a turn a watch the owner set has fired. Anywhere else, post where you are, or ask the owner.";
      }
      const coordinator = deps.coordinator;
      if (!coordinator) return deps.coordinatorOff ? "The coordinator is off (COORDINATOR=off), so nobody can approve this. Do not post it; say in one line that it waits for the owner." : "I cannot reach the coordinator right now. Do not post it.";
      if (args.length === 0) return `\`${prefix} write-target ${'<thread link | <#C..> | channel id> --purpose review|progress "<the exact message>"'}\``;
      const read = parseWriteTargetArgs(tokenize(rest));
      if (!read.ok) return `${read.error}. Nothing was asked.`;
      return coordinator.writeTarget({
        turnKey,
        grant: watchGrant,
        target: read.target,
        purpose: read.purpose,
        text: read.text,
        channelId,
        threadTs: threadTs || messageTs || "",
      });
    },
  },
];
