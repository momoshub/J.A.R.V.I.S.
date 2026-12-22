import { POLICY_DOC_DIR, POLICY_DOC_NAMES } from "./policyDocs.ts";

/**
 * Risk by behaviour, not by folder: classify a diff by what it can CHANGE, and
 * fail closed. The PATH decides the floor; no line of content ever lowers it
 * (rounds 1 to 15 of PR #137 each found a new way to make a line look like prose
 * or a comment, so no line is read to lower a class). Three classes, low to high:
 *
 *   docs        - a plain doc file an agent never loads: `.md`, `.rst`, images,
 *                 pdf, LICENSE/NOTICE, outside every steering path. Nothing else
 *                 (not svg, txt, mdx, a lockfile or a requirements file)
 *   runtime     - everything else: any code file (a comment-only change too), a
 *                 test, config, anything unrecognised, and every STEERING file
 *                 (CLAUDE.md, AGENTS.md, prompt guides, adapter skills, settings,
 *                 mcp config, hooks: whatever the runtime loads as instructions
 *                 or config)
 *   capability  - what the bot or its workers are ALLOWED to do: settings, mcp
 *                 config and hook files, dependencies, CI, the Slack manifest,
 *                 and a code line that names a tool, command, role, ticket,
 *                 permission, network, credential or process-execution call
 *
 * Lines can only RAISE a class (a code line naming a capability). The class of a
 * PR is the highest class of its files; routing follows it: docs none, anything
 * else a reviewer plus a verifier. The probe report is ADVISORY and owed only
 * when the system prompt source (SYSTEM_PROMPT_SOURCES), a prompt guide or an
 * adapter skill changed: AGENTS.md, ARCHITECTURE.md and any other .ts file do
 * not owe it, and a loss never blocks a merge. Pure: the diff comes in as
 * text, the bin wrapper reads git.
 */

export type RiskClass = "docs" | "runtime" | "capability";

export const RISK_ORDER: readonly RiskClass[] = ["docs", "runtime", "capability"];

export type CapabilityKind = "tools" | "commands" | "roles" | "tickets" | "permissions" | "network" | "credentials" | "exec" | "dependencies" | "ci";

/** One file of a diff: its patch is the unified-diff text from its first `@@` on. */
export type ChangedFile = {
  readonly path: string;
  readonly oldPath?: string;
  readonly patch: string;
  readonly binary?: boolean;
  /** A mode change (`chmod +x`) with or without content changes. */
  readonly modeChanged?: boolean;
  readonly deleted?: boolean;
  /** What changed could not be read (an unreadable file, a directory where a file was): it fails closed to `capability`. */
  readonly unverifiable?: boolean;
};

export type FileRisk = {
  readonly path: string;
  readonly class: RiskClass;
  readonly reasons: readonly string[];
};

export type Routing = {
  /** A standalone reviewer reads the diff before the merge. */
  readonly reviewer: boolean;
  /** A separate verifier runs the change on the PR head. */
  readonly verifier: boolean;
  /** The probe report (`bin/probe-harness.ts`) is pasted in the PR body. Advisory: a loss never blocks the merge. */
  readonly probe: boolean;
};

export type RiskReport = {
  readonly class: RiskClass;
  readonly routing: Routing;
  readonly files: readonly FileRisk[];
  /** Every distinct reason across the files, for the PR body. */
  readonly reasons: readonly string[];
};

const rank = (c: RiskClass): number => RISK_ORDER.indexOf(c);
const highest = (classes: readonly RiskClass[]): RiskClass => classes.reduce<RiskClass>((a, b) => (rank(b) > rank(a) ? b : a), "docs");

/** What each class owes before it merges. */
export const routingFor = (cls: RiskClass, hasPromptText: boolean): Routing => ({
  reviewer: cls !== "docs",
  verifier: cls !== "docs",
  probe: hasPromptText,
});

// --- the capability table: one regex per way a change can widen what the bot may do ---

