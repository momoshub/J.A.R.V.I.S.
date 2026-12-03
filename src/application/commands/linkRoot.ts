import type { MessageRef } from "../../domain/slackLinks.ts";
import type { CommandDeps } from "./shared.ts";

/**
 * The thread root a pasted message link belongs to. A link to a REPLY names the reply's own ts, and carries the root in `thread_ts`
 * only when it was copied with it; without that the reply's ts is not a thread at all, and a turn started there would escape every
 * per-thread rule (the owner's playground included). So Slack is asked which thread the message is in, and its answer wins over the
 * link's own `thread_ts`. When Slack cannot say, the link's `thread_ts` or the message's own ts is the root, as before, EXCEPT while
 * any playground is live in that channel: then the link is refused, because the thread it names could be the playground's.
 */
export const linkThreadRoot = async (
  deps: Pick<CommandDeps, "slack" | "playground" | "clock">,
  link: string,
  ref: MessageRef,
): Promise<{ readonly root: string } | { readonly refusal: string }> => {
  const given = link.match(/[?&]thread_ts=(\d+\.\d+)/)?.[1];
  const found = await deps.slack?.threadRoot?.(ref.channel, ref.ts).catch(() => undefined);
  if (found) return { root: found };
  const playgroundHere = (deps.playground?.list(deps.clock()) ?? []).some((e) => e.channelId.toUpperCase() === ref.channel.toUpperCase());
  if (playgroundHere) return { refusal: "I cannot tell which thread that link is in, and a playground is live in that channel. Paste the link of the thread's first message." };
  return { root: given ?? ref.ts };
};
