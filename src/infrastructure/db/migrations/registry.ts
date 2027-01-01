/**
 * Every schema step, in the order `migrate` (`../schema.ts`) runs them on every boot.
 *
 * The order is the contract, not the version numbers: each step is idempotent and runs on every boot, so what an
 * existing database sees is exactly this list, top to bottom. Two historical quirks are kept as they are:
 * - v57 (the coordinator tables: v55's rename of the legacy tables plus v57's columns) runs before v55 and v56,
 *   because that is where it ran before the split; it bumps user_version to 57 and the two after it leave it there.
 * - there is no v54 step: v54's tables are the legacy ones the v57 step renames or merges.
 * `tests/infrastructure/db/migrations.test.ts` freezes this history (order, versions, file contents) and checks that
 * every file here is listed exactly once.
 *
 * Adding a step: one new file `NNN-name.ts` next to this one (NNN = the highest version + 1, zero-padded) that exports
 * `migration: Migration = { version: NNN, name: "name", up }`, with `up` idempotent (`CREATE ... IF NOT EXISTS`, a
 * column added only when `PRAGMA table_info` lacks it) and ending in `if (user_version < NNN) PRAGMA user_version = NNN`;
 * then one import and one entry at the END of the list below, and its `[NNN, "name", "hash"]` line at the end of `HISTORY`
 * in the migrations test (that test fails until it is there and prints the line). Never edit, reorder or renumber a step
 * that has shipped: a change to the schema is a new step. Then `bun run gen:reference` for `docs/reference/schema.md`.
 */
import type { Migration } from "./migration.ts";
import { migration as v001 } from "./001-base.ts";
import { migration as v002 } from "./002-roles.ts";
import { migration as v003 } from "./003-slack-ts.ts";
import { migration as v004 } from "./004-thread-ts.ts";
import { migration as v005 } from "./005-workflows.ts";
import { migration as v006 } from "./006-access-requests.ts";
import { migration as v007 } from "./007-command-approvals.ts";
import { migration as v008 } from "./008-access-notices.ts";
import { migration as v009 } from "./009-thread-sessions.ts";
import { migration as v010 } from "./010-session-prompt-hash.ts";
import { migration as v011 } from "./011-adapter-revisions.ts";
import { migration as v012 } from "./012-llm-usage.ts";
import { migration as v013 } from "./013-turn-log.ts";
import { migration as v014 } from "./014-watches.ts";
import { migration as v015 } from "./015-followed-threads.ts";
import { migration as v016 } from "./016-reminders.ts";
import { migration as v017 } from "./017-self-issues.ts";
import { migration as v018 } from "./018-unfollowed-threads.ts";
import { migration as v019 } from "./019-kit-views.ts";
import { migration as v020 } from "./020-workflow-continue.ts";
import { migration as v021 } from "./021-workflow-front.ts";
import { migration as v022 } from "./022-adapter-files.ts";
import { migration as v023 } from "./023-github-app.ts";
import { migration as v024 } from "./024-role-policies.ts";
import { migration as v025 } from "./025-drift-events.ts";
import { migration as v026 } from "./026-orca-questions.ts";
import { migration as v027 } from "./027-worker-usage.ts";
import { migration as v028 } from "./028-cloudwatch-requests.ts";
import { migration as v029 } from "./029-access-replay.ts";
import { migration as v030 } from "./030-worker-tickets.ts";
import { migration as v031 } from "./031-loops.ts";
import { migration as v032 } from "./032-worker-ticket-bound-at.ts";
import { migration as v033 } from "./033-loop-names.ts";
import { migration as v034 } from "./034-thread-briefs.ts";
import { migration as v035 } from "./035-learning-status.ts";
import { migration as v036 } from "./036-loop-origin.ts";
import { migration as v037 } from "./037-roles-37.ts";
import { migration as v038 } from "./038-journeys.ts";
import { migration as v039 } from "./039-learning-source.ts";
import { migration as v040 } from "./040-learning-notice-fingerprint.ts";
import { migration as v041 } from "./041-bug-reports.ts";
import { migration as v042 } from "./042-background-jobs.ts";
import { migration as v043 } from "./043-review-runs.ts";
import { migration as v044 } from "./044-linked-threads.ts";
import { migration as v045 } from "./045-learning-scope.ts";
import { migration as v046 } from "./046-skill-drafts.ts";
import { migration as v047 } from "./047-turn-typed.ts";
import { migration as v048 } from "./048-watch-write-targets.ts";
import { migration as v049 } from "./049-muted-threads.ts";
import { migration as v050 } from "./050-watch-parent.ts";
import { migration as v051 } from "./051-status-messages.ts";
import { migration as v052 } from "./052-message-via-bot.ts";
import { migration as v053 } from "./053-review-rounds.ts";
import { migration as v057 } from "./057-coordinator.ts";
import { migration as v055 } from "./055-writer-claims.ts";
import { migration as v056 } from "./056-coordinator-posts.ts";
import { migration as v058 } from "./058-watch-critical.ts";
import { migration as v059 } from "./059-verdict-stamps.ts";
import { migration as v060 } from "./060-watch-reply.ts";
import { migration as v061 } from "./061-playground-threads.ts";
import { migration as v062 } from "./062-watch-timeouts.ts";
import { migration as v063 } from "./063-write-target-blockers.ts";
import { migration as v064 } from "./064-loop-write-targets.ts";
import { migration as v065 } from "./065-turn-routing.ts";
import { migration as v066 } from "./066-jobs.ts";
import { migration as v067 } from "./067-model-catalog.ts";

export const MIGRATIONS: readonly Migration[] = [
  v001,
  v002,
  v003,
  v004,
  v005,
  v006,
  v007,
  v008,
  v009,
  v010,
  v011,
  v012,
  v013,
  v014,
  v015,
  v016,
  v017,
  v018,
  v019,
  v020,
  v021,
  v022,
  v023,
  v024,
  v025,
  v026,
  v027,
  v028,
  v029,
  v030,
  v031,
  v032,
  v033,
  v034,
  v035,
  v036,
  v037,
  v038,
  v039,
  v040,
  v041,
  v042,
  v043,
  v044,
  v045,
  v046,
  v047,
  v048,
  v049,
  v050,
  v051,
  v052,
  v053,
  v057,
  v055,
  v056,
  v058,
  v059,
  v060,
  v061,
  v062,
  v063,
  v064,
  v065,
  v066,
  v067,
];
