/**
 * The one extra post a watch-fired turn was allowed (`domain/extraWriteTarget.ts`), held per turn, in memory.
 *
 * Keyed by the turn's run ticket: the same string the run bridge redeemed when `write-target` ran and the Slack ticket of every
 * process of that turn carries as `turn`, so the grant reaches that turn's Slack calls and no other turn's. A turn asks once:
 * `reserve` takes its slot in one synchronous step before any await, so two requests in parallel cannot both get through, and a
 * second request (any place) is refused for the rest of the turn. The grant is good for one post (`take` before the call, given
 * back only when Slack clearly posted nothing) for `EXTRA_GRANT_TTL_MS`; a restart drops it, which ends the turn anyway.
 */
import { EXTRA_GRANT_TTL_MS, type ExtraGrant } from "../domain/extraWriteTarget.ts";
import type { Clock } from "./ports.ts";

/** A turn's slot is forgotten after this long, past the longest turn (`SLACK_TICKET_TTL_MS`). */
const SLOT_TTL_MS = 3 * 60 * 60_000;

export type ExtraWriteGrants = {
  /** Take the turn's one slot; false when it already asked in this turn. */
  reserve: (turn: string) => boolean;
  /** Give the slot back: only for a request refused before anything was granted or put to the owner. */
  cancel: (turn: string) => void;
  /** Open the grant in the turn's reserved slot, good for `EXTRA_GRANT_TTL_MS`. */
  grant: (turn: string, g: ExtraGrant) => void;
  /** The turn's live, unused grant. */
  peek: (turn: string) => ExtraGrant | undefined;
  /** Use the grant for one call; false when it is gone, expired or already used (so a parallel second call loses). */
  take: (turn: string) => boolean;
  /** The call it was taken for clearly posted nothing: it may be used once more. */
  release: (turn: string) => void;
};

type Slot = { reservedAt: number; grant?: ExtraGrant; expiresAt?: number; used?: boolean };

export const createExtraWriteGrants = (clock: Clock): ExtraWriteGrants => {
  const slots = new Map<string, Slot>();
  const sweep = (now: number): void => {
    for (const [turn, s] of slots) if (now - s.reservedAt > SLOT_TTL_MS) slots.delete(turn);
  };
  const live = (turn: string): Slot | undefined => {
    const s = slots.get(turn);
    return s?.grant && s.expiresAt !== undefined && s.expiresAt > clock() ? s : undefined;
  };
  return {
    reserve: (turn) => {
      const now = clock();
      sweep(now);
      if (!turn || slots.has(turn)) return false;
      slots.set(turn, { reservedAt: now });
      return true;
    },
    cancel: (turn) => {
      if (!slots.get(turn)?.grant) slots.delete(turn);
    },
    grant: (turn, g) => {
      const s = slots.get(turn);
      if (!s || s.grant) return;
      s.grant = g;
      s.expiresAt = clock() + EXTRA_GRANT_TTL_MS;
    },
    peek: (turn) => {
      const s = live(turn);
      return s && !s.used ? s.grant : undefined;
    },
    take: (turn) => {
      const s = live(turn);
      if (!s || s.used) return false;
      s.used = true;
      return true;
    },
    release: (turn) => {
      const s = live(turn);
      if (s) s.used = false;
    },
  };
};
