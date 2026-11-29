import { previewConfig } from '@/preview/config';

// Pure rules behind src/lib/settings.ts, kept DB-free so they can be unit-tested
// without a DATABASE_URL (importing @/db throws when it is unset).

/** Per-project AI provider override key (`ai_provider:<projectId>`). */
export const providerKey = (projectId: string) => `ai_provider:${projectId}`;

/**
 * Per-project preview env values (`project_env:<projectId>`): one row holding
 * the AES-GCM blob of a JSON `{ KEY: value }` object (see secret-box.ts).
 */
export const projectEnvKey = (projectId: string) => `project_env:${projectId}`;

export const MAX_SESSIONS_KEY = 'max_preview_sessions';
export const MAX_SESSIONS_CEILING = 20;

export type AiProvider = 'claude' | 'gemini';

/**
 * Only the exact string `claude` (any case, trimmed) selects Claude; anything
 * else (unset, typo, legacy) falls back to gemini — the cheap default.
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

/**
 * Workspace tiers, set per project by the hub admin (later by Stripe):
 * free = no AI chat and no MCP; basic = AI with the content-only scope (no new
 * pages, no full redesigns); pro = no scope limits. Secrets and
 * preview-breaking files stay blocked on every tier.
 */
export const TIERS = ['free', 'basic', 'pro'] as const;
export type Tier = (typeof TIERS)[number];

/** Per-project tier key (`tier:<projectId>`). */
export const tierKey = (projectId: string) => `tier:${projectId}`;

/** Unset or unknown values are free: AI access is opt-in per workspace. */
export const normalizeTier = (raw: string | null | undefined): Tier => {
  const value = raw?.trim().toLowerCase();
  return TIERS.find((tier) => tier === value) ?? 'free';
};

export const tierAllowsAi = (tier: Tier) => tier !== 'free';

export const tierAllowsNewPages = (tier: Tier) => tier === 'pro';

/** The sentence shown wherever a free workspace is refused. */
export const FREE_TIER_MESSAGE =
  'This website is on the Free plan. Upgrade it in the Client Hub to edit with AI.';
