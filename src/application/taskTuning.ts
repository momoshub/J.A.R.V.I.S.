import { asEffort, MODEL_PATTERN, withTuning, type TaskId, type TaskTuning } from "../domain/taskTuning.ts";
import type { ToolPolicy } from "../domain/toolPolicy.ts";
import { SETTING_KEYS, taskEffortKey, taskModelKey, type SettingsRepo } from "../infrastructure/db/settingsRepo.ts";

/** What the dashboard pinned for a task. Read per call, so a change needs no restart; an unknown stored effort counts as unset. */
export const tuningOf = (settings: Pick<SettingsRepo, "get"> | undefined, task: TaskId): TaskTuning => {
  const model = settings?.get(taskModelKey(task))?.trim();
  const effort = asEffort(settings?.get(taskEffortKey(task)));
  return { ...(model ? { model } : {}), ...(effort ? { effort } : {}) };
};

/** The policy with the task's pinned model and effort laid over it. */
export const tunedPolicy = (settings: Pick<SettingsRepo, "get"> | undefined, task: TaskId, policy: ToolPolicy): ToolPolicy =>
  withTuning(policy, tuningOf(settings, task));

/**
 * The default model the dashboard's Model card stored, or undefined for `CLAUDE_MODEL`. Read per call, so a save needs no
 * restart; a stored value that is not a plain alias or id (hand-edited into the DB) counts as unset.
 */
export const defaultModelOf = (settings: Pick<SettingsRepo, "get"> | undefined): string | undefined => {
  const model = settings?.get(SETTING_KEYS.defaultModel)?.trim();
  return model && MODEL_PATTERN.test(model) ? model : undefined;
};
