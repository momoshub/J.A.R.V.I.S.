/**
 * Who may call which dashboard endpoint.
 *
 * The dashboard listens on loopback, and the sandbox allows loopback (its proxy
 * needs it), so "loopback" proves nothing about the caller: a sandboxed turn of
 * a non-owner role can reach every port. The admin surface therefore stands on a
 * shared secret (a bearer header) the host reads from a 0600 file the sandbox
 * profile denies. Routes that already authenticate the caller with a ticket keep
 * doing so and need no secret, so a turn or worker without the file still works.
 */
import { createHash, timingSafeEqual } from "node:crypto";

/**
 * - `public`: no secret, no ticket (liveness probe, the static bundle).
 * - `ticket`: the handler checks the caller's own credential (a turn or worker ticket, or the exec proxy's bearer) and refuses without a live one.
 * - `ticket-or-secret`: a live turn ticket in `x-jarvis-ticket`, else the secret (the dashboard also posts here).
 * - `secret`: the secret, nothing else.
 */
export type RouteAuth = "public" | "ticket" | "ticket-or-secret" | "secret";

/** POST routes that carry their own ticket; every handler refuses a missing or dead one itself. */
const TICKET_ROUTES: ReadonlySet<string> = new Set([
  "/api/commands/run",
  "/api/slack/proxy",
  "/api/slack/file",
  "/api/owner-ticket",
  "/api/github-app/comment",
  "/api/github-app/action",
  "/api/proxy/exec",
]);

/** POST routes a turn calls with its ticket header and the dashboard calls with the secret. */
const TICKET_OR_SECRET_ROUTES: ReadonlySet<string> = new Set(["/api/learnings", "/api/kit/views"]);

/**
 * The auth class of one request. Anything not named is `secret`: a new endpoint is
 * closed until someone decides otherwise. Only an API path can be anything but
 * public, and `/health` and the static bundle carry no data.
 */
export const routeAuth = (method: string, pathname: string): RouteAuth => {
  if (pathname !== "/api" && !pathname.startsWith("/api/")) return "public";
  if (method === "POST" && TICKET_ROUTES.has(pathname)) return "ticket";
  if (method === "POST" && TICKET_OR_SECRET_ROUTES.has(pathname)) return "ticket-or-secret";
  return "secret";
};

/** The token of an `Authorization: Bearer <token>` header, or "". */
export const bearerOf = (header: string | null | undefined): string => {
  const m = /^Bearer[ \t]+(\S+)[ \t]*$/i.exec(header ?? "");
  return m?.[1] ?? "";
};

/**
 * Constant-time comparison. Both sides are hashed first, so the compare is over
 * equal-length buffers whatever was sent and its time does not tell the length.
 */
export const secretMatches = (given: string, expected: string): boolean => {
  if (!given || !expected) return false;
  const a = createHash("sha256").update(given).digest();
  const b = createHash("sha256").update(expected).digest();
  return timingSafeEqual(a, b);
};

/** Shortest secret the bot accepts from a file (the one it generates is 64 hex characters). */
export const MIN_SECRET_LENGTH = 32;
