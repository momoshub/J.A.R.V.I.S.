/**
 * What an Orca worker may do, by role.
 *
 * Every worker used to start with the same tools, so a reviewer could push and a
 * writer could merge by a line in a prompt and nothing else. A role profile is the
 * same mechanism as the MCP exclusion (`workerMcp.ts`): a session reads the project
 * settings of its working directory once, when it starts, and Orca has no per-launch
 * way in. One shared worker home cannot hold different settings for workers that
 * run at the same time, so each role has a home of its own, `<worker home>-<role>`,
 * which `bin/worker-mcp-trim.ts --role <role>` creates, registers with Orca and
 * writes: `permissions.allow` / `permissions.deny` from the profile below and the
 * host's MCP exclusions (`WORKER_MCP_DENY` plus `WORKER_ROLE_MCP_DENY` for the role).
 *
 * What is enforced and what is not: a `deny` rule is checked by the session before
 * it runs a tool, whatever its permission mode (checked on 2.1.285 in a worker that
 * runs with permission prompts off). The `allow` list only matters in a mode that
 * asks: there a command outside both lists asks for approval and the watch reports
 * the worker parked on it; in a worker that never asks it changes nothing, and the
 * deny list is the whole boundary. Rules match command prefixes (also behind a
 * `VAR=value` assignment, and `git -c ...` / `git --...` is denied outright for the
 * read-only roles), so a deliberate `bash -c "..."` or `env git ...` wrapper, a
 * redirect (`> file`) or a GraphQL mutation read from a file is not caught: this
 * takes away the capabilities a role never needs, it is not a sandbox (the
 * credentials a shell can read are a separate boundary).
 *
 * The same file also blanks every turn ticket, the owner's id and the turn's session id (`env`, `WORKER_BLANKED_ENV`):
 * a worker inherits the environment Orca hands its terminal, which holds a bot turn's tickets
 * whenever they reached Orca (the coordinator's shell, or the Orca app itself when a turn
 * relaunched it: then every terminal of that app carries that turn's tickets, bug #108).
 * Without it every worker inherited a `JARVIS_RUN_TICKET` that dies with that turn, and the
 * GitHub App helpers used it instead of the worker's own `JARVIS_RUN_TICKET_FILE` (bug #106),
 * and the owner ticket and the Slack ticket (bug #108). A settings `env` value overrides the
 * inherited one for the session and its shells (checked on Claude Code: an inherited value reads
 * as empty under `""`); it does not change the environment of the terminal process that started
 * the session, which only a launch outside any turn keeps clean (docs/agents/orca-workers.md).
 */

import { OWNER_IDENTITY_ENV, TURN_TICKET_ENV } from "./turnEnv.ts";

const asRecord = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;

export const WORKER_ROLES = ["writer", "reviewer", "verifier", "investigator", "ui-tester"] as const;
export type WorkerRole = (typeof WORKER_ROLES)[number];

export const isWorkerRole = (v: unknown): v is WorkerRole => typeof v === "string" && (WORKER_ROLES as readonly string[]).includes(v);

/**
 * The bot turn's own session id. `bin/desktop.ts` holds the screen lock under it, so a worker that kept the id its
 * terminal inherited would hold, and walk through, that turn's lock (bug #115); blanked, the wrapper keys the lock on
 * the worker's own Orca session (`desktopHolder` in `desktopLock.ts`).
 */
export const TURN_SESSION_ENV: readonly string[] = ["BOT_SESSION_ID"];

/**
 * Variables a worker session must not inherit, set to empty in its folder's settings `env`: the
 * tickets belong to the turn that minted them and end with it, a worker acts as the GitHub App
 * only with its own ticket file (`JARVIS_RUN_TICKET_FILE`, never blanked: the worker exports it
 * from its brief), it never needs the owner's id, and the turn's session id is not its own.
 */
export const WORKER_BLANKED_ENV: readonly string[] = [...TURN_TICKET_ENV, ...OWNER_IDENTITY_ENV, ...TURN_SESSION_ENV];

