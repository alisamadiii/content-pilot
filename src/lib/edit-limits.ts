/**
 * Plan edit caps, pure math (no DB). The hub mints the edit token with the
 * project's caps (`limits`, see edit-token.ts); the messages route counts the
 * project's hub-chat edits and asks here whether this one may go through.
 * Every window resets at UTC midnight / the first of the UTC month, matching
 * the hub's chat limits.
 */

export interface EditLimits {
  editsPerDay: number | null;
  editsPerMonth: number | null;
}

export interface EditUsage {
  day: number;
  month: number;
}

export type EditLimitVerdict =
  | { ok: true }
  | {
      ok: false;
      scope: 'day' | 'month';
      used: number;
      limit: number;
      /** ISO timestamp when this window resets. */
      resetsAt: string;
    };

export const LIMIT_REACHED_MESSAGE =
  "You've reached your plan's editing limit for now.";

export const utcDayStart = (now = new Date()): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));

export const nextUtcDayStart = (now = new Date()): Date =>
  new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  );

export const utcMonthStart = (now = new Date()): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));

export const nextUtcMonthStart = (now = new Date()): Date =>
  new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));

/**
 * No `limits` claim (admins, uncapped tiers, api-key callers) = unlimited.
 * The day cap is checked before the month cap so the visitor sees the sooner
 * reset.
 */
export const evaluateEditLimits = (input: {
  limits: EditLimits | undefined | null;
  used: EditUsage;
  now?: Date;
}): EditLimitVerdict => {
  const { limits, used } = input;
  const now = input.now ?? new Date();
  if (!limits) return { ok: true };
  if (limits.editsPerDay !== null && used.day >= limits.editsPerDay) {
    return {
      ok: false,
      scope: 'day',
      used: used.day,
      limit: limits.editsPerDay,
      resetsAt: nextUtcDayStart(now).toISOString(),
    };
  }
  if (limits.editsPerMonth !== null && used.month >= limits.editsPerMonth) {
    return {
      ok: false,
      scope: 'month',
      used: used.month,
      limit: limits.editsPerMonth,
      resetsAt: nextUtcMonthStart(now).toISOString(),
    };
  }
  return { ok: true };
};

/** The `limits` claim exactly as the hub signs it, else null (token rejected). */
export const parseEditLimits = (value: unknown): EditLimits | null => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys[0] !== 'editsPerDay' || keys[1] !== 'editsPerMonth') {
    return null;
  }
  const { editsPerDay, editsPerMonth } = value as Record<string, unknown>;
  const cap = (v: unknown): v is number | null =>
    v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0);
  if (!cap(editsPerDay) || !cap(editsPerMonth)) return null;
  return { editsPerDay, editsPerMonth };
};
