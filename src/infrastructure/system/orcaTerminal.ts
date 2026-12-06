/**
 * The bot's own Orca terminal - the sender every CLI turn orchestrates from.
 *
 * A turn runs as `claude -p` outside any Orca pane, so `orca orchestration
 * run-create` / `worker-start` refused it with `no_active_sender_terminal`:
 * Orca needs a sender handle (`--from`, or `ORCA_TERMINAL_HANDLE`). The
 * orchestration rules in the prompt could not work from Slack, and turns fell
 * back to the Agent tool, whose agents die with the turn.
 *
 * So the bot keeps one terminal of its own: created once, persisted so a
 * restart of the bot reuses it, checked against Orca at most once per TTL, and
 * re-created when Orca restarted (handles do not survive that) or the pane is
 * gone. Never another pane's handle. When Orca is not running and no
 * handle was ever kept the answer is "no handle"; with one kept it is handed
 * over as `unverified` (Orca gave no answer, so it is not called gone). Either
 * way `ORCA_TERMINAL_STATUS` says which, and a refused call (`terminal_handle_stale`,
 * no handle) sends the turn's rules to the Agent tool.
 */
import { stopProcess } from "../llm/killTree.ts";
import { ignoreQuietly } from "../../application/ignoredError.ts";

/** One `orca` call: its exit code and stdout. Never throws. */
export type OrcaRun = (args: readonly string[]) => Promise<{ code: number; stdout: string }>;

export type OrcaTerminalConfig = {
  run: OrcaRun;
  /** The handle kept from an earlier start, if any. */
  load: () => string | undefined;
  save: (handle: string) => void;
  /** Worktree selector the terminal is created in, e.g. `path:/Users/me/Workspaces`. */
  worktree: string;
  now: () => number;
  /** How long a checked handle - or a down runtime - is trusted before asking Orca again. */
  ttlMs?: number;
  log?: (line: string) => void;
};

/**
 * What a turn is told about its terminal: the handle it gets (if any) and one
 * line saying how good it is, so an empty handle is never silent.
 */
export type OrcaTerminalStatus = {
  /** `live` Orca confirmed it, `created` it was gone and a new one was made, `unverified` Orca gave no answer so the kept one is handed over, `unavailable` there is none. */
  state: "live" | "created" | "unverified" | "unavailable";
  handle?: string;
  note: string;
};

export type OrcaTerminal = {
  /** The confirmed handle (live or just created), or undefined when Orca is not reachable. Never throws. */
  handle: () => Promise<string | undefined>;
  /** Like `handle`, but a kept handle Orca was too slow to confirm is still handed over, with a note saying so. Never throws. */
  status: () => Promise<OrcaTerminalStatus>;
};

/**
 * The two variables every turn's env carries about the bot's terminal. The one place that decides them: `turnEnv` in `index.ts`
 * spawns with it and the `[orca question]` turn's prompt is worded from it. The prompt reads it at delivery and the spawn reads the
 * status again later, so the text is a hint as of delivery, not a guarantee about the spawned env.
 */
export const orcaTurnEnv = (status: OrcaTerminalStatus | undefined): { ORCA_TERMINAL_HANDLE: string | undefined; ORCA_TERMINAL_STATUS: string | undefined } => ({
  ORCA_TERMINAL_HANDLE: status?.handle,
  // One line on how good the handle is (created anew, unverified, none): an empty handle is never silent.
  ORCA_TERMINAL_STATUS: status?.note,
});

export const ORCA_TERMINAL_TITLE = "jarvis-orchestrator";
export const ORCA_HANDLE_TTL_MS = 60_000;
/** How long "no confirmed handle" is believed: short, so one slow `show` does not cost every turn of the next minute its terminal. */
export const ORCA_RETRY_MS = 5_000;
export const ORCA_CALL_TIMEOUT_MS = 5_000;

type ShowResult = { ok?: boolean; result?: { terminal?: { handle?: unknown; orphaned?: unknown } } };

const parse = (stdout: string): ShowResult | undefined => {
  try {
    return JSON.parse(stdout) as ShowResult;
  } catch {
    return undefined;
  }
};

/**
 * What `orca terminal show --json` says about this handle: `live`, `gone`
 * (Orca answered and it is stale, orphaned or another terminal), or
 * `unknown` when Orca gave no answer at all - timed out, not running.
 */
export const handleState = (stdout: string, handle: string): "live" | "gone" | "unknown" => {
  const r = parse(stdout);
  if (!r || typeof r.ok !== "boolean") return "unknown";
  const t = r.ok ? r.result?.terminal : undefined;
  return t?.handle === handle && t.orphaned !== true ? "live" : "gone";
};

