/**
 * The one way to open a SQLite connection.
 *
 * Several processes and timers share the database files (the gateway and the
 * bot both write the inbox; a seed script can run beside the bot), so every
 * connection gets the same pragmas, in an order that matters:
 *
 * 1. `busy_timeout` first, before anything that takes a lock - a contender then
 *    waits up to `SQLITE_BUSY_TIMEOUT_MS` instead of throwing `database is locked`.
 *    The wait only covers a statement or a transaction that STARTS writing: a
 *    deferred transaction that read first and then writes is refused at once
 *    when another connection wrote in between, so a read-then-write
 *    transaction must run as `.immediate()` (see `inboxRepo.claim`).
 * 2. `auto_vacuum` when asked, before WAL and before the first table: on a file
 *    that already holds tables it only changes after a full VACUUM.
 * 3. `journal_mode = WAL` (readers never block the writer) and
 *    `journal_size_limit`, so the WAL file shrinks back after a big write.
 *
 * A read-only open, or one with `journal: false`, sets only the busy timeout.
 */
import { Database } from "bun:sqlite";

export const SQLITE_BUSY_TIMEOUT_MS = 5000;
/** Bytes the WAL file is truncated back to after a checkpoint. */
export const SQLITE_JOURNAL_SIZE_LIMIT = 64 * 1024 * 1024;

export type OpenSqliteOptions = {
  readonly readonly?: boolean;
  /** Create the file when missing (writable only). Default true. */
  readonly create?: boolean;
  /** Set before WAL; takes effect on a new file only. */
  readonly autoVacuum?: "incremental";
  readonly busyTimeoutMs?: number;
  /**
   * False: a writable open that leaves the journal mode alone (busy timeout
   * only), for a file that is only inspected - a read-only open cannot open a
   * WAL file whose `-shm` a clean shutdown removed.
   */
  readonly journal?: false;
};

export const openSqlite = (path: string, opts: OpenSqliteOptions = {}): Database => {
  const db = opts.readonly
    ? new Database(path, { readonly: true })
    : new Database(path, { readwrite: true, create: opts.create ?? true });
  db.run(`PRAGMA busy_timeout = ${Math.max(0, Math.floor(opts.busyTimeoutMs ?? SQLITE_BUSY_TIMEOUT_MS))}`);
  if (opts.readonly || opts.journal === false) return db;
  if (opts.autoVacuum === "incremental") db.run("PRAGMA auto_vacuum = INCREMENTAL");
  db.run("PRAGMA journal_mode = WAL");
  db.run(`PRAGMA journal_size_limit = ${SQLITE_JOURNAL_SIZE_LIMIT}`);
  return db;
};
