import assert from 'node:assert/strict';
import { test } from 'node:test';
import { verifyEditToken } from './edit-token';
import { signHmacToken } from './hmac-token';
import { verifyImportToken } from './import-token';
import { MAX_GRANT_TTL_SECONDS, verifyMcpGrantToken } from './mcp-grant-token';

const SECRET = 'test-secret';
process.env.EDIT_TOKEN_SECRET = SECRET;

const now = Math.floor(Date.now() / 1000);
const future = now + 300;
const NONCE = 'req_abc123';
const valid = { scope: 'mcp-grant', sub: 'user_1', email: 'a@b.c', nonce: NONCE, exp: future };

test('a valid grant yields its payload', () => {
  assert.deepEqual(verifyMcpGrantToken(signHmacToken(valid, SECRET), NONCE), {
    scope: 'mcp-grant',
    sub: 'user_1',
    email: 'a@b.c',
    name: undefined,
    nonce: NONCE,
    exp: future,
  });
});

test('the nonce must match the authorization request', () => {
  const token = signHmacToken(valid, SECRET);
  assert.equal(verifyMcpGrantToken(token, 'other'), null);
  assert.equal(verifyMcpGrantToken(token, ''), null);
});

test('wrong scope, missing sub, bad signature and bad shapes are rejected', () => {
  assert.equal(verifyMcpGrantToken(signHmacToken({ ...valid, scope: 'import' }, SECRET), NONCE), null);
  assert.equal(verifyMcpGrantToken(signHmacToken({ ...valid, sub: '' }, SECRET), NONCE), null);
  assert.equal(verifyMcpGrantToken(signHmacToken(valid, 'other-secret'), NONCE), null);
  assert.equal(verifyMcpGrantToken(signHmacToken({ ...valid, email: 5 }, SECRET), NONCE), null);
  assert.equal(verifyMcpGrantToken(null, NONCE), null);
  assert.equal(verifyMcpGrantToken('a.b.c', NONCE), null);
});

test('expired and far-future grants are rejected', () => {
  assert.equal(verifyMcpGrantToken(signHmacToken({ ...valid, exp: now - 1 }, SECRET), NONCE), null);
  assert.equal(
    verifyMcpGrantToken(
      signHmacToken({ ...valid, exp: now + MAX_GRANT_TTL_SECONDS + 60 }, SECRET),
      NONCE
    ),
    null
  );
});

test('projectIds allowlist is validated and de-duplicated', () => {
  const P1 = '11111111-1111-4111-8111-111111111111';
  const P2 = '22222222-2222-4222-8222-222222222222';
  assert.deepEqual(
    verifyMcpGrantToken(signHmacToken({ ...valid, projectIds: [P1, P2, P1] }, SECRET), NONCE)?.projectIds,
    [P1, P2]
  );
  // An empty allowlist would mean "no website, ever" — never accepted.
  assert.equal(verifyMcpGrantToken(signHmacToken({ ...valid, projectIds: [] }, SECRET), NONCE), null);
  assert.equal(verifyMcpGrantToken(signHmacToken({ ...valid, projectIds: ['nope'] }, SECRET), NONCE), null);
  assert.equal(verifyMcpGrantToken(signHmacToken({ ...valid, projectIds: 'x' }, SECRET), NONCE), null);
  assert.equal('projectIds' in (verifyMcpGrantToken(signHmacToken(valid, SECRET), NONCE) ?? {}), false);
});

test('a grant never passes as an edit or import token', () => {
  const token = signHmacToken(valid, SECRET);
  assert.equal(verifyEditToken(token), null);
  assert.equal(verifyImportToken(token), null);
  assert.equal(verifyImportToken(token, 'replace'), null);
});
