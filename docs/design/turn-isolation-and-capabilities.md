# Design note: uniform turn isolation and one capability token

Status: **proposal, for review** (issue #262, tracking issue #268). Nothing here is built yet. The open decisions in section 5 go to the owner; the implementation issues in section 6 are filed only after they are answered.

Paths are relative to the repo root; `src/` is left off where the layer makes it obvious (`domain/...`, `application/...`). Every statement about today was read off `main` at the commit this note was written on; where a guide and the code disagree, the code wins and the note says so.

## 1. Today

### 1.1 How a turn is isolated, by role and by what started it

A turn is one `claude` CLI process (`infrastructure/llm/claudeCli.ts`, `spawnClaude`). Four independent layers decide what it can reach, and each is chosen by a different rule:

| Layer | Decided by | Where |
| --- | --- | --- |
| Tool policy (allow-list, deny-list, permission mode, cwd) | the role's grants: `tools:full-access`, `tools:code`, `tools:orca`, `mcp:*` | `toolPolicyFor` in `domain/toolPolicy.ts` |
| Process sandbox (none, seatbelt, container) | `TURN_SANDBOX` / `SEATBELT` plus "is the role full access" plus "is this a host-login spawn" | `turnSandboxFor` in `domain/turnSandbox.ts` |
| Environment (secrets, tickets) | the same for every spawn: secret-shaped names dropped, then the spawn's own tickets set | `scrubSecretEnv`, `TURN_TICKET_ENV`, `clearedTicketEnv` in `domain/turnEnv.ts` |
| Credential the CLI runs on (bot token or host login) | the command: host-login errands delete the bot token and use the host's interactive login | `useHostLogin` in `application/ports.ts`, `application/commands/errands.ts` |

**Tool policy per role, as seeded** (`domain/roleSeed.ts` `defaultGrants`, `domain/toolPolicy.ts` `basePolicyFor`):

- `owner` (code, not data; `domain/roles.ts`): `tools:full-access`, so `skipPermissions: true` (permission bypass), the owner's cwd, every tool except `ALWAYS_DISALLOW` (the Slack connector's write tools, CloudWatch) and, without `tools:orca`, `ORCA_DENY`.
- `admin`: sandboxed on the `code` tier like an executer (no full access since main made admin sandboxed), plus every `github:*` grant (so also `github:push`, which makes `git-auth` return a push-capable installation token to the turn), settings, approvals and self-update grants.
- `executer`: `--permission-mode dontAsk` with `SANDBOX_TOOLS` or `EXECUTER_TOOLS`, `EXECUTER_CODE_TOOLS`, the held database servers, `executerDisallow`; `chat:desktop` (Accessibility drivers through `bin/desktop.ts`, `canDrive` in `application/handleMessage.ts`), `watch:shell`, `commands:unlimited`, and the app actions in `EXECUTER_GITHUB` (commit identity only, no token).
- `pal`: the read-only allow-list (`PAL_TOOLS`), `sandboxDisallow` plus `READ_ONLY_REDIRECT_DENY`, a command allowance (`application/commandLimits.ts`: a number of commands per window, the rest held for approval).
- Any role: the helper scripts (`withHelpers`: Slack call, Slack read, GitHub App helper, run bridge), MCP servers only with an `mcp:<server>` grant (`deniedMcpServers`), Datadog writers always denied.

The allow-list is a prefix matcher, not a parser (`docs/agents/sandbox-seatbelt.md`, "An allow-list pre-approves..."): patterns such as `sed`, `find`, `rg`, `jq` are fenced only by `SHELL_ESCAPE_DENY` patterns, and read-only `git`/`gh` entries run with the host's credentials.

**Process sandbox** (`turnSandboxFor`): `container` only when `TURN_SANDBOX=container` AND the role lacks `tools:full-access` AND the spawn is not host-login; else `seatbelt` when `SEATBELT=on`; else `none`. Both flags default to off (`config/env.ts`), so **on a default install no turn gets a process sandbox** and the tool policy is the only boundary.

**Who ends up with what** (one row per class of turn, with both sandbox flags at their defaults and then with `TURN_SANDBOX=container`):

