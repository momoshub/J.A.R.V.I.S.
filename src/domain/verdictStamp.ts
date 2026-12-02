/**
 * Role-stamped verdicts: the one way a verdict can come from the GitHub App with an identity a writer cannot forge.
 *
 * A reviewer, verifier or flow auditor holds a role ticket (`domain/workerTicket.ts`, minted by the bot): comment-only and bound to one
 * dispatch. When it comments through the bot, the BOT appends a hidden marker as the last line of the body (role, ticket id, dispatch id
 * and the head sha the worker declared) and writes an audit row for the comment it got back (`verdict_stamps`). The merge gate
 * (`domain/mergeGate.ts`, behind `MERGE_GATE_APP_VERDICTS`) counts a verdict only when its comment carries a marker AND the bot's row for
 * that comment id says the same thing: a writer can comment as the app too, so a marker in a body proves nothing on its own. Pure rules;
 * the store is `infrastructure/db/verdictStampRepo.ts`.
 */
import { createHash } from "node:crypto";
import { VERDICT_ROLES, type VerdictRole } from "./workerTicket.ts";

/** What a comment's opening words say it is. `other` is a comment with no verdict words. */
export type VerdictKind = "review" | "verify" | "flow-audit" | "other";

/** The role that may post each kind of verdict. */
export const ROLE_OF_KIND: Readonly<Record<Exclude<VerdictKind, "other">, VerdictRole>> = {
  review: "reviewer",
  verify: "verifier",
  "flow-audit": "flow-auditor",
};

/** What the bot recorded for one stamped comment. */
export type VerdictStamp = {
  readonly repo: string;
  readonly number: number;
  /** GitHub's id of the comment the bot posted. */
  readonly commentId: number;
  /** First 8 hex of the role ticket's token hash. */
  readonly ticketId: string;
  readonly role: VerdictRole;
  readonly dispatchId: string;
  /** The head sha (40 hex, lower case) the worker declared it judged. */
  readonly sha: string;
  readonly kind: VerdictKind;
  readonly createdAt: number;
  /** sha256 (hex) of the exact body the bot posted: a comment whose body no longer hashes to it was altered, whatever GitHub says about edits. */
  readonly bodyHash: string;
};

/** The marker's fields: what the body carries; the row has the rest. */
export type StampMarker = Pick<VerdictStamp, "role" | "ticketId" | "dispatchId" | "sha">;

/** Anything shaped like the marker's opening: a caller never writes one, so a body that has it is refused before the bot adds its own. */
export const MARKER_WORD = /<!--\s*jarvis-verdict/i;

const MARKER = new RegExp(`^<!-- jarvis-verdict role=(${VERDICT_ROLES.join("|")}) ticket=([0-9a-f]{8}) dispatch=(ctx_[A-Za-z0-9_-]+) sha=([0-9a-f]{40}) -->$`);

/** The hash a row keeps of a posted body. */
export const bodyHashOf = (body: string): string => createHash("sha256").update(body).digest("hex");

export const stampLine = (m: StampMarker): string => `<!-- jarvis-verdict role=${m.role} ticket=${m.ticketId} dispatch=${m.dispatchId} sha=${m.sha.toLowerCase()} -->`;

/** The body as posted: the worker's text, a blank line, the marker as the last line. */
export const stampBody = (text: string, m: StampMarker): string => `${text.trimEnd()}\n\n${stampLine(m)}`;

const ABOVE_LAST_LINE = "the marker appears above the last line";

export type ParsedStamp = { ok: true; marker: StampMarker; text: string } | { ok: false; reason: string };

/**
 * The marker of a body, only as its last non-empty line; `text` is the body without it. A body that mentions the marker anywhere else,
 * or has a malformed one, is not stamped, and the reason says which.
 */
export const parseStamp = (body: string): ParsedStamp => {
  const lines = body.split("\n");
  let last = lines.length - 1;
  while (last >= 0 && (lines[last] ?? "").trim() === "") last--;
  const tail = (lines[last] ?? "").trim();
  const rest = lines.slice(0, Math.max(last, 0)).join("\n");
  if (MARKER_WORD.test(rest)) return { ok: false, reason: ABOVE_LAST_LINE };
  const m = tail.match(MARKER);
  if (!m) return { ok: false, reason: MARKER_WORD.test(tail) ? "the marker is malformed" : "no marker" };
  return { ok: true, marker: { role: m[1] as VerdictRole, ticketId: m[2] as string, dispatchId: m[3] as string, sha: m[4] as string }, text: rest.trimEnd() };
};

/**
 * The worker's text of a body for a parser that reads its verdict line: a valid trailing marker is cut off, a body with no marker or a
 * malformed trailing one comes back untouched (it fails its own parser as before), and a marker above the last line is a `problem`.
 */
export const unstamped = (body: string): { text: string; problem?: string } => {
  const p = parseStamp(body);
  if (p.ok) return { text: p.text };
  return p.reason === ABOVE_LAST_LINE ? { text: body, problem: p.reason } : { text: body };
};

/** What kind of verdict a body opens as (the words the gate keys on). */
export const kindOf = (text: string): VerdictKind => {
  if (/^\s*\[review round \d+\]/i.test(text)) return "review";
  if (/^\s*\[verify\]/i.test(text)) return "verify";
  if (/^\s*\[flow-audit\]/i.test(text)) return "flow-audit";
  return "other";
};

/** Does the bot's row say what the marker says? Every field, so a forged or doctored marker finds no match. */
export const stampMatches = (marker: StampMarker, row: VerdictStamp | undefined): boolean =>
  !!row && row.role === marker.role && row.ticketId === marker.ticketId && row.dispatchId === marker.dispatchId && row.sha.toLowerCase() === marker.sha.toLowerCase();
