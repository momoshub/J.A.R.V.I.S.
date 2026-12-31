import { describe, expect, test } from "bun:test";
import {
  applyRoleProfile,
  applyWorkerEnv,
  isWorkerRole,
  parseRoleMcpDeny,
  profileOf,
  ROLE_PROFILES,
  roleHomeDir,
  roleMcpDeny,
  WORKER_BLANKED_ENV,
  WORKER_ROLES,
} from "../../src/domain/workerRoles.ts";
import { OWNER_IDENTITY_ENV, TURN_TICKET_ENV } from "../../src/domain/turnEnv.ts";

describe("role profiles", () => {
  test("every role has one and the roles are the five the guides name", () => {
    expect([...WORKER_ROLES]).toEqual(["writer", "reviewer", "verifier", "investigator", "ui-tester"]);
    for (const r of WORKER_ROLES) expect(ROLE_PROFILES[r].allow.length).toBeGreaterThan(0);
    expect(isWorkerRole("reviewer")).toBe(true);
    expect(isWorkerRole("owner")).toBe(false);
  });

  test("read-only roles cannot edit, push or merge, and the writer cannot merge by hand", () => {
    for (const r of ["reviewer", "investigator", "ui-tester"] as const) {
      const { deny, allow } = ROLE_PROFILES[r];
      expect(deny).toContain("Edit");
      expect(deny).toContain("Bash(git push:*)");
      expect(deny).toContain("Bash(gh pr merge:*)");
      expect(deny).toContain("Bash(*github-app.sh pr-merge*)");
      expect(allow).not.toContain("Edit");
    }
    expect(ROLE_PROFILES.investigator.deny).toContain("Write");
    expect(ROLE_PROFILES.writer.deny).toContain("Bash(gh pr merge:*)");
    expect(ROLE_PROFILES.writer.deny).toContain("Bash(*github-app.sh pr-merge*)");
    expect(ROLE_PROFILES.writer.deny).not.toContain("Edit");
    expect(ROLE_PROFILES.writer.allow).toContain("Edit");
  });

  test("a reviewer may comment as the app and nothing else of it; the writer keeps the helper for its PR", () => {
    expect(ROLE_PROFILES.reviewer.allow).toContain("Bash(*github-app.sh comment*)");
    const denied = ROLE_PROFILES.reviewer.deny.join("\n");
    for (const a of ["pr-create", "pr-edit", "pr-close", "labels-add", "push", "git", "review"]) {
      expect(denied).toContain(`github-app.sh ${a}*`);
    }
    expect(denied).not.toContain("github-app.sh comment");
    expect(ROLE_PROFILES.writer.allow).toContain("Bash(*/bin/github-app.sh*)");
    expect(ROLE_PROFILES.writer.deny.join("\n")).not.toContain("github-app.sh pr-create");
  });

  test("no rule is both allowed and denied for a role", () => {
    for (const r of WORKER_ROLES) {
      const deny = new Set(ROLE_PROFILES[r].deny);
      expect(ROLE_PROFILES[r].allow.filter((a) => deny.has(a))).toEqual([]);
    }
  });
});

