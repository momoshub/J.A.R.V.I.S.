/**
 * Turn-kind routing: which model and how much context a turn gets, by what started it.
 *
 * Most turns are started by the bot itself (a watch or an Orca worker handing a thread back, a worker's question, a
 * `tell`, a nudge), and each one used to resume the thread's whole session on the role's model, re-reading every token
 * the thread had ever accumulated to relay a short report. With `TURN_ROUTING=on` a kind can run on another model and,
 * for a hand-back, on a FRESH small context built from structured state (the hand-back text, which carries the watch
 * note and the worker's report, the thread's open journeys and its last few messages) instead of the resumed session.
 * A fresh turn that finds the small context is not enough answers `ESCALATE: <why>` and is re-run on the full session
 * and the turn's own model. A thread session whose per-call context passed a budget is rotated (a new session id on
 * the same thread row) at the START of the next turn, never during one.
 *
 * With the flag off nothing here changes a turn: `routeFor` answers resume on the turn's own model, and no session is
 * rotated. Pure: `handleMessage` applies it.
 */

/** What started a turn, read from the inbound message's structured fields, never from its text. */
export const TURN_KINDS = ["person", "watch", "orca", "tell", "nudge", "background", "loop"] as const;
export type TurnKind = (typeof TURN_KINDS)[number];

/** Kinds a route may be set for: a person's turn is never routed, and a loop's fire already runs on its own model. */
export const ROUTABLE_KINDS: readonly TurnKind[] = ["watch", "orca", "tell", "nudge", "background"];

/**
 * How a turn's context is built, as recorded on its usage row: `resume` the thread's bound session, `cold` a new
 * session on the thread's recent window (no session yet, a stale or lost one), `fresh` a throwaway session on the small
 * structured-state context (routing only), `rotated` a new session because the old one passed the budget (routing only).
 */
export type ContextMode = "resume" | "cold" | "fresh" | "rotated";

/** One kind's route: `model` empty means the turn's own model; `recent` is a fresh turn's window (else `freshRecent`). */
export type TurnRoute = { readonly model?: string; readonly context: "resume" | "fresh"; readonly recent?: number };

export type TurnRouting = {
  /** `TURN_ROUTING`: off, the whole thing is inert. */
  readonly on: boolean;
  readonly routes: Readonly<Partial<Record<TurnKind, TurnRoute>>>;
  /** Thread messages a fresh turn is shown, newest last (the hand-back itself is always one of them). */
  readonly freshRecent: number;
  /** Per-call context tokens past which a thread session is rotated at the next turn's start; 0 = never. */
  readonly sessionBudgetTokens: number;
};

export const DEFAULT_TURN_ROUTES = "watch=sonnet:fresh,background=sonnet:fresh";
export const DEFAULT_FRESH_RECENT = 6;
export const DEFAULT_SESSION_BUDGET_TOKENS = 250_000;

export const ROUTING_OFF: TurnRouting = { on: false, routes: {}, freshRecent: DEFAULT_FRESH_RECENT, sessionBudgetTokens: 0 };

/**
 * The turn's kind. `trigger` is set only by the bot's own senders (watch, orca, tell, nudge, loop); the background-cut
 * hand-back names itself with `turnKind`. `unprompted` alone says nothing: the coordinator's chat turn and a bug-report
 * approval are unprompted too, and they are a person's turns. Anything else (a typed message, a followed thread's
 * chatter, a command) is a person's turn.
 */
export const turnKindOf = (m: { readonly trigger?: string; readonly turnKind?: TurnKind }): TurnKind => {
  if (m.turnKind) return m.turnKind;
  switch (m.trigger) {
    case "watch":
    case "orca":
    case "tell":
    case "nudge":
    case "loop":
      return m.trigger;
    default:
      return "person";
  }
};

