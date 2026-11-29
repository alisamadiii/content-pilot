import { createHmac, timingSafeEqual } from 'crypto';

/**
 * The hub ↔ pilot token scheme shared by every scoped token (edit, import,
 * replace, mcp-grant, mcp-hub): `base64url(JSON payload).base64url(hmacSHA256)`
 * over the shared EDIT_TOKEN_SECRET. Mirrors the hub's
 * packages/trpc/src/lib/cms/edit-token.ts. This module only handles the
 * envelope (signature + expiry); callers validate the payload shape and the
 * `scope` claim, which is what keeps the token kinds from standing in for each
 * other.
 */
export const signHmacToken = (payload: Record<string, unknown>, secret: string) => {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
};

/** The decoded payload when the signature checks out, else null. No expiry or shape check. */
export const openHmacToken = (value: string | null, secret: string | undefined): unknown => {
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
  if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) {
    return null;
  }
  try {
    return JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
};

export const nowSeconds = () => Math.floor(Date.now() / 1000);

/** True when `exp` is a number in the future, at most `maxTtl` seconds ahead when given. */
export const isLiveExpiry = (exp: unknown, maxTtl?: number): exp is number => {
  if (typeof exp !== 'number' || !Number.isFinite(exp)) return false;
  const now = nowSeconds();
  if (exp <= now) return false;
  if (maxTtl !== undefined && exp - now > maxTtl) return false;
  return true;
};
