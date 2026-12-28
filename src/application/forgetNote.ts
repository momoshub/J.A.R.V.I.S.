/**
 * Forget one note of the memory adapter by the number `learnings` showed or a few
 * of its words: the reply side of `resolveFact`, shared by `adapter forget` and
 * `unlearn` so the two cannot drift.
 */

import { CHANNELS_DIR } from "../domain/adapter.ts";
import {
  type AdapterDeps,
  adapterStatus,
  factPaths,
  forgetFactEverywhere,
  listedFacts,
  MIN_FRAGMENT,
  rememberShown,
  resolveFact,
  shownTo,
} from "./adapterMemory.ts";

/** What `adapter forget` and `unlearn` take, for their usage lines. */
export const FORGET_ARG = "<nN from learnings, or a few words of the fact>";

/**
 * Forget the one fact `typed` names (see `resolveFact`), or say why not. The reply always quotes
 * the line it removed, so a wrong delete is seen at once and can be taught again.
 */
export const forgetByQuery = (a: AdapterDeps, typed: string, actor: string, prefix: string): string => {
  const match = resolveFact(a, typed, shownTo(a, actor));
  const relist = `\`${prefix} learnings\``;
  const numbered = (facts: readonly string[]): string[] => {
    const listed = listedFacts(a);
    return facts.map((f) => {
      const at = listed.indexOf(f);
      return at === -1 ? `- ${f} _(a channel note: forget it by its words)_` : `- n${at + 1} ${f}`;
    });
  };
  switch (match.kind) {
    case "unlisted":
      return `Numbers point at the list I last showed you, and I have not shown you one since I started. Run ${relist} first, or give a few words of the fact.`;
    case "stale":
      return `My notes changed since I showed you that list, so the numbers moved. Nothing forgotten. Run ${relist} again, or give a few words of the fact.`;
    case "out-of-range":
      return `The list I showed you has only ${match.count}. Nothing forgotten.`;
    case "id":
      return `\`#${match.id}\` reads as a learning id, and an approved learning is a note now. Note numbers are written \`n1\`, \`n2\`... (see ${relist}); to match a number in the text, quote it: \`"${match.id}"\`. Nothing forgotten.`;
    case "none":
      return `No note matches that. See ${relist}. Nothing forgotten.`;
    case "many": {
      // Remember the list these numbers came from, so the one picked next resolves against it.
      rememberShown(a, actor, listedFacts(a));
      const why = match.short
        ? `Too short to be sure (${MIN_FRAGMENT} characters at least). It matches:`
        : `That matches ${match.facts.length} notes, so I forgot none of them:`;
      return [why, ...numbered(match.facts), "", `Nothing forgotten. Pick one: \`${prefix} adapter forget nN\`, or more words.`].join("\n");
    }
    case "one": {
      const paths = factPaths(a, match.fact);
      const result = forgetFactEverywhere(a, match.fact, actor);
      if (!result.ok) return `Could not forget it:\n${result.violations.map((v) => `- ${v}`).join("\n")}`;
      const channels = paths.filter((p) => p.startsWith(`${CHANNELS_DIR}/`)).length;
      const notes = paths.length - channels;
      const where = [notes > 0 ? "the notes" : "", channels > 0 ? `${channels} channel note${channels === 1 ? "" : "s"}` : ""]
        .filter(Boolean)
        .join(" and ");
      return [
        `Forgotten: ${match.fact}`,
        `(from ${where}${result.revision ? `, revision #${result.revision}` : ""}; numbers below it moved up)`,
        "",
        adapterStatus(a),
      ].join("\n");
    }
  }
};
