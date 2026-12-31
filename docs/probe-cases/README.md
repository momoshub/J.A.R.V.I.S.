# Probe cases

Replay cases for `bin/probe-harness.ts` (how to run it is below). One JSON file per case:

```json
{ "id": "short-kebab-id", "message": "a past message, rewritten without private content", "traits": ["what a good answer shows"] }
```

Rules:

- **One case per behaviour change.** A PR that changes what the bot does adds ONE case here (`NN-name.json`, next number) aimed at exactly that behaviour: the message that exercises it and the traits that show the new behaviour. It measures the change, not the general tone of the answer. Run it alone with `bun bin/probe-harness.ts --path <file> --base-ref origin/main --case <id>` so the probe stays one case and costs cents, not a dollar.
- **The probe is advisory.** Its report is pasted in the PR body when the system prompt source, a prompt guide or an adapter skill changed (the risk classifier says so: `probe report (advisory): yes`), and a narrow loss does not block the merge or need the owner's ask. A handful of pairs flips on a rerun, so read the contrasts and say what you make of them.
- **No real ids, no private text.** The repo is public: no Slack ids, names, urls, emails or tokens (a test checks every case here).
- Without `--case` the harness takes the first 5 cases in file-name order (`--max-cases` raises it).

## Probing a prompt or skill change

A change to the system prompt (`src/domain/personality.ts` and the rule modules it imports, `promptGuides.ts` among them), a prompt guide or an adapter skill changes what the model does, and a reader cannot see that in a diff. `AGENTS.md`, `ARCHITECTURE.md` and any other `.ts` file do not owe the probe. `bin/probe-harness.ts` runs the same replay cases on the text before and after the change and has a judge model compare the answers pairwise, after Harness2's Propose-Probe-Compose ([google-research/harness2](https://github.com/google-research/harness2)). It needs no ground truth: it compares behaviour.

```bash
# a plain-text file as it is now against the same path on origin/main (a skill, a guide, an exported prompt - not a .ts module that builds one)
bun bin/probe-harness.ts --path docs/some-prompt.md --dry-run   # the plan and the estimated token spend, no model called
bun bin/probe-harness.ts --path docs/some-prompt.md --case <id>

# or two files, e.g. a skill exported with `X/jv adapter export` before and after an edit
bun bin/probe-harness.ts --base old/SKILL.md --candidate new/SKILL.md --runs 3 --out probe.md
```

In a self-fix, run it as `bash <(git show origin/main:bin/judge-from-base.sh) probe-harness --path <file>`: the script and the cases come from origin/main, so a PR that edits them is not judged by its own edit. Every real run is recorded in a ledger (`probe-runs.jsonl` in the git folder) keyed by the two texts, and `--ledger`, `--cases`, `--extend-rounds` and a `--base-ref` other than origin/main are refused there (in the `--flag=value` form too). The report ends with the table of all runs of that text and their sum, and the sum is the verdict. After 3 rounds with no win on the sum the harness exits 3: rethink the text or ask the owner, who can approve more rounds with `--extend-rounds <n>`.

| option | default | |
| --- | --- | --- |
| `--path <file>` / `--base-ref <ref>` | - / `origin/main` | candidate = the file now, base = the same path at the ref |
| `--base <file>` + `--candidate <file>` | - | two texts instead of `--path` |
| `--cases <dir>` | `docs/probe-cases` | one JSON file per case |
| `--runs <n>` | 2 (max 5) | runs per case and version |
| `--case <id>` | - | only this case (repeatable); `--max-cases` is then ignored |
| `--max-cases <n>` | 5 (max 16) | cases used, in file-name order |
| `--model` / `--judge-model` | `sonnet` / `opus` | answers / comparison |
| `--out <file>` | `probe-<stamp>.md` in the system temp folder | the markdown report |
| `--dry-run` | off | print the plan and estimate, call nothing |

A text over 200,000 characters is probed by its changed heading sections only (or, inside one huge section, the changed top-level list items), each with a few lines of context; the run prints a `note:` line with what it kept. The answering calls are sandboxed: the text under test is the whole system prompt, with no tools, MCP servers, Slack, saved session, user or project settings, in an empty folder. So it measures how the model writes to a message, not what it does with tools. The script prints a token estimate before any call and the real figure after.
