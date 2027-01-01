/**
 * The models an Orca worker sees in its environment. A worker inherits what Orca hands its terminal, which is whatever
 * was current when Orca (or the turn that opened it) started, so after a model moved it would keep naming the old one.
 * The bot writes the current values to one small file beside the worker home; `bin/worker-mcp-trim.ts` copies them into
 * the home's settings `env` right before a worker starts. A settings value beats the inherited one, and "" reads as unset.
 */
import { REVIEWER_MODEL_ENV, WORKER_MODEL_ENV } from "./agentModels.ts";
import { ALIAS_ENV, ALIAS_MARKER_ENV } from "./modelCatalog.ts";
import { MODEL_PATTERN } from "./taskTuning.ts";

/** Every variable that carries a model name, and the only names read from the file. */
export const MODEL_ENV_NAMES: readonly string[] = ["CLAUDE_CODE_SUBAGENT_MODEL", WORKER_MODEL_ENV, REVIEWER_MODEL_ENV, ...Object.values(ALIAS_ENV), ALIAS_MARKER_ENV];

export const workerModelsFile = (workerHome: string): string => `${workerHome.replace(/\/+$/, "")}-models.json`;

const MARKER_PATTERN = /^[a-z]{3,12}(,[a-z]{3,12})*$/;
const isValue = (name: string, v: unknown): v is string => typeof v === "string" && (name === ALIAS_MARKER_ENV ? MARKER_PATTERN : MODEL_PATTERN).test(v);

/** `env` cut to the model variables, each one present: a name with no value is "", so a stale inherited one is cleared. */
export const workerModelEnv = (env: Readonly<Record<string, unknown>>): Record<string, string> =>
  Object.fromEntries(
    MODEL_ENV_NAMES.map((name) => {
      const v = env[name];
      return [name, isValue(name, v) ? v : ""];
    }),
  );

export const renderWorkerModels = (env: Readonly<Record<string, unknown>>): string => `${JSON.stringify(workerModelEnv(env), null, 2)}\n`;

/** The file's variables, or nothing when it is missing or is not that file: the settings are then left as they are. */
export const readWorkerModels = (text: string | undefined): Record<string, string> => {
  if (!text?.trim()) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? workerModelEnv(parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};
