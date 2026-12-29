#!/usr/bin/env bun
//
// Has this PR's review moved since the watch was armed?
//
//   pr-review-wait.ts <pr-url> --since=<epoch-ms> [--seen=<head sha>]
//
// Exits 0 and prints what changed (`pr review <url> changed: ...`, then the re-requests and `pr review since=<ms> seen=<sha>`)
// when, after <ms>, the PR got a review, a comment, a dismissed review or a new head, or it was merged or closed, or a
// reviewer's decision sits on an older commit with nobody asking them again. The reading is `reviewChange` in
// src/domain/reviewWatch.ts. Exits 1 while nothing changed, and when GitHub could not be read (down, rate limit, a timeout):
// both are "not yet". Exits 2 on a bad url or since (a usage error, which the watcher counts as a broken check) and 127 when
// `gh` itself is missing.
//
// Side effect, on purpose: when it fires on an open PR it asks the stale reviewers again (`requested_reviewers`), with this
// host's gh login, at most once per head (`--seen`, and GitHub's own `review_requested` events). A refused request still
// fires, with the reason, so the turn can ping the reviewer itself. Under the arm-time dry run (`WATCH_CHECK_DRY_RUN=1`) it
// only reads. Arming it takes the shell-check permission, and only a GitHub PR url.
import { parsePrUrl, parseReviewSnapshot, reviewChange, reviewFiredOutput, TIMELINE_JQ } from "../src/domain/reviewWatch.ts";

const TIMEOUT_MS = 12_000;

const url = process.argv[2] ?? "";
const arg = (name: string): string | undefined => process.argv.slice(3).find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const pr = parsePrUrl(url);
const since = Number(arg("since"));
const seen = arg("seen") ?? "";
if (!pr || !Number.isInteger(since) || since <= 0 || (seen !== "" && !/^[0-9a-f]{7,40}$/.test(seen))) {
  console.error("usage: pr-review-wait.ts <github pr url> --since=<epoch-ms> [--seen=<head sha>]");
  process.exit(2);
}

const gh = async (args: readonly string[]): Promise<{ code: number; out: string; err: string }> => {
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(["gh", ...args], { stdout: "pipe", stderr: "pipe" });
  } catch {
    console.log("gh is not installed here");
    process.exit(127);
  }
  const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
  const [out, err] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), new Response(proc.stderr as ReadableStream).text()]);
  const code = await proc.exited;
  clearTimeout(timer);
  return { code, out, err };
};

const view = await gh(["pr", "view", url, "--json", "state,author,headRefOid,reviewRequests,reviews,commits"]);
const timeline = await gh(["api", "--paginate", `repos/${pr.repo}/issues/${pr.number}/timeline?per_page=100`, "--jq", TIMELINE_JQ]);
if (view.code !== 0 || timeline.code !== 0) {
  console.log(`pr review ${url}: could not read it (${(view.code !== 0 ? view.err : timeline.err).trim().split("\n")[0]?.slice(0, 160) ?? "gh failed"})`);
  process.exit(1);
}
const snap = parseReviewSnapshot(view.out, timeline.out);
if (!snap) {
  console.log(`pr review ${url}: could not read it (not a pull request answer)`);
  process.exit(1);
}
const change = reviewChange(snap, since, seen);
if (change.changes.length === 0) {
  console.log(`pr review ${url}: nothing new`);
  process.exit(1);
}
const asked: { login: string; error?: string }[] = [];
// The arm-time dry run (`WATCH_CHECK_DRY_RUN`, src/infrastructure/system/shellCheck.ts) only reads: the first real poll asks.
for (const login of process.env.WATCH_CHECK_DRY_RUN === "1" ? [] : change.reRequest) {
  const r = await gh(["api", "-X", "POST", `repos/${pr.repo}/pulls/${pr.number}/requested_reviewers`, "-f", `reviewers[]=${login}`]);
  asked.push(r.code === 0 ? { login } : { login, error: r.err.trim().split("\n")[0] || `gh exited ${r.code}` });
}
console.log(reviewFiredOutput(url, change, asked));
process.exit(0);