/**
 * `TURN_ROUTES`: `kind=model:context[:recent]` pairs, comma separated, e.g. `watch=sonnet:fresh:8,orca=:resume`. The
 * model may be empty (keep the turn's own), the context defaults to `resume`, and `recent` (fresh only) is how many thread
 * messages that kind's fresh turn sees. Throws on anything it cannot read, so a typo fails the boot instead of silently
 * routing nothing.
 */
export const parseTurnRoutes = (spec: string): Partial<Record<TurnKind, TurnRoute>> => {
  const routes: Partial<Record<TurnKind, TurnRoute>> = {};
  for (const part of spec.split(",").map((s) => s.trim()).filter(Boolean)) {
    const eq = part.indexOf("=");
    if (eq <= 0) throw new Error(`TURN_ROUTES: "${part}" is not kind=model:context`);
    const kind = part.slice(0, eq).trim();
    if (!(ROUTABLE_KINDS as readonly string[]).includes(kind)) {
      throw new Error(`TURN_ROUTES: "${kind}" cannot be routed (one of ${ROUTABLE_KINDS.join(", ")})`);
    }
    const [rawModel = "", rawContext, rawRecent, ...extra] = part.slice(eq + 1).split(":");
    const model = rawModel.trim();
    const context = rawContext === undefined ? "resume" : rawContext.trim();
    if (extra.length > 0) throw new Error(`TURN_ROUTES: "${part}" has too many fields`);
    if (context !== "resume" && context !== "fresh") throw new Error(`TURN_ROUTES: context of "${kind}" must be resume or fresh, not "${context}"`);
    if (/\s/.test(model)) throw new Error(`TURN_ROUTES: model of "${kind}" has a space`);
    const recent = rawRecent === undefined ? undefined : Number(rawRecent.trim());
    if (recent !== undefined && (context !== "fresh" || !Number.isInteger(recent) || recent < 1 || recent > 50)) {
      throw new Error(`TURN_ROUTES: the window of "${kind}" must be a whole number from 1 to 50, on a fresh route`);
    }
    routes[kind as TurnKind] = { ...(model ? { model } : {}), context, ...(recent !== undefined ? { recent } : {}) };
  }
  return routes;
};

/** The route a turn takes. Flag off, or a kind with no route: resume on the turn's own model, as before. */
export const routeFor = (routing: TurnRouting, kind: TurnKind): TurnRoute => {
  if (!routing.on) return { context: "resume" };
  return routing.routes[kind] ?? { context: "resume" };
};

/** Whether a resumed session has grown past the budget and is rotated before this turn. Flag off or budget 0: never. */
export const overSessionBudget = (routing: TurnRouting, ctxTokens: number | undefined): boolean =>
  routing.on && routing.sessionBudgetTokens > 0 && (ctxTokens ?? 0) > routing.sessionBudgetTokens;

/**
 * Whether a fresh turn's ESCALATE may be honoured: only when its run was observed to the end (`usage` seen) and made no
 * tool call. A run that already acted (posted, started a worker, set a watch) re-run in full would act twice, and a run
 * nobody could observe cannot be shown not to have acted.
 */
export const mayEscalate = (seen: { readonly observed: boolean; readonly toolCalls: number }): boolean => seen.observed && seen.toolCalls === 0;

/** What the thread is told when a fresh turn asked for the full session after it had already acted: no re-run. */
export const refusedEscalationNote = (reason: string): string =>
  `I stopped here: this needs the thread's full context${reason ? ` (${reason})` : ""}. Say "go on" and I will pick it up with all of it.`;

/** The most of `thread_sessions.carry` kept: the newest characters win, so a long run of fresh hand-backs cannot grow a prompt without end. */
export const CARRY_MAX_CHARS = 12_000;

/**
 * What a fresh turn leaves for the thread's own session: the hand-back it was given and what it answered. A bot-started
 * turn's text is never posted to Slack, so without this the session's next resume would see only the reply (or nothing,
 * when its marker is a synthetic ts), and "go on" after a refused escalation would have nothing to go on from.
 */
