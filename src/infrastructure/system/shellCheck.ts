/**
 * Running a watch's predicate.
 *
 * A watch asks a yes/no question about the outside world - has the build
 * finished, is the image published, is the deploy green - and the only honest
 * general way to ask that on this host is a shell command's exit code. The
 * command is supplied by an admin (the `watch` command's role floor), runs as
 * the bot, and is bounded here rather than by its author.
 *
 * The exit code is a contract: 0 is ready, 1 is "not yet", and anything else
 * (a sh syntax error, grep on a missing file, a helper that could not read its
 * source) is a BROKEN check, reported as `error` so the watcher counts it
 * toward `MAX_CONSECUTIVE_ERRORS` instead of waiting on it until its deadline.
 *
 * Output is kept only to show the last few lines back when the watch fires,
 * so it is capped: a predicate that prints a megabyte is still only answering
 * yes or no.
 */
import type { CheckResult } from "../../application/watcher.ts";
import { CHECK_TIMED_OUT } from "../../domain/watch.ts";
import { stopProcess } from "../llm/killTree.ts";

const MAX_OUTPUT = 4_000;

/** Extra environment for one run of a check, and what to do when it is over. */
export type CheckEnv = { readonly env: Record<string, string>; readonly done: () => void };

export type ShellCheck = (cmd: string, timeoutMs: number) => Promise<CheckResult>;

/** The first non-empty line of a text, capped: a check's reason is one line. */
const firstLine = (text: string): string => text.split("\n").find((l) => l.trim())?.trim().slice(0, 200) ?? "";

export const createShellCheck = (cwd?: string, extraEnv?: () => CheckEnv): ShellCheck => {
  return async (cmd, timeoutMs) => {
    let proc: Bun.Subprocess<"ignore", "pipe", "pipe"> | undefined;
    const extra = extraEnv?.();
    try {
      proc = Bun.spawn({
        cmd: ["/bin/sh", "-c", cmd],
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        ...(cwd ? { cwd } : {}),
        ...(extra ? { env: { ...process.env, ...extra.env } } : {}),
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        // The whole tree: a predicate that pipes is several processes, and
        // killing only the shell leaves the rest holding the pipe open.
        if (proc) stopProcess(proc);
      }, timeoutMs);
      const [out, err, code] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);
      const output = `${out}${err}`.slice(-MAX_OUTPUT);
      // killed by the clock is a check that cannot answer in time, not a "no": it used to exit non-zero
      // and be counted as "nothing yet" forever
      if (timedOut) return { code, output, error: `${CHECK_TIMED_OUT} after ${Math.round(timeoutMs / 1000)}s` };
      // 127 is "no such command", which is a broken watch rather than a "no".
      if (code === 127) return { code, output, error: output.trim().split("\n")[0] || "command not found" };
      // 2 and up is a broken check, never "not yet": exit 1 is the one way to say "not yet".
      if (code >= 2) return { code, output, error: `exit ${code}: ${firstLine(err) || firstLine(out) || "no output"}` };
      return { code, output };
    } catch (e) {
      if (proc) stopProcess(proc);
      return { code: -1, output: "", error: e instanceof Error ? e.message : String(e) };
    } finally {
      extra?.done();
    }
  };
};

/** Set to `1` in the environment of the arm-time dry run of a check: a helper with a side effect only reads under it. */
export const DRY_RUN_ENV = "WATCH_CHECK_DRY_RUN";

/** How long `sh -n` may take: it only parses. */
const SYNTAX_TIMEOUT_MS = 5_000;

/**
 * What to say about a check before a watch is armed on it, or `undefined` when it may be set: `sh -n` first (a syntax
 * error is certain), then one dry run through the same runner a tick uses. A dry run that exits 0 or 1 is a working
 * check; 2 and up, 127 or a timeout is the broken kind that would otherwise sit silent until its deadline.
 */
export const createCheckValidator = (
  check: ShellCheck,
  timeoutMs: number,
  cwd?: string,
): ((cmd: string) => Promise<string | undefined>) => {
  return async (cmd) => {
    try {
      const proc = Bun.spawn({
        cmd: ["/bin/sh", "-n", "-c", cmd],
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        ...(cwd ? { cwd } : {}),
      });
      const timer = setTimeout(() => stopProcess(proc), SYNTAX_TIMEOUT_MS);
      const [err, code] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
      clearTimeout(timer);
      if (code !== 0) return `sh -n rejects it: ${firstLine(err) || `exit ${code}`}`;
    } catch (e) {
      return `could not parse it: ${e instanceof Error ? e.message : String(e)}`;
    }
    const res = await check(cmd, timeoutMs);
    return res.error ? `a dry run of it failed: ${res.error}` : undefined;
  };
};
