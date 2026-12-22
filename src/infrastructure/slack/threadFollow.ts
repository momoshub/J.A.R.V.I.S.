/**
 * Thread following helpers: the cached lookup of a thread's author and
 * participants, and the auto-follow of a thread that is one person and the bot.
 */
import { startsAutoFollow } from "../../domain/threadFollow.ts";
import { ignoreQuietly } from "../../application/ignoredError.ts";
import type { ListenerContext, SlackClient } from "./appShared.ts";

/** Who wrote a thread's parent, who is in it, and the auto-follow of a one-on-one thread. */
export const createThreadFollow = ({ deps, log }: Pick<ListenerContext, "deps" | "log">) => {
  /**
   * Who wrote a thread's parent, and who has written in it, cached per thread.
   *
   * One lookup answers both: the parent message carries `reply_users`. The
   * author cannot change, but the participants can, so an entry only lives
   * for a short while - long enough that a busy thread does not spend a Slack
   * call on every line, short enough that a second person joining ends a
   * one-on-one within seconds.
   */
  type ThreadInfo = { author?: string; participants: string[]; at: number };
  const threadInfos = new Map<string, ThreadInfo>();
  const THREAD_INFO_TTL_MS = 30_000;
  const threadInfo = async (client: SlackClient, channel: string, threadTs: string): Promise<ThreadInfo> => {
    const key = `${channel}:${threadTs}`;
    const cached = threadInfos.get(key);
    if (cached && Date.now() - cached.at < THREAD_INFO_TTL_MS) return cached;
    let info: ThreadInfo = { participants: [], at: Date.now() };
    try {
      const res = (await (client as unknown as {
        conversations: {
          replies: (a: unknown) => Promise<{ messages?: { user?: string; reply_users?: string[] }[] }>;
        };
      }).conversations.replies({ channel, ts: threadTs, limit: 1 })) ?? {};
      const parent = res.messages?.[0];
      const participants = [...(parent?.user ? [parent.user] : []), ...(parent?.reply_users ?? [])];
      info = { author: parent?.user, participants, at: Date.now() };
    } catch (err) {
      // Cannot see the thread: treat it as not ours and stay quiet, but say
      // so - a lookup that fails reads exactly like a thread that is not ours.
      log(`thread lookup failed channel=${channel} thread=${threadTs}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Cached either way, including the failure - retrying on every message in
    // a thread we cannot read is a loop, not a recovery.
    threadInfos.delete(key);
    threadInfos.set(key, info);
    if (threadInfos.size > 500) {
      const oldest = threadInfos.keys().next().value;
      if (oldest) threadInfos.delete(oldest);
    }
    return info;
  };

  /**
   * A thread that is just one person and the bot is followed for good, so it
   * keeps answering untagged after others join. Checked as a tagged message
   * comes in, before the bot has even replied; an earlier "off" wins.
   */
  const autoFollow = async (client: SlackClient, channel: string, threadTs: string, author: string): Promise<void> => {
    const follows = deps.follows;
    if (!follows || channel.startsWith("D")) return;
    if (follows.isFollowed(channel, threadTs) || follows.isOptedOut(channel, threadTs)) return;
    const me = await deps.slack?.botUserId().catch(ignoreQuietly("bot user id lookup"));
    if (!me) return;
    const info = await threadInfo(client, channel, threadTs);
    if (!startsAutoFollow({ participants: info.participants, author, botUserId: me })) return;
    if (follows.autoAdd(channel, threadTs, author, deps.clock())) {
      log(`follow auto channel=${channel} thread=${threadTs} user=${author}: one-on-one`);
    }
  };

  return { threadInfo, autoFollow };
};
