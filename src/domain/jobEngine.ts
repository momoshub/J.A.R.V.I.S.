/**
 * The job engine's rules, pure (issue #261). The engine itself is `application/jobEngine.ts`.
 *
 * A job waits for an event, then a handler applies it. Handlers are idempotent and an event is delivered at least once, so
 * each event has a key that names exactly one happening: the same finish seen by two polls is one event, recorded once.
 * Only the `run-turn` step wakes the model.
 */
import { extensionOf } from "./estimateWatch.ts";

/** The one kind in step 1: a `watch worker` row the engine looks at instead of the shell check. */
export const WORKER_JOB = "worker";

/** What one look at a worker saw that the engine acts on. `handed-on` and `extended` re-arm without a turn; the rest end in one. */
export type JobEventKind = "finished" | "died" | "waiting" | "stalled" | "extended" | "handed-on";

export const TERMINAL_KINDS: ReadonlySet<JobEventKind> = new Set(["finished", "died", "waiting", "stalled"]);

/** Consecutive failed looks (Orca not runnable, a look that timed out) before the job gives up, as the watcher does. */
export const MAX_JOB_ERRORS = 10;

/** The wait after `errors` failed looks in a row: doubling from 30s, at most 10 minutes. */
export const jobBackoffMs = (errors: number): number => Math.min(30_000 * 2 ** Math.max(0, errors - 1), 600_000);

/**
 * The event key: watch, dispatch and what happened. An estimate extension is keyed by its new due time (each extension is its
 * own event), a hand-on by both dispatches. A terminal event happens once per dispatch per watch.
 */
export const jobEventKey = (watchId: number, dispatchId: string, kind: JobEventKind, extra = ""): string =>
  `${watchId}:${dispatchId}:${kind}${extra ? `:${extra}` : ""}`;

const WORKER_EVENT = /^orca worker (ctx_[A-Za-z0-9_-]+) (finished|died|waiting|stalled):/m;

/** What an exit-0 look printed, as an event; undefined when it printed none of them (not an event). */
export const lookEventOf = (output: string): { readonly kind: JobEventKind; readonly extra: string } | undefined => {
  const next = extensionOf(output);
  if (next) return { kind: "extended", extra: String(next.dueAt) };
  const m = WORKER_EVENT.exec(output);
  return m ? { kind: m[2] as JobEventKind, extra: "" } : undefined;
};

const recordOf = (shown: string): Record<string, unknown> | undefined => {
  try {
    const r: unknown = JSON.parse(shown);
    const res = typeof r === "object" && r !== null ? (r as { result?: unknown }).result : undefined;
    return typeof res === "object" && res !== null ? (res as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
};
const dispatchOf = (res: Record<string, unknown> | undefined): Record<string, unknown> => {
  const d = res?.dispatch;
  return typeof d === "object" && d !== null ? (d as Record<string, unknown>) : {};
};
const ctxId = (v: unknown): string | undefined => (typeof v === "string" && /^ctx_[A-Za-z0-9_-]+$/.test(v) ? v : undefined);

/**
 * The dispatch this one's terminal was handed on to, from `worker-show --json --full` (`result.handedOnTo`, or
 * `result.dispatch.followedBy`). The handed-on dispatch reads as a finished worker, which is the false FINISHED this follows.
 */
export const handedOnOf = (shown: string): string | undefined => {
  const res = recordOf(shown);
  return ctxId(res?.handedOnTo) ?? ctxId(dispatchOf(res).followedBy);
};

/** The dispatch this one was sent as a follow-up of (`result.dispatch.followUpOf`), so a hand-on is followed only when it really continues it. */
export const followUpOfShown = (shown: string): string | undefined => ctxId(dispatchOf(recordOf(shown)).followUpOf);

/** One dispatch a hand-on was followed past: what it ended with, kept for the final hand-back. */
export type ChainLink = { readonly from: string; readonly to: string; readonly lines: readonly string[]; readonly at: number };

export const chainOf = (payload: string): ChainLink[] => {
  try {
    const v: unknown = JSON.parse(payload);
    const chain = typeof v === "object" && v !== null ? (v as { chain?: unknown }).chain : undefined;
    if (!Array.isArray(chain)) return [];
    return chain.flatMap((l: unknown) => {
      if (typeof l !== "object" || l === null) return [];
      const { from, to, lines, at } = l as Record<string, unknown>;
      const f = ctxId(from);
      const t = ctxId(to);
      if (!f || !t) return [];
      return [{ from: f, to: t, lines: Array.isArray(lines) ? lines.filter((x): x is string => typeof x === "string") : [], at: typeof at === "number" ? at : 0 }];
    });
  } catch {
    return [];
  }
};

export const withLink = (payload: string, link: ChainLink): string => JSON.stringify({ chain: [...chainOf(payload).filter((l) => l.from !== link.from), link] });

/**
 * The final hand-back's output: the dispatches followed past, one short line each (`earlier:` so no line parser reads them
 * as this worker's own event, report or usage), then what the last dispatch printed, unchanged and last, which is what the
 * hand-back's tail and worker lead read.
 */
export const chainedOutput = (output: string, chain: readonly ChainLink[]): string => {
  if (!chain.length) return output;
  const earlier = chain.slice(-3).map((l) => {
    const ended = l.lines.find((x) => WORKER_EVENT.test(x))?.replace(/^orca worker \S+ /, "") ?? "ended";
    return `earlier: worker ${l.from} ${ended.slice(0, 120)}; handed on to ${l.to}`;
  });
  return [...earlier, output].join("\n");
};

/**
 * What the watcher's end-of-worker side effects (`onFired`: usage kept, tickets revoked, claims released) are given for a
 * dispatch followed past, once the job ends: its own `finished` line and its usage line, if it printed one.
 */
export const earlierEndOutput = (link: ChainLink): string =>
  [
    `orca worker ${link.from} finished: handed on to ${link.to}`,
    ...link.lines.filter((x) => x.startsWith(`orca worker ${link.from} usage `)),
  ].join("\n");