describe("rule syntax (checked against Claude Code 2.1.285)", () => {
  test("no rule mixes an inner * with the trailing :*, which the session reads as a literal prefix", () => {
    for (const r of WORKER_ROLES) {
      for (const rule of [...ROLE_PROFILES[r].allow, ...ROLE_PROFILES[r].deny]) {
        expect(/^Bash\(.*\*.*:\*\)$/.test(rule)).toBe(false);
      }
    }
  });

  test("a denied command is also denied behind an assignment, which a command substitution would otherwise slip through", () => {
    for (const r of ["writer", "reviewer"] as const) expect(ROLE_PROFILES[r].deny).toContain("Bash(*=* gh pr merge*)");
    expect(ROLE_PROFILES.reviewer.deny).toContain("Bash(*=* git push*)");
    expect(ROLE_PROFILES.reviewer.deny).toContain("Bash(git -C * push*)");
    expect(ROLE_PROFILES.reviewer.allow).toContain("Bash(*=* gh pr review*)");
  });

  test("global git options and GraphQL are shut for the read-only roles; the writer keeps GraphQL minus merge and push mutations", () => {
    for (const r of ["reviewer", "verifier", "investigator", "ui-tester"] as const) {
      expect(ROLE_PROFILES[r].deny).toContain("Bash(git -*)");
      expect(ROLE_PROFILES[r].deny).toContain("Bash(*=* git -*)");
      expect(ROLE_PROFILES[r].deny).toContain("Bash(gh api graphql*)");
    }
    expect(ROLE_PROFILES.writer.deny).not.toContain("Bash(git -*)");
    expect(ROLE_PROFILES.writer.deny).not.toContain("Bash(gh api graphql*)");
    for (const m of ["mergePullRequest", "AutoMerge", "createCommitOnBranch", "updateRef"]) {
      expect(ROLE_PROFILES.writer.deny).toContain(`Bash(gh api graphql*${m}*)`);
    }
    expect(ROLE_PROFILES.reviewer.deny).toContain("Bash(gh api*-XPUT*)");
  });

  test("gh api cannot put commits on the remote without a method flag: refs, blobs, trees, commits, PRs and dispatches", () => {
    for (const r of WORKER_ROLES) expect(ROLE_PROFILES[r].deny).toContain("Bash(gh api*/git/refs*)");
    for (const r of ["reviewer", "verifier", "investigator"] as const) {
      for (const p of ["/git/commits", "/git/trees", "/git/blobs", "/dispatches", "/pulls -"]) {
        expect(ROLE_PROFILES[r].deny).toContain(`Bash(gh api*${p}*)`);
      }
      expect(ROLE_PROFILES[r].deny).toContain("Bash(*=* gh api*/git/blobs*)");
    }
  });

  test("a read of a file through gh api is not denied", () => {
    expect(ROLE_PROFILES.reviewer.deny.join("\n")).not.toContain("/contents");
  });

  test("reviewer and verifier may write only to scratch with the file tools; the investigator not at all", () => {
    for (const r of ["reviewer", "verifier"] as const) {
      expect(ROLE_PROFILES[r].allow).not.toContain("Write");
      expect(ROLE_PROFILES[r].allow).toContain("Edit(//private/tmp/**)");
      expect(ROLE_PROFILES[r].deny).toContain("Edit(//Users/**)");
    }
    expect(ROLE_PROFILES.writer.allow).toContain("Write");
  });

  test("a path rule is an Edit(path) one: the session refuses Write(path)", () => {
    for (const r of WORKER_ROLES) {
      for (const rule of [...ROLE_PROFILES[r].allow, ...ROLE_PROFILES[r].deny]) expect(rule.startsWith("Write(")).toBe(false);
    }
  });

  test("a deny list has no repeats", () => {
    for (const r of WORKER_ROLES) expect(new Set(ROLE_PROFILES[r].deny).size).toBe(ROLE_PROFILES[r].deny.length);
  });

  test("git -C is never allowed (a wildcard before the subcommand also approves -c options); cd is", () => {
    for (const r of WORKER_ROLES) {
      expect(ROLE_PROFILES[r].allow.filter((a) => a.includes("git -C"))).toEqual([]);
      expect(ROLE_PROFILES[r].allow).toContain("Bash(cd:*)");
    }
  });
});

