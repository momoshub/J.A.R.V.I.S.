# Security

## Reporting a vulnerability

Please do not open a public issue. Use GitHub's private vulnerability reporting on this repository (Security tab, "Report a vulnerability"), or contact the maintainers directly. Include what you found, how to reproduce it, and the impact. We will reply as soon as we can.

If you spot a leaked secret, personal data or an internal name in the repo or its history, report it the same way so it can be removed and rotated.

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

Switch-on steps are in the README ("Container sandbox").

