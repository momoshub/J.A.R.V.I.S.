/**
 * What each turn did that picks its thread back up later: started an Orca worker, posted a `jv:` question.
 *
 * The stall guard (`domain/stallGuard.ts`) reads it when a hand-back turn ends. Keyed by the turn's run ticket, like
 * `selfPosts`, because a watch hand-back, `tell` and commands run in the same thread under tickets of their own. Fed by the
 * turn's shell observer (`handleMessage`) and by the Slack proxy; taken (read and cleared) by `handleMessage` when the turn
 * returns. In memory: a restart ends every turn anyway, and a turn that threw is dropped by the TTL or the size cap.
 */
import { hasKitElement, NO_ACTS, startsWorker, type TurnActs } from "../domain/stallGuard.ts";
import type { Clock } from "./ports.ts";

/** Longer than any turn the bot allows: the backstop for a turn that never reached its take. */
export const TURN_ACTS_TTL_MS = 3 * 60 * 60_000;
/** Turns remembered at once; the oldest goes first. */
export const TURN_ACTS_MAX_TURNS = 500;

export type TurnActsRecorder = {
  /** A shell command the turn is about to run. */
  noteCommand: (turn: string | undefined, command: string) => void;
  /** A `chat.*` call the proxy made into the turn's own thread (its `thread_ts`), with the params it sent. */
  notePost: (turn: string | undefined, params: Readonly<Record<string, string>>) => void;
  /** What the turn did, and forget it. */
  take: (turn: string) => TurnActs;
};

type Entry = { readonly acts: TurnActs; readonly at: number };

export const createTurnActs = (clock: Clock = () => Date.now()): TurnActsRecorder => {
  const byTurn = new Map<string, Entry>();
  const live = (turn: string): TurnActs => {
    const e = byTurn.get(turn);
    return e && clock() - e.at < TURN_ACTS_TTL_MS ? e.acts : NO_ACTS;
  };
  const put = (turn: string, acts: TurnActs): void => {
    byTurn.delete(turn);
    byTurn.set(turn, { acts, at: clock() });
    for (const oldest of byTurn.keys()) {
      if (byTurn.size <= TURN_ACTS_MAX_TURNS) break;
      byTurn.delete(oldest);
    }
  };
  return {
    noteCommand: (turn, command) => {
      if (turn && startsWorker(command)) put(turn, { ...live(turn), workerStarted: true });
    },
    notePost: (turn, params) => {
      if (turn && hasKitElement(params.blocks)) put(turn, { ...live(turn), buttons: true });
    },
    take: (turn) => {
      const acts = live(turn);
      byTurn.delete(turn);
      return acts;
    },
  };
};
