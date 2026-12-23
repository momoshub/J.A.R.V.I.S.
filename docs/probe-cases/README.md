# Probe cases

Replay cases for `bin/probe-harness.ts` (see the README section "Probing a prompt or skill change"). One JSON file per case:

```json
{ "id": "short-kebab-id", "message": "a past message, rewritten without private content", "traits": ["what a good answer shows"] }
```

Rules:

- **One case per behaviour change.** A PR that changes what the bot does adds ONE case here (`NN-name.json`, next number) aimed at exactly that behaviour: the message that exercises it and the traits that show the new behaviour. It measures the change, not the general tone of the answer. Run it alone with `bun bin/probe-harness.ts --path <file> --base-ref origin/main --case <id>` so the probe stays one case and costs cents, not a dollar.
- **The probe is advisory.** Its report is pasted in the PR body when the system prompt source, a prompt guide or an adapter skill changed (the risk classifier says so: `probe report (advisory): yes`), and a narrow loss does not block the merge or need the owner's ask. A handful of pairs flips on a rerun, so read the contrasts and say what you make of them.
- **No real ids, no private text.** The repo is public: no Slack ids, names, urls, emails or tokens (a test checks every case here).
- Without `--case` the harness takes the first 5 cases in file-name order (`--max-cases` raises it).