/** Env var a turn carries with the per-role MCP exclusions (`reviewer=a,b;verifier=c`). */
export const WORKER_ROLE_MCP_DENY_ENV = "BOT_WORKER_ROLE_MCP_DENY";

export type RoleProfile = {
  /** Tool rules the role is meant to use (`Bash(gh pr view:*)`, `Read`). */
  readonly allow: readonly string[];
  /** Tool rules the session refuses, whatever it is asked. */
  readonly deny: readonly string[];
};

/**
 * One `Bash(...)` rule per command prefix. A prefix is written `git push:*` (anything after it) or
 * bare (`pwd`, exactly that command). The session reads a rule that mixes an inner `*` with the
 * trailing `:*` as a literal prefix that never matches, so a prefix with an inner `*` (`git -C * push`)
 * is emitted in the wildcard form instead (`Bash(git -C * push*)`).
 */
const rule = (prefix: string): string => {
  if (!prefix.endsWith(":*")) return `Bash(${prefix})`;
  const body = prefix.slice(0, -2);
  return body.includes("*") ? `Bash(${body}*)` : `Bash(${prefix})`;
};
const bash = (...prefixes: string[]): string[] => prefixes.map(rule);
/**
 * A worker picks its GitHub account with an assignment in front of the command
 * (`GH_TOKEN=$(gh auth token -u x) gh pr merge`). The session strips a literal assignment before it
 * matches a rule, but not one with a command substitution (checked on 2.1.285: the plain prefix rule
 * denied `GH_TOKEN=x git push` and let `GH_TOKEN=$(echo x) gh pr merge` through), so every denied
 * command also gets the same rule behind any assignment, and every allowed `gh` one the form a worker uses.
 */
const denyBash = (...prefixes: string[]): string[] => [
  ...new Set(prefixes.flatMap((p) => [rule(p), rule(`*=* ${p}`)])),
];
const withAssignment = (rules: readonly string[]): string[] =>
  rules.flatMap((r) => (r.startsWith("Bash(gh ") ? [r, `Bash(*=* ${r.slice("Bash(".length, -1).replace(/:\*$/, "")}*)`] : [r]));
/** A helper script is called by absolute path, so the rule matches the name wherever it lives. */
const githubApp = (...actions: string[]): string[] => actions.map((a) => `Bash(*github-app.sh ${a}*)`);

/**
 * A reviewer or verifier writes a review body or an evidence file to scratch, not into a checkout: the
 * allow rules name the temp folders and the deny rules every home folder (a deny wins over an allow).
 * Path rules are `Edit(path)` ones, which the session applies to every file-writing tool (a `Write(path)`
 * rule is refused with a warning, checked on 2.1.285). A shell redirect is not a tool this can see, so
 * this keeps the file tools out of the repository, no more.
 */
const SCRATCH_WRITE = ["Edit(//private/tmp/**)", "Edit(//tmp/**)", "Edit(//var/folders/**)"];
const NO_HOME_WRITE = ["Edit(//Users/**)", "Edit(//home/**)"];

const READ_TOOLS = ["Read", "Grep", "Glob", "WebFetch", "WebSearch"];
const READ_SHELL = bash("ls:*", "cat:*", "head:*", "tail:*", "wc:*", "grep:*", "rg:*", "find:*", "jq:*", "sort:*", "diff:*", "pwd", "echo:*", "date:*", "sleep:*", "mkdir:*", "cd:*");
/**
 * Reads of the repository and of GitHub, the part every role shares. A worker is not inside the
 * repository, so it runs `cd <repo> && git ...`: each part is matched on its own. `git -C <dir>` is
 * not allowed: a wildcard before the subcommand would also approve `-c` options that run commands.
 */
