// @feature admin dashboard | a web page on the host for settings, roles, memory, usage, conversations and posting or editing messages | more: docs/agents/dashboard.md | off: loopback only, and it needs the admin secret | find: web ui, console, panel, charts, config, browser
/**
 * Admin dashboard server (Bun.serve), bound to loopback.
 *
 * Serves a React single-page app (built to `distDir`) plus a JSON API under
 * `/api`. Loopback proves nothing about the caller (a sandboxed turn may reach
 * the port), so every API route is closed by default: the admin routes need the
 * shared secret as a bearer (`domain/dashboardAuth.ts`), the routes that carry a
 * ticket keep their own ticket check, and only `/health` and the static bundle
 * are open. A POST also passes the same-origin/allow-listed Origin check (CSRF).
 * Mutations still refuse to touch the owner record.
 */
import { join, normalize } from "node:path";
import { describeConnection, isListening, type ConnectionHealth } from "../../domain/connectionHealth.ts";
import { describeUiAccess, type UiAccess } from "../../domain/uiAccess.ts";
import { UNSIGNED } from "../../domain/messageFooter.ts";
import type { BotProfile } from "../../application/botProfile.ts";
import type { SlackAdminPort } from "../../application/slackAdmin.ts";
import type { DraftReply } from "../../application/draftReply.ts";
import { createDashboardService, type DashboardPorts, type MemoryAdapterPort, type Outcome } from "../../application/dashboard.ts";
import type { Clock } from "../../application/ports.ts";
import type { CommandLogRepo } from "../db/commandLogRepo.ts";
import type { UsageRepo } from "../db/usageRepo.ts";
import type { MessageRepo } from "../db/messageRepo.ts";
import type { ThreadBriefRepo } from "../db/threadBriefRepo.ts";
import type { UserRepo } from "../db/userRepo.ts";
import type { LearningsRepo } from "../db/learningsRepo.ts";
import type { LearningApprovalDeps } from "../../application/learningApproval.ts";
import type { KitViewRepo } from "../db/kitViewRepo.ts";
import type { SettingsRepo } from "../db/settingsRepo.ts";
import type { RoleRepo } from "../db/roleRepo.ts";
import type { StatsRepo } from "../db/statsRepo.ts";
import type { ThreadSessionRepo } from "../db/threadSessionRepo.ts";
import { createSlackDirectory } from "../../application/slackDirectory.ts";
import { createConversationDirectory } from "../../application/conversationDirectory.ts";
import { bearerOf, routeAuth, secretMatches } from "../../domain/dashboardAuth.ts";
import { pageReplies } from "../../domain/messagePaging.ts";
import { createNameResolver } from "../../application/nameResolver.ts";
import type { SlackProxy } from "../../application/slackProxy.ts";
import type { OwnerTickets } from "../../application/ownerTickets.ts";
import { ignoreQuietly } from "../../application/ignoredError.ts";
import type { ExecRequest, ExecResult } from "../../application/execProxy.ts";

export type DashboardConfig = {
  port: number;
  ownerSlackId: string;
  /** The model label of the header; a function is read per request, so a Model card save shows without a restart. */
  model: string | (() => string);
  commandPrefix: string;
  slashCommand: string;
  /** Directory of the built React app (index.html + assets). */
  distDir: string;
  /** Extra browser origins allowed to POST (for proxy/tunnel access). */
  allowedOrigins?: readonly string[];
  /**
   * The shared secret the admin routes demand (`secret.ts`). Absent means the file could not be read or made:
   * those routes then refuse everything (fail closed) while the ticket routes and `/health` still answer.
   */
  secret?: string;
};