describe("raw osascript", () => {
  test("every worker role is denied osascript in each spelling, also behind an assignment; the allow lists never name it", () => {
    for (const r of WORKER_ROLES) {
      const deny = ROLE_PROFILES[r].deny;
      for (const p of ["osascript:*", "*/osascript*", "env osascript:*", "*=* osascript*"]) expect(deny).toContain(`Bash(${p})`);
      expect(ROLE_PROFILES[r].allow.some((a) => a.includes("osascript"))).toBe(false);
      // the raw driver is as bad as osascript: `agent-desktop press cmd+w` was the incident's own command
      for (const p of ["agent-desktop:*", "*/agent-desktop*", "env agent-desktop:*", "bunx agent-desktop:*", "npx agent-desktop:*"]) expect(deny).toContain(`Bash(${p})`);
      expect(deny).not.toContain("Bash(*=* agent-desktop*)");
      expect(ROLE_PROFILES[r].allow.some((a) => a.includes("agent-desktop"))).toBe(false);
    }
  });
});

describe("kill by name (bug #101)", () => {
  test("every role is denied pkill and killall in each spelling, also behind an assignment; kill <pid> stays allowed", () => {
    for (const r of WORKER_ROLES) {
      const deny = ROLE_PROFILES[r].deny;
      for (const c of ["pkill", "killall"]) {
        for (const p of [`${c}:*`, `*/${c}*`, `env ${c}:*`, `command ${c}:*`, `exec ${c}:*`, `sudo ${c}:*`, `*=* ${c}*`]) expect(deny).toContain(`Bash(${p})`);
      }
      expect(deny.some((d) => /^Bash\((\*=\* )?kill[ :*)]/.test(d))).toBe(false);
      expect(ROLE_PROFILES[r].allow.some((a) => /pkill|killall/.test(a))).toBe(false);
    }
  });
});

describe("checkout helper", () => {
  test("a reviewer and a verifier may run bin/worker-checkout.sh add and remove, the others not", () => {
    for (const r of ["reviewer", "verifier"] as const) {
      expect(ROLE_PROFILES[r].allow).toContain("Bash(*/bin/worker-checkout.sh add*)");
      expect(ROLE_PROFILES[r].allow).toContain("Bash(*/bin/worker-checkout.sh remove*)");
    }
    for (const r of ["writer", "investigator"] as const) {
      expect(ROLE_PROFILES[r].allow.some((a) => a.includes("worker-checkout"))).toBe(false);
    }
  });

  test("the helper is the only way in: no raw git worktree rule is allowed, and no commit, push or merge is", () => {
    for (const r of ["reviewer", "verifier"] as const) {
      expect(ROLE_PROFILES[r].allow.filter((a) => a.includes("worktree add"))).toEqual([]);
      for (const w of ["git push", "git commit", "git merge", "git checkout"]) expect(ROLE_PROFILES[r].deny).toContain(`Bash(${w}:*)`);
      expect(ROLE_PROFILES[r].deny).toContain("Bash(git -*)");
    }
  });
});

describe("npm / jest repos (momoshub)", () => {
  test("reviewer, verifier and writer may install from the lockfile and run the npm test runners", () => {
    for (const r of ["writer", "reviewer", "verifier"] as const) {
      for (const a of ["Bash(npm ci)", "Bash(npm run test:*)", "Bash(npm test:*)", "Bash(npx jest:*)"]) expect(ROLE_PROFILES[r].allow).toContain(a);
    }
    expect(ROLE_PROFILES.investigator.allow.some((a) => a.includes("npm") || a.includes("npx"))).toBe(false);
  });

  test("no open-ended npm: no npm install, publish or bare npx is allowed to a verifier", () => {
    const allow = ROLE_PROFILES.verifier.allow;
    for (const bad of ["Bash(npm install", "Bash(npm publish", "Bash(npx:*)", "Bash(npx *)", "Bash(npm:*)", "Bash(npm run:*)"]) {
      expect(allow.some((a) => a.startsWith(bad))).toBe(false);
    }
    expect(ROLE_PROFILES.verifier.deny).toContain("Bash(npx claude:*)");
  });

  test("git -C stays denied (it is the helper's job, `worker-checkout.sh add <pr> --repo <clone>`), and push, merge and edits stay denied", () => {
    for (const r of ["reviewer", "verifier"] as const) {
      const { allow, deny } = ROLE_PROFILES[r];
      expect(deny).toContain("Bash(git -*)");
      expect(allow.some((a) => a.startsWith("Bash(git -C"))).toBe(false);
      expect(allow.filter((a) => a.includes("worktree add") || a.includes("worktree remove"))).toEqual([]);
      for (const d of ["Bash(git push:*)", "Bash(git -C * push*)", "Bash(git merge:*)", "Bash(git commit:*)", "Bash(gh pr merge:*)", "Bash(*github-app.sh pr-merge*)", "Bash(*github-app.sh push*)", "Bash(*github-app.sh git*)", "Edit", "Edit(//Users/**)"]) {
        expect(deny).toContain(d);
      }
    }
    // the allowed helper takes extra arguments such as --repo
    expect(ROLE_PROFILES.verifier.allow).toContain("Bash(*/bin/worker-checkout.sh add*)");
  });

  test("the rules reach the settings file of a verifier home", () => {
    const r = applyRoleProfile(undefined, "verifier");
    if (!r.ok) throw new Error(r.error);
    const p = profileOf(r.text);
    expect(p?.allow).toContain("Bash(npx jest:*)");
    expect(p?.deny).toContain("Bash(git push:*)");
  });
});

