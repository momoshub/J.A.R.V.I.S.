/**
 * The audit rows of role-stamped verdicts (`verdict_stamps`): one per comment the bot posted for a role ticket.
 * See `domain/verdictStamp.ts` for what a stamp is and what the merge gate does with the row.
 */
import type { VerdictKind, VerdictStamp } from "../../domain/verdictStamp.ts";
import type { VerdictRole } from "../../domain/workerTicket.ts";
import type { DbClient } from "./client.ts";

export type VerdictStampRepo = {
  add: (stamp: VerdictStamp) => void;
  /** The row of one comment; repos compare case-insensitively like GitHub. */
  byComment: (repo: string, commentId: number) => VerdictStamp | undefined;
  /** Every stamp of a PR, oldest first (for the dashboard and a human reading the audit). */
  ofPr: (repo: string, number: number) => VerdictStamp[];
};

type Row = {
  repo: string;
  comment_id: number;
  pr_number: number;
  ticket_id: string;
  role: string;
  dispatch_id: string;
  sha: string;
  kind: string;
  created_at: number;
  body_hash: string;
};

const fromRow = (r: Row): VerdictStamp => ({
  repo: r.repo,
  number: r.pr_number,
  commentId: r.comment_id,
  ticketId: r.ticket_id,
  role: r.role as VerdictRole,
  dispatchId: r.dispatch_id,
  sha: r.sha,
  kind: r.kind as VerdictKind,
  createdAt: r.created_at,
  bodyHash: r.body_hash,
});

export const createVerdictStampRepo = (db: DbClient): VerdictStampRepo => {
  const insert = db.query(
    `INSERT OR IGNORE INTO verdict_stamps (repo, comment_id, pr_number, ticket_id, role, dispatch_id, sha, kind, created_at, body_hash)
     VALUES ($repo, $comment, $pr, $ticket, $role, $dispatch, $sha, $kind, $at, $hash)`,
  );
  const one = db.query<Row, [string, number]>("SELECT * FROM verdict_stamps WHERE repo = ? AND comment_id = ?");
  const ofPr = db.query<Row, [string, number]>("SELECT * FROM verdict_stamps WHERE repo = ? AND pr_number = ? ORDER BY created_at, comment_id");
  return {
    add: (s) =>
      void insert.run({ $repo: s.repo.toLowerCase(), $comment: s.commentId, $pr: s.number, $ticket: s.ticketId, $role: s.role, $dispatch: s.dispatchId, $sha: s.sha.toLowerCase(), $kind: s.kind, $at: s.createdAt, $hash: s.bodyHash }),
    byComment: (repo, commentId) => {
      const r = one.get(repo.toLowerCase(), commentId);
      return r ? fromRow(r) : undefined;
    },
    ofPr: (repo, number) => ofPr.all(repo.toLowerCase(), number).map(fromRow),
  };
};
