/**
 * The dashboard's shared secret: one random token in a 0600 file under
 * `~/.config/jarvis` (the sandbox profile denies that folder), created on the
 * first boot and read from then on. Fails closed: when the file cannot be read,
 * created or locked down, the result carries no secret, and the server then
 * refuses every secret-guarded route instead of letting them through.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname } from "node:path";
import { MIN_SECRET_LENGTH } from "../../domain/dashboardAuth.ts";

export type DashboardSecret = { ok: true; secret: string; created: boolean } | { ok: false; reason: string };

export const loadDashboardSecret = (path: string): DashboardSecret => {
  try {
    let created = false;
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
      try {
        // `wx` never replaces a file another process made a moment ago.
        const fd = openSync(path, "wx", 0o600);
        try {
          writeSync(fd, `${randomBytes(32).toString("hex")}\n`);
        } finally {
          closeSync(fd);
        }
        created = true;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      }
    }
    // A file made loose by hand is tightened, and refused if it cannot be: a secret others can read is not one.
    if ((statSync(path).mode & 0o077) !== 0) chmodSync(path, 0o600);
    if ((statSync(path).mode & 0o077) !== 0) return { ok: false, reason: `${path} is readable by others and could not be locked down` };
    const secret = readFileSync(path, "utf8").trim();
    if (secret.length < MIN_SECRET_LENGTH) return { ok: false, reason: `${path} holds fewer than ${MIN_SECRET_LENGTH} characters (delete it and restart to generate a new one)` };
    return { ok: true, secret, created };
  } catch (e) {
    return { ok: false, reason: `${path}: ${e instanceof Error ? e.message : String(e)}` };
  }
};

/** The boot log line: loud about the closed state, quiet (and secret-free) about the open one. */
export const describeDashboardSecret = (r: DashboardSecret, path: string): string =>
  r.ok
    ? `[dashboard] admin endpoints need the secret in ${path}${r.created ? " (generated just now)" : ""}; ticket routes keep their ticket`
    : `[dashboard] REFUSING every admin endpoint (fail closed): ${r.reason}. Fix the file or set DASHBOARD_SECRET_PATH, then restart; ticket routes and /health still work`;