export type DashboardDeps = {
  /** The RAW allowlist (not the role-enforced view): the deck edits members of a switched-off role too. */
  users: UserRepo;
  /** The stored roles; the bot enforces from the same rows. */
  roleRepo?: RoleRepo;
  /** The subset of the database servers an executer may query, for the seeded permission catalogue. */
  executerDbMcpServers?: readonly string[];
  /** Local database MCP servers (`DB_MCP_SERVERS`), offered for denial. */
  dbMcpServers?: readonly string[];
  messages: MessageRepo;
  /** Thread briefs, for the console's hidden-message timeline. */
  briefs?: ThreadBriefRepo;
  learnings: LearningsRepo;
  /**
   * The memory adapter, when one is configured.
   *
   * `status`, `view` and `files` back the memory page, and `edit` is its hand
   * editor. A fact the brain POSTs does not land here: it waits for the owner
   * (`learningApproval`), which files it into the adapter once approved.
   */
  adapter?: MemoryAdapterPort;
  /** Where the turn holding this run ticket is talking, so its learning notice can go there; none for a dead ticket. */
  learningSource?: (ticket: string) => { channel: string; threadTs: string } | undefined;
  /** Owner approval of every learning written through the API; without it the learnings endpoints refuse. */
  learningApproval?: LearningApprovalDeps;
  settings: SettingsRepo;
  clock: Clock;
  /** Current bot identity, for the header and identity editor. */
  profile: () => BotProfile;
  /** Slack Web API operations for the console (may be absent if not wired). */
  slack?: SlackAdminPort;
  /** Generate an AI reply draft from a thread. */
  draft?: DraftReply;
  /** Command execution audit log. */
  commandLog?: CommandLogRepo;
  /** What each run of the model consumed, for the spend page and the Model card's last run. */
  usage?: UsageRepo;
  /** The provider, env default and role pins behind the Model card. */
  model?: DashboardPorts["model"];
  /** Activity aggregates for the overview charts. */
  /** Thread sessions, dropped with the turns they would replay when memory is cleared from the console. */
  threadSessions?: ThreadSessionRepo;
  stats?: StatsRepo;
  /** The host's timezone offset in minutes (`Date#getTimezoneOffset`); defaults to the process's. */
  timezoneOffset?: () => number;
  /**
   * Whether the bot can currently hear Slack. Read through a getter because the
   * Slack app is built after this server; "deaf" must be visible from outside
   * the process, since from inside it looks exactly like a quiet afternoon.
   */
  slackHealth?: () => ConnectionHealth | undefined;
  /**
   * Whether the bot may drive the desktop UI. Reported, never fatal: almost
   * nothing needs it, which is why its absence otherwise goes unnoticed for
   * weeks.
   */
  uiAccess?: () => Promise<{ access: UiAccess; checkedAt: number }>;
  /**
   * Run one of the bot's own commands on someone's behalf. Wired in the
   * composition root, where the full command dependencies live; the brain
   * reaches it through this endpoint when a chat request is really a command.
   */
  runCommand?: (req: RunCommandRequest) => Promise<{ result: string; posted: boolean }>;
  /**
   * Post a turn's answer to GitHub as the GitHub App. Same ticket as
   * `runCommand`: the thread it resolves to decides which issue may be written.
   */
  githubComment?: (req: { ticket: string; repo: string; number: number; body: string }) => Promise<{ url?: string }>;
  /**
   * Act on GitHub as the app (create/edit/close/merge a PR, review, label,
   * request reviewers). Ticketed; the bot requires the `github:<action>` grant of whoever
   * the ticket resolves to. Returns GitHub's JSON.
   */
  githubAction?: (req: { ticket: string } & Record<string, unknown>) => Promise<Record<string, unknown>>;
  /**
   * The exec proxy a sandboxed caller's `gh` and `orca` shims call (`application/execProxy.ts`): the command line
   * and the caller's bearer in, the real command's output out. Absent means the proxy is not configured.
   */
  execProxy?: (req: ExecRequest) => Promise<ExecResult>;
  /**
   * The bot's side of the turn's Slack helpers: a ticketed, allowlisted call to
   * the Slack Web API, and a ticketed download of a private file. The turn never
   * holds the bot token; it only ever holds the ticket.
   */
  slackProxy?: SlackProxy;
  /** Is this owner ticket live? A child of an owner turn (the `mcp` CLI) asks before it uses what only the owner may. */
  ownerTickets?: Pick<OwnerTickets, "redeem">;
  /** Modals the brain stores for a `jv:modal:<id>` button to open on click. */
  kitViews?: KitViewRepo;
  /**
   * Exit so the supervisor restarts us, after a delay long enough for the reply
   * that asked for it to land. Absent means self-restart is not wired up.
   */
  requestRestart?: (reason: string) => void;
  /**
   * True while a restart waits for running turns. The bot is not reading the
   * inbox then, so `/health` must not claim it is listening.
   */
  draining?: () => boolean;
};

