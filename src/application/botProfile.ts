/**
 * Bot profile - the instance's identity, sourced from the database so the
 * codebase stays generic. Values fall back to configured defaults (env), then to
 * neutral built-ins, so a fresh clone runs as a plain "Assistant" until an admin
 * customises it from the dashboard.
 */
import { DEFAULT_BOT_NAME } from "../domain/personality.ts";
import { DEFAULT_THINKING_LABELS, parseThinkingLabels } from "../domain/thinkingLabels.ts";
import { SETTING_KEYS, type SettingsRepo } from "../infrastructure/db/settingsRepo.ts";

export type BotProfile = {
  /** Display name and self-reference. */
  readonly name: string;
  /** Custom base persona, or undefined to use the built-in default. */
  readonly persona?: string;
  /** Labels the status message header picks from, one random one per update. Never empty. */
  readonly thinkingLabels: readonly string[];
};

export type BotProfileDefaults = {
  readonly name?: string;
  /** Used while the dashboard holds no list; empty or absent means the built-in list. */
  readonly thinkingLabels?: readonly string[];
};

const firstList = (stored: readonly string[], fallback: readonly string[] | undefined): readonly string[] =>
  stored.length > 0 ? stored : fallback?.length ? fallback : DEFAULT_THINKING_LABELS;

/** Read the current profile from settings, applying defaults. */
export const loadBotProfile = (
  settings: SettingsRepo,
  defaults: BotProfileDefaults,
): BotProfile => ({
  name: settings.get(SETTING_KEYS.botName)?.trim() || defaults.name?.trim() || DEFAULT_BOT_NAME,
  persona: settings.get(SETTING_KEYS.systemPrompt) || undefined,
  thinkingLabels: firstList(parseThinkingLabels(settings.get(SETTING_KEYS.thinkingLabel)), defaults.thinkingLabels),
});
