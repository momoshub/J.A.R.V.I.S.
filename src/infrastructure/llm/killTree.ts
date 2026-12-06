/**
 * Kill a process AND everything it started.
 *
 * `proc.kill()` signals the one process it spawned, which is not what stopping
 * a turn means. The CLI runs the model's shell commands as its own children, so
 * a turn stuck inside a 15-minute `find` was SIGTERM'd and simply carried on:
 * the shell was blocked waiting on `find`, the signal changed nothing, and the
 * `find` kept running regardless. Measured on this machine: after `proc.kill()`
 * the parent's exit code was still null and two grandchildren were orphaned.
 *
 * That is why pressing stop appeared to do nothing - the process it pointed at
 * never died, so the run never unwound and the next press said "stopped" again.
 *
 * Children are collected BEFORE the parent is signalled. Kill the parent first
 * and its children are reparented to init, at which point they cannot be found
 * from the pid we were given.
 */

/**
 * Why a bare tree walk is not enough (bug #60, measured with a fake client `sh -c "sleep 30; true"` aborted 0-3 ms
 * after spawn: ~20% of runs settled only when the sleep ended). `killTree` listed the children, found none because
 * the shell had not forked yet, SIGTERM'd the shell, and the shell forked its child in the gap. The child was
 * reparented to init, so no later sweep could reach it from the pid we were given, and it kept fd 1 and 2 - the
 * turn's own stdout/stderr pipes - open. The parent was dead, yet `exitCode` stayed null and the turn did not settle
 * until the orphan finished by itself.
 *
 * Two fixes. A client spawned `detached` leads its own process group (`trackGroup`), and a group outlives its leader:
 * `kill(-pgid)` reaches every member, including one forked a moment ago and one orphaned by the leader's death. And
 * the walk freezes each process (SIGSTOP) before listing its children, so nothing can fork behind it.
 */

/** Pids that lead their own process group (spawned `detached`): their whole group is signalled, not just the walk. */
const groups = new Set<number>();

/** Register a `detached` spawn as a group leader; it is forgotten once it has exited. */
export const trackGroup = (proc: { pid?: number; exited: Promise<number> }): void => {
  const pid = proc.pid;
  if (!pid) return;
  groups.add(pid);
  void proc.exited.then(() => {
    // The group can outlive its leader (orphans): keep the entry a little, so a hard kill can still sweep it.
    setTimeout(() => groups.delete(pid), 2 * KILL_GRACE_MS).unref?.();
  });
};

// A detached client no longer gets the terminal's or launchd's group-wide signal when the bot goes down.
process.once("exit", () => {
  for (const pgid of groups) signalGroup(pgid, "SIGKILL");
});

/** Signal a whole process group. False when there is no such group. */
const signalGroup = (pgid: number, signal: NodeJS.Signals): boolean => {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
};

const send = (pid: number, signal: NodeJS.Signals): boolean => {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    // Already gone, or not ours to signal. Either way there is nothing to do.
    return false;
  }
};

/** Direct children of a pid, via pgrep. Empty on any failure - never throws. */
const childrenOf = (pid: number): number[] => {
  try {
    const out = Bun.spawnSync({ cmd: ["pgrep", "-P", String(pid)], stdout: "pipe", stderr: "ignore" });
    return new TextDecoder()
      .decode(out.stdout)
      .split("\n")
      .map((line) => Number(line.trim()))
      .filter((n) => Number.isInteger(n) && n > 0);
  } catch {
    return [];
  }
};

/** Every descendant of a pid, each frozen before its children are listed so it cannot fork behind the walk. */
const freezeDescendants = (pid: number, seen = new Set<number>()): number[] => {
  const found: number[] = [];
  for (const child of childrenOf(pid)) {
    if (seen.has(child)) continue;
    seen.add(child);
    send(child, "SIGSTOP");
    found.push(child, ...freezeDescendants(child, seen));
  }
  return found;
};

/** Signal a whole process tree. Safe to call on a dead pid. */
export const killTree = (pid: number, signal: NodeJS.Signals = "SIGTERM"): void => {
  if (!Number.isInteger(pid) || pid <= 1) return;
  const lead = groups.has(pid);
  // Freeze first, list second: a process still forking is how a child slips past the list.
  send(pid, "SIGSTOP");
  const descendants = freezeDescendants(pid);
  // The group first, then the walk for anything that left it (setsid) and for callers with no group of their own.
  if (lead) signalGroup(pid, signal);
  // Deepest first.
  for (const d of descendants.reverse()) send(d, signal);
  send(pid, signal);
  // A SIGTERM waits behind SIGSTOP: let them all run so they can see it (SIGKILL needs no help, CONT on a corpse is harmless).
  for (const d of descendants) send(d, "SIGCONT");
  send(pid, "SIGCONT");
  if (lead) signalGroup(pid, "SIGCONT");
};

/** How long a tree gets to exit on SIGTERM before it is taken out with SIGKILL. */
export const KILL_GRACE_MS = 5_000;

/** How long after a stop a turn's stdout/stderr are given to close by themselves before they are let go of. */
export const PIPE_RELEASE_MS = 1_000;

/**
 * Stop a spawned process properly: ask, then insist.
 *
 * SIGTERM first so the CLI can flush its session file - a resumed turn depends
 * on it - then SIGKILL the tree if anything is still standing. The timer is
 * unref'd so a pending hard kill never holds the process open. A group leader
 * is swept on the hard kill even when the leader itself is gone: its orphans
 * keep the group alive, and they are what still holds the pipes.
 */
export const stopProcess = (
  proc: { pid?: number; kill: () => void; exitCode: number | null },
  graceMs = KILL_GRACE_MS,
): void => {
  const pid = proc.pid;
  if (!pid) {
    proc.kill();
    return;
  }
  killTree(pid, "SIGTERM");
  const hard = setTimeout(() => {
    if (groups.has(pid)) signalGroup(pid, "SIGKILL");
    if (proc.exitCode === null) killTree(pid, "SIGKILL");
  }, graceMs);
  hard.unref?.();
};

/**
 * A stream that ends when `released` resolves, cancelling the source. A pipe held open by a stray descendant never
 * reaches EOF, and neither does a read of it: cancelling is what lets the read finish and the process's `exited`
 * resolve (measured: 3 ms after the cancel, with the pipe's holder still alive).
 */
export const releasable = (source: ReadableStream<Uint8Array>, released: Promise<void>): ReadableStream<Uint8Array> => {
  const reader = source.getReader();
  const gone = released.then(() => "released" as const);
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = await Promise.race([reader.read(), gone]);
        if (next === "released") {
          await reader.cancel().catch(() => undefined);
          controller.close();
        } else if (next.done) controller.close();
        else controller.enqueue(next.value);
      } catch (err) {
        controller.error(err);
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
};
