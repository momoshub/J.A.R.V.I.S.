/** `review-ping`: the channels a watch set in the owner's turn may post a one-line review ping into by default. See domain/writeTargets.ts. */
import { MAX_WRITE_TARGETS, parseReviewPingChannels } from "../../domain/writeTargets.ts";
import { isChannelId } from "../../domain/slackLinks.ts";
import { SETTING_KEYS } from "../../infrastructure/db/settingsRepo.ts";
import { type CommandDef } from "./shared.ts";

export const REVIEW_PING_COMMANDS: readonly CommandDef[] = [
  {
    name: "review-ping",
    // It widens where a fired watch may write, so it is the owner's call, like `slack-methods`.
    minRole: "owner",
    ownHelp: true,
    usage: "list | add <channel id> | remove <channel id> | help",
    summary: "list, add or remove the channels a watch set in your own turn may post a one-line review ping into without --to; owner only",
    run: async ({ deps, args, prefix, fromBrainRun }) => {
      const usage = `\`${prefix} review-ping list | add <channel id> | remove <channel id>\``;
      const help = `${usage}
Channels a watch you set in your own turn may post ONE thing into when it fires, with no \`--to\`: a single \`chat.postMessage\` whose text is exactly \`<@USERID> review <github pr url>\` (the url may be \`<url|label>\`). Anything else there is refused. The list starts empty (setting \`review_ping_channels\`). Only a line you type changes it: when I run commands for a turn, \`add\` and \`remove\` are refused. A watch keeps the channels it was set with.`;
      const first = (args[0] ?? "list").toLowerCase();
      if (first === "help" || first === "?") return help;
      if (!deps.settings) return "Settings are not available, so the list cannot be changed.";
      const current = parseReviewPingChannels(deps.settings.get(SETTING_KEYS.reviewPingChannels));
      const save = (next: readonly string[]): void => {
        if (next.length) deps.settings?.set(SETTING_KEYS.reviewPingChannels, next.join(","));
        else deps.settings?.remove(SETTING_KEYS.reviewPingChannels);
      };
      if (first === "list") return current.length ? `Review-ping channels: ${current.map((c) => `<#${c}>`).join(", ")}` : "No review-ping channels: a watch needs `--to` to post anywhere.";
      // A turn reads untrusted text: letting it widen where a watch may write would make the grant advisory.
      if ((first === "add" || first === "remove") && fromBrainRun) {
        return `I do not change this list myself: a turn that reads untrusted text must not widen where a watch may write. Type the \`${prefix} review-ping ${first}\` line yourself.`;
      }
      const id = (args[1] ?? "").replace(/^<#|[|>].*$/g, "");
      if (first === "add") {
        if (!isChannelId(id)) return `Give a channel id (\`C...\`): ${usage}`;
        if (current.includes(id)) return `<#${id}> is already a review-ping channel.`;
        if (current.length >= MAX_WRITE_TARGETS) return `At most ${MAX_WRITE_TARGETS} review-ping channels.`;
        save([...current, id]);
        return `Added <#${id}>: a watch you set in your own turn from now on may post a one-line review ping there.`;
      }
      if (first === "remove") {
        if (!current.includes(id)) return `<#${id}> is not a review-ping channel. \`${prefix} review-ping list\` shows them.`;
        save(current.filter((c) => c !== id));
        return `Removed <#${id}>. Watches already set keep the channels they were set with.`;
      }
      return `I do not know \`${first}\`. ${usage}`;
    },
  },
];
