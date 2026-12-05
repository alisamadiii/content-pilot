import assert from 'node:assert/strict';
import { test } from 'node:test';
import { displayClientName, isAllowedRedirectUri, isGeminiRedirect, redirectUriMatches } from './redirect-uri';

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

test('Gemini callbacks on Google\'s redirect hosts are allowed, look-alikes are not', () => {
  const user = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-123-pilot_example_com';
  assert.equal(isAllowedRedirectUri(user, ''), true);
  assert.equal(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com/a/abc', ''), true);
  assert.equal(isAllowedRedirectUri('https://oauth-redirect-sandbox.googleusercontent.com/r/abc', ''), true);
  assert.equal(isAllowedRedirectUri('https://oauth-redirect-test.googleusercontent.com/a/abc', ''), true);
  assert.equal(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com/other/abc', ''), false);
  assert.equal(isAllowedRedirectUri('https://oauth-redirect.googleusercontent.com.evil.com/r/x', ''), false);
  assert.equal(isAllowedRedirectUri('https://evil.com/r/oauth-redirect.googleusercontent.com', ''), false);
  assert.equal(isAllowedRedirectUri('http://oauth-redirect.googleusercontent.com/r/x', ''), false);
});

test('isGeminiRedirect recognises Google\'s redirect hosts only', () => {
  assert.equal(isGeminiRedirect('https://oauth-redirect.googleusercontent.com/r/x'), true);
  assert.equal(isGeminiRedirect('https://oauth-redirect-sandbox.googleusercontent.com/a/x'), true);
  assert.equal(isGeminiRedirect('https://oauth-redirect-test.googleusercontent.com/r/x'), true);
  assert.equal(isGeminiRedirect('https://claude.ai/api/mcp/auth_callback'), false);
  assert.equal(isGeminiRedirect('https://oauth-redirect.googleusercontent.com.evil.com/r/x'), false);
  assert.equal(isGeminiRedirect('http://oauth-redirect.googleusercontent.com/r/x'), false);
  assert.equal(isGeminiRedirect(undefined), false);
});

test('displayClientName shows Gemini for Google-only registrations, keeps every other name', () => {
  const gemini = ['https://oauth-redirect.googleusercontent.com/r/x'];
  assert.equal(displayClientName(undefined, gemini), 'Gemini');
  assert.equal(displayClientName('', gemini), 'Gemini');
  assert.equal(displayClientName('user_bound_custom-mcp-123', gemini), 'Gemini');
  assert.equal(displayClientName('Google Gemini', gemini), 'Google Gemini');
  assert.equal(displayClientName('Claude', ['https://claude.ai/api/mcp/auth_callback']), 'Claude');
  assert.equal(displayClientName(undefined, ['https://claude.ai/api/mcp/auth_callback']), undefined);
  assert.equal(displayClientName('Thing', [...gemini, 'http://localhost/cb']), 'Thing');
  assert.equal(displayClientName(undefined, []), undefined);
});