/**
 * One command asked for from outside the Slack transport. The ticket carries
 * who it runs as - deliberately not the caller, who may be a sandboxed session
 * that would otherwise be able to name anyone.
 */
export type RunCommandRequest = {
  ticket: string;
  /** The command line, e.g. `quick-review https://github.com/o/r/pull/1`. */
  line: string;
  /**
   * The person in the thread directly asked for this command, so its output
   * shows there. Absent or false: the bot ran it on its own and the output
   * goes back to the brain only.
   */
  show?: boolean;
};

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]"]);

/**
 * CSRF guard for a loopback-bound tool. A cross-site attacker's Origin is its own
 * domain, so we allow no Origin, an exact match, a loopback Origin, or a
 * configured allowed Origin.
 */
const originAllowed = (req: Request, url: URL, allowed: readonly string[]): boolean => {
  const origin = req.headers.get("origin");
  if (origin === null || origin === url.origin) return true;
  if (allowed.includes(origin)) return true;
  try {
    return LOOPBACK_HOSTS.has(new URL(origin).hostname);
  } catch {
    return false;
  }
};

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const contentTypeFor = (path: string): string => {
  const dot = path.lastIndexOf(".");
  return (dot >= 0 && CONTENT_TYPES[path.slice(dot)]) || "application/octet-stream";
};

// SPA needs its own bundle + inline module preloads; keep everything same-origin.
const SECURITY_HEADERS: Record<string, string> = {
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Content-Security-Policy":
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
    "img-src 'self' data: https://*.slack-edge.com https://secure.gravatar.com; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'",
};

const withHeaders = (res: Response): Response => {
  for (const [k, v] of Object.entries(SECURITY_HEADERS)) res.headers.set(k, v);
  return res;
};

