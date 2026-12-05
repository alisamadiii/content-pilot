// Pure, dependency-free (imported by the admin page's client components, so
// nothing from config/db may land here). The provider + model a project's
// chat runs on: both are per-project app_setting rows (settings-rules.ts).

export type AiProvider = 'claude' | 'gemini';

/**
 * Models offered per provider on /workspaces; the first entry is the default.
 * Claude names are the Agent SDK aliases; Gemini names are the ones this repo
 * has run (plain `gemini-3.1-flash` is not callable on the Gemini API).
 * A new workspace starts on Gemini; a project flipped to Claude gets Sonnet
 * (2026-12-05) unless its MODEL cell says otherwise.
 */
export const AI_MODELS: Record<AiProvider, readonly string[]> = {
  claude: ['sonnet', 'opus', 'haiku'],
  gemini: ['gemini-3.1-flash-lite', 'gemini-2.5-flash'],
};

export const defaultModel = (provider: AiProvider): string => AI_MODELS[provider][0];

/**
 * The stored model when it is one the provider offers, else the provider's
 * default. A row left behind by the other provider (project switched from
 * Gemini to Claude) therefore falls back cleanly instead of breaking runs.
 */
export const normalizeModel = (provider: AiProvider, raw: string | null | undefined): string => {
  const value = raw?.trim();
  return value && AI_MODELS[provider].includes(value) ? value : defaultModel(provider);
};
