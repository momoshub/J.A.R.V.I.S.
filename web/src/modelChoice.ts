/**
 * The model select's rules, kept free of React so `tests/web/modelChoice.test.ts` can run them. The options and the
 * pattern come from the API (`modelOptions` in `src/domain/taskTuning.ts`), so the web holds no copy of either.
 */

/** What `/api/model` and `/api/tasks` serve: the aliases, the known ids, the id each alias means now (model catalog) and `MODEL_PATTERN.source`. */
export type ModelOptions = { aliases: readonly string[]; ids: readonly string[]; resolved: Readonly<Record<string, string>>; pattern: string };

/** The select entry that reveals the custom id input. Not a model: `MODEL_PATTERN` refuses a leading underscore. */
export const CUSTOM = "__custom__";

/** The entry a stored value shows as: "" for the default, the listed value itself, or `CUSTOM` for anything else. */
export const choiceOf = (stored: string, options: ModelOptions): string =>
  !stored ? "" : [...options.aliases, ...options.ids].includes(stored) ? stored : CUSTOM;

/** An alias as the select shows it: with the id it means now, when the catalog knows one. */
export const aliasLabel = (alias: string, options: ModelOptions): string => (options.resolved[alias] ? `${alias} (now ${options.resolved[alias]})` : alias);

/** What the form submits: the picked entry, or the typed id when custom is picked. */
export const submittedModel = (choice: string, custom: string): string => (choice === CUSTOM ? custom.trim() : choice);

/** Why a custom id cannot be saved, or "" when it can. The server checks again. */
export const customProblem = (custom: string, options: ModelOptions): string => {
  const v = custom.trim();
  if (!v) return "Type a model id, or pick default.";
  return new RegExp(options.pattern).test(v) ? "" : "One alias or id: letters, digits and . _ : [ ] -, not starting with a dash.";
};