export const createDashboard = (config: DashboardConfig, deps: DashboardDeps) => {
  const jsonError = (message: string, status = 400) => Response.json({ error: message }, { status });

  /** Run a Slack Web API call, surfacing scope/API errors as JSON to the client. */
  const slackGuard = async (fn: () => Promise<unknown>): Promise<Response> => {
    if (!deps.slack) return jsonError("Slack console is not configured", 503);
    try {
      return Response.json(await fn());
    } catch (e) {
      return jsonError(e instanceof Error ? e.message : String(e), 502);
    }
  };

  /** Serve a static file from distDir, falling back to index.html (SPA routing). */
  const serveStatic = async (pathname: string): Promise<Response> => {
    const rel = normalize(pathname).replace(/^(\.\.[/\\])+/, "").replace(/^\/+/, "");
    const candidate = rel === "" ? "index.html" : rel;
    const file = Bun.file(join(config.distDir, candidate));
    if (await file.exists()) {
      return new Response(file, { headers: { "content-type": contentTypeFor(candidate) } });
    }
    const index = Bun.file(join(config.distDir, "index.html"));
    if (await index.exists()) {
      return new Response(index, { headers: { "content-type": "text/html; charset=utf-8" } });
    }
    return new Response("Dashboard build missing. Run `bun run build:web`.", { status: 500 });
  };

  const app = createDashboardService({
    ownerSlackId: config.ownerSlackId,
    dbMcpServers: deps.dbMcpServers,
    clock: deps.clock,
    profile: deps.profile,
    users: deps.users,
    messages: deps.messages,
    briefs: deps.briefs,
    learnings: deps.learnings,
    learningApproval: deps.learningApproval,
    settings: deps.settings,
    adapter: deps.adapter,
    commandLog: deps.commandLog,
    usage: deps.usage,
    model: deps.model,
    kitViews: deps.kitViews,
    stats: deps.stats,
    threadSessions: deps.threadSessions,
    timezoneOffset: deps.timezoneOffset ?? (() => new Date(deps.clock()).getTimezoneOffset()),
    // One copy of the workspace directory per server, refreshed every ten
    // minutes, so the Users page search is not a `users.list` sweep per key.
    directory: deps.slack?.listMembers
      ? createSlackDirectory({ clock: deps.clock, listMembers: deps.slack.listMembers })
      : undefined,
    // Same for the sidebar search over every channel and DM, not just the loaded page.
    conversations: deps.slack?.listConversationPage
      ? createConversationDirectory({ clock: deps.clock, listPage: deps.slack.listConversationPage })
      : undefined,
    resolveNames: deps.slack ? (ids) => deps.slack!.resolveNames([...ids]) : undefined,
    roleRepo: deps.roleRepo,
    executerDbMcpServers: deps.executerDbMcpServers,
    // One cache for the life of the server, so opening a page never costs a
    // Slack call per row - see `nameResolver.ts`.
    names: createNameResolver({
      clock: deps.clock,
      knownName: (id) => deps.users.get(id)?.displayName || undefined,
      lookups: deps.slack
        ? {
            users: (ids) => deps.slack!.resolveNames([...ids]),
            conversation: async (id) => (deps.slack!.conversationInfo ? deps.slack!.conversationInfo(id) : undefined),
          }
        : undefined,
    }),
  });

  /** A use case's outcome as a response: its value merged into `{ ok: true }`, or its refusal. */
  const reply = <T>(o: Outcome<T>): Response =>
    o.ok ? Response.json({ ok: true, ...(o.value ?? {}) }) : jsonError(o.error, o.status);
  const ok = (): Response => Response.json({ ok: true });

  /**
   * The gate in front of every API route (`routeAuth` says which class a route is in). A ticket route is
   * let through for its own handler to check; a missing, wrong or unavailable secret is the only refusal here.
   */
  const refusal = (req: Request, url: URL): Response | undefined => {
    const auth = routeAuth(req.method, url.pathname);
    if (auth === "public" || auth === "ticket") return undefined;
    if (auth === "ticket-or-secret") {
      const ticket = req.headers.get("x-jarvis-ticket")?.trim() ?? "";
      if (ticket && deps.learningSource?.(ticket)) return undefined;
    }
    if (!config.secret) return jsonError("The dashboard secret is unavailable, so admin endpoints are closed (see the boot log).", 503);
    if (!secretMatches(bearerOf(req.headers.get("authorization")), config.secret)) {
      return Response.json({ error: "The dashboard secret is required (Authorization: Bearer <secret>)." }, { status: 401, headers: { "www-authenticate": "Bearer" } });
    }
    return undefined;
  };

  const api = async (req: Request, url: URL): Promise<Response> => {
    const denied = refusal(req, url);
    if (denied) return denied;
    const q = (name: string) => url.searchParams.get(name);
    if (req.method === "GET") {
      switch (url.pathname) {
        case "/api/bootstrap":
          return Response.json({
            botName: deps.profile().name,
            ownerSlackId: config.ownerSlackId,
            model: typeof config.model === "function" ? config.model() : config.model,
            commandPrefix: config.commandPrefix,
            slashCommand: config.slashCommand,
          });
        case "/api/overview":
          return Response.json(app.overview());
        case "/api/users":
          return Response.json(await app.listUsers());
        case "/api/roles":
          return Response.json(app.roles());
        case "/api/learnings":
          return Response.json(app.learnings());
        case "/api/adapter/files": {
          const files = app.adapterFiles();
          return files.ok ? Response.json(files.value) : jsonError(files.error, files.status);
        }
        case "/api/adapter":
          return Response.json(app.adapterView());
        case "/api/identity":
          return Response.json(app.identity());
        case "/api/tasks":
          return Response.json(app.tasks());
        case "/api/model":
          return Response.json(app.model());
        case "/api/commands":
          return Response.json(app.commands());
        case "/api/command-log":
          return Response.json(await app.commandLog());
        case "/api/usage":
          return Response.json(await app.usage(q("hours")));
        case "/api/memory/channels":
          return Response.json(app.memoryChannels());
        case "/api/memory/threads":
          return Response.json(app.memoryThreads(q("channel")));
        case "/api/memory/internal": {
          const found = app.memoryInternal(q("channel"), q("thread") ?? undefined, { since: q("since") ?? undefined, before: q("before") ?? undefined, limit: q("limit") ?? undefined });
          return found.ok ? Response.json(found.value) : jsonError(found.error, found.status);
        }
        case "/api/memory/turns": {
          const found = app.memoryTurns(q("channel"), q("thread") ?? undefined, { since: q("since") ?? undefined, before: q("before") ?? undefined, limit: q("limit") ?? undefined });
          return found.ok ? Response.json(found.value) : jsonError(found.error, found.status);
        }
        case "/api/stats":
          return Response.json(await app.stats(q("days")));
        case "/api/slack/members": {
          const found = await app.searchMembers(q("q"));
          return found.ok ? Response.json(found.value) : jsonError(found.error, found.status);
        }
        // --- Slack console (live Slack Web API) ---
        case "/api/slack/conversations":
          return slackGuard(() => deps.slack!.listConversations());
        case "/api/slack/history": {
          const channel = q("channel") ?? "";
          const limit = Math.min(100, Math.max(1, Number(q("limit")) || 30));
          const cursor = q("cursor") || undefined;
          return slackGuard(() => deps.slack!.history(channel, limit, cursor));
        }
        // A thread, newest `limit` replies older than `before` (a Slack ts): Slack reads replies forward only, so it is read whole and cut here.
        case "/api/slack/thread":
          return slackGuard(async () => {
            const all = await deps.slack!.replies(q("channel") ?? "", q("ts") ?? "");
            const limit = Math.min(200, Math.max(1, Number(q("limit")) || 50));
            const page = pageReplies(all, limit, q("before") || undefined);
            return { messages: page.messages, hasMore: page.hasMore };
          });
        // The sidebar filter, across every channel and DM (cached `conversations.list`), not only the loaded list.
        case "/api/slack/search": {
          if (!deps.slack) return jsonError("Slack console is not configured", 503);
          const found = await app.searchConversations(q("q"));
          return found.ok ? Response.json(found.value) : jsonError(found.error, found.status);
        }
        // Names for the mentions on screen, one batch per view (`?users=U1,U2&channels=C1`).
        case "/api/slack/names":
          return slackGuard(() => app.slackNames(q("users"), q("channels")));
        case "/api/slack/workspace":
          return slackGuard(async () => ({ url: (await deps.slack!.workspaceUrl?.()) ?? null }));
      }
      return jsonError("Not found", 404);
    }

    if (req.method === "POST") {
      if (!originAllowed(req, url, config.allowedOrigins ?? [])) {
        const origin = req.headers.get("origin") ?? "(none)";
        console.warn(
          `[dashboard] blocked cross-origin POST from ${origin} (expected ${url.origin}). ` +
            `If this is your dashboard, add its origin to DASHBOARD_ALLOWED_ORIGINS.`,
        );
        return jsonError("Cross-origin request rejected (see server log; set DASHBOARD_ALLOWED_ORIGINS).", 403);
      }
      const body = (await req.json().catch(ignoreQuietly("dashboard request body", {}))) as Record<string, unknown>;

      switch (url.pathname) {
        case "/api/users":
          return reply(app.saveUser(body.slackId, body.role, body.displayName));
        case "/api/users/remove":
          return reply(app.removeUser(body.slackId));
        case "/api/users/update":
          return reply(app.updateUser({
            slackId: body.slackId,
            newSlackId: body.newSlackId,
            displayName: body.displayName,
            githubLogins: body.githubLogins,
            role: body.role,
          }));
        case "/api/roles":
          app.setExecuterTools(body.executerTools);
          return ok();
        case "/api/roles/save":
          return reply(app.saveRole({
            name: body.name,
            rank: body.rank,
            description: body.description,
            enabled: body.enabled,
            grants: body.grants,
            deniedTools: body.deniedTools,
            from: body.from,
            create: body.create === true,
          }));
        case "/api/roles/delete":
          return reply(app.deleteRole(body.name));
        case "/api/roles/rename":
          return reply(app.renameRole(body.from, body.to));
        case "/api/roles/default":
          return reply(app.setDefaultRole(body.name));
        case "/api/roles/mcp-server":
          return reply(app.addMcpServer(body.server));
        case "/api/roles/assign":
          return reply(app.assignRole(body.slackId, body.role));
        case "/api/kit/views":
          return reply(app.saveKitView(body.view));
        case "/api/learnings": {
          // The turn's own ticket says where it ran; without a live one the learning simply has no source.
          const ticket = req.headers.get("x-jarvis-ticket")?.trim() ?? "";
          const found = ticket ? deps.learningSource?.(ticket) : undefined;
          const runId = req.headers.get("x-jarvis-session")?.trim() ?? "";
          return reply(await app.teach(body.content, found ? { ...found, runId } : undefined, body.scope));
        }
        case "/api/learnings/update":
          return reply(await app.updateLearning(body.id, body.content));
        case "/api/learnings/remove":
          return reply(app.removeLearning(body.id));
        case "/api/adapter/revert":
          return reply(app.revertAdapter(body.id));
        case "/api/adapter/file":
          return reply(app.editAdapterFile(body.path, body.content, body.base));
        case "/api/identity":
          return reply(app.saveIdentity({
            name: body.name,
            thinkingLabels: body.thinkingLabels,
            prompt: body.prompt,
          }));
        case "/api/tasks":
          return reply(app.saveTask(body.id, body.model, body.effort));
        case "/api/model":
          return reply(app.saveModel(body.model));
        case "/api/prompt/reset":
          app.resetPrompt();
          return ok();
        case "/api/conversation/clear":
          return reply(app.clearConversation(body.channel, body.threadTs));
        case "/api/commands/toggle":
          return reply(app.toggleCommand(body.name, body.enabled));
        case "/api/command-log/clear":
          app.clearCommandLog();
          return ok();

        // --- Hooks other processes call: the brain's helpers and the restart script ---
        case "/api/commands/run": {
          if (!deps.runCommand) return jsonError("Command running is not configured", 503);
          const ticket = String(body.ticket ?? "").trim();
          const line = String(body.line ?? "").trim();
          if (!ticket || !line) return jsonError("ticket and line are required");
          if (body.show !== undefined && typeof body.show !== "boolean") return jsonError("show must be a boolean");
          try {
            return Response.json({ ok: true, ...(await deps.runCommand({ ticket, line, ...(body.show === true ? { show: true } : {}) })) });
          } catch (e) {
            return jsonError(e instanceof Error ? e.message : String(e), 500);
          }
        }
        case "/api/slack/proxy": {
          if (!deps.slackProxy) return jsonError("The Slack proxy is not configured", 503);
          const answer = await deps.slackProxy.call({ ticket: body.ticket, method: body.method, params: body.params });
          return new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
        }
        case "/api/owner-ticket": {
          if (!deps.ownerTickets) return jsonError("Owner tickets are not configured", 503);
          const answer = deps.ownerTickets.redeem(typeof body.ticket === "string" ? body.ticket : "");
          return answer.ok ? Response.json({ ok: true }) : jsonError(`that owner ticket is not valid (${answer.reason})`, 403);
        }
        case "/api/slack/file": {
          if (!deps.slackProxy) return jsonError("The Slack proxy is not configured", 503);
          const file = await deps.slackProxy.download({ ticket: body.ticket, url: body.url });
          if (!file.ok) return jsonError(file.error, file.status);
          return new Response(file.body, {
            headers: {
              "content-type": file.contentType,
              ...(file.contentLength ? { "content-length": file.contentLength } : {}),
            },
          });
        }
        case "/api/github-app/comment": {
          if (!deps.githubComment) return jsonError("The GitHub App is not configured", 503);
          const ticket = String(body.ticket ?? "").trim();
          const repo = String(body.repo ?? "").trim();
          const number = Number(body.number);
          const text = typeof body.body === "string" ? body.body : "";
          if (!ticket || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isInteger(number) || number <= 0 || !text.trim()) {
            return jsonError("ticket, repo (owner/name), number and body are required");
          }
          try {
            return Response.json({ ok: true, ...(await deps.githubComment({ ticket, repo, number, body: text })) });
          } catch (e) {
            return jsonError(e instanceof Error ? e.message : String(e), 500);
          }
        }
        case "/api/github-app/action": {
          if (!deps.githubAction) return jsonError("The GitHub App is not configured", 503);
          const ticket = String(body.ticket ?? "").trim();
          if (!ticket) return jsonError("ticket is required");
          try {
            return Response.json({ ok: true, ...(await deps.githubAction({ ...body, ticket })) });
          } catch (e) {
            return jsonError(e instanceof Error ? e.message : String(e), 500);
          }
        }
        case "/api/proxy/exec": {
          if (!deps.execProxy) return jsonError("The sandbox proxy is not configured", 503);
          const argv = Array.isArray(body.argv) ? body.argv : undefined;
          if (!argv || argv.some((a) => typeof a !== "string") || (body.tool !== "gh" && body.tool !== "orca")) return jsonError("tool (gh|orca) and argv (strings) are required");
          const answer = await deps.execProxy({
            bearer: typeof body.bearer === "string" ? body.bearer : "",
            tool: body.tool,
            argv: argv as string[],
            ...(typeof body.stdin === "string" ? { stdin: body.stdin } : {}),
            ...(typeof body.repoHint === "string" ? { repoHint: body.repoHint } : {}),
            ...(typeof body.handle === "string" ? { handle: body.handle } : {}),
          });
          return answer.ok ? Response.json(answer) : jsonError(answer.error, answer.status);
        }
        case "/api/restart": {
          // Needs the secret (the restart helper reads it from the host's file), and deferred by the
          // handler rather than here: a restart that happens before the
          // response is written is a restart nobody can be told about.
          if (!deps.requestRestart) return jsonError("Self-restart is not configured", 503);
          const reason = String(body.reason ?? "requested over the local API").slice(0, 200);
          deps.requestRestart(reason);
          return Response.json({ ok: true, restarting: true });
        }

        // --- Slack console mutations ---
        case "/api/slack/update":
          return slackGuard(async () => {
            // A console edit is in no session's thread: no footer.
            await deps.slack!.update(String(body.channel), String(body.ts), String(body.text ?? ""), UNSIGNED);
            return { ok: true };
          });
        case "/api/slack/delete":
          return slackGuard(async () => {
            await deps.slack!.remove(String(body.channel), String(body.ts));
            return { ok: true };
          });
        case "/api/slack/post":
          return slackGuard(async () => {
            const text = String(body.text ?? "").trim();
            if (!text) throw new Error("Message is empty");
            const threadTs = body.threadTs ? String(body.threadTs) : undefined;
            await deps.slack!.post(String(body.channel), text, threadTs, UNSIGNED);
            return { ok: true };
          });
        case "/api/slack/draft":
          return slackGuard(async () => {
            if (!deps.draft) throw new Error("Drafting is not configured");
            const channel = String(body.channel ?? "");
            const threadTs = body.threadTs ? String(body.threadTs) : undefined;
            const thread = threadTs
              ? await deps.slack!.replies(channel, threadTs)
              : (await deps.slack!.history(channel, 15)).messages;
            return { draft: await deps.draft(thread, channel) };
          });
      }
      return jsonError("Not found", 404);
    }

    return jsonError("Method not allowed", 405);
  };

  const route = async (req: Request, url: URL): Promise<Response> => {
    if (url.pathname === "/health") {
      const health = deps.slackHealth?.();
      const ui = await deps.uiAccess?.().catch(ignoreQuietly("dashboard ui access probe"));
      // `ok` means "can do its job", not "the process is up" - a bot that
      // cannot hear Slack is down however well this endpoint answers.
      // `ui` rides along without touching `ok`: being unable to drive the
      // desktop does not stop the bot doing its job, it just needs saying.
      const uiPart = ui ? { ui: describeUiAccess(ui.access), uiState: ui.access, uiCheckedAt: ui.checkedAt } : {};
      // Draining is deliberate, and it is still deaf. The socket can be
      // perfectly healthy while the inbox is not being read at all, and
      // reporting "listening" through that is the same lie the connection
      // watchdog exists to stop - it just arrives from the other side.
      const draining = deps.draining?.() === true;
      const drainPart = draining
        ? { draining: true, slack: "not taking new work - restarting once running turns finish" }
        : {};
      const listening = !draining && (health ? isListening(health.state) : true);
      return Response.json(
        health
          ? {
              ok: listening,
              slack: describeConnection(health, deps.clock()),
              state: health.state,
              since: health.since,
              ...uiPart,
              ...drainPart,
            }
          : { ok: listening, ...uiPart, ...drainPart },
        { status: listening ? 200 : 503 },
      );
    }
    if (url.pathname === "/api" || url.pathname.startsWith("/api/")) return api(req, url);
    if (req.method === "GET") return serveStatic(url.pathname);
    return new Response("Not found", { status: 404 });
  };

  const handle = async (req: Request): Promise<Response> =>
    withHeaders(await route(req, new URL(req.url)));

  let server: { stop: () => void } | undefined;
  return {
    start: () => {
      server = Bun.serve({ port: config.port, hostname: "127.0.0.1", fetch: handle });
      console.log(`[dashboard] ${deps.profile().name} control deck on http://localhost:${config.port}`);
    },
    stop: () => server?.stop(),
    handle,
  };
};
