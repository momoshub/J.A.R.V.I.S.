#!/usr/bin/env bun
//
// Has this PR changed in a way the thread should hear about?
//
//   pr-watch-wait.ts <pr-url> --since=<epoch-ms> [--seen=<head sha>:<fingerprint>]
//
// Exits 0 and prints what changed (`pr watch <url> changed: ...`, `pr watch now: ...`, then `pr watch since=<ms> seen=<...>`
// or `pr watch ended: merged|closed`) when, after <ms>, CI came to a result (red or green), a non-author non-bot reviewed or
// commented, the head moved, or the PR was merged or closed - and the state is not the one `--seen` already handed back. The
// reading is `prChange` in src/domain/prWatch.ts. Exits 1 while nothing changed. Exits 3 when GitHub could not be read (down,
// a rate limit, a timeout, no access): NOT "not yet", because a watch that cannot see the PR must not sit silent to its deadline
// and then say nothing changed - the watcher counts it as a broken check and, after `MAX_CONSECUTIVE_ERRORS` in a row, hands the
// thread back with the reason (any good read clears the streak). Exits 2 on a bad url, since or seen and 127 when `gh` itself
// is missing. It only reads.
import { parsePrUrl } from "../src/domain/reviewWatch.ts";
import { parsePrSnapshot, prChange, prFiredOutput, PR_SEEN_RE, PR_WATCH_FIELDS } from "../src/domain/prWatch.ts";

const TIMEOUT_MS = 12_000;

const url = process.argv[2] ?? "";
const arg = (name: string): string | undefined => process.argv.slice(3).find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const pr = parsePrUrl(url);
const since = Number(arg("since"));
const seen = arg("seen") ?? "";
if (!pr || !Number.isInteger(since) || since <= 0 || (seen !== "" && !PR_SEEN_RE.test(seen))) {
  console.error("usage: pr-watch-wait.ts <github pr url> --since=<epoch-ms> [--seen=<head sha>:<fingerprint>]");
  process.exit(2);
}

let proc: ReturnType<typeof Bun.spawn>;
try {
  proc = Bun.spawn(["gh", "pr", "view", url, "--json", PR_WATCH_FIELDS], { stdout: "pipe", stderr: "pipe" });
} catch {
  console.log("gh is not installed here");
  process.exit(127);
}
const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
const [out, err] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()]);
const code = await proc.exited;
clearTimeout(timer);
if (code !== 0) {
  console.error(`pr watch ${url}: could not read it (${err.trim().split("\n")[0]?.slice(0, 160) || `gh exited ${code}`})`);
  process.exit(3);
}
const snap = parsePrSnapshot(out);
if (!snap) {
  console.error(`pr watch ${url}: could not read it (not a pull request answer)`);
  process.exit(3);
}
const change = prChange(snap, since, seen);
if (change.changes.length === 0) {
  console.log(`pr watch ${url}: nothing new (${change.status})`);
  process.exit(1);
}
console.log(prFiredOutput(url, change));
process.exit(0);