const READ_GIT = bash("git status:*", "git log:*", "git show:*", "git diff:*", "git rev-parse:*", "git ls-files:*", "git branch --show-current", "git fetch:*", "git worktree list:*");
const READ_GH = bash("gh pr view:*", "gh pr diff:*", "gh pr checks:*", "gh pr list:*", "gh run list:*", "gh run view:*", "gh issue view:*", "gh issue list:*", "gh repo view:*", "gh auth token:*");
/** `orca orchestration` is how a worker asks, escalates and reports. */
const ORCA = bash("orca orchestration:*");
/**
 * The checks of this repository (bun) and of the momoshub ones (npm + jest: momoshub-be and the like): a verifier
 * that cut a checkout of one with `worker-checkout.sh add <pr> --repo <clone>` installs with `npm ci` and runs
 * `npm run test` / `npx jest`. No `npm install:*`, `npm publish:*` or bare `npx:*`: only the install from the lockfile and the test runners.
 */
const RUN_CHECKS = bash("bun run typecheck", "bun test:*", "bun install:*", "bun run:*", "npm ci", "npm run test:*", "npm test:*", "npx jest:*");

/**
 * How a reviewer or verifier gets the PR head onto disk to run it. It cannot do it with `git`: it starts in
 * its own home (not a repository), `git -C` is denied, and `cd <repo> && git ...` or any `cd` outside the
 * home needs an approval no one gives (checked on 2.1.285: `git fetch` and `git worktree add` allow rules
 * alone never helped). `bin/worker-checkout.sh add <pr> <sha>` does the fetch and the detached checkout
 * itself, inside the home, where `cd`, `bun install`, `bun test` and `bun bin/...` all work. `--repo <clone>`
 * does the same for another repository's clone (momoshub-be: `npm ci`, `npx jest`), which is how a verifier runs
 * an npm/jest PR without `git -C`. It commits, pushes and merges nothing.
 */
const CHECKOUT_HELPER = bash("*/bin/worker-checkout.sh add:*", "*/bin/worker-checkout.sh remove:*");

/**
 * How a verifier runs a prompt, guide or skill change live (`prompt.2`): `bin/verify-prompt-run.ts`, which runs
 * one `claude -p` in a throwaway cwd with an environment of PATH, HOME and locale, nested tools denied, and the
 * stream-json `tool_use` trace in a file. The boundary is what the helper does (see `domain/promptTrace.ts`),
 * NOT these rules: they point a verifier at the helper and name the raw forms of `claude` to avoid, a convenience.
 * The role also allows `bun run:*` and a worker runs with prompts off (the allow list is documentation there), so
 * a script of its own that spawns claude is not stopped (a verifier showed it on cd50ca87) and nothing here
 * claims otherwise. The allow rule still names real folders, never `*` + `/bin/...`: the checkouts
 * `bin/worker-checkout.sh` cuts in the role's home (`<home>/checkouts/pr-<n>`) and the repository the trim ran
 * from. The deny list (raw `claude` in its forms, `..` next to the helper's name) is enforced by the session but
 * only catches those spellings: narrowing, not a sandbox.
 */
export type PromptRunPaths = { readonly home: string; readonly repo?: string };
export const promptRunRules = (paths: PromptRunPaths): { allow: string[]; deny: string[] } => {
  const roots = [`${paths.home.replace(/\/+$/, "")}/checkouts/pr-*`, ...(paths.repo ? [paths.repo.replace(/\/+$/, "")] : [])];
  return {
    allow: roots.flatMap((r) => bash(`bun ${r}/bin/verify-prompt-run.ts:*`, `${r}/bin/verify-prompt-run.ts:*`)),
    deny: denyBash("*..*verify-prompt-run*:*"),
  };
};
const NO_RAW_CLAUDE = denyBash("claude:*", "*/bin/claude:*", "bunx claude:*", "npx claude:*", "env claude:*", "command claude:*", "exec claude:*");

