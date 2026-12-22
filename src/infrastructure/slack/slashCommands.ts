/**
 * Slash commands, routed through the same command registry as the message
 * prefix.
 */
import { respond } from "../../application/respond.ts";
import { slashReply, type ListenerContext, type SlashArgs } from "./appShared.ts";

/** Registers the configured slash command and its shortcuts. */
export const registerSlashCommands = ({ app, config, deps }: ListenerContext): void => {
  // Slash commands, all routed through the same command registry as the message
  // prefix. Register each in the Slack app config. The configured slash command is
  // the general dispatcher; /rv, /br, /jrp are shortcuts to those commands.
  const runSlash =
    (sub: string) =>
    async ({ command, ack, respond: reply }: SlashArgs) => {
      await ack();
      const line = `${sub} ${command.text ?? ""}`.trim();
      const result = await respond(deps, {
        channelId: command.channel_id,
        slackUserId: command.user_id,
        text: `${config.commandPrefix} ${line}`,
        displayName: command.user_name,
        viaSlash: true,
      });
      // An empty reply means the command delivered itself to the user's DM
      // (progress + result), so the slash just acknowledges quietly.
      const text =
        result.kind === "ignored"
          ? "Nothing to do."
          : result.text.trim() || "on it — I'll reply in your DM 📩";
      const ephemeral = slashReply(text);
      // Blocks the response_url refuses still get the words out.
      await reply(ephemeral).catch(() => reply({ response_type: "ephemeral", text: ephemeral.text }));
    };
  app.command(config.slashCommand, runSlash(""));
  app.command("/rv", runSlash("quick-review"));
  app.command("/br", runSlash("bomb"));
  app.command("/jrp", runSlash("reply"));
};