const CAPABILITY_PATTERNS: readonly { readonly kind: CapabilityKind; readonly re: RegExp }[] = [
  { kind: "tools", re: /allowed[-_ ]?tools|disallowed[-_ ]?tools|\bBash\([^)]*\)|\bORCA_DENY\b|\bmcpServers\b|\bmcp__[\w-]+|mcp[-_]config|--dangerously|permission[-_]mode|bypassPermissions|\bsandbox\b|\bdeny[-_ ]?list\b|\ballow[-_ ]?list\b/i },
  { kind: "commands", re: /\bregisterCommand\b|\bdefineCommand\b|\bCommandSpec\b|\bCOMMANDS\b|\bcommandHandlers?\b/ },
  { kind: "roles", re: /\broleSeed\b|\bROLE_[A-Z_]+\b|\bseedRoles?\b|\bRoleGrant\b|\broles?\.(?:grant|revoke|assign)\b|\bgrantRole\b/i },
  { kind: "tickets", re: /\bJARVIS_RUN_TICKET|\bworker-ticket\b|\bworkerTicket\w*|\bmintTicket\b|\bticket(?:Ttl|Scope|Actions)\b/ },
  { kind: "permissions", re: /\bhasPermission\b|\bisAllowed\b|\bauthori[sz]e\w*\(|\bcan[A-Z]\w*\(|\bPERMISSIONS?\b|\bpermissions?\s*[:=(]|\bgrants?\s*[:=(]|\bchmod\b|\bsudo\b|\bowner[-_]only\b/ },
  { kind: "network", re: /\bfetch\(|\bBun\.serve\b|\bcreateServer\b|\.listen\(|\bnew WebSocket\b|["']node:(?:http|https|net|dgram|tls)["']|\bBun\.connect\b|\bcurl\s+-|\bwget\s|\bhostname\s*:|\bAccess-Control-Allow/ },
  { kind: "credentials", re: /\bGH_TOKEN\b|\b[A-Z][A-Z0-9]*_(?:TOKEN|SECRET|API_KEY|PASSWORD)\b|\bPRIVATE_KEY\b|\bprocess\.env\.\w*(?:TOKEN|SECRET|KEY|PASSWORD)|\.pem\b|\bAuthorization\s*[:=]|\bBearer \$|\bkeychain\b|\bsecrets\.\w/ },
  { kind: "exec", re: /\bBun\.spawn(?:Sync)?\b|\bchild_process\b|\bexecSync\b|\bspawnSync\b|(?<![.\w])exec\(|\beval\(|\bnew Function\(|\bBun\.\$|\bshell:\s*true\b/ },
];

const LOCKFILE_RE = /(?:^|\/)(?:bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.yaml|Cargo\.lock|poetry\.lock|uv\.lock|Pipfile\.lock|Gemfile\.lock|composer\.lock|go\.sum)$/i;
/** Manifests and requirement lists of other ecosystems: what they name is what gets installed. */
const DEPENDENCY_FILE_RE = /(?:^|\/)(?:[\w.-]*requirements[\w.-]*\.(?:txt|in)|constraints[\w.-]*\.(?:txt|in)|requirements\/[\w.\/-]+\.(?:txt|in)|Pipfile|Cargo\.toml|pyproject\.toml|go\.mod|Gemfile|composer\.json|pom\.xml|build\.gradle(?:\.kts)?|environment\.ya?ml|packages\.lock\.json|npm-shrinkwrap\.json|\.tool-versions|\.python-version|\.nvmrc)$/i;
const PACKAGE_JSON_RE = /(?:^|\/)package\.json$/i;
const WORKFLOW_RE = /(?:^|\/)\.github\/(?:workflows|actions)\//;
const MANIFEST_RE = /(?:^|\/)slack-app-manifest\.ya?ml$/;
const TEST_PATH_RE = /(?:^|\/)(?:tests?|e2e|__tests__)\/|\.(?:test|spec|e2e)\.[cm]?[tj]sx?$/;
const GITHOOK_RE = /(?:^|\/)\.githooks\//;

/**
 * The system prompt's source: `buildSystemPromptParts` in personality.ts and the modules it imports for rule text (the prompt guides in
 * promptGuides.ts among them). Listed by file, so a plain .ts file, AGENTS.md and ARCHITECTURE.md stay out. A module the prompt starts to import is added here (a test walks the imports and fails on one that is not).
 */
export const SYSTEM_PROMPT_SOURCES: readonly string[] = ["personality", "promptGuides", "selfUpdate", "roleTicketRule", "investigation", "ticketPrompt", "credentialGap", "slackRead", "macUi", "slackFormat", "blockKit", "kitEvents", "threadBrief", "workerMcp", "reviewConvergence", "workerReport", "playground", "adapter", "coordinator"];
/** What owes a probe report: the system prompt source, a prompt guide or adapter skill file (data/prompt-guides, data/adapter-mirror) when one is on disk. */
/** The one regex for "is this path the system prompt source": the classifier and the verifier brief both use it. */
export const SYSTEM_PROMPT_RE = new RegExp(`^src/domain/(?:${SYSTEM_PROMPT_SOURCES.join("|")})\\.ts$`);
const PROBE_PATH_RE = new RegExp(`${SYSTEM_PROMPT_RE.source}|(?:^|/)(?:prompt-guides|adapter-mirror)/`);

/** What the runtime loads as instructions: instruction files, prompt guides, adapter skills, probe cases, agent and editor rule folders. Any extension: the path decides. */
// POLICY_DOC_NAMES is the list the verifier brief pastes as policy (SECURITY.md, ARCHITECTURE.md, AGENTS.md, CLAUDE.md), imported so this file keeps no copy that can drift
// and POLICY_DOC_DIR (`docs/agents/`, the guides AGENTS.md points to) is loaded as instructions too, whatever its extension
const POLICY_DOC_RE = new RegExp(`(?:^|/)(?:${POLICY_DOC_NAMES.map((n) => n.replace(".", "\\.")).join("|")})$|(?:^|/)${POLICY_DOC_DIR.replace(/[./]/g, "\\$&")}`, "i");
const STEERING_PATH_RE = /(?:^|\/)(?:CLAUDE|AGENTS?|GEMINI|ADAPTER|CARD)(?:\.local|\.override)?\.md$|(?:^|\/)\.(?:windsurf|roo|kiro|junie|gemini|amazonq|continue|augment|trae|agent)\/|(?:^|\/)(?:CONVENTIONS\.md|output-styles\/)|(?:^|\/)(?:commands|agents)\/|(?:^|\/)SKILL\.md$|(?:^|\/)\.claude\/|(?:^|\/)skills\/|(?:^|\/)adapter-mirror\/|(?:^|\/)prompt-guides\/|(?:^|\/)docs\/probe-cases\/|(?:^|\/)\.github\/(?:copilot-instructions\.md|(?:instructions|prompts|agents|chatmodes)\/)|(?:^|\/)\.(?:cursor|clinerules)\//i;
/** What the runtime loads as config that grants tools or runs commands: settings, mcp config, hooks. */
const STEERING_CONFIG_RE = /(?:^|\/)settings[^/]*\.json$|(?:^|\/)\.?mcp[^/]*\.json$|(?:^|\/)\.?hooks?\/|(?:^|\/)\.husky\//i;
// Only what cannot run or name a dependency: no svg (a `<script>`), no txt (`requirements.txt`), no mdx (compiled JSX with expressions)
const DOC_EXT_RE = /\.(?:md|rst|png|jpe?g|gif|webp|ico|pdf)$|(?:^|\/)(?:LICENSE|NOTICE)$/i;

/** Settings, mcp config and hooks: steering that grants tools or runs commands, a `capability` by path. */
export const isSteeringConfigPath = (p: string): boolean => STEERING_CONFIG_RE.test(p);
export const isSteeringPath = (p: string): boolean => POLICY_DOC_RE.test(p) || STEERING_PATH_RE.test(p) || STEERING_CONFIG_RE.test(p);
/** A plain doc file outside every steering and capability path: the only kind of path that is `docs`, for the script and for the merge gate alike. */
// the paths that are a capability by where they sit, not by what they hold: a README in a workflow, action or hook folder is not a doc either
const CAPABILITY_PATH_RES: readonly RegExp[] = [LOCKFILE_RE, DEPENDENCY_FILE_RE, PACKAGE_JSON_RE, MANIFEST_RE, WORKFLOW_RE, GITHOOK_RE];
export const isDocPath = (p: string): boolean => DOC_EXT_RE.test(p) && !isSteeringPath(p) && !CAPABILITY_PATH_RES.some((re) => re.test(p));

/**
 * The scripts, rules and cases that judge a PR: the risk class, the probe, the verifier brief, the flow audit,
 * the merge gate and the replay and reviewer eval cases. A PR may edit them, but the run that judges it reads
 * the base version (`bin/judge-from-base.sh`), so an edit to one is listed for extra scrutiny, never trusted to grade itself.
 */
const JUDGE_PATH_RE = /^(?:bin\/(?:probe-harness|risk-class|verify-brief|flow-audit-brief|reviewer-metrics)\.ts|bin\/(?:merge-when-green|judge-from-base)\.sh|src\/domain\/(?:probe|riskClass|verifyBrief|flowAudit|mergeGate|reviewerMetrics)\.ts|docs\/(?:probe-cases|reviewer-evals)\/|\.claude\/skills\/verify\/)/;
export const judgeFilesIn = (paths: readonly string[]): string[] => [...new Set(paths.filter((p) => JUDGE_PATH_RE.test(p)))].sort();

type Line = { readonly sign: "+" | "-"; readonly text: string };

/**
 * The added and removed lines of a patch (a removed guard is as much a change
 * as an added one). Context lines are not changes. A hunk cannot say whether a
 * line is code, a comment or text inside a string, so no line is ever read as a
 * comment: a line of code is code whatever it starts with.
 */
const changedLines = (patch: string): Line[] => {
  const out: Line[] = [];
  for (const raw of patch.split("\n")) {
    // a patch starts at its first `@@`, so a `+++` or `---` here is a changed line that begins with `++` or `--`, never a header
    if (raw.startsWith("+")) out.push({ sign: "+", text: raw.slice(1) });
    else if (raw.startsWith("-")) out.push({ sign: "-", text: raw.slice(1) });
  }
  return out;
};

/** An import only names a module; what it does with it is on the lines that call it. */
const IMPORT_LINE_RE = /^\s*(?:import\b|\}\s*from\s|export\s+(?:\*|\{[^}]*\})\s+from\b)/;

const capabilityOf = (text: string): CapabilityKind | undefined => (IMPORT_LINE_RE.test(text) ? undefined : CAPABILITY_PATTERNS.find((p) => p.re.test(text))?.kind);

type Verdict = { readonly class: RiskClass; readonly reason: string; readonly promptText: boolean };

const classifyFile = (file: ChangedFile): { risk: FileRisk; promptText: boolean } => {
  // every path the file had counts: a rename out of a workflow, a hook or a steering folder keeps that class
  const paths = [file.path, ...(file.oldPath !== undefined && file.oldPath !== file.path ? [file.oldPath] : [])];
  const any = (re: RegExp): boolean => paths.some((p) => re.test(p));
  const verdicts: Verdict[] = [];
  const push = (cls: RiskClass, reason: string, promptText = false): void => void verdicts.push({ class: cls, reason, promptText });

  if (paths.some((p) => POLICY_DOC_RE.test(p) || STEERING_PATH_RE.test(p))) push("runtime", "steering file (the path decides, no line is read)", any(PROBE_PATH_RE));
  if (paths.some((p) => SYSTEM_PROMPT_RE.test(p))) push("runtime", "system prompt source (the path decides)", true);
  if (paths.some((p) => STEERING_CONFIG_RE.test(p))) push("capability", "tools, mcp servers or hooks: settings, mcp config or hooks file");
  if (any(LOCKFILE_RE)) push("capability", "dependencies: lockfile changed");
  if (any(DEPENDENCY_FILE_RE) || any(PACKAGE_JSON_RE)) push("capability", "dependencies: manifest or requirements file changed");
  if (any(MANIFEST_RE)) push("capability", "permissions: slack app manifest changed");
  if (any(WORKFLOW_RE)) push("capability", "ci: workflow changed");
  if (any(GITHOOK_RE)) push("capability", "exec: git hook changed");
  if (file.unverifiable === true) push("capability", "unverifiable: the change could not be read");

  // a code line can only RAISE the class: it names a capability. Tests mention tokens and spawn processes all day
  // (runtime, never scanned) and markdown prose mentions every capability word (the path already decided its class)
  const scan = !file.binary && !TEST_PATH_RE.test(file.path) && !paths.every((p) => /\.md$/i.test(p) || isDocPath(p));
  if (scan) {
    for (const { text } of changedLines(file.patch)) {
      const cap = capabilityOf(text);
      if (cap !== undefined) push("capability", `${cap}: ${text.trim().slice(0, 60)}`);
    }
  }

  // docs only when every path is a plain doc path (a binary asset, a delete or an edit alike); a mode change (an executable or a symlink) is never docs
  if (verdicts.length === 0) {
    const docs = paths.every(isDocPath) && file.modeChanged !== true;
    push(docs ? "docs" : "runtime", docs ? "doc file" : file.modeChanged ? "file mode change" : file.binary ? "binary file" : "code, config or anything unrecognised");
  }
  const cls = highest(verdicts.map((v) => v.class));
  const reasons = [...new Set(verdicts.filter((v) => v.class === cls || v.promptText).map((v) => v.reason))];
  return { risk: { path: file.path, class: cls, reasons }, promptText: verdicts.some((v) => v.promptText) };
};

export const classifyDiff = (files: readonly ChangedFile[]): RiskReport => {
  const results = files.map(classifyFile);
  const cls = highest(results.map((r) => r.risk.class));
  const reasons = [...new Set(results.flatMap((r) => r.risk.reasons))];
  return {
    class: cls,
    routing: routingFor(cls, results.some((r) => r.promptText)),
    files: results.map((r) => r.risk),
    reasons,
  };
};

// --- unified diff parsing ---

const stripPrefix = (p: string): string => p.replace(/^[ab]\//, "");

/** The name in an unquoted `a/X b/X` header, when both halves are the same name. */
const symmetricHeaderName = (rest: string): string | undefined => {
  const len = (rest.length - 5) / 2;
  if (!Number.isInteger(len) || len < 1) return undefined;
  const name = rest.slice(2, 2 + len);
  return rest === `a/${name} b/${name}` ? name : undefined;
};

/** Parse `git diff` / `gh pr diff` output into files. Quoted and `/dev/null` paths are handled; unknown lines are ignored. */
export const parseUnifiedDiff = (text: string): ChangedFile[] => {
  const files: ChangedFile[] = [];
  let cur: { path: string; oldPath?: string; patch: string[]; binary: boolean; modeChanged: boolean; deleted: boolean } | undefined;
  const flush = () => {
    if (cur) files.push({ path: cur.path, ...(cur.oldPath !== undefined ? { oldPath: cur.oldPath } : {}), patch: cur.patch.join("\n"), binary: cur.binary, modeChanged: cur.modeChanged, deleted: cur.deleted });
    cur = undefined;
  };
  let inHunk = false;
  for (const raw of text.split("\n")) {
    const header = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(raw);
    // a hunk line always starts with a space, `+`, `-` or `\`, so a line that opens with `diff --git` is never content
    if (header) {
      flush();
      // `a/X b/X` (an edit) is read as X twice, so a name holding ` b/` (`a b/x.json`) is not split at it; a rename's names come from its own lines below
      const both = symmetricHeaderName(raw.slice("diff --git ".length));
      const [, a = "", b = ""] = both !== undefined ? [raw, both, both] : header;
      cur = { path: b, ...(a !== b ? { oldPath: a } : {}), patch: [], binary: false, modeChanged: false, deleted: false };
      inHunk = false;
      continue;
    }
    if (!cur) continue;
    if (raw.startsWith("@@")) inHunk = true;
    if (inHunk) {
      cur.patch.push(raw);
      continue;
    }
    if (raw.startsWith("rename from ")) cur.oldPath = raw.slice("rename from ".length);
    else if (raw.startsWith("rename to ")) cur.path = raw.slice("rename to ".length);
    else if (raw.startsWith("old mode ") || raw.startsWith("new mode ")) cur.modeChanged = true;
    else if (raw.startsWith("deleted file mode")) cur.deleted = true;
    // a new file that is executable (100755), a symlink (120000) or a gitlink (160000) is not plain text whatever its path
    else if (raw.startsWith("new file mode ") && !raw.endsWith(" 100644")) cur.modeChanged = true;
    // an edited file keeps its mode on the index line: an existing executable or symlink at a doc path is still one
    else if (/^index [0-9a-f]+\.\.[0-9a-f]+ [0-7]{6}$/.test(raw) && !raw.endsWith(" 100644")) cur.modeChanged = true;
    else if (raw.startsWith("Binary files ") || raw.startsWith("GIT binary patch")) cur.binary = true;
    // git ends a ---/+++ name that holds a space with a TAB: dropped, or every `$`-anchored steering rule misses the path
    else if (raw.startsWith("+++ ") && raw !== "+++ /dev/null") cur.path = stripPrefix(raw.slice(4).replace(/\t$/, "").replace(/^"|"$/g, ""));
  }
  flush();
  return files;
};

/** A name from `git diff -z --name-status`, verbatim; a rename or copy also carries the old one. */
export type GitPath = { readonly path: string; readonly oldPath?: string };

/**
 * `git diff -z --name-status` read into names: NUL-separated, so every name is
 * verbatim whatever its bytes (a space, a tab, a quote, non-ASCII), where the
 * patch's own headers quote, escape or tab-end them. A rename or copy (`R…`,
 * `C…`) carries the old name, then the new. A record cut short is unreadable:
 * `undefined`, never a shorter list.
 */
export const parseNameStatusZ = (text: string): readonly GitPath[] | undefined => {
  const parts = text.split("\0");
  if (parts[parts.length - 1] === "") parts.pop();
  const out: GitPath[] = [];
  for (let i = 0; i < parts.length; ) {
    const status = parts[i++] ?? "";
    if (/^[RC]/.test(status)) {
      const oldPath = parts[i++];
      const path = parts[i++];
      if (oldPath === undefined || path === undefined) return undefined;
      out.push({ path, oldPath });
    } else {
      const path = parts[i++];
      if (path === undefined) return undefined;
      out.push({ path });
    }
  }
  return out;
};

/**
 * Put one `-z` record's verbatim name on every block of that record's own diff
 * (`git diff ... -- :(literal)<names>`), so no name is ever read from a patch
 * header: git quotes, escapes or tab-ends those, and a quoted name holding ` b/`
 * splits wrong. A type change (file to symlink) gives two blocks, a delete and an
 * add: both take the name. A diff that gives no block is still a change and fails
 * closed: an unreadable file at that name (never docs, and its path still decides
 * the floor).
 */
export const namedBlocks = (blocks: readonly ChangedFile[], name: GitPath): readonly ChangedFile[] => {
  const withName = (f: ChangedFile): ChangedFile => {
    const { oldPath: _old, ...rest } = f;
    return { ...rest, path: name.path, ...(name.oldPath !== undefined ? { oldPath: name.oldPath } : {}) };
  };
  return blocks.length > 0 ? blocks.map(withName) : [withName({ path: name.path, patch: "", modeChanged: true })];
};

export type UntrackedContent = { readonly kind: "link" } | { readonly kind: "binary"; readonly executable: boolean } | { readonly kind: "text"; readonly executable: boolean; readonly text: string };

/**
 * An untracked file as an addition, built from the file itself rather than a
 * diff text, so its name is never written into a header that could be misread
 * and no name is refused. A symlink or a directory is not text (never docs), an
 * executable is a mode change, like `new file mode 100755` in a real diff.
 */
export const untrackedFile = (path: string, content: UntrackedContent): ChangedFile => {
  if (content.kind === "link") return { path, patch: "@@ -0,0 +1 @@\n+symlink", binary: false, modeChanged: true, deleted: false };
  if (content.kind === "binary") return { path, patch: "", binary: true, modeChanged: content.executable, deleted: false };
  const lines = content.text.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return { path, patch: [`@@ -0,0 +1,${lines.length} @@`, ...lines.map((l) => `+${l}`)].join("\n"), binary: false, modeChanged: content.executable, deleted: false };
};

export const formatRiskReport = (report: RiskReport): string => {
  const yn = (b: boolean) => (b ? "yes" : "no");
  const lines = [
    `risk class: ${report.class}`,
    `reviewer: ${yn(report.routing.reviewer)}`,
    `verifier: ${yn(report.routing.verifier)}`,
    `probe report (advisory): ${yn(report.routing.probe)}`,
    "files:",
    ...report.files.map((f) => `  ${f.class.padEnd(10)} ${f.path}${f.reasons.length > 0 ? `  (${f.reasons.slice(0, 3).join("; ")})` : ""}`),
  ];
  const judges = judgeFilesIn(report.files.map((f) => f.path));
  if (judges.length > 0) lines.push(`judge files edited: ${judges.join(", ")} (a PR may edit them, but the run that judges it reads the base: use bin/judge-from-base.sh; the reviewer and auditor look at them first)`);
  return lines.join("\n");
};
