/**
 * The labels the status message's header card cycles through. The dashboard
 * stores them as one text, one label per line; every update of the status
 * message shows a random one, never the one it just showed.
 */

/** Spinner verbs that suit a butler-style assistant, plus a few butler phrases. */
export const DEFAULT_THINKING_LABELS: readonly string[] = [
  "Architecting…",
  "Brewing…",
  "Calculating…",
  "Cerebrating…",
  "Cogitating…",
  "Concocting…",
  "Deciphering…",
  "Deliberating…",
  "Elucidating…",
  "Forging…",
  "Marinating…",
  "Mulling…",
  "Musing…",
  "Orchestrating…",
  "Pondering…",
  "Percolating…",
  "Ruminating…",
  "Synthesizing…",
  "Tinkering…",
  "Transmuting…",
  "Reticulating…",
  "Simmering…",
  "Inferring…",
  "Puzzling…",
  "Composing…",
  "Very good, sir…",
  "At your service…",
  "One moment, sir…",
];

/** One label per line (or per `separator` for a single-line source such as an env var); blanks and repeats dropped. */
export const parseThinkingLabels = (raw: string | undefined, separator: RegExp = /\r?\n/): readonly string[] => [
  ...new Set((raw ?? "").split(separator).map((l) => l.trim()).filter((l) => l !== "")),
];

/**
 * A picker that remembers the label it handed out last: with two or more labels
 * the next pick is never that one. `labels` is read on every pick so a dashboard
 * edit applies at once. An empty list picks "".
 */
export const createLabelPicker = (
  labels: () => readonly string[],
  random: () => number = Math.random,
): (() => string) => {
  let last: string | undefined;
  return () => {
    const all = labels();
    const pool = all.length > 1 ? all.filter((l) => l !== last) : all;
    const pick = pool[Math.min(pool.length - 1, Math.floor(random() * pool.length))] ?? "";
    last = pick;
    return pick;
  };
};