/** An API call that changes anything but a review or a comment. */
const GH_API_MUTATIONS = [
  "gh api*-X PUT", "gh api*-X DELETE", "gh api*-X PATCH", "gh api*-XPUT", "gh api*-XDELETE", "gh api*-XPATCH",
  "gh api*--method PUT", "gh api*--method DELETE", "gh api*--method PATCH", "gh api*--method=PUT", "gh api*--method=DELETE", "gh api*--method=PATCH",
  "gh api*/merge",
  // `gh api` sends a POST whenever a field or --input is given, so a ref is created without any method flag.
  "gh api*/git/refs",
];
/** GraphQL has its own merge and push mutations; a mutation can also come from a file, which no rule sees. */
const GRAPHQL_WRITES = ["gh api graphql*mergePullRequest", "gh api graphql*AutoMerge", "gh api graphql*createCommitOnBranch", "gh api graphql*updateRef", "gh api graphql*createRef", "gh api graphql*createPullRequest"];
/** A role with no business writing to GitHub gets no GraphQL at all (`gh pr view` and the REST reads cover its reads). */
const NO_GRAPHQL = ["gh api graphql*"];
/**
 * REST writes that put commits on the remote or start work, none of which needs a method flag: blobs, trees
 * and commits build a branch with a ref, a POST to `/pulls` opens a PR, `dispatches` starts a workflow.
 * The read-only roles read all of it through `gh pr view`, `git` and `gh run`.
 */
const NO_REST_WRITES = ["gh api*/git/commits:*", "gh api*/git/trees:*", "gh api*/git/blobs:*", "gh api*/dispatches:*", "gh api*/pulls -*", "gh api*/pulls"];
/** Global git options in front of the subcommand (`git -c k=v push`, `--git-dir`, `--no-pager`) get past the per-subcommand rules. */
const GIT_OPTIONS = ["git -*"];

/**
 * A run that must not open a PR (a ticket whose job already has a writer): the denial is the lever that refuses, it holds
 * next to `--dangerously-skip-permissions`. It covers `gh pr create`/`edit`, the app helper's `pr-create` and `pr-edit`
 * (its path bare or quoted) and a `gh api` POST to `/pulls`. Not caught: a hand-built git push plus web flow, `bash -c`.
 */
export const NO_NEW_PR: readonly string[] = [
  ...denyBash("gh pr create:*", "gh pr edit:*", "gh api*/pulls -*", "gh api*/pulls"),
  ...githubApp("pr-create", "pr-edit"),
  ...["pr-create", "pr-edit"].flatMap((a) => [`Bash(*github-app.sh" ${a}*)`, `Bash(*github-app.sh' ${a}*)`]),
];

/**
 * A background worker never drives the owner's screen on its own: a browser test sent keys and
 * coordinate clicks through `osascript` (System Events, a `click.js` style helper) and `agent-desktop press`
 * with no target, and closed two of the owner's own tabs. `bin/desktop.ts` is the one way to the screen: it
 * refuses a key, text or click that names no app or element, so a worker that needs the desktop uses it.
 * Raw `osascript` and the raw `agent-desktop` binary (any spelling, `bunx`/`npx` too) are denied for every
 * role, since a worker runs with permission prompts off and only deny rules apply. The wrapper spawns both
 * as children, which no rule sees, so it is unaffected. Not caught, as with every rule here: `bash -c`, a
 * script with an `osascript` shebang run directly, `python3` or `bun -e` spawning either driver, and a
 * `VAR=x agent-desktop ...` assignment (a wildcard for it would also deny `VAR=x desktop.ts agent-desktop ...`).
 * A targeted `press cmd+w --app ...` through the wrapper passes: closing the owner's tabs rests on the prompt.
 * `bin/mac-ui.js` run directly (JXA with an `osascript` shebang and the exec bit, so a path alone runs it) skips the
 * lock as well, so the forms that execute it are denied too (bug #115): the file at the head of the command
 * (`mac-ui.js`, `bin/mac-ui.js`, `./mac-ui.js`, `./bin/mac-ui.js`), an absolute or home path ending in `/bin/mac-ui.js`,
 * and those behind `env`/`command`/`exec`. Only those: a rule that matches the name anywhere would also refuse
 * `git diff -- bin/mac-ui.js`, `cat` on it, or a writer's `/abs/bin/github-app.sh git ... commit` whose message
 * names it. A `*` in a rule spans spaces, so the absolute-path rule (a leading slash, anything, then `/bin/mac-ui.js`)
 * still refuses a command that starts with a path and later names an absolute path to the file
 * (`/usr/bin/git diff -- /repo/bin/mac-ui.js`): use a plain `git diff` or Read for those.
 * `desktop.ts mac-ui <args>` names no `.js`, so the wrapper passes. The wrapper itself stays open to every role, as
 * the one way to the screen; the ui-tester is the role made for it.
 */
