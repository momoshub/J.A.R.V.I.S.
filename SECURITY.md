# Security

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability"), or contact the maintainers directly. Include what you found, how to reproduce it, and the impact. We will reply as soon as we can.

If you spot a leaked secret, personal data or an internal name in the repo or its history, report it the same way so it can be removed and rotated.

## Dashboard access

The admin dashboard listens on loopback only, but loopback is not an identity: the seatbelt sandbox allows it (its proxy needs it), so any local process, a sandboxed turn included, can reach the port. Every `/api` route is therefore closed by default:

- admin routes (every read and every edit, restart included) need a shared secret as a bearer header, compared in constant time. It is a random token in a 0600 file (`DASHBOARD_SECRET_PATH`, default `~/.config/jarvis/dashboard-secret`) the bot makes on first boot; the seatbelt profile denies that path to a sandboxed process. Without a readable secret the bot refuses every admin endpoint and says so in its boot log (fail closed)
- routes that authenticate the caller with a ticket (`/api/commands/run`, `/api/slack/proxy`, `/api/slack/file`, `/api/owner-ticket`, `/api/github-app/*`, `/api/proxy/exec`) keep only that ticket check, because a turn or a worker never holds the secret; `/api/learnings` and `/api/kit/views` take a live turn ticket or the secret
- `/health` and the static page are the only open paths and carry no data

What it does not do: a process that runs as the host user outside the sandbox can read the file (with the seatbelt off, that includes full-access turns of the owner), and the ticket routes are exactly as strong as their tickets. See the "Seatbelt" section of the README for the sandbox's own limits.

## Leak guard

Contributions are scanned by gitleaks in CI and, when you enable the local hook with `bun run hooks`, before every push. See "Keeping private data out of the repo" in the README. Use made-up values in tests and examples.

Commit author, committer and tagger identities and `Co-authored-by`/`Signed-off-by` trailers (names and emails, work addresses included) are not scanned: they are public on any git host, and the existing history keeps them as an accepted exception rather than being rewritten.

## Turn tickets

The command ticket a chat turn carries (`JARVIS_RUN_TICKET`) names the person the bot is talking to, so the turn never names an actor itself. It lives in memory only and ends with its turn (revoked on answer, error, abort, restart and shutdown); a late use is refused as "revoked", and the 3-hour expiry is only the backstop for a turn that never ended. Orca workers never hold it: they get their own scoped worker ticket.
