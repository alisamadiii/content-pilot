import { createHash, timingSafeEqual } from 'crypto';

/**
 * PKCE (RFC 7636) S256 only — the single method both Claude and ChatGPT use
 * and the only one we advertise. No `plain`.
 */
const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;
const CHALLENGE = /^[A-Za-z0-9\-_]{43}={0,2}$/;

export const isValidCodeVerifier = (value: unknown): value is string =>
  typeof value === 'string' && VERIFIER.test(value);

export const isValidCodeChallenge = (value: unknown): value is string =>
  typeof value === 'string' && CHALLENGE.test(value);

export const s256Challenge = (verifier: string) =>
  createHash('sha256').update(verifier).digest('base64url');

export const verifyS256 = (verifier: unknown, challenge: unknown): boolean => {
  if (!isValidCodeVerifier(verifier) || !isValidCodeChallenge(challenge)) return false;
  const expected = Buffer.from(s256Challenge(verifier));
  const provided = Buffer.from(challenge.replace(/=+$/, ''));
  return expected.length === provided.length && timingSafeEqual(expected, provided);
};