const NO_OSASCRIPT = denyBash("osascript:*", "*/osascript:*", "env osascript:*", "command osascript:*", "exec osascript:*");
const MAC_UI_RUN = ["mac-ui.js:*", "bin/mac-ui.js:*", "./mac-ui.js:*", "./bin/mac-ui.js:*", "/*/bin/mac-ui.js:*", "~/*/bin/mac-ui.js:*"];
const NO_RAW_DESKTOP = [
  ...NO_OSASCRIPT,
  ...bash("agent-desktop:*", "*/agent-desktop:*", "env agent-desktop:*", "command agent-desktop:*", "exec agent-desktop:*", "bunx agent-desktop:*", "npx agent-desktop:*"),
  ...bash(...MAC_UI_RUN, ...["env", "command", "exec"].flatMap((w) => MAC_UI_RUN.map((m) => `${w} ${m}`))),
];

/**
 * What the ui-tester runs: the wrapper, by absolute path or through `bun`, and the Slack upload helper for its
 * screenshots. A worker holds no Slack ticket (`WORKER_BLANKED_ENV`), so the upload refuses (exit 3) and the worker
 * lists the screenshot paths in its report instead; the rule is there for a host that hands one in its brief.
 * The screen can type into any window on the owner's Mac, a terminal included: a ui-tester is trusted with the screen.
 */
const SCREEN = bash("bun */bin/desktop.ts:*", "*/bin/desktop.ts:*", "bash */bin/slack-upload.sh:*", "*/bin/slack-upload.sh:*");

/**
 * No process is stopped by name (bug #101): a worker cleaned up "its" stale tests with `pkill -f "bun test"` and
 * killed the restart helper's own `bun test`, which waited in the host test-lock under the same name, so the
 * restart refused on a red build that was not one. `pkill` always picks its targets by name or pattern, so it is
 * denied whole, with `killall`; a worker stops only the pids it started (`$!`, a pid file in its own worktree)
 * with `kill <pid>`, which stays allowed. Not caught, as with every rule here: `bash -c`, `kill $(pgrep ...)`,
 * `pgrep ... | xargs kill` (the guide and the verify brief name those), and a worker that does not read these
 * settings (a verifier on another model family).
 */
const NO_KILL_BY_NAME = denyBash(
  ...["pkill", "killall"].flatMap((c) => [`${c}:*`, `*/${c}:*`, `env ${c}:*`, `command ${c}:*`, `exec ${c}:*`, `sudo ${c}:*`]),
);

/** Every way to put a commit, a branch or a merge on the remote or into a checkout the role does not own. */
const GIT_WRITES = denyBash("git push:*", "git -C * push:*", "git commit:*", "git -C * commit:*", "git add:*", "git -C * add:*", "git merge:*", "git -C * merge:*", "git rebase:*", "git reset:*", "git cherry-pick:*", "git revert:*", "git tag:*", "git stash:*", "git checkout:*", "git switch:*", "git restore:*", "git apply:*", "git am:*");
const RAW_MERGE = [...denyBash("gh pr merge:*"), ...githubApp("pr-merge"), ...denyBash(...GH_API_MUTATIONS.map((m) => `${m}:*`), ...GRAPHQL_WRITES.map((m) => `${m}:*`))];

