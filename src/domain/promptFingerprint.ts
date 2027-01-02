/**
 * A fingerprint of the rules the bot is currently operating under.
 *
 * A thread holds one CLI session, resumed turn after turn. The system prompt is
 * passed on every run, but the session also carries everything it has already
 * said - and a model weighs its own past behaviour heavily. So a rule change
 * does NOT reach a thread that is already running: the fix ships, the tests
 * pass, the prompt is verifiably correct, and the thread carries on exactly as
 * before. That happened three times with one language rule before anyone
 * worked out why.
 *
 * So a session records the rules it was opened under. When they change, it is
 * abandoned and the thread starts a fresh one with the thread read back in -
 * the same path a session that the CLI has forgotten already takes.
 *
 * Deliberately NOT included: anything that varies per turn (who is present,
 * which messages are reactable, the run ticket) or learnings, which are added
 * often and are additive rather than behavioural. Only the rules.
 *
 * The memory adapter is split along the same line. Its policy and skill index
 * ARE rules - they change how the bot behaves everywhere - so they are hashed.
 * Its notes, scoped or global, are not: a note is taught often and adds to what
 * the bot knows rather than changing what it does, and hashing those would
 * reset every open thread the moment anybody said "remember this".
 */
import { createHash } from "node:crypto";
import { guideIndexForFingerprint } from "./promptGuides.ts";

/** Fixed stand-ins, so every optional block renders and is therefore covered. */
const SENTINELS = {
  botName: "fingerprint",
  commandPrefix: "//fp",
  grafanaGetScript: "/fp/grafana",
  fileScript: "/fp/file",
  reactScript: "/fp/react",
  runScript: "/fp/run",
  runUrl: "http://fp/run",
  learnUrl: "http://fp/learn",
  kitUrl: "http://fp/kit",
  slackReadScript: "/fp/slack",
  featuresPage: "/fp/features.md",
  repoPath: "/fp/repo",
  restartScript: "/fp/restart",
  selfPrAccounts: { author: "fp-author", reviewer: "fp-reviewer" },
  logSources: ["grafana", "datadog"] as const,
  canRaiseTickets: true,
  commandBudget: 50,
  following: true,
  // so the waiting and desktop blocks render too, and a change to either
  // reopens live threads like any other rule
  canWatch: true,
  // the owner variant renders in full; the agent-tool variants are hashed below
  orca: true,
  // commands (and the waiting block inside them) only render with a ticket
  runTicket: "fp",
  macUiScript: "/fp/mac-ui",
  agentDesktop: "/fp/agent-desktop",
  desktopScript: "/fp/desktop",
  // the sandboxed tier's shell note rides in the workspace block, which only
  // renders it for a sandboxed turn
  sandboxed: true,
  // the turn-context block carries a random code otherwise, and the hash would change on every call
  turnNonce: "fp",
};

/**
 * `build` is `buildSystemPrompt`, passed in rather than imported so this stays
 * a pure function of the rules and cannot drag the whole prompt module into
 * places that only need the hash.
 */
export const promptFingerprint = (
  build: (opts: Record<string, unknown>) => string,
  base?: string,
  /** The adapter's always-on rules: its policy and the skill index, if any. */
  adapterRules?: string,
): string =>
  createHash("sha256")
    .update(build({ ...SENTINELS, logSources: [...SENTINELS.logSources], learnings: [], base }))
    .update(adapterRules ?? "")
    // the build above inlines every guide's full text (the self-fix procedure
    // included), which covers the guides themselves; the always-on index a
    // guided turn gets instead is hashed here, so a changed guard line reopens
    // live threads too
    .update(guideIndexForFingerprint(SENTINELS.logSources))
    // below owner the Orca lines are replaced by Agent tool ones (`orca: false`):
    // same hashing for each of them, or changing the text an admin or executer
    // reads would never reopen their live threads
    .update(build({ ...SENTINELS, orca: false, logSources: [...SENTINELS.logSources], learnings: [], base }))
    .update(guideIndexForFingerprint(SENTINELS.logSources, false))
    .digest("hex")
    .slice(0, 16);
