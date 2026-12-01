import assert from 'node:assert/strict';
import { test } from 'node:test';
import { signHmacToken } from '@/lib/hmac-token';
import { signUploadToken, verifyUploadToken } from './upload-token';

const SECRET = 'test-secret';
const input = { sid: 'abcdefghij12', path: 'src/assets/owners/josh.webp', summary: 'Replace Josh photo', client: 'Claude' };

test('upload token round-trips for one session + path (2026-12-01)', () => {
  const token = signUploadToken(input, SECRET)!;
  const payload = verifyUploadToken(token, SECRET)!;
  assert.equal(payload.scope, 'mcp-upload');
  assert.equal(payload.sid, input.sid);
  assert.equal(payload.path, input.path);
});

test('upload token rejects other scopes, bad secrets, expiry and junk (2026-12-01)', () => {
  const now = Math.floor(Date.now() / 1000);
  assert.equal(verifyUploadToken(signUploadToken(input, SECRET), 'other'), null);
  assert.equal(verifyUploadToken(signHmacToken({ ...input, scope: 'mcp-grant', exp: now + 60 }, SECRET), SECRET), null);
  assert.equal(verifyUploadToken(signHmacToken({ ...input, scope: 'mcp-upload', exp: now - 1 }, SECRET), SECRET), null);
  assert.equal(verifyUploadToken(signHmacToken({ ...input, scope: 'mcp-upload', exp: now + 999_999 }, SECRET), SECRET), null);
  assert.equal(verifyUploadToken(signHmacToken({ ...input, sid: '../x', scope: 'mcp-upload', exp: now + 60 }, SECRET), SECRET), null);
  assert.equal(verifyUploadToken('nope', SECRET), null);
  assert.equal(signUploadToken(input, undefined), null);
});
