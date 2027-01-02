/** Wires the model catalog: its source, its one-run probe through the same CLI adapter every turn uses, and the file workers read their models from. */
import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import type { AppConfig } from "../../config/env.ts";
import { logAndIgnore } from "../../application/ignoredError.ts";
import { createModelCatalog, type ModelCatalog, type ModelCatalogStore } from "../../application/modelCatalog.ts";
import type { LlmPort, UsageSink } from "../../application/ports.ts";
import { agentModelEnv, resolvedAgentModels, type AgentModels } from "../../domain/agentModels.ts";
import { ALIAS_ENV, aliasEnv } from "../../domain/modelCatalog.ts";
import { isClaudeAuthError } from "../../domain/threadSession.ts";
import { noTools } from "../../domain/toolPolicy.ts";
import { renderWorkerModels, workerModelsFile } from "../../domain/workerModels.ts";
import { buildLlm } from "./buildLlm.ts";
import { createModelSource } from "./modelSource.ts";

const PROBE_TIMEOUT_MS = 90_000;
const VERSION_TIMEOUT_MS = 15_000;

export type ProbeDeps = {
  readonly llm: Pick<LlmPort, "complete">;
  readonly cwd: string;
  readonly disallowedTools: readonly string[];
  /** Turns run on the bot's own token, so the owner's host login is a second account the id must work on. */
  readonly hostLoginToo: boolean;
};

/** One short run with no tools; answers with the id `modelUsage` names. */
export const createModelProbe =
  ({ llm, cwd, disallowedTools, hostLoginToo }: ProbeDeps) =>
  async (model: string): Promise<string> => {
    const on = async (useHostLogin: boolean): Promise<string> => {
      let ran = "";
      await llm.complete({
        system: "This is a check that the model answers. Reply with the one word: ok",
        messages: [{ role: "user", content: "ok?" }],
        policy: { skipPermissions: false, cwd, model, disallowedTools, timeoutMs: PROBE_TIMEOUT_MS },
        ...(useHostLogin ? { useHostLogin: true } : {}),
        bill: { actor: "", kind: "model-probe" },
        onUsage: (u) => (ran = u.model),
      });
      return ran;
    };
    const ran = await on(false);
    // A bare alias asks what the CLI itself means by it: one answer is enough.
    if (hostLoginToo && !Object.hasOwn(ALIAS_ENV, model)) {
      try {
        const host = await on(true);
        if (host !== ran) throw new Error(`the host login ran on ${host.slice(0, 60) || "no named model"}`);
      } catch (e) {
        // A lapsed host login says nothing about the model, and its turns fall back to the bot's token anyway.
        if (!isClaudeAuthError(e)) throw e;
      }
    }
    return ran;
  };

/** `claude --version`, cut to one line. */
export const cliVersionOf = (bin: string) => async (): Promise<string> => {
  const proc = Bun.spawn({ cmd: [bin, "--version"], stdout: "pipe", stderr: "ignore", stdin: "ignore", timeout: VERSION_TIMEOUT_MS });
  const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  if (code !== 0) throw new Error(`exit ${code}`);
  return out.trim().split("\n")[0]?.slice(0, 100) ?? "";
};

/**
 * Writes the worker models file when its text changed; through a rename, so a worker start never reads half of it. The temp file
 * is created exclusively (`wx` follows no link) under a name nobody can guess: a planted symlink must not carry this write elsewhere.
 */
export const createWorkerModelsPublisher = (workerHome: string): ((env: Readonly<Record<string, string | undefined>>) => void) => {
  const file = workerModelsFile(workerHome);
  let last = "";
  return (env) => {
    const text = renderWorkerModels(env);
    if (text === last) return;
    const temp = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temp, text, { flag: "wx" });
      renameSync(temp, file);
      last = text;
    } catch (e) {
      rmSync(temp, { force: true });
      logAndIgnore("write the worker models file")(e);
    }
  };
};

/** The model variables of a turn: the handed-off work's models, and what each alias means to the CLI and its subagents. */
export const modelEnvOf = (models: AgentModels, catalog: Pick<ModelCatalog, "resolve" | "forCli" | "env">): Record<string, string | undefined> => ({
  ...agentModelEnv(resolvedAgentModels(models, catalog)),
  ...catalog.env(),
});

export type ModelCatalogBuild = {
  readonly config: AppConfig;
  readonly store: ModelCatalogStore;
  readonly clock: () => number;
  readonly cwd: string;
  readonly recordUsage: UsageSink;
  readonly tellOwner: (text: string) => Promise<unknown>;
  readonly source?: { readonly models: () => Promise<string>; readonly prices: () => Promise<string> };
};

export const buildModelCatalog = ({ config, store, clock, cwd, recordUsage, tellOwner, source }: ModelCatalogBuild) => {
  // Its own adapter: no catalog (it must see what the CLI and the API do, not what the catalog says), no tickets, and the alias variables removed.
  const bare = aliasEnv({}, {});
  const llm = buildLlm(config, cwd, recordUsage, undefined, () => Promise.resolve(bare));
  return createModelCatalog({
    enabled: config.modelCatalog.enabled,
    refreshMs: config.modelCatalog.refreshMs,
    clock,
    store,
    source: source ?? createModelSource(),
    probe: createModelProbe({ llm, cwd, disallowedTools: noTools(config.dbMcpServers), hostLoginToo: !!process.env.CLAUDE_CODE_OAUTH_TOKEN }),
    cliVersion: cliVersionOf(config.claudeBin),
    operator: config.modelCatalog.operator,
    tellOwner,
    prefix: config.commandPrefix,
    log: (line) => console.error(`[models] ${line}`),
  });
};