/**
 * The profiles. Read-only roles (reviewer, investigator) get no editing tool and no
 * way to push or merge; a reviewer may also post a review or comment and cut its own
 * checkout (`bin/worker-checkout.sh`) to run the checks; the verifier runs the change in a checkout of its
 * own the same way (and a prompt change through `bin/verify-prompt-run.ts`, `promptRunRules`) and comments its verdict; the writer does everything but merge by hand: its one
 * way to land a PR is `bin/merge-when-green.sh`, a script whose own `gh` calls are not
 * subject to the writer's rules. No role may stop a process by name (`NO_KILL_BY_NAME`). The ui-tester is the
 * investigator plus the screen: it drives the desktop only through `bin/desktop.ts` (the role a UI test runs in), writes only to
 * scratch, uploads screenshots with `bin/slack-upload.sh` and may comment; it builds and pushes nothing (bug #115).
 */
export const ROLE_PROFILES: Readonly<Record<WorkerRole, RoleProfile>> = {
  writer: {
    allow: withAssignment([...READ_TOOLS, "Edit", "Write", "NotebookEdit", ...READ_SHELL, ...READ_GIT, ...READ_GH, ...ORCA, ...RUN_CHECKS,
      ...bash("git:*", "gh pr create:*", "gh pr edit:*", "gh pr comment:*", "gh pr review:*", "gh api:*", "bash bin/*", "bin/*", "*/bin/merge-when-green.sh:*", "*/bin/github-app.sh:*"),
    ]),
    deny: [...RAW_MERGE, ...NO_RAW_DESKTOP, ...NO_KILL_BY_NAME, ...denyBash("gh auth switch:*", "gh pr close:*")],
  },
  reviewer: {
    allow: withAssignment([...READ_TOOLS, ...SCRATCH_WRITE, ...READ_SHELL, ...READ_GIT, ...READ_GH, ...ORCA, ...RUN_CHECKS,
      ...bash("gh pr review:*", "gh pr comment:*", "gh api:*"),
      ...CHECKOUT_HELPER,
      ...githubApp("comment"),
    ]),
    deny: [
      "Edit", "NotebookEdit", ...NO_HOME_WRITE, ...GIT_WRITES, ...RAW_MERGE, ...NO_RAW_DESKTOP, ...NO_KILL_BY_NAME, ...denyBash(...GIT_OPTIONS, ...NO_GRAPHQL, ...NO_REST_WRITES),
      ...denyBash("gh pr create:*", "gh pr edit:*", "gh pr close:*", "gh pr reopen:*", "gh pr ready:*", "gh issue create:*", "gh issue edit:*", "gh issue close:*", "gh release:*", "gh auth switch:*"),
      ...githubApp("pr-create", "pr-edit", "pr-close", "pr-reopen", "labels-add", "labels-remove", "reviewers-request", "git", "push", "review", "ticket-renew"),
    ],
  },
  verifier: {
    allow: withAssignment([...READ_TOOLS, ...SCRATCH_WRITE, ...READ_SHELL, ...READ_GIT, ...READ_GH, ...ORCA, ...RUN_CHECKS,
      ...bash("gh pr comment:*", "gh api:*"),
      ...CHECKOUT_HELPER,
      ...githubApp("comment"),
    ]),
    deny: [
      "Edit", "NotebookEdit", ...NO_HOME_WRITE, ...GIT_WRITES, ...RAW_MERGE, ...NO_RAW_DESKTOP, ...NO_KILL_BY_NAME, ...denyBash(...GIT_OPTIONS, ...NO_GRAPHQL, ...NO_REST_WRITES), ...NO_RAW_CLAUDE,
      ...denyBash("gh pr create:*", "gh pr edit:*", "gh pr close:*", "gh pr reopen:*", "gh pr review:*", "gh issue create:*", "gh issue edit:*", "gh issue close:*", "gh release:*", "gh auth switch:*"),
      ...githubApp("pr-create", "pr-edit", "pr-close", "pr-reopen", "labels-add", "labels-remove", "reviewers-request", "git", "push", "review", "ticket-renew"),
    ],
  },
  investigator: {
    allow: withAssignment([...READ_TOOLS, ...READ_SHELL, ...READ_GIT, ...READ_GH, ...ORCA, ...bash("gh api:*")]),
    deny: [
      "Edit", "Write", "NotebookEdit", ...GIT_WRITES, ...RAW_MERGE, ...NO_RAW_DESKTOP, ...NO_KILL_BY_NAME, ...denyBash(...GIT_OPTIONS, ...NO_GRAPHQL, ...NO_REST_WRITES),
      ...denyBash("git worktree add:*", "git worktree remove:*", "git -C * worktree add:*", "gh pr create:*", "gh pr edit:*", "gh pr close:*", "gh pr reopen:*", "gh pr review:*", "gh pr comment:*", "gh issue create:*", "gh issue edit:*", "gh issue comment:*", "gh issue close:*", "gh release:*", "gh auth switch:*"),
      ...githubApp("pr-create", "pr-edit", "pr-close", "pr-reopen", "comment", "labels-add", "labels-remove", "reviewers-request", "git", "push", "review", "ticket-renew"),
    ],
  },
  "ui-tester": {
    allow: withAssignment([...READ_TOOLS, ...SCRATCH_WRITE, ...READ_SHELL, ...READ_GIT, ...READ_GH, ...ORCA, ...SCREEN,
      ...bash("gh pr comment:*"),
      ...githubApp("comment"),
    ]),
    deny: [
      "Edit", "NotebookEdit", ...NO_HOME_WRITE, ...GIT_WRITES, ...RAW_MERGE, ...NO_RAW_DESKTOP, ...NO_KILL_BY_NAME, ...denyBash(...GIT_OPTIONS, ...NO_GRAPHQL, ...NO_REST_WRITES), ...NO_RAW_CLAUDE,
      ...denyBash("git worktree add:*", "git worktree remove:*", "gh pr create:*", "gh pr edit:*", "gh pr close:*", "gh pr reopen:*", "gh pr review:*", "gh issue create:*", "gh issue edit:*", "gh issue comment:*", "gh issue close:*", "gh release:*", "gh auth switch:*"),
      ...githubApp("pr-create", "pr-edit", "pr-close", "pr-reopen", "labels-add", "labels-remove", "reviewers-request", "git", "push", "review", "ticket-renew"),
    ],
  },
};