describe("roleHomeDir", () => {
  test("sits next to the shared home, never inside it", () => {
    expect(roleHomeDir("/h/worker-home", "reviewer")).toBe("/h/worker-home-reviewer");
    expect(roleHomeDir("/h/worker-home/", "writer")).toBe("/h/worker-home-writer");
  });
});

describe("parseRoleMcpDeny / roleMcpDeny", () => {
  test("reads role=names pairs, drops blanks and repeats, and names an unknown role", () => {
    expect(parseRoleMcpDeny("reviewer=a, b;verifier=c;reviewer=a,d;;ghost=x;investigator=")).toEqual({
      deny: { reviewer: ["a", "b", "d"], verifier: ["c"], investigator: [] },
      unknown: ["ghost"],
    });
    expect(parseRoleMcpDeny(undefined)).toEqual({ deny: {}, unknown: [] });
  });

  test("a role loses the host-wide servers plus its own, once each", () => {
    expect(roleMcpDeny(["pg", "ch"], "reviewer=ch,x;writer=y", "reviewer")).toEqual(["pg", "ch", "x"]);
    expect(roleMcpDeny(["pg"], undefined, "writer")).toEqual(["pg"]);
  });
});

describe("applyRoleProfile", () => {
  test("a new file gets the role's lists", () => {
    const r = applyRoleProfile(undefined, "reviewer");
    if (!r.ok) throw new Error(r.error);
    expect(r.changed).toBe(true);
    expect(profileOf(r.text)).toEqual({ allow: [...ROLE_PROFILES.reviewer.allow], deny: [...ROLE_PROFILES.reviewer.deny] });
  });

  test("keeps every other setting, replaces the two lists, and is the same twice", () => {
    const existing = JSON.stringify({ deniedMcpServers: [{ serverName: "pg" }], permissions: { allow: ["Bash(old:*)"], deny: ["Bash(older:*)"], defaultMode: "default" } });
    const r = applyRoleProfile(existing, "investigator");
    if (!r.ok) throw new Error(r.error);
    const parsed = JSON.parse(r.text);
    expect(parsed.deniedMcpServers).toEqual([{ serverName: "pg" }]);
    expect(parsed.permissions.defaultMode).toBe("default");
    expect(parsed.permissions.allow).not.toContain("Bash(old:*)");
    expect(parsed.permissions.deny).toContain("Write");
    const again = applyRoleProfile(r.text, "investigator");
    expect(again.ok && again.changed).toBe(false);
  });

  test("refuses a file it cannot read as a settings object", () => {
    expect(applyRoleProfile("{nope", "writer").ok).toBe(false);
    expect(applyRoleProfile("[]", "writer").ok).toBe(false);
    expect(applyRoleProfile('{"permissions":[]}', "writer").ok).toBe(false);
    expect(applyRoleProfile('{"env":[]}', "writer").ok).toBe(false);
  });

  // A worker's terminal may hold a bot turn's tickets (bug #106: the run ticket; bug #108: the owner and Slack tickets
  // too, when the Orca app itself was started from a turn). Its own ticket file is the one it keeps.
  const INHERITED = {
    JARVIS_RUN_TICKET: "stale",
    JARVIS_OWNER_TICKET: "jvow_stale",
    JARVIS_OWNER_API_URL: "http://127.0.0.1:1/api/owner-ticket",
    JARVIS_SLACK_TICKET: "jvsl_stale",
    JARVIS_SLACK_API_URL: "http://127.0.0.1:1/api/slack",
    OWNER_SLACK_ID: "U0OWNER0001",
    BOT_SESSION_ID: "turn-session",
  };
  const BLANK = Object.fromEntries(Object.keys(INHERITED).map((name) => [name, ""]));

  test("the blank list covers every turn ticket, the owner's id and the turn's session id, never the worker's own ticket file (bugs #108, #115)", () => {
    expect([...WORKER_BLANKED_ENV].sort()).toEqual([...TURN_TICKET_ENV, ...OWNER_IDENTITY_ENV, "BOT_SESSION_ID"].sort());
    for (const name of Object.keys(INHERITED)) expect(WORKER_BLANKED_ENV).toContain(name);
    expect(WORKER_BLANKED_ENV).not.toContain("JARVIS_RUN_TICKET_FILE");
  });

  test("every role home blanks the inherited tickets and keeps the file's other env (bugs #106, #108)", () => {
    for (const role of WORKER_ROLES) {
      const r = applyRoleProfile(JSON.stringify({ env: { KEEP: "1", JARVIS_RUN_TICKET_FILE: "/own", ...INHERITED } }), role);
      if (!r.ok) throw new Error(r.error);
      expect(JSON.parse(r.text).env).toEqual({ KEEP: "1", JARVIS_RUN_TICKET_FILE: "/own", ...BLANK });
    }
    const fresh = applyRoleProfile(undefined, "writer");
    expect(fresh.ok && JSON.parse(fresh.text).env).toEqual(BLANK);
  });

  test("a folder with no role (shared home, fanout checkout) gets the same blanks and keeps the rest (bug #108)", () => {
    const r = applyWorkerEnv(JSON.stringify({ deniedMcpServers: [{ serverName: "x" }], env: { KEEP: "1", ...INHERITED } }));
    if (!r.ok) throw new Error(r.error);
    expect(JSON.parse(r.text)).toEqual({ deniedMcpServers: [{ serverName: "x" }], env: { KEEP: "1", ...BLANK } });
    const again = applyWorkerEnv(r.text);
    expect(again.ok && again.changed).toBe(false);
    const fresh = applyWorkerEnv(undefined);
    expect(fresh.ok && JSON.parse(fresh.text)).toEqual({ env: BLANK });
    expect(applyWorkerEnv("{nope").ok).toBe(false);
    expect(applyWorkerEnv("[]").ok).toBe(false);
    expect(applyWorkerEnv('{"env":[]}').ok).toBe(false);
  });
});

