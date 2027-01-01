/**
 * The status message of one turn and the agent-session state that goes with it, shared by the two kinds of turn:
 * a message a person typed (`handler.ts`, whose answer streams) and a turn the bot started itself (`runTurn`: a
 * watch hand-back, `tell`, an Orca question, a nudge), whose answer is posted at the end and never streamed.
 *
 * The first post of the status message puts the thread's agent session in `processing`, which is what makes Slack
 * draw its stop button. A turn that streams gets that from the stream too; a turn that only runs tools, and every
 * bot-started turn, gets it only from here. `settled` must be awaited before the session is idled, so the
 * `processing` call can never land after the idle one.
 */
import { SET_SESSION_STATUS } from "../../domain/agentSession.ts";
import { createLabelPicker } from "../../domain/thinkingLabels.ts";
import type { LlmStreamSink } from "../../application/ports.ts";
import type { RunRegistry } from "../../application/runRegistry.ts";
import type { TurnStatusPort } from "../../application/turnRunner.ts";
import { ignoreQuietly } from "../../application/ignoredError.ts";
import type { StatusMessageRepo } from "../db/statusMessageRepo.ts";
import { idleSession, type SlackClient } from "./appShared.ts";
import { createStatusMessage, type StatusMessage } from "./statusMessage.ts";
import type { TurnSource } from "../../domain/statusSteps.ts";
import { createSlackStream } from "./stream.ts";

export type TurnStatusClient = Pick<SlackClient, "chat" | "apiCall">;

export type TurnStatusOptions = {
  client: TurnStatusClient;
  channelId: string;
  /** Without a thread there is no agent session: the message is still shown, the session is left alone. */
  threadTs?: string;
  label: () => string;
  /** What started the turn, shown in the status message's footer (`processing message from watch…`). */
  source?: TurnSource;
  statusMessages?: Pick<StatusMessageRepo, "add" | "remove">;
  deleteDelayMs?: number;
  minIntervalMs?: number;
  log: (msg: string) => void;
};

export type TurnStatus = {
  status: StatusMessage;
  /** True once the status message is up and the session was put in `processing`. */
  readonly busy: boolean;
  /** Resolves once the `processing` call (if any) has landed or failed. */
  settled: () => Promise<void>;
};

/** One turn's status message, wired to a Slack client: posting it puts the session in `processing` (once). */
export const createTurnStatus = (o: TurnStatusOptions): TurnStatus | undefined => {
  const post = o.client.chat.postMessage;
  // A client without the method (a test fake) shows no status message.
  if (!post) return undefined;
  let busy = false;
  let busyCall: Promise<unknown> | undefined;
  const status = createStatusMessage({
    label: o.label,
    ...(o.source ? { source: o.source } : {}),
    api: {
      post: async (view) => {
        const res = (await post({
          channel: o.channelId,
          ...(o.threadTs ? { thread_ts: o.threadTs } : {}),
          text: view.text,
          blocks: view.blocks,
        })) as { ts?: string } | undefined;
        if (res?.ts && o.threadTs && !busy) {
          busy = true;
          // Best effort: a workspace without the method simply has no button during tool-only phases.
          busyCall = o.client
            .apiCall?.(SET_SESSION_STATUS, { channel_id: o.channelId, thread_ts: o.threadTs, status: "processing" })
            .catch(ignoreQuietly("mark session processing"));
        }
        return res?.ts;
      },
      update: (ts, view) => o.client.chat.update({ channel: o.channelId, ts, text: view.text, blocks: view.blocks }),
      remove: (ts) => o.client.chat.delete?.({ channel: o.channelId, ts }) ?? Promise.resolve(),
    },
    ...(o.statusMessages
      ? {
          store: {
            add: (ts: string, at: number) => o.statusMessages?.add(o.channelId, ts, at),
            remove: (ts: string) => o.statusMessages?.remove(o.channelId, ts),
          },
        }
      : {}),
    ...(o.deleteDelayMs !== undefined ? { deleteDelayMs: o.deleteDelayMs } : {}),
    ...(o.minIntervalMs !== undefined ? { minIntervalMs: o.minIntervalMs } : {}),
    log: o.log,
  });
  return {
    status,
    get busy() {
      return busy;
    },
    settled: async () => {
      await busyCall;
    },
  };
};

/**
 * Put the session back to idle after a turn that marked it `processing` and whose run is over: through the run
 * registry when there is one (it idles only when nothing else is live in the thread, a queued turn included), else
 * directly.
 */
export const releaseSession = async (
  client: TurnStatusClient,
  runs: Pick<RunRegistry, "sessionMayIdle"> | undefined,
  channelId: string,
  threadTs: string,
  log: (msg: string) => void,
): Promise<void> => {
  if (runs) runs.sessionMayIdle(channelId, threadTs);
  else await idleSession(client, channelId, threadTs, log);
};

/** A stream that must never open: the answer of a bot-started turn is posted at the end, as before. */
const neverOpens = () => {
  throw new Error("a bot-started turn never streams its answer");
};

/**
 * The status port of `runTurn` (`application/turnRunner.ts`): per turn, a status message showing its tool steps
 * (the same grouping, hidden actions and log pointers as a typed turn, because it is the same stream sink with its
 * answer text held back) and the agent session in `processing` while it runs, so Slack draws the stop button.
 * `end` lands the message's final state and idles the session. Nothing when live updates are off.
 */
export const createBotTurnStatus = (d: {
  client: TurnStatusClient;
  runs?: Pick<RunRegistry, "sessionMayIdle">;
  statusMessages?: Pick<StatusMessageRepo, "add" | "remove">;
  labels: () => readonly string[];
  streamUpdates: boolean;
  deleteDelayMs?: number;
  minIntervalMs?: number;
  log: (msg: string) => void;
}): TurnStatusPort => ({ channelId, threadTs, source }) => {
  if (!d.streamUpdates) return undefined;
  const turn = createTurnStatus({
    client: d.client,
    channelId,
    threadTs,
    label: createLabelPicker(d.labels),
    ...(source ? { source } : {}),
    ...(d.statusMessages ? { statusMessages: d.statusMessages } : {}),
    ...(d.deleteDelayMs !== undefined ? { deleteDelayMs: d.deleteDelayMs } : {}),
    ...(d.minIntervalMs !== undefined ? { minIntervalMs: d.minIntervalMs } : {}),
    log: d.log,
  });
  if (!turn) return undefined;
  // Text is always held back (`bufferText`), so the stream itself is never opened.
  const sink: LlmStreamSink = createSlackStream(neverOpens, d.log, { status: turn.status, bufferText: () => true }).sink;
  let ended = false;
  return {
    sink,
    end: async ({ discard }) => {
      if (ended) return;
      ended = true;
      await turn.status.end({ discard });
      await turn.settled();
      if (turn.busy) await releaseSession(d.client, d.runs, channelId, threadTs, d.log);
    },
  };
};
