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

## Container sandbox (`TURN_SANDBOX=container`, off by default)

A turn is a model driven by untrusted text, so its shell is treated as hostile. With `TURN_SANDBOX=container` every turn that is not the owner's runs in its own lightweight VM (Apple `container`, macOS 26): it sees only what is mounted, holds only the bot's Claude login (shared by contained turns) and two tickets, and reaches only the bot's broker. The owner's turns are not contained (full access on the host, as before), and the macOS seatbelt (`SEATBELT=on`) stays the host-side layer for workers that need macOS.

What a contained turn can see (deny by default): the working folder it was given (read-write; the non-owner scratch folder is shared by all contained turns, as before), the bot's `bin/` and `src/domain/` (read-only), a per-session Claude state folder (read-write, never the host's `~/.claude`), and for a git worktree of the bot's own checkout its `.git` and metadata, both read-only. Mounts are never derived from files the turn can write, so a planted `.git` pointer gets nothing. "Non-owner" means a role without `tools:full-access`. It cannot see the home, other repositories, `.env`, the keychain, ssh, cloud credentials, the dashboard's secret or any docker/container socket; the command builder refuses such a mount and any credential-shaped variable except the login and the two tickets, and the turn does not run if it is refused. The login and tickets are passed by name, so they never appear on a command line.

What it can reach: a host-only network with no internet and no DNS, and on it the bot's broker, which forwards a short list of ticket-checked hooks (Slack proxy, command runner, `gh`/`orca` exec proxy, GitHub App actions) to the dashboard and `/v1/...` to the model API. Every other path, including every dashboard admin endpoint, is refused. macOS capabilities are never exposed as the tool: `gh`, `orca` and Slack go through the broker with ticket checks, and `osascript`, desktop control and the host browser are not available.

**Honest limits, measured on apple/container 1.7.1** (`bin/container-selftest.sh` shows them):

- Egress filtering: there is no per-destination firewall. The only block is the host-only network itself, which blocks the whole internet; the model API is reached through the broker, not directly. A host service bound to all interfaces (not loopback) IS reachable from the VM, including through the LAN address (on a typical Mac, for example Orca's own listener); loopback-only services are not. A `pf` rule on the bridge could close that; it needs root and is not shipped or tested here. Until then, do not bind other host services to all interfaces on a machine that runs this mode.
- A contained turn has no MCP servers, no `WebFetch` of arbitrary URLs, no Slack file upload helper, and no `git push`, `git fetch` or in-container commit (no route to github.com): these need brokered actions, a follow-up. MCP database servers are out of scope for this change.
- Anything that escapes the VM itself is back on the host, and the human `gh` login and keychain token still exist there; the real fix is a separate macOS user. The broker's hooks are only as strong as their tickets.
- Anything on the host listening on all interfaces is reachable, so it is a precondition for switching on (README); the keeper VM stays running when the bot stops; enabling it breaks `--resume` of sessions started on the host.
- Session state folders under `~/.jarvis/container-state` are not pruned yet.

**The owner's playground (`playground on`).** The owner's turns are not contained, so one thread can be marked (owner only, default 2h, at most 8h, stored in the database) to run the owner's turns there in the container. They act as a reduced role, never the owner: a contained turn holding an owner ticket could still drive owner commands through the broker (roles, restart, Orca workers, GitHub App writes), so the run ticket carries a role (the lowest-ranked one, or `--as <role>`; never the owner, the admin role, a full-access role or one with `tools:orca`) that the exec proxy, the command bridge and the GitHub App actions all apply, the Slack ticket gets no owner bit and no watch grant, and the turn's commands run under an actor id that no owner comparison matches. `on` refuses unless `TURN_SANDBOX=container` and the service is up; the turn's policy requires the container, so a spawn that would run on the host (mode switched off later, a host-login spawn) is refused, never run uncontained. A role that stops qualifying (deleted, switched off, granted full access) denies the playground's turns; a role is also refused by rank (at or above the admin seed). What a playground does not contain: a command the owner types in the thread that starts no model still runs as the owner (a command that does start one, whether the owner typed it or a contained turn ran it through the command bridge as `<owner id>:playground` (also after the playground expired, while that turn's ticket lives), gets the contained policy through `containedDeps` in `dispatchCommand`: whatever policy it builds, even `toolPolicy("owner")`, it receives the reduced one with `requireContainer`, and loses the owner bit on its bill), a `workflow` and a `quick-review`, later rounds included, are refused in a playground thread (they run outside the deps of `dispatchCommand`, on the host), and a watch or reminder a contained turn sets runs as the playground's own actor and is refused (it fails the access decision), and what does run as the owner later, on the host, is a turn the bot starts under the owner's identity once the playground has ended or expired (a watch the owner set, or the stale-promise sweep nudging a session that read playground content; not typed, so without the owner bit). Same limits as any contained turn, listed above.

Switch-on steps are in the README ("Container sandbox").

## Turn tickets

The command ticket a chat turn carries (`JARVIS_RUN_TICKET`) names the person the bot is talking to, so the turn never names an actor itself. It lives in memory only and ends with its turn (revoked on answer, error, abort, restart and shutdown); a late use is refused as "revoked", and the 3-hour expiry is only the backstop for a turn that never ended. Orca workers never hold it: they get their own scoped worker ticket.
