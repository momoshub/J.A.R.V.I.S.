// @feature instant reply watch | a thread waiting with `watch reply` continues the moment the answer is posted, muted thread or not | more: docs/agents/watches-loops-reminders.md | find: wait for answer, notify, response, someone replied
/**
 * The Slack event half of `watch reply`.
 *
 * A reply watch used to be polled only: `bin/slack-wait.sh` read the thread every minute, so an answer waited up to a minute
 * for the turn that was waiting for it, and a watch armed after a fire missed whatever landed in between. The bot hears every
 * message in its channels anyway, so a message in a thread with a waiting reply watch fires that watch at once. The poll stays
 * as the fallback for an event Slack never delivered or one lost to a restart.
 *
 * It runs BEFORE the mute check and before any decision about whether the bot answers the message: a muted thread is one the
 * bot does not talk in, and the watch on it is still owed its answer. Firing goes through the watcher's one settle, so the
 * event and the poll that both saw the same reply hand the thread one turn.
 */
import { replyEventHit, replyFiredOutput, type ReplyEvent } from "../domain/watch.ts";
import type { Watch, WatchRepo } from "../infrastructure/db/watchRepo.ts";
import { logAndIgnore } from "./ignoredError.ts";

export type ReplyWatchDeps = {
  watches: Pick<WatchRepo, "waitingReply">;
  /** The watcher's `fireNow`: false when the watch had already ended. */
  fire: (w: Watch, output: string) => boolean;
  /** The bot's own user id; unknown means the event path stays out of it (the poll still fires) rather than risk firing on the bot's own post. */
  botUserId: () => Promise<string | undefined>;
  /** The bot's own `bot_id`, so a post carrying no `user` is still recognised as its own. */
  botId?: () => Promise<string | undefined>;
  log?: (msg: string) => void;
};

/** Handle one `message` event; resolves to how many watches it fired. Never throws: it must not get in the way of the message itself. */
export const createReplyWatchEvent = (deps: ReplyWatchDeps) => async (m: ReplyEvent & { readonly channel: string }): Promise<number> => {
  try {
    // A top-level message, an edit or a message nobody threaded is not a reply to anything a watch waits on.
    if (!m.thread_ts || m.thread_ts === m.ts) return 0;
    const waiting = deps.watches.waitingReply(m.channel, m.thread_ts);
    if (waiting.length === 0) return 0;
    const me = await deps.botUserId().catch(logAndIgnore("bot user id lookup"));
    if (!me) return 0;
    const botId = await deps.botId?.().catch(logAndIgnore("bot id lookup"));
    let fired = 0;
    for (const w of waiting) {
      if (!replyEventHit(w, m, [me, botId])) continue;
      if (deps.fire(w, replyFiredOutput(m))) {
        fired++;
        deps.log?.(`watch ${w.id} fired by the reply event in ${m.channel} thread ${m.thread_ts}`);
      }
    }
    return fired;
  } catch (e) {
    deps.log?.(`reply watch event failed: ${e instanceof Error ? e.message : String(e)}`);
    return 0;
  }
};