/** The handle `orca terminal create --json` issued, if it issued one. */
export const createdHandleOf = (stdout: string): string | undefined => {
  const r = parse(stdout);
  const h = r?.ok === true ? r.result?.terminal?.handle : undefined;
  return typeof h === "string" && h.startsWith("term_") ? h : undefined;
};

export const createOrcaTerminal = (config: OrcaTerminalConfig): OrcaTerminal => {
  const ttl = config.ttlMs ?? ORCA_HANDLE_TTL_MS;
  const retry = Math.min(ttl, ORCA_RETRY_MS);
  // A stored value that is not a terminal handle is never handed to a turn (it ends up in its env verbatim).
  const stored = config.load();
  let known = stored && /^term_[\w-]+$/.test(stored) ? stored : undefined;
  let answer: OrcaTerminalStatus | undefined;
  let checkedAt: number | undefined;
  let inflight: Promise<OrcaTerminalStatus> | undefined;
  let failing = false;

  const settle = async (): Promise<OrcaTerminalStatus> => {
    const kept = known;
    if (kept) {
      const shown = await config.run(["terminal", "show", "--terminal", kept, "--json"]);
      const state = handleState(shown.stdout, kept);
      if (state === "live" && shown.code === 0) return { state: "live", handle: kept, note: `live: ${kept}` };
      // No answer is not "gone": creating a second pane over a live one that
      // was only slow to answer would leak it.
      if (state === "unknown") {
        return { state: "unverified", handle: kept, note: `unverified: Orca did not answer, using the kept terminal ${kept}; if orca says terminal_handle_stale, Orca restarted under it` };
      }
    }
    const made = await config.run([
      "terminal", "create", "--worktree", config.worktree, "--title", ORCA_TERMINAL_TITLE, "--json",
    ]);
    const handle = made.code === 0 ? createdHandleOf(made.stdout) : undefined;
    // Not reachable: keep the old handle, it is still good if Orca was only busy.
    if (!handle) return { state: "unavailable", note: "unavailable: Orca is not running or refused to open the bot's terminal; use the Agent tool instead of `orca orchestration`" };
    known = handle;
    config.save(handle);
    config.log?.(`[orca] own terminal ${handle}`);
    return { state: "created", handle, note: kept ? `created: the kept terminal ${kept} was gone (Orca restarted or the pane was closed), replaced by ${handle}` : `created: ${handle}` };
  };

  const status = (): Promise<OrcaTerminalStatus> => {
    if (checkedAt !== undefined && answer) {
      const age = config.now() - checkedAt;
      const good = answer.state === "live" || answer.state === "created";
      if (age < (good ? ttl : retry)) return Promise.resolve(answer);
    }
    // Turns that start together share one check rather than each creating a pane.
    inflight ??= settle()
      .catch((e: unknown): OrcaTerminalStatus => {
        ignoreQuietly("orca terminal check")(e);
        return { state: "unavailable", note: "unavailable: checking the bot's Orca terminal failed; use the Agent tool instead of `orca orchestration`" };
      })
      .then((s) => {
        // Said once when it stops working, not on every check while it is down.
        const confirmed = s.state === "live" || s.state === "created";
        if (!confirmed && !failing) config.log?.(`[orca] no confirmed terminal of my own (${s.state}); turns get ${s.handle ? "the kept handle, unverified" : "no ORCA_TERMINAL_HANDLE"}`);
        failing = !confirmed;
        answer = s;
        checkedAt = config.now();
        inflight = undefined;
        return s;
      });
    return inflight;
  };

  const handle = async (): Promise<string | undefined> => {
    const s = await status();
    return s.state === "live" || s.state === "created" ? s.handle : undefined;
  };

  return { handle, status };
};

/** `orca <args>` on the host, bounded so a hung runtime cannot hold a turn. */
export const createOrcaCli = (bin = "orca", timeoutMs = ORCA_CALL_TIMEOUT_MS): OrcaRun => async (args) => {
  let proc: Bun.Subprocess<"ignore", "pipe", "ignore"> | undefined;
  try {
    proc = Bun.spawn({ cmd: [bin, ...args], stdin: "ignore", stdout: "pipe", stderr: "ignore" });
    const running = proc;
    const timer = setTimeout(() => stopProcess(running), timeoutMs);
    const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    clearTimeout(timer);
    return { code, stdout };
  } catch {
    // no orca on PATH: the same as a runtime that is not running
    if (proc) stopProcess(proc);
    return { code: -1, stdout: "" };
  }
};
