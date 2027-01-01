/**
 * The single reply renderer's Slack side (issue #265, step 1; `RENDERER_V2`): runs the actions `domain/replyRender.ts`
 * planned, in order, on a narrow client. It decides nothing beyond one call's fallbacks: an edit Slack refuses as
 * blocks is sent again as words, then as sections; a post falls back to the words, the sections, then bare text; a
 * message that is gone is never touched again (its `orElse` runs, a delete of it is not an error).
 */
import { classifySlackError, type MessageBody, type RenderAction, type RenderBody } from "../../domain/replyRender.ts";
import type { ClosingOutcome } from "../../domain/selfPost.ts";

/** What the renderer calls. The caller binds it to one channel and thread: every post goes into the turn's thread. */
export type RenderClient = {
  update: (ts: string, body: MessageBody) => Promise<unknown>;
  remove: (ts: string) => Promise<unknown>;
  post: (body: MessageBody) => Promise<unknown>;
  /** Put the footer under the turn's own post; never throws (it logs its own failures). */
  footOwnPost: (ts: string) => Promise<void>;
};

const errMsg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/** An edit, retried with each fallback that still carries blocks while Slack refuses them (a text-only edit keeps the old blocks on screen). */
const edit = async (client: RenderClient, ts: string, body: RenderBody, log: (m: string) => void): Promise<void> => {
  const tries = [body.primary, ...body.fallbacks.filter((b) => b.blocks !== undefined)];
  for (const [n, b] of tries.entries()) {
    try {
      await client.update(ts, b);
      return;
    } catch (e) {
      if (classifySlackError(e) !== "refused" || n === tries.length - 1) throw e;
      log(`rewrite refused, retrying as words: ${errMsg(e)}`);
    }
  }
};

/** A post, falling back on any failure so the words always land. */
const post = async (client: RenderClient, body: RenderBody): Promise<void> => {
  const tries = [body.primary, ...body.fallbacks];
  for (const [n, b] of tries.entries()) {
    try {
      await client.post(b);
      return;
    } catch (e) {
      if (n === tries.length - 1) throw e;
    }
  }
};

/**
 * Run a plan's actions. Answers the closing outcome the last `outcome` action set (undefined when none ran), so a
 * fallback path is logged as what really happened.
 */
export const runRender = async (client: RenderClient, actions: readonly RenderAction[], log: (m: string) => void): Promise<ClosingOutcome | undefined> => {
  let outcome: ClosingOutcome | undefined;
  const run = async (list: readonly RenderAction[]): Promise<void> => {
    for (const a of list) {
      if (a.kind === "outcome") {
        outcome = a.outcome;
        continue;
      }
      if (a.kind === "footOwnPost") {
        await client.footOwnPost(a.ts);
        continue;
      }
      if (a.kind === "delete") {
        await client.remove(a.ts).catch((e: unknown) => {
          // already gone is what a delete wanted
          if (classifySlackError(e) !== "gone") log(`delete of stream message failed: ${errMsg(e)}`);
        });
        continue;
      }
      if (a.kind === "post") {
        await post(client, a.body).catch((e: unknown) => log(`reply post failed: ${errMsg(e)}`));
        continue;
      }
      const landed = await edit(client, a.ts, a.body, log)
        .then(() => true)
        .catch((e: unknown) => {
          log(`rewrite of ${a.ts} failed (${classifySlackError(e)}): ${errMsg(e)}`);
          return false;
        });
      await run((landed ? a.then : a.orElse) ?? []);
    }
  };
  await run(actions);
  return outcome;
};
