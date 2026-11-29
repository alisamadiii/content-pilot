import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  OAuthMetadataSchema,
  OAuthProtectedResourceMetadataSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { claudeSandboxHost } from '../config';
import { authorizationServerMetadata, bearerChallenge, protectedResourceMetadata } from './metadata';

const ORIGIN = 'https://pilot.example.com';

test('authorization-server metadata parses with the SDK schema and advertises S256 + DCR', () => {
  const doc = OAuthMetadataSchema.parse(authorizationServerMetadata(ORIGIN));
  assert.equal(doc.issuer, ORIGIN);
  assert.equal(doc.authorization_endpoint, `${ORIGIN}/mcp/oauth/authorize`);
  assert.equal(doc.token_endpoint, `${ORIGIN}/mcp/oauth/token`);
  assert.equal(doc.registration_endpoint, `${ORIGIN}/mcp/oauth/register`);
  assert.deepEqual(doc.code_challenge_methods_supported, ['S256']);
  assert.ok(doc.grant_types_supported?.includes('refresh_token'));
  assert.ok(doc.token_endpoint_auth_methods_supported?.includes('none'));
});

test('protected-resource metadata names the exact MCP URL and the issuer', () => {
  const doc = OAuthProtectedResourceMetadataSchema.parse(
    protectedResourceMetadata(ORIGIN, `${ORIGIN}/api/mcp`)
  );
  assert.equal(doc.resource, `${ORIGIN}/api/mcp`);
  assert.deepEqual(doc.authorization_servers, [ORIGIN]);
});

test('the bearer challenge points at the per-path resource metadata', () => {
  assert.equal(
    bearerChallenge('invalid_token', ORIGIN),
    `Bearer realm="pilot", error="invalid_token", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`
  );
  assert.equal(
    bearerChallenge(null, ORIGIN),
    `Bearer realm="pilot", resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/api/mcp"`
  );
});

test('the Claude sandbox host is the first 32 hex of sha256(serverUrl)', () => {
  const host = claudeSandboxHost(`${ORIGIN}/api/mcp`);
  assert.match(host, /^[0-9a-f]{32}\.claudemcpcontent\.com$/);
  assert.notEqual(host, claudeSandboxHost(`${ORIGIN}/api/mcp/`));
});