describe("prompt run helper", () => {
  const paths = { home: "/h/worker-verifier", repo: "/r/jarvis" };
  const verifier = () => {
    const r = applyRoleProfile(undefined, "verifier", paths);
    if (!r.ok) throw new Error(r.error);
    return profileOf(r.text) as { allow: string[]; deny: string[] };
  };

  test("a verifier's home gets the helper pinned to its own checkouts and the repository, never to any path", () => {
    const { allow } = verifier();
    expect(allow).toContain("Bash(bun /h/worker-verifier/checkouts/pr-*/bin/verify-prompt-run.ts*)");
    expect(allow).toContain("Bash(/h/worker-verifier/checkouts/pr-*/bin/verify-prompt-run.ts*)");
    expect(allow).toContain("Bash(bun /r/jarvis/bin/verify-prompt-run.ts:*)");
    expect(allow.filter((a) => a.includes("verify-prompt-run")).every((a) => /^Bash\((bun )?\/(h|r)\//.test(a))).toBe(true);
    expect(allow.some((a) => a.startsWith("Bash(*/bin/verify-prompt-run") || a.startsWith("Bash(bun */bin/verify-prompt-run"))).toBe(false);
  });

  test("a path that climbs out with .. next to the helper's name is denied", () => {
    expect(verifier().deny).toContain("Bash(*..*verify-prompt-run**)");
  });

  test("no static profile and no other role carries the helper", () => {
    for (const r of WORKER_ROLES) expect(ROLE_PROFILES[r].allow.some((a) => a.includes("verify-prompt-run"))).toBe(false);
    for (const r of ["writer", "reviewer", "investigator"] as const) {
      const out = applyRoleProfile(undefined, r, paths);
      expect(out.ok && out.text.includes("verify-prompt-run")).toBe(false);
    }
    expect(applyRoleProfile(undefined, "verifier").ok).toBe(true);
  });

  test("raw claude is denied to a verifier, also behind an assignment", () => {
    expect(ROLE_PROFILES.verifier.deny).toContain("Bash(claude:*)");
    expect(ROLE_PROFILES.verifier.deny).toContain("Bash(*=* claude*)");
    for (const d of ["Bash(*/bin/claude*)", "Bash(env claude:*)", "Bash(command claude:*)", "Bash(exec claude:*)", "Bash(bunx claude:*)"]) expect(ROLE_PROFILES.verifier.deny).toContain(d);
    expect(verifier().allow.some((a) => /^Bash\((\*=\* )?claude/.test(a))).toBe(false);
  });
});

/**
 * How the session reads a `Bash(...)` rule, close enough to pin which commands a list catches: `x:*` is the prefix
 * `x`, anything else a glob where `*` matches any run of characters, spaces included, over the whole command.
 */
const matches = (rule: string, cmd: string): boolean => {
  const m = /^Bash\((.*)\)$/.exec(rule);
  if (!m) return false;
  const body = m[1] ?? "";
  if (body.endsWith(":*")) return cmd.startsWith(body.slice(0, -2));
  const re = new RegExp(`^${body.split("*").map((p) => p.replace(/[.+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return re.test(cmd);
};
const denied = (role: (typeof WORKER_ROLES)[number], cmd: string): boolean => ROLE_PROFILES[role].deny.some((d) => matches(d, cmd));
const allowed = (role: (typeof WORKER_ROLES)[number], cmd: string): boolean => ROLE_PROFILES[role].allow.some((a) => matches(a, cmd));

describe("ui-tester (bug #115)", () => {
  const REPO = "/Users/someone/repo";
  const WRAPPER = [
    `bun ${REPO}/bin/desktop.ts agent-desktop snapshot --app "Brave Browser" -i --compact`,
    `bun ${REPO}/bin/desktop.ts agent-desktop click @e12`,
    `${REPO}/bin/desktop.ts mac-ui tree "Brave Browser" --depth 3`,
    `bun ${REPO}/bin/desktop.ts release`,
  ];
  const UPLOAD = [`${REPO}/bin/slack-upload.sh C0TEST0001 1700000000.000100 /tmp/shot.png`, `bash ${REPO}/bin/slack-upload.sh C0TEST0001 1700000000.000100 /tmp/shot.png`];

  test("may run the desktop wrapper and the Slack upload helper, and no deny rule catches them", () => {
    for (const c of [...WRAPPER, ...UPLOAD]) {
      expect(allowed("ui-tester", c)).toBe(true);
      expect(denied("ui-tester", c)).toBe(false);
    }
  });

  test("raw drivers stay denied: agent-desktop, osascript and bin/mac-ui.js run directly", () => {
    for (const c of [
      'agent-desktop press cmd+w --app "Brave Browser"',
      "/opt/homebrew/bin/agent-desktop click @e1",
      "osascript -l JavaScript /x/scripts/click.js 10 10",
      `osascript -l JavaScript ${REPO}/bin/mac-ui.js click Brave OK`,
      'bin/mac-ui.js key "Brave Browser" return',
      "./bin/mac-ui.js apps",
      `${REPO}/bin/mac-ui.js type Brave hello`,
      `env ${REPO}/bin/mac-ui.js apps`,
    ]) expect(denied("ui-tester", c)).toBe(true);
  });

  test("builds, pushes, merges and edits nothing", () => {
    for (const c of ["git push origin x", "git commit -m x", "GH_TOKEN=$(gh auth token -u x) gh pr merge 1", "gh pr create --fill", "gh pr review 1 --approve", `${REPO}/bin/github-app.sh pr-merge momoshub/x 1`, `${REPO}/bin/github-app.sh git momoshub/x /w -- push`, "git worktree add /w -b b origin/main"]) {
      expect(denied("ui-tester", c)).toBe(true);
    }
    const { allow, deny } = ROLE_PROFILES["ui-tester"];
    for (const d of ["Edit", "NotebookEdit", "Edit(//Users/**)", "Bash(git push:*)", "Bash(gh pr merge:*)", "Bash(*github-app.sh pr-merge*)"]) expect(deny).toContain(d);
    for (const a of ["Edit", "Write", "Bash(git:*)", "Bash(bun run:*)"]) expect(allow).not.toContain(a);
    expect(allow).toContain("Edit(//tmp/**)");
    expect(allow).toContain("Bash(*github-app.sh comment*)");
  });

  test("every other role still denies the raw drivers and is allowed no Slack upload", () => {
    for (const r of WORKER_ROLES) {
      for (const c of ["agent-desktop press cmd+w", "osascript -e x", "./bin/mac-ui.js apps", `${REPO}/bin/mac-ui.js apps`]) expect(denied(r, c)).toBe(true);
      if (r === "ui-tester") continue;
      expect(ROLE_PROFILES[r].allow.some((a) => a.includes("desktop.ts") || a.includes("slack-upload"))).toBe(false);
    }
  });

  test("reading, diffing or committing a change to bin/mac-ui.js or bin/desktop.ts is not refused (plan check)", () => {
    for (const r of WORKER_ROLES) {
      for (const c of ["git diff -- bin/mac-ui.js", "git show HEAD -- bin/desktop.ts", "cat bin/mac-ui.js", "grep -n click bin/mac-ui.js", "rg release-keys bin/desktop.ts"]) {
        expect(denied(r, c)).toBe(false);
      }
    }
    expect(denied("writer", "git add bin/mac-ui.js bin/desktop.ts")).toBe(false);
    expect(denied("writer", `${REPO}/bin/github-app.sh git momoshub/x /w -- commit -m "deny running bin/mac-ui.js"`)).toBe(false);
  });

  test("its home sits next to the shared one and takes the role's own MCP exclusions", () => {
    expect(roleHomeDir("/h/worker-home", "ui-tester")).toBe("/h/worker-home-ui-tester");
    expect(roleMcpDeny(["pg"], "ui-tester=ch;reviewer=x", "ui-tester")).toEqual(["pg", "ch"]);
    expect(parseRoleMcpDeny("ui-tester=a").unknown).toEqual([]);
  });

  test("its settings file carries the profile and blanks the turn's session id", () => {
    const r = applyRoleProfile(JSON.stringify({ env: { BOT_SESSION_ID: "turn-session" } }), "ui-tester");
    if (!r.ok) throw new Error(r.error);
    expect(profileOf(r.text)).toEqual({ allow: [...ROLE_PROFILES["ui-tester"].allow], deny: [...ROLE_PROFILES["ui-tester"].deny] });
    expect(JSON.parse(r.text).env.BOT_SESSION_ID).toBe("");
  });
});
