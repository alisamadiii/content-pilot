import { createHmac, timingSafeEqual } from 'crypto';
import { parseEditLimits, type EditLimits } from './edit-limits';
import { isProjectId } from './project-id';

/**
 * Verifies the short-lived, project-scoped edit-session token minted by the hub
 * (packages/trpc/src/lib/cms/edit-token.ts). The canvas editor puts it in the
 * iframe URL and the cms-bridge overlay sends it here as a Bearer, so the
 * long-lived content-pilot API key never reaches the browser.
 *
 * Format (must match the hub): `base64url(payload).base64url(hmacSHA256(body))`,
 * payload keys exactly `projectId`, `exp`, optional `limits`
 * ({ editsPerDay, editsPerMonth }, each a non-negative int or null; omitted =
 * unlimited). Signed with the shared EDIT_TOKEN_SECRET. Returns the payload
 * when valid + unexpired, else null. The hub file and this one change together.
 */
export interface EditTokenPayload {
  projectId: string;
  exp: number;
  /** The plan's AI-edit caps; omitted for admins and uncapped tiers. */
  limits?: EditLimits;
}

export const verifyEditToken = (
  value: string | null
): EditTokenPayload | null => {
  const secret = process.env.EDIT_TOKEN_SECRET;
  if (!secret || !value) return null;

  const parts = value.split('.');
  if (parts.length !== 2) return null;
  const [body, sig] = parts;

  const expected = createHmac('sha256', secret).update(body).digest();
  let provided: Buffer;
  try {
    provided = Buffer.from(sig, 'base64url');
  } catch {
    return null;
  }
  if (
    provided.length !== expected.length ||
    !timingSafeEqual(provided, expected)
  ) {
    return null;
  }

  let payload: EditTokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }

  if (
    !isProjectId(payload?.projectId) ||
    typeof payload?.exp !== 'number' ||
    payload.exp <= Math.floor(Date.now() / 1000)
  ) {
    return null;
  }

  // Scoped tokens (e.g. the one-time import token, scope:'import') share the
  // secret and format but must never authorize edit-session routes. Edit
  // tokens carry exactly { projectId, exp, limits? }.
  const raw = payload as unknown as Record<string, unknown>;
  if ('scope' in raw) {
    return null;
  }
  if ('limits' in raw) {
    // A malformed claim means a token we did not mint: reject rather than
    // silently treat the editor as unlimited.
    const limits = parseEditLimits(raw.limits);
    if (!limits) return null;
    return { projectId: payload.projectId, exp: payload.exp, limits };
  }

  return { projectId: payload.projectId, exp: payload.exp };
};