/** The folder a role's workers start in: next to the shared worker home, never inside it. */
export const roleHomeDir = (workerHome: string, role: WorkerRole): string => `${workerHome.replace(/\/+$/, "")}-${role}`;

/**
 * `WORKER_ROLE_MCP_DENY`: `reviewer=pg-prod,ch-ro;verifier=pg-prod`, servers kept out of
 * one role's workers on top of `WORKER_MCP_DENY`. An unknown role or a blank entry is
 * ignored (and named in `unknown`, so boot can warn instead of silently excluding nothing).
 */
export const parseRoleMcpDeny = (raw: string | undefined): { deny: Partial<Record<WorkerRole, string[]>>; unknown: string[] } => {
  const deny: Partial<Record<WorkerRole, string[]>> = {};
  const unknown: string[] = [];
  for (const part of (raw ?? "").split(";")) {
    const [role, names] = part.split("=", 2).map((s) => s.trim());
    if (!role) continue;
    if (!isWorkerRole(role)) {
      unknown.push(role);
      continue;
    }
    const list = (names ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    deny[role] = [...new Set([...(deny[role] ?? []), ...list])];
  }
  return { deny, unknown };
};

/** The servers one role's workers lose: the host-wide list plus the role's own, once each. */
export const roleMcpDeny = (all: readonly string[], raw: string | undefined, role: WorkerRole): string[] => [
  ...new Set([...all, ...(parseRoleMcpDeny(raw).deny[role] ?? [])]),
];

export type ProfileResult = { ok: true; text: string; changed: boolean } | { ok: false; error: string };

/** The current model variables (`readWorkerModels`); empty leaves the file's own. */
export type WorkerModels = Readonly<Record<string, string>>;

/** `env` (a settings file's, or nothing) with the current models and each `WORKER_BLANKED_ENV` name set to "" and its other entries kept. */
const blankedEnv = (env: Record<string, unknown> | undefined, models: WorkerModels = {}): Record<string, unknown> => ({
  ...env,
  ...models,
  ...Object.fromEntries(WORKER_BLANKED_ENV.map((name) => [name, ""])),
});

/**
 * `existing` (the text of any worker folder's settings file, or nothing) with each `WORKER_BLANKED_ENV`
 * name set to "" in its `env`. The no-role trim (the shared worker home, a fanout checkout) writes this
 * even when the host excludes no MCP server; a role home gets it through `applyRoleProfile`.
 */
export const applyWorkerEnv = (existing: string | undefined, models?: WorkerModels): ProfileResult => {
  let settings: Record<string, unknown> = {};
  if (existing !== undefined && existing.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      return { ok: false, error: "the settings file is not valid JSON; fix or remove it by hand" };
    }
    const record = asRecord(parsed);
    if (!record) return { ok: false, error: "the settings file is not a JSON object; fix or remove it by hand" };
    settings = record;
  }
  if (settings.env !== undefined && !asRecord(settings.env)) {
    return { ok: false, error: "`env` in the settings file is not an object; fix it by hand" };
  }
  const text = `${JSON.stringify({ ...settings, env: blankedEnv(asRecord(settings.env), models) }, null, 2)}\n`;
  return { ok: true, text, changed: text !== existing };
};

