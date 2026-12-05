import { previewConfig } from '@/preview/config';
import type { AiProvider } from './ai-models';

// Pure rules behind src/lib/settings.ts, kept DB-free so they can be unit-tested
// without a DATABASE_URL (importing @/db throws when it is unset).

/** Per-project AI provider override key (`ai_provider:<projectId>`). */
export const providerKey = (projectId: string) => `ai_provider:${projectId}`;

/** Per-project model override key (`ai_model:<projectId>`), see ai-models.ts. */
export const modelKey = (projectId: string) => `ai_model:${projectId}`;

export { AI_MODELS, defaultModel, normalizeModel, type AiProvider } from './ai-models';

/**
 * Per-project preview env values (`project_env:<projectId>`): one row holding
 * the AES-GCM blob of a JSON `{ KEY: value }` object (see secret-box.ts).
 */
export const projectEnvKey = (projectId: string) => `project_env:${projectId}`;

export const MAX_SESSIONS_KEY = 'max_preview_sessions';
export const MAX_SESSIONS_CEILING = 20;

/**
 * Only the exact string `claude` (any case, trimmed) selects Claude; anything
 * else (unset, typo, legacy) falls back to gemini. A new workspace therefore
 * starts on Gemini; Ali flips it to Claude (Sonnet) on /workspaces when he
 * wants to (2026-12-05: the Max plan's API credits pay for Claude).
 */
export const normalizeProvider = (raw: string | null | undefined): AiProvider =>
  raw?.trim().toLowerCase() === 'claude' ? 'claude' : 'gemini';

/**
 * Effective concurrent-session cap: the stored override when it is a positive
 * integer, else `fallback` (previewConfig.maxSessions). Clamped to
 * 1..MAX_SESSIONS_CEILING so a bad row can't disable or overload the pool.
 */
export const clampMaxSessions = (
  raw: string | null | undefined,
  fallback: number = previewConfig.maxSessions
): number => {
  const parsed = raw != null ? Number.parseInt(raw, 10) : NaN;
  const value = Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
  return Math.min(Math.max(1, value), MAX_SESSIONS_CEILING);
};
