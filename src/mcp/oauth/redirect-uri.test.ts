import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isAllowedRedirectUri, redirectUriMatches } from './redirect-uri';

test('host callbacks are allowed', () => {
  assert.equal(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback', ''), true);
  assert.equal(isAllowedRedirectUri('https://chatgpt.com/connector_platform_oauth_redirect', ''), true);
  assert.equal(isAllowedRedirectUri('https://chatgpt.com/connector/oauth/abc-123', ''), true);
});

test('loopback redirects are allowed on any port and path, https elsewhere is not', () => {
  assert.equal(isAllowedRedirectUri('http://localhost:3118/callback', ''), true);
  assert.equal(isAllowedRedirectUri('http://127.0.0.1:6274/oauth/callback', ''), true);
  assert.equal(isAllowedRedirectUri('http://localhost/callback', ''), true);
  assert.equal(isAllowedRedirectUri('http://evil.com/callback', ''), false);
  assert.equal(isAllowedRedirectUri('https://evil.com/api/mcp/auth_callback', ''), false);
  assert.equal(isAllowedRedirectUri('https://claude.ai.evil.com/api/mcp/auth_callback', ''), false);
  assert.equal(isAllowedRedirectUri('https://claude.ai/api/mcp/auth_callback#x', ''), false);
  assert.equal(isAllowedRedirectUri('not a url', ''), false);
  assert.equal(isAllowedRedirectUri(undefined, ''), false);
});

test('extra rules: exact and prefix', () => {
  const extra = 'https://staging.example.com/cb, https://*.ignored https://inspector.example.com/*';
  assert.equal(isAllowedRedirectUri('https://staging.example.com/cb', extra), true);
  assert.equal(isAllowedRedirectUri('https://staging.example.com/cb2', extra), false);
  assert.equal(isAllowedRedirectUri('https://inspector.example.com/oauth/cb', extra), true);
});

test('registered redirect matching is exact, except loopback ports', () => {
  assert.equal(
    redirectUriMatches(['https://claude.ai/api/mcp/auth_callback'], 'https://claude.ai/api/mcp/auth_callback'),
    true
  );
  assert.equal(
    redirectUriMatches(['https://claude.ai/api/mcp/auth_callback'], 'https://claude.ai/api/mcp/other'),
    false
  );
  assert.equal(redirectUriMatches(['http://localhost/callback'], 'http://localhost:51234/callback'), true);
  assert.equal(redirectUriMatches(['http://127.0.0.1/callback'], 'http://127.0.0.1:9/callback'), true);
  assert.equal(redirectUriMatches(['http://localhost/callback'], 'http://localhost:51234/other'), false);
  assert.equal(redirectUriMatches(['http://localhost/callback'], 'http://evil.com/callback'), false);
});