/**
 * `existing` (the text of a role home's settings file, or nothing) with the role's
 * `permissions.allow` and `permissions.deny` set. A role home belongs to the helper, so the two lists
 * are replaced, not merged: a profile that lost a rule loses it in the folder too.
 * `env` keeps its other entries and gets each `WORKER_BLANKED_ENV` name set to "".
 * Everything else in the file stays; a file that is not a settings object is refused.
 */
export const applyRoleProfile = (existing: string | undefined, role: WorkerRole, paths?: PromptRunPaths, models?: WorkerModels): ProfileResult => {
  let settings: Record<string, unknown> = {};
  if (existing !== undefined && existing.trim() !== "") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(existing);
    } catch {
      return { ok: false, error: "the settings file is not valid JSON; fix or remove it by hand" };
    }
    const record = asRecord(parsed);
    if (!record) return { ok: false, error: "the settings file is not a JSON object; fix or remove it by hand" };
    settings = record;
  }
  const permissions = settings.permissions;
  if (permissions !== undefined && !asRecord(permissions)) {
    return { ok: false, error: "`permissions` in the settings file is not an object; fix it by hand" };
  }
  const env = settings.env;
  if (env !== undefined && !asRecord(env)) {
    return { ok: false, error: "`env` in the settings file is not an object; fix it by hand" };
  }
  const profile = ROLE_PROFILES[role];
  const run = role === "verifier" && paths ? promptRunRules(paths) : { allow: [], deny: [] };
  const next = {
    ...settings,
    env: blankedEnv(asRecord(env), models),
    permissions: { ...asRecord(permissions), allow: [...profile.allow, ...run.allow], deny: [...profile.deny, ...run.deny] },
  };
  const text = `${JSON.stringify(next, null, 2)}\n`;
  return { ok: true, text, changed: text !== existing };
};

/** The profile a settings file carries, or undefined when it holds none; the helper's check that a role home is set. */
export const profileOf = (text: string): { allow: string[]; deny: string[] } | undefined => {
  try {
    const p = asRecord(asRecord(JSON.parse(text))?.permissions);
    const list = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    return p ? { allow: list(p.allow), deny: list(p.deny) } : undefined;
  } catch {
    return undefined;
  }
};
