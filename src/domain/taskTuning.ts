// @feature model and effort per task | each kind of turn (chat, review, errand) can have its own model and thinking effort, set on the dashboard | more: docs/agents/dashboard.md | off: nothing is set by default | find: reasoning, faster, cheaper, smarter, settings
/**
 * Model and effort per task. A task is one kind of brain turn the bot starts itself (the default chat turn, a review, an
 * errand). Each can pin a model and a thinking effort from the dashboard; a task with nothing set runs as it always did:
 * the role/channel model, else the dashboard's default model (`default_model`), else `CLAUDE_MODEL`, and whatever effort the
 * claude CLI defaults to. Orca workers are not tasks here.
 */
import type { ToolPolicy } from "./toolPolicy.ts";

/** What `claude --effort` accepts. */
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];

export const asEffort = (v: unknown): Effort | undefined =>
  typeof v === "string" ? EFFORT_LEVELS.find((e) => e === v.trim().toLowerCase()) : undefined;

export const TASKS = [
  { id: "chat", label: "chat", summary: "the default turn: a message to the bot (a role or channel model still wins over this model)" },
  { id: "quick-review", label: "quick-review", summary: "a PR review" },
  { id: "close", label: "close", summary: "closing a ticket" },
  { id: "note", label: "note", summary: "publishing a Notion page" },
  { id: "read", label: "read", summary: "reading a source on the owner's access" },
  { id: "investigate", label: "investigate", summary: "investigating an issue" },
  { id: "fanout", label: "fanout", summary: "fanning a question out to child agents" },
  { id: "ticket", label: "ticket", summary: "raising a ticket" },
  { id: "adapter", label: "adapter", summary: "curating the memory adapter" },
] as const;
export type TaskId = (typeof TASKS)[number]["id"];

export const asTaskId = (v: unknown): TaskId | undefined => TASKS.find((t) => t.id === v)?.id;

/** A model alias or id as `--model` takes it: one token, no flag-looking or whitespace input. */
export const MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/;

/** The aliases `claude --model` takes for the latest model of a family (`claude --help` names fable, opus and sonnet). */
export const MODEL_ALIASES = ["opus", "sonnet", "haiku", "fable"] as const;
/** Full model ids offered while the model catalog holds none (first boot, `MODEL_CATALOG=off`). */
const OFFLINE_MODEL_IDS = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-fable-5-2", "claude-haiku-5-5"] as const;

/** What the catalog knows, as a select needs it: the id each alias means now, and the other ids worth offering. */
export type KnownModels = { readonly defaults: Readonly<Record<string, string>>; readonly ids: readonly string[] };

/**
 * What a model select offers, as the dashboard API serves it: the web app takes the pattern from here, never its own copy.
 * The ids and what each alias resolves to come from the model catalog; anything else matching `MODEL_PATTERN` is typed in.
 */
export const modelOptions = (known: KnownModels = { defaults: {}, ids: [] }) => ({
  aliases: [...new Set<string>([...MODEL_ALIASES, ...Object.keys(known.defaults)])],
  ids: known.ids.length ? [...new Set(known.ids)] : [...OFFLINE_MODEL_IDS],
  resolved: known.defaults,
  pattern: MODEL_PATTERN.source,
});

export type TaskTuning = { model?: string; effort?: Effort };

/** The policy with the task's model and effort laid over it; an unset field leaves the policy's own. */
export const withTuning = (policy: ToolPolicy, tuning: TaskTuning): ToolPolicy => ({
  ...policy,
  ...(tuning.model ? { model: tuning.model } : {}),
  ...(tuning.effort ? { effort: tuning.effort } : {}),
});
