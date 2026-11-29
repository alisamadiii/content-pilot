import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isValidCodeVerifier, s256Challenge, verifyS256 } from './pkce';

// RFC 7636 appendix B vector.
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';

test('S256 challenge matches the RFC vector', () => {
  assert.equal(s256Challenge(VERIFIER), CHALLENGE);
  assert.equal(verifyS256(VERIFIER, CHALLENGE), true);
});

test('wrong verifier, malformed inputs and plain challenges fail', () => {
  assert.equal(verifyS256(VERIFIER.replace('d', 'e'), CHALLENGE), false);
  assert.equal(verifyS256('short', CHALLENGE), false);
  assert.equal(verifyS256(VERIFIER, VERIFIER), false);
  assert.equal(verifyS256(undefined, CHALLENGE), false);
  assert.equal(verifyS256(VERIFIER, 'not base64url!!'), false);
});

test('verifier charset and length are enforced', () => {
  assert.equal(isValidCodeVerifier('a'.repeat(43)), true);
  assert.equal(isValidCodeVerifier('a'.repeat(42)), false);
  assert.equal(isValidCodeVerifier('a'.repeat(129)), false);
  assert.equal(isValidCodeVerifier('a'.repeat(42) + '!'), false);
});