| Class of turn | Tool policy | Default install | With `TURN_SANDBOX=container` |
| --- | --- | --- | --- |
| Owner's typed message | full access, bypass | host, no sandbox | host, no sandbox |
| Bot-started turn in an owner thread (watch, Orca hand-back, `tell`, nudge, background, loop; `domain/turnRouting.ts` `TURN_KINDS`) | full access (runs as the thread's actor) | host | host |
| Admin / executer / pal chat turn | allow-list | host | container |
| Bot-started turn in a non-owner thread | the actor's allow-list | host | container |
| Owner's playground thread (`playground on`) | a reduced role, `requireContainer` | refused (needs the container) | container |
| Host-login errands: `read`, `note`, `close` (admin floor), `investigate` (executer floor), `ticket` (pal seed) | `toolPolicy("owner")`, host login | host, full access | host, full access (`hostLogin` skips the container) |
| `fanout`, the adapter commands (admin floor), `quick-review` (pal seed) | `toolPolicy("owner")` on the bot token (`application/commands/errands.ts`, `application/commands/adapter.ts`, `application/commands/review.ts`) | host, full access | host, full access (the container check is on the policy, which is full) |
| Orca workers (writer, reviewer, verifier, investigator, ui-tester) | role home `permissions.allow/deny` (`domain/workerRoles.ts`), prompts off | host, same OS user | host (seatbelt only with `SEATBELT=on`) |

So the strongest layer, the container, covers only chat turns of roles without full access, and on a single-owner instance most turns are the owner's own or bot-started in the owner's threads (the reason #260 routes bot-started turns: "most turns are started by the bot itself", `domain/turnRouting.ts`). No column records a turn's isolation today (`llm_usage` has `slack_user_id`, `kind` and `turn_kind`, not the sandbox; `docs/reference/schema.md`), so the exact share is not measured; step 0 of the migration adds it.

One inversion stands out: **isolation follows the command, not the caller**. Every preset task above builds `toolPolicy("owner")` (full access, permission bypass) whatever the caller's role, yet only the owner holds `tools:full-access` (`domain/roleSeed.ts`). `ticket` and `quick-review` are seeded for `pal`, and `ticket` also runs on the host login; `investigate` does the same for `executer`; `read`, `note` and `close` (host login), `fanout` and the adapter commands do it for `admin`, which is otherwise on the sandboxed `code` tier (`application/commands/errands.ts`, `application/commands/review.ts`, `application/commands/adapter.ts`). The text those tasks read (a bug report, a PR diff anyone can push) is untrusted, so the lowest-ranked caller can start the most privileged process the bot has. The playground already refuses or contains these for the owner's contained turns (`domain/playground.ts` allowlist, `application/playgroundGuard.ts` `containedDeps`, `playgroundRefusal`), which shows the fix is known but applied to one case.

### 1.2 Filesystem, network and environment per layer

- **No sandbox**: the host user's whole filesystem and network. The environment drops secret-shaped variables (`scrubSecretEnv`) with one built-in exception, the bot's model credential `CLAUDE_CODE_OAUTH_TOKEN` (`TURN_ENV_ALWAYS_KEEP` in `domain/turnEnv.ts`; deleted only on host-login spawns), and the spawn's own T1 to T3 tickets are set after the scrub. Beyond the environment, the host keeps the human `gh` login, the keychain, the GitHub App key files and the dashboard secret on disk; only the tool policy stands between a turn and them.
- **Seatbelt** (`bin/sandbox/jarvis.sb`, `bin/sandboxed.sh`, `docs/agents/sandbox-seatbelt.md`): the home is closed by default and reopened for reading selected paths and for writing the caller's own worktree; the keychain and `~/.config/jarvis` are denied. Network is not restricted beyond what the profile says; `gh`/`orca`/git credentials go through shims to `POST /api/proxy/exec`.
- **Container** (`domain/turnSandbox.ts`, `infrastructure/system/containerRuntime.ts`, `infrastructure/system/containerBroker.ts`, `SECURITY.md`): sees only its mounts (its folder read-write, the bot's `bin/` and `src/domain/` read-only, a copy of the feature list read-only, a per-session Claude state folder, a bot worktree's git metadata read-only); `mountRefusal` refuses the home, credential folders, the checkout root and sockets. Environment: only `CONTAINER_INHERITABLE` (the CLI token, `JARVIS_RUN_TICKET`, `JARVIS_SLACK_TICKET`) plus `CONTAINER_PASS_ENV`. Network: host-only, no internet or DNS; the broker (`brokerRoute`) forwards exactly `BROKER_DASHBOARD_PATHS` and `/anthropic/v1/...`, every admin route refused.

### 1.3 Every ticket, grant and token type

Ten credential types and four grant types are in use, each with its own store, format and checker.

| # | Type | Format | Minted | Stored | Checked | Expiry | Revoked |
| --- | --- | --- | --- | --- | --- | --- | --- |
| T1 | Run (command) ticket `JARVIS_RUN_TICKET` | 32 hex, no prefix | per chat turn, `application/commandTickets.ts` (`TicketContext`: actor, channel, thread, message, `owner`, `named`, playground `role`, `watch`, `watchGrant`) | memory | `/api/commands/run` (`application/dashboardWiring.ts` `runCommand`), GitHub App actions (`application/githubWiring.ts`), exec proxy turn standing (`application/execProxy.ts`), `/api/learnings` source | 3 h backstop (`TICKET_TTL_MS`), 50 uses (`TICKET_USES`) | at turn end (answer, error, abort), restart |
| T2 | Slack ticket `JARVIS_SLACK_TICKET` | `jvsl_` + 32 hex | per spawned process, `application/slackTickets.ts` (channel, thread, turn key, `owner` bit, `grant`, `loopGrant`) | memory | `/api/slack/proxy`, `/api/slack/file` (`application/slackProxy.ts`, `domain/slackProxy.ts` `checkSlackCall`) | 3 h backstop, 1000 calls | at process exit |
| T3 | Owner ticket `JARVIS_OWNER_TICKET` | `jvow_` + 32 hex | per process when the owner's own typed message started the run (`ownerTicketWanted`), `application/ownerTickets.ts` | memory | `/api/owner-ticket` (redeemed by the `mcp` code-mode CLI to unlock connectors) | 3 h backstop | at process exit |
| T4 | Worker ticket `JARVIS_RUN_TICKET_FILE` | `jvwk_` + 32 hex, delivered as a 0600 file | `worker-ticket` command, only from the brain's run bridge (`fromBrainRun`), minter needs `command:worker-ticket`; `application/workerTickets.ts`, `domain/workerTicket.ts` | DB `worker_tickets` (sha-256 only, `id` = first 8 hex), file under `WORKER_TICKET_DIR` | GitHub App actions (`resolveWorker` in `application/githubAppActions.ts`), exec proxy (`redeemWorker`); the minter's grants re-checked on every redeem | 3 h default, 6 h max per grant or renewal, 24 h absolute; 10 min while pending | `worker-ticket revoke`, worker end (`revokeOnWorkerEnd`, `application/watchWiring.ts`), sweep |
| T4a | — scopes of T4 | grant list | at mint | same row | same | same | same |
| | default | `pr-create`, `comment`, `pr-edit`, `git-commit` (identity only) | | | | | |
| | opt-in ceiling | `git-auth` (push token), `labels-add`, `reviewers-request`, `merge-gate` (`WORKER_ACTION_CEILING`) | | | | | |
| | self | `ticket-renew` on its own repo | | | | | |
| T5 | Role (verdict) ticket | a T4 whose grants are exactly `comment` + `role:reviewer` or `role:verifier` (`roleGrantProblem`) | coordinator, with `MERGE_GATE_ROLE_TICKETS=on` | as T4 | comment action stamps the body (`domain/verdictStamp.ts`) and writes `verdict_stamps`; merge gate reads the stamps with `MERGE_GATE_APP_VERDICTS=on` | as T4, cannot renew itself | as T4 |
| T6 | Sandbox session | `jvsb_<exp>_<hmac>[_<terminal handle>]` | `bin/sandboxed.sh` before the seatbelt starts, HMAC-SHA256 with `SEATBELT_SECRET_PATH` (`domain/sandboxSession.ts`) | nowhere (stateless) | exec proxy: read-only GitHub, own Orca mailbox (`domain/proxyPolicy.ts`) | the signed expiry | cannot be revoked before expiry |
| T7 | Dashboard secret | 64 hex in a 0600 file | first boot (`infrastructure/dashboard/secret.ts`) | file `DASHBOARD_SECRET_PATH` | every admin `/api` route, constant time (`domain/dashboardAuth.ts`) | never | by deleting the file |
| T8 | Merge credential | GitHub App installation token | the bot, per call (`infrastructure/github/appClient.ts`) | memory cache | the bot itself merges after `evaluateGate` (`domain/mergeGate.ts`, `application/mergeGate.ts`) passes; `MERGE_GATE` default off | GitHub's, refreshed 5 min early | — |
| T9 | Thread-bound GitHub reply | T1 plus a `github_app_threads` row | when a GitHub call starts a turn | DB | `/api/github-app/comment`: the ticket's thread must be bound to that exact issue | the turn | the turn |
| T10 | CLI model credential `CLAUDE_CODE_OAUTH_TOKEN` | the provider's long-lived bearer | by the owner at setup, outside the bot | the bot's environment; passed to every bot-token spawn (`TURN_ENV_ALWAYS_KEEP`, `CONTAINER_INHERITABLE`) | by the model provider | the provider's | by the owner, at the provider |

Grant types that ride on those credentials instead of being credentials themselves:

| # | Grant | Carried on | Rule | Where |
| --- | --- | --- | --- | --- |
| G1 | Slack write scope | T2 | writes only in the ticket's own channel; the owner bit opens every channel and `chat.update` of the bot's own messages; `channels` refused for all | `domain/slackProxy.ts` |
| G2 | Watch grant | T1 and T2 of a watch-fired turn | only when the owner set the watch in their own turn: `chat.postMessage`, `reactions.add`, `files.completeUploadExternal` into the named targets (`MAX_WRITE_TARGETS`) | `domain/writeTargets.ts` `grantAllows`, `application/slackTickets.ts` |
| G3 | Loop grant | channel-less T2 of an approved script loop | top-level posts into the approved channels, capped per run (`MAX_LOOP_POSTS_PER_RUN`) | `domain/writeTargets.ts` `loopGrantAllows` |
| G4 | Extra write target | the turn's slot | one approved write into another thread or channel, 10 min (`EXTRA_GRANT_TTL_MS`) | `domain/extraWriteTarget.ts`, `application/extraWriteGrants.ts` |

And the role checks that act as capability checks without a token: `can(book, role, permission)` in `domain/roles.ts` / `domain/permissions.ts`, applied by `dispatchCommand` (`application/commands.ts`: the command grant, `internal` commands only from the run bridge, owner-only commands refused in a watch-fired turn, the playground allowlist), the GitHub App gate (`github:<action>`), the exec proxy (`domain/proxyPolicy.ts` classifies a `gh`/`orca` argv into a need), the command allowance (`application/commandLimits.ts`) and the worker role homes (`domain/workerRoles.ts`, enforced only by the CLI's deny list; the file itself says "it is not a sandbox").

**What this adds up to.** Ten formats, five in-memory stores, one DB store, one stateless HMAC, one file secret, and at least seven places that turn a bearer into a decision (`runCommand`, `slackProxy`, `ownerTickets.redeem`, `githubComment`, `githubAction`/`resolveWorker`, `execProxy`, the learnings source). Each was added to close one hole and reviewed on its own; none of them knows about the others, and the same question ("may this process write into that thread?") is answered in three of them with three rules.

## 2. Threat model

**Attacker.** Text the model reads and the bot does not control: a Slack message from anyone in a channel the bot reads, a shared file, a Notion page, a PR diff or comment, a web page, a worker's report. The model is assumed to follow it sometimes. A compromised dependency inside a turn is the same case. Out of scope here: someone with a shell on the host as the bot's user, Slack or GitHub themselves, the gateway's socket.

**What a prompt-injected turn can reach today**, by class (described as the weakness and its fix, not as steps):

| Class | Reach | Why | Fix in the target |
| --- | --- | --- | --- |
| Owner's typed turn | everything the host user can: files, keychain-backed CLIs, the human `gh` login, the GitHub App key files, the dashboard secret file, Orca, the desktop, every MCP connector (owner ticket) | full access, no process sandbox | contained by default; host reach only through explicit, logged scopes (section 3) |
| Bot-started turn in an owner thread | same as the owner's typed turn, but started by a watch, a worker's report or a `tell`, i.e. by text the owner did not type | runs as the thread's actor with full access; the owner ticket is not minted (no `ownMessage`), so connectors are off, everything else is on | contained always; scopes never include host reach |
| Full-access preset task started by a role without full access (`ticket`, `quick-review` for pal; `investigate` for executer; `read`, `note`, `close`, `fanout`, adapter for admin) | the same as the owner for the length of the task; `ticket`, `investigate`, `read`, `note`, `close` also on the host login and its connectors | the policy is built as `toolPolicy("owner")` whatever the caller's role | contained; connectors through a broker with read scopes |
| Admin chat turn | allow-list on the host (default) and a push-capable installation token from `git-auth`; through the admin-floor preset tasks (row above), full access on the host and the host login | `github:push` returns the raw token to the turn; the preset tasks build the owner's policy | push through a brokered transport; the raw token never leaves the bot |
| Executer chat turn | allow-list on the host (default); the desktop drivers reach every app the host user runs, a host terminal included | `chat:desktop` is seeded for executer and the desktop cannot be contained | desktop becomes an explicit per-turn scope, not a role default |
| Pal chat turn | read access to what the host user can read with the allowed read commands and host-credentialed `git`/`gh` reads (`docs/agents/sandbox-seatbelt.md`, "treat `pal` as read access to what the host can read") | prefix allow-list on the host | contained: reads only its mounts |
| Contained turn (any role, `TURN_SANDBOX=container`) | its mounts, the broker's ticketed routes, host services bound to all interfaces | `SECURITY.md` "Honest limits" | unchanged; the capability token narrows what the ticketed routes accept |
| Orca worker | the host user's filesystem and network, the human `gh` login (a writer is told to push with it), its own worker ticket | one OS user; role homes are deny lists, not a sandbox | separate OS user without the human credential; push through the app or a broker |
| Any holder of a T1/T2/T3 | what the ticket grants until the turn or process ends | bearer token in the environment; a copy works from any process that can reach loopback | tokens bound to the container they were minted for, checked at the one checker (host spawns stay bearer until they are contained, 3.3) |
| Any bot-token turn (T10) | the bot's model credential, long-lived and not scoped to the turn; an uncontained turn that reads its environment can copy it and send it anywhere, a contained one can only use it through the broker | the CLI needs it and it is kept through the scrub on purpose | the box gets no raw credential: the broker's `/anthropic/v1/...` route adds it on the way out, so the box holds only its `jvcap_` (decision 12) |

**What `SECURITY.md` already says remains** and this design does not remove by itself:

- The owner's turns are not contained ("full access on the host, as before"), and with the seatbelt off a full-access turn can read the dashboard secret file.
- Loopback is not an identity: any local process can reach the dashboard port, so every ticket route is exactly as strong as its ticket.
- Anything that escapes the VM is back on the host, where the human `gh` login and the keychain still exist; "the real fix is a separate macOS user".
- Host services bound to all interfaces are reachable from a container; a `pf` rule would close that and is not shipped.
- Contained turns have no MCP, no arbitrary web fetch, no push or fetch: those need brokered actions.
- The broker's hooks are only as strong as their tickets.

The separate OS user is the one item that changes the host boundary itself: the bot process, its turns and its workers would run as a user that has no human `gh` login, no keychain entries of the owner, and cannot read the owner's home. The container limits what one turn sees; the OS user limits what the whole bot, and anything that escapes a turn, sees. They are complementary, not alternatives (decision 1).

## 3. Target

### 3.1 Principles

1. **One isolation for every turn.** Every turn runs in the same kind of box whatever the role and whatever started it: owner, admin, executer, pal, bot-started, preset task. What differs between turns is the capability set, never the box.
2. **Capabilities are granted per turn, explicitly.** A turn holds exactly one capability token, minted by the bot from its own records (who typed, which thread, which watch, which approval), never from anything the model says. Everything the turn can do outside its box is a scope on that token.
3. **One token type, one checker.** Every route a box can reach asks the same function whether this token allows this scope on this resource. No route compares a role name or looks up a store of its own.
4. **Narrow only.** A token can derive a child with fewer scopes (a worker from a coordinator, a sub-process from a turn), never more. Today's `bind` / `revoke` already follow this rule for worker tickets.
5. **Roles stay as product policy.** A role decides which scopes a turn is minted with (pal gets no code scope, executer no merge). It no longer decides the box.

### 3.2 The box

The target box is the container that exists today (`domain/turnSandbox.ts`) extended to every turn, with the host-side layer under it being a separate OS user (decision 1). What the owner's turns lose by default (host files, host login, connectors, desktop, Orca) comes back as scopes served by the broker, or, for what cannot be brokered, as one explicit `host` scope (decision 2).

### 3.3 The capability token

**Format.** Opaque: `jvcap_` + 160 random bits, base32 (decision 3). The prefix lets a route and the leak guard recognise it. Nothing is encoded in the token; all facts live in the row.

**Row** (one table, `capabilities`, in the bot's database; only the hash is stored, as `worker_tickets` does today):

| Field | Meaning |
| --- | --- |
| `id` | first 8 hex of the sha-256, the public handle in logs and commands |
| `hash` | sha-256 of the token |
| `kind` | `turn`, `process`, `worker`, `session`, `loop` |
| `principal` | the Slack id the turn acts for, or `bot` for a loop |
| `acting_role` | the role the scopes were derived from (the playground's reduced role today) |
| `scopes` | list of scope strings (3.4) |
| `bind_channel`, `bind_thread`, `bind_turn`, `bind_dispatch`, `bind_repo`, `bind_box` | what it is bound to; a check fails when the call names anything else |
| `parent_id` | the token it was narrowed from; its scopes are a subset |
| `minted_by`, `mint_reason` | the bot's own record that justified the mint (typed message ts, watch id, approval id) |
| `uses_left` | per-scope budgets (the command and Slack runaway guards) |
| `created_at`, `expires_at`, `lifetime_max_at` | TTL and the absolute cap renewals stop at |
| `revoked_at` | set at turn end, process exit, worker end, `revoke`, or boot (for `turn` and `process`) |

**TTL.** `turn` and `process`: until the turn or process ends, 3 h backstop (as T1 to T3). `worker`: 3 h default, 6 h per renewal, 24 h absolute (as T4). `session`: minutes, renewed by the bot, replacing the stateless T6 so it can be revoked.

**Binding.** A token is bound to its box, and the binding is only as good as the way the box is identified, so it is stated per case:

- *Contained turns.* `bind_box` records the container the bot started. The broker derives the caller's box from the connection itself, that is the source address the container runtime assigned on the host-only network, never from anything the box sends; it strips any caller-supplied copy of the identity header before forwarding and sets its own. A token replayed from another box then fails the `bind_box` compare at the checker. Because identity is by address, a box's `turn` and `process` rows are revoked when the box exits and before the runtime can hand that address to another box (the bot stops the container, revokes, then releases it), so address reuse cannot inherit a live token.
- *Host spawns during migration.* A loopback request carries no process identity, and the calls come from grandchildren (the helpers, a shell tool) rather than the CLI the bot spawned; mapping a socket back to a process is itself racy. So host spawns are **not** bound: their tokens stay bearer tokens, as today, with the same short lifetime and turn-end revoke. The replay fix for a class of turn arrives with the step that moves it into the box (steps 4 to 6), not with the token.
- *Workers on the host.* Bound by dispatch id and repo, as T4 is today; the separate OS user (step 7) is what keeps another local user from reading the file.

**Revocation.** One `revoke(id | bind_turn | bind_dispatch)` path, called where today's three revokes are called; a boot marks every `turn` and `process` row with `created_at` before the boot time revoked (today's "a restart ends every turn" property, kept explicitly instead of by losing memory; keying on the boot time means a mint still in flight at shutdown cannot survive it, and `worker` rows stay live on purpose). Mint and revoke use the same database.

**Budgets and children, atomically.** `uses_left` is taken in one conditional update that refuses at zero, never a read followed by a write, so two concurrent calls cannot both spend the last use; the per-run loop and target budgets work the same way. Minting a child checks that the parent is still live and not expired in the same transaction as the insert, so a parent being revoked cannot produce a live child.

**Audit.** Every refusal writes a `capability_checks` row (token id, scope, resource, reason); allowed calls that write somewhere (Slack writes, GitHub writes, command runs, merges, host scope use) are logged too, replacing the per-path `command_log` rows the GitHub App and exec proxy write today. Reads are counted, not logged one by one.

**The checker.** One pure function in `src/domain/capability.ts`:

```
authorize(row | undefined, need: { scope, resource }, now, facts) -> { ok: true } | { ok: false, reason }
```

`facts` carries what must be re-checked live, as worker tickets do today: the principal's role still grants the scope (a demoted minter stops at once), the role is enabled, the playground is still live. One application module (`application/capabilities.ts`) owns the store, mint, narrow, revoke and audit. One wrapper in the dashboard server calls it before the handler. Each entry in the route table (`domain/dashboardAuth.ts`, next to `RouteAuth`) names a **need extractor**: for most routes a constant scope, for the GitHub App actions and the exec proxy a pure function of the request body (the action and repo, or the argv classified by `domain/proxyPolicy.ts`). The extractors live in the domain next to `authorize` and count as part of the checker, so no per-route logic stays in the handlers; adding a route without an extractor fails a test. Writes that matter (a merge, a push, a `host` mint) call `authorize` again at the moment they act, not only at route entry, so a revocation that lands in between is honoured and an ending turn cannot get one through.

### 3.4 Scopes and how each existing type maps onto them

Scope strings are `<area>:<verb>[:<qualifier>]`; a resource is checked against the row's bindings.

| Scope | Replaces | Bound by |
| --- | --- | --- |
| `slack:read` | T2 reads | — |
| `slack:write:thread` | T2 writes in its own channel/thread (G1) | `bind_channel`, `bind_thread` |
| `slack:write:any` | T2 owner bit (G1) | minted only from the owner's typed message |
| `slack:write:targets` | G2 watch grant, G3 loop grant, G4 extra target | a target list in the row, with its own budget |
| `cmd:run` | T1 on `/api/commands/run` | `principal`, budget (`TICKET_USES`) |
| `cmd:<name>` | `command:<name>` grants checked in `dispatchCommand` | the role book, re-checked live |
| `gh:reply` | T9 thread-bound comment | `bind_repo` + issue number |
| `gh:<action>` (`pr-create`, `comment`, `pr-edit`, `labels-add`, `reviewers-request`, ...) | T1 `github:<action>` grants, T4 actions | `bind_repo` |
| `gh:commit-identity` | T4 `git-commit`, executer `git-auth` without token | `bind_repo` |
| `gh:push` | T4 `git-auth`, admin `github:push` | `bind_repo`; served by a broker, the token never returned (decision 7) |
| `gh:merge-gate` | T4 `merge-gate` | `bind_repo`, `bind_dispatch` |
| `gh:verdict:<role>` | T5 role ticket | `bind_repo`, `bind_dispatch`; never together with `gh:pr-create` or `gh:merge-gate` (`roleGrantProblem` carried over) |
| `gh:read` | T6 session GitHub reads, T1 exec-proxy reads | — |
| `orca:message`, `orca:read`, `orca:start` | T6 mailbox, `tools:orca` exec-proxy levels (`OrcaLevel` in `domain/proxyPolicy.ts`) | terminal handle for `message` |
| `connectors:<server>` | T3 owner ticket (all connectors at once today) | minted only from the owner's typed message, or per preset task |
| `learn:source` | T1 on `/api/learnings` | `bind_turn` |
| `self:renew` | T4 `ticket-renew` | own row only |
| `host` | full access on the host (today implied by `tools:full-access`) | decision 2 |

T7 (dashboard secret) and T8 (merge credential) stay as they are: T7 is the admin's credential, never a turn's; T8 is the bot's own and never leaves it. The GitHub webhook secret is inbound authentication and out of scope. T10 (the CLI model credential) is not a capability either: decision 12 moves it out of the box into the broker.

### 3.5 What stays role-based, on purpose

Differences that are product features stay, as the set of scopes a role is minted with: a pal's command allowance becomes the `cmd:run` budget, the executer's code tools become the tool policy inside the box (the allow-list still shapes how a model works, it just stops being the security boundary), admin's settings commands stay `cmd:<name>` grants, models per role stay where #260 put them. What goes away is any difference in the box itself.

## 4. Migration plan

Each step ships behind its own flag, default off, and is reversible by switching the flag back. Steps 1 to 3 change no behaviour a user can see; steps 4 to 7 move turns into the box one class at a time. The order puts the cheapest, most observable changes first and the owner's own workflow last.

| Step | Flag | What changes | What breaks if done wrong | How it is verified |
| --- | --- | --- | --- | --- |
| 0. Measure | none (observability) | `llm_usage` gains `isolation` (`none`, `seatbelt`, `container`) and `policy_tier`; the dashboard shows the share per class | nothing user-facing; a bad migration fails boot | migration test with golden upgrade; a week of numbers before step 4 |
| 1. Capability store, shadow | `CAPABILITIES=shadow` | the leak guard (`domain/toolVisibility.ts`) learns the `jvcap_` shape first, before any such token exists; then every place that mints T1 to T6 also mints a `jvcap_` row with the mapped scopes; every redeem also runs `authorize` and logs any disagreement; the old check still decides | a mapping that is too wide hides behind the old check (that is the point: it is logged, not enforced); a crash in the shadow path must never fail the real call | parity tests per mapping row (like `tests/application/rolesParity.test.ts`); zero disagreements in the log over an agreed period |
| 2. Enforce, route by route | `CAPABILITIES=on` + `CAPABILITY_ROUTES=<list>` | routes switch to the new check one at a time: Slack proxy, then `/api/commands/run`, GitHub App actions and comment, exec proxy, owner ticket, learnings | a missed scope refuses a real workflow (a watch's cross-channel post, a worker's PR); a too-wide one opens a hole; host spawns gain one checker and an audit trail but stay bearer (3.3) | each route's switch is its own PR with the route's existing tests run against both checkers; the verifier tries one refused and one allowed call per route |
| 3. One variable | same | helpers (`bin/slack-api.sh`, `bin/jarvis-run.sh`, `bin/github-app.sh`, the sandbox shims) read one `JARVIS_CAP` / `JARVIS_CAP_FILE`, falling back to the old names; the old stores are deleted once no route reads them | a helper that reads the wrong variable first repeats bug #106 (an inherited, dead token wins over the worker's own) | the new variable is added to `CONTAINER_INHERITABLE` and `WORKER_BLANKED_ENV` in the same PR; the file-wins rule carried over with its tests; once a route enforces the new check the old ticket for that route is no longer delivered, so the fallback window does not leave a second, wider bearer behind; `INVARIANTS.md` updated in the same PR |
| 4. Preset tasks in the box | `ERRANDS_CONTAINED=on` | `ticket`, `quick-review`, `investigate`, `read`, `note`, `close`, `fanout`, the adapter commands run in the container with the caller's scopes; connectors reach them through a broker that holds the host login and exposes only the read scopes the task needs | a task that needs a connector finds none (the broker is the new piece); `fanout` needs `orca:start`, so it must be minted only for roles that hold `tools:orca` | the playground's contained path already runs `ticket` and `investigate` contained: extend its tests; an e2e run of `ticket` and `quick-review` in the box |
| 5. Bot-started turns in the box | `BOT_TURNS_CONTAINED=on` | every bot-started turn (`TURN_KINDS` other than `person`) runs contained, whoever owns the thread; its scopes come from the watch grant or the hand-back, never `host` | a watch that posted into another thread stops posting if its targets are not carried over; an Orca hand-back that runs `gh` needs `gh:read` in the box | the watch and worker-watch tests run with the flag on; a week with the flag on and no refused-but-expected call in the audit |
| 6. The owner's turns in the box | `OWNER_CONTAINED=on` | the owner's typed turns run contained by default with the owner's full scope set except `host`; `host` is minted only per decision 2 (today's playground becomes the default, and "playground off" becomes the explicit host scope) | the owner loses something they use daily with no way back in the moment; a too-easy `host` path turns into the default again | the owner runs a week with the flag on; every `host` mint is in the audit with its reason; a one-command switch back |
| 7. Workers and the host boundary | `WORKER_OS_USER=<name>` | Orca workers, and then the bot itself, run as a separate OS user with no human `gh` login or keychain; pushes go through the app or the broker (decision 7) | a writer cannot push; Orca cannot start workers as another user without support for it; file ownership of worktrees and the databases | a full self-fix run (writer, reviewer, verifier, merge) under the new user before the flag becomes the default; `bin/container-selftest.sh`-style self-test for the user's reach |

Throughout: `INVARIANTS.md` changes with the step that changes an invariant ("Only the owner's turn is unsandboxed" changes at step 6; "A spawn holds only the tickets it was given" at step 3), `SECURITY.md` and `docs/agents/` guides change in the same PR as the code, and every step that touches runtime or capability code gets the reviewer and the verifier.

## 5. Open decisions (for the owner)

1. **The box and the host boundary.** (a) Apple container for every turn, nothing else; (b) a separate macOS user for the bot and its workers, with the seatbelt per turn; (c) container per turn **and** a separate macOS user under it; (d) seatbelt only. *Recommendation: (c), staged.* The container already exists and is the stronger per-turn boundary; the OS user is what `SECURITY.md` names as the real fix for what escapes a turn and for workers, which need macOS and cannot use the container. The seatbelt stays as the layer for host-side workers until step 7.
2. **How the owner reaches the host once contained.** (a) Never: everything goes through brokered scopes; (b) an explicit `host` scope, minted only from the owner's own typed message, per thread with a TTL (today's playground inverted), never on a bot-started turn, every mint audited; (c) the owner stays uncontained (today). *Recommendation: (b).* (a) blocks real work the broker cannot serve yet (desktop, arbitrary local tools); (c) leaves the largest share of turns at the weakest isolation, which is what #262 is about.
3. **Token format.** (a) Opaque random token + DB row (hash only); (b) HMAC-signed self-contained token (like the sandbox session today); (c) a macaroon/biscuit-style token with caveats. *Recommendation: (a).* Revocation at turn end is a core property and every check is local, so a row lookup costs nothing; (b) cannot be revoked early (the sandbox session's known gap) and (c) adds a dependency for a feature (offline attenuation) nothing here needs. Narrowing is done by the bot minting a child row.
4. **Where turn tokens live.** (a) DB for every kind, boot revokes `turn`/`process` rows; (b) memory for turn kinds (as today), DB for workers. *Recommendation: (a).* One store means one checker and one audit trail; the restart property is kept by an explicit boot revoke, which is easier to test than "memory is lost".
5. **Where the checker lives.** (a) One pure `authorize` in `domain/capability.ts`, called by a single wrapper in the dashboard server driven by the route table; (b) in the container broker only; (c) in each route, calling a shared helper. *Recommendation: (a).* The broker only sees contained turns and (c) is today's shape; a route table with a required scope per route makes "a new route without a check" a test failure.
6. **Role differences that are product features.** (a) Keep roles; they decide the scope set at mint and the tool policy inside the box, never the box; (b) collapse roles into scope bundles managed as data. *Recommendation: (a)* for this work; roles are already data (`domain/roleSeed.ts`), and turning them into scope bundles can follow once the token exists.
7. **Push credentials.** (a) Give the GitHub App write access to contents where the bot pushes, and push as the app through the broker; (b) a broker-held push with the human credential, never exposed to a shell; (c) keep the writer pushing with the human login. *Recommendation: (a)* where the org allows it, else (b); (c) is the reason a worker shell holds a human credential today.
8. **Desktop control.** (a) Owner-only, only with the `host` scope; (b) a per-turn `desktop` scope any role can be minted, with an approval each time; (c) keep `chat:desktop` as an executer default. *Recommendation: (a).* The desktop cannot be contained, so it is host reach by another name.
9. **Full-access preset tasks until step 4 lands.** The rule in every option covers every command that builds `toolPolicy("owner")` (today `ticket`, `quick-review`, `investigate`, `read`, `note`, `close`, `fanout`, the adapter commands), so a future preset task cannot reopen the gap. (a) Such a command runs only for callers that hold `tools:full-access` until it runs contained; (b) keep them open and accept the gap until step 4; (c) run them with the caller's own tool policy now (losing connectors for non-owners). *Recommendation: (c) for the ones that need no connector or host login (`quick-review`, `fanout`, the adapter commands) and (a) for the host-login ones*, as a small fix ahead of the redesign, with a test that fails when a command builds the owner's policy for a caller without `tools:full-access`.
10. **Rollout order.** (a) As in section 4: measure, token in shadow, enforce per route, preset tasks, bot-started turns, owner turns, workers; (b) move turns into the box first and unify the token after. *Recommendation: (a).* Steps 1 to 3 change nothing users see and give the audit log that steps 4 to 7 are judged by.
11. **Merge gate dependency.** The target assumes the bot's merge gate decides merges (`gh:merge-gate`); with `MERGE_GATE` off the scope protects nothing. (a) Keep it off where the owner chose so, and map the scope anyway; (b) make `MERGE_GATE=on` a precondition of step 2's GitHub routes. *Recommendation: (a)*, with the note in `SECURITY.md` that the merge scope is advisory while the gate is off.
12. **The CLI model credential (T10).** (a) Keep passing it to every turn (today); (b) keep it out of contained turns, with the broker adding it on the `/anthropic/v1/...` route, and accept it on host spawns until they are contained; (c) mint a short-lived, turn-scoped model credential per turn, if the provider offers one. *Recommendation: (b)*, with (c) when it becomes available. The box then holds no long-lived bearer at all.

## 6. Proposed implementation issues (not filed)

| # | Title | One line | Size |
| --- | --- | --- | --- |
| 1 | Record each turn's isolation in `llm_usage` and show the share | step 0: an `isolation` and `policy_tier` column, a dashboard stat per class of turn | S |
| 2 | Run preset tasks with the caller's policy, not the owner's | decision 9: every command that builds `toolPolicy("owner")` either runs on the caller's policy or only for callers with `tools:full-access`, with a test that catches a new one | S |
| 3 | Capability store and pure checker | `capabilities` and `capability_checks` tables, `domain/capability.ts` `authorize`, `application/capabilities.ts` mint/narrow/revoke/audit, with tests | M |
| 4 | Shadow-mint and shadow-check every ticket type | step 1 behind `CAPABILITIES=shadow`: mapping of T1 to T6 and G1 to G4, disagreement log, parity tests | M |
| 5 | Route table names a scope; one wrapper checks it | step 2 framework: `domain/dashboardAuth.ts` gains the scope, the server checks before the handler, a test fails on a route without one | S |
| 6 | Enforce capabilities on the Slack proxy | first route behind `CAPABILITY_ROUTES`; watch, loop and extra-target grants as `slack:write:targets` | M |
| 7 | Enforce capabilities on commands, GitHub App and exec proxy | remaining routes, one PR each | M |
| 8 | Helpers read one capability variable | step 3: `JARVIS_CAP`/`JARVIS_CAP_FILE` with fallback, then delete the old stores | S |
| 9 | Bind tokens to their box in the broker | the broker derives the caller's box from the runtime-assigned address, strips any caller-supplied identity header, and revokes a box's rows before its address is reused; `authorize` compares it to `bind_box`; decision 12's credential injection on the model route | S |
| 10 | Connector broker for contained tasks | the host login stays on the host; contained tasks get read scopes per server | L |
| 11 | Preset tasks in the box | step 4 behind `ERRANDS_CONTAINED` | M |
| 12 | Bot-started turns in the box | step 5 behind `BOT_TURNS_CONTAINED` | M |
| 13 | Owner turns contained, explicit host scope | step 6 behind `OWNER_CONTAINED`; the playground generalised | M |
| 14 | Brokered git transport (push and fetch from the box) | decision 7; removes the raw installation token from `git-auth` | M |
| 15 | Separate OS user for workers, then the bot | step 7 behind `WORKER_OS_USER`; owner setup steps and a reach self-test | L |

Issue 2 is independent and can ship first; 3 to 9 are the token; 10 to 13 move turns into the box; 14 and 15 are the host boundary.

## 7. Notes on this document

- No real ids, names, hosts or figures: the repo is public. Classes of weakness are named with their fix, not as procedures.
- When a step lands, the matching section here is updated or the note is moved to `docs/archive/` once everything in section 6 is done.
