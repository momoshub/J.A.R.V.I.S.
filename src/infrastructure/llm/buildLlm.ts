import { homedir } from "node:os";
import { join } from "node:path";
import type { AppConfig } from "../../config/env.ts";
import type { LlmPort, ToolTraceSink, UsageSink } from "../../application/ports.ts";
import { createContainerRuntime, type ContainerRuntime } from "../system/containerRuntime.ts";
import { createAnthropicLlm } from "./anthropic.ts";
import { createClaudeCliLlm, type ClaudeCliConfig } from "./claudeCli.ts";

/** The checkout this file runs from (`src/infrastructure/llm/` is three levels down), where `bin/` lives. */
const REPO_ROOT = join(import.meta.dir, "..", "..", "..");

/** The one container runtime of this process (`TURN_SANDBOX=container`), made on first use. */
let sharedContainerRuntime: ContainerRuntime | undefined;
export const containerRuntimeFor = (config: AppConfig): ContainerRuntime => {
  sharedContainerRuntime ??= createContainerRuntime({
    bin: config.turnSandbox.bin,
    image: config.turnSandbox.image,
    network: config.turnSandbox.network,
    brokerPort: config.turnSandbox.brokerPort,
    dashboardPort: config.dashboardPort,
    stateRoot: config.turnSandbox.stateDir,
  });
  return sharedContainerRuntime;
};

/** Pick the brain based on config: the local Claude Code CLI or the API. */
export const buildLlm = (
  config: AppConfig,
  cwd: string,
  onUsage?: UsageSink,
  onToolTrace?: ToolTraceSink,
  turnEnv?: () => Promise<Record<string, string | undefined>>,
  agents?: () => Record<string, Record<string, unknown>>,
  slackTicket?: ClaudeCliConfig["slackTicket"],
  owner?: Pick<ClaudeCliConfig, "ownerTicket" | "ownerApiUrl" | "ownerFallbackLog">,
  /** The dashboard's default model, read once per run (claude-cli only: the API provider keeps `ANTHROPIC_MODEL`). */
  modelOverride?: ClaudeCliConfig["modelOverride"],
  /** The model catalog (claude-cli only). */
  models?: ClaudeCliConfig["models"],
): LlmPort =>
  config.llmProvider === "claude-cli"
    ? createClaudeCliLlm({
        binPath: config.claudeBin,
        // SEATBELT=on: every turn, whatever its role, starts through the wrapper (owner steps: docs/owner-setup.md "Seatbelt").
        ...(config.seatbelt.enabled ? { seatbelt: { wrapper: join(REPO_ROOT, "bin", "sandboxed-claude.sh") } } : {}),
        // TURN_SANDBOX=container: non-owner turns run in their own Apple `container` VM (docs: SECURITY.md "Container sandbox").
        ...(config.turnSandbox.mode === "container"
          ? {
              container: {
                runtime: containerRuntimeFor(config),
                bin: config.turnSandbox.bin,
                image: config.turnSandbox.image,
                network: config.turnSandbox.network,
                cpus: config.turnSandbox.cpus,
                memory: config.turnSandbox.memory,
                checkout: REPO_ROOT,
                home: homedir(),
                stateRoot: config.turnSandbox.stateDir,
              },
            }
          : {}),
        model: config.claudeModel,
        ...(modelOverride ? { modelOverride } : {}),
        ...(models ? { models } : {}),
        autocompactTokens: config.claudeAutocompactTokens,
        skipPermissions: config.claudeSkipPermissions,
        cwd,
        timeoutMs: config.claudeTimeoutMs,
        resultGraceMs: config.claudeResultGraceMs,
        onUsage,
        onToolTrace,
        turnEnv,
        agents,
        slackTicket,
        ...owner,
        envPassthrough: config.turnEnvPassthrough,
      })
    : createAnthropicLlm({
        // guaranteed present for this provider by config validation
        apiKey: config.anthropicApiKey as string,
        model: config.anthropicModel,
      });