export const carryNote = (opts: { kind: TurnKind; handBack: string; reply: string }): string =>
  `[${opts.kind} hand-back, run on a small context outside this session]\n<hand-back>\n${opts.handBack.trim()}\n</hand-back>\nAnswered in the thread: ${opts.reply.trim()}`;

/** The carry as a run is shown it, appended to the turn's message (empty when there is none). */
export const carryBlock = (carry: string | undefined): string =>
  carry
    ? `\n\n[missed by this session] Bot-started turns ran on a small context outside this session since its last turn. What they were handed and what they answered, oldest first. Each was already answered in the thread: act on one only when the thread asks you to (a "go on", say):\n${carry}`
    : "";

/** The word a fresh turn answers with to be re-run on the full session. */
export const ESCALATE_WORD = "ESCALATE";

/**
 * A fresh turn's request to be re-run on the full session: its reply's first non-empty line is `ESCALATE` or
 * `ESCALATE: <reason>`. Answers the reason ("" when none), or undefined for an ordinary reply - a reply that merely
 * mentions the word later on is an answer, not a request.
 */
export const escalationRequest = (reply: string): string | undefined => {
  const first = reply.trim().split("\n")[0]?.trim() ?? "";
  const m = /^ESCALATE\b\s*[:\-]?\s*(.*)$/.exec(first);
  return m ? (m[1] ?? "").trim() : undefined;
};

/** The thread's open journeys as a fresh turn sees them: what the work is and where it stands. */
export type JourneyState = {
  readonly id: number;
  readonly title: string;
  readonly status: string;
  readonly now: string;
  readonly next: string;
  readonly prs: readonly string[];
};

const clip = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n)}...` : s);

/** At most this many journeys are shown; the newest first. */
export const MAX_STATE_JOURNEYS = 5;

/**
 * The structured state a fresh (or rotated) turn is handed in place of the session it does not resume, and, for a
 * fresh turn, how to ask for the full session. Rides at the end of the turn's message like the turn context does.
 */
export const freshContextBlock = (opts: {
  readonly journeys: readonly JourneyState[];
  readonly mode: "fresh" | "rotated";
  readonly shown: number;
  readonly prefix: string;
}): string => {
  const lines: string[] = [];
  lines.push("");
  lines.push("");
  lines.push(
    opts.mode === "fresh"
      ? `[small context] This turn does NOT resume the thread's session: you see only its last ${opts.shown} messages, the message above and the open journeys below. Read more yourself when you need it (\`"$BOT_SLACK_CALL" conversations.replies\`, \`${opts.prefix} journey show <id>\`).`
      : `[new session] This thread's session grew past its size budget and was replaced by a new one: you see the thread's recent messages and the open journeys below, not your earlier tool work. Read back what you need (\`"$BOT_SLACK_CALL" conversations.replies\`, \`${opts.prefix} journey show <id>\`).`,
  );
  if (opts.journeys.length > 0) {
    lines.push("Open journeys in this thread:");
    for (const j of opts.journeys.slice(0, MAX_STATE_JOURNEYS)) {
      const prs = j.prs.length > 0 ? ` prs: ${j.prs.join(" ")}` : "";
      lines.push(`- #${j.id} [${j.status}] ${clip(j.title, 120)}${j.now ? ` | now: ${clip(j.now, 200)}` : ""}${j.next ? ` | next: ${clip(j.next, 200)}` : ""}${prs}`);
    }
  } else {
    lines.push("No open journey in this thread.");
  }
  if (opts.mode === "fresh") {
    lines.push(
      `Most hand-backs only need the outcome relayed and the next step named: do that. If acting correctly needs something said or done earlier in the thread that you cannot see here and cannot read back cheaply, decide that BEFORE any tool call and answer with one line \`${ESCALATE_WORD}: <why>\` and nothing else: the turn is then run again on the thread's full session and the bigger model. Never escalate after you acted.`,
    );
  }
  return lines.join("\n");
};
