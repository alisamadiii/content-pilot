import { timingSafeEqual } from 'crypto';
import { checkResourceAllowed } from '@modelcontextprotocol/sdk/shared/auth-utils.js';
import { mcpServerUrl } from '@/mcp/config';
import { mcpCorsHeaders, preflight } from '@/mcp/cors';
import { NO_STORE, oauthError } from '@/mcp/oauth/errors';
import { verifyS256 } from '@/mcp/oauth/pkce';
import { isGeminiRedirect } from '@/mcp/oauth/redirect-uri';
import {
  consumeCode,
  getClient,
  getGrant,
  hashToken,
  issueTokens,
  type McpClient,
  pruneExpired,
  rotateRefreshToken,
} from '@/mcp/oauth/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const OPTIONS = async (request: Request) => preflight(request);

/** Form-urlencoded per spec; JSON tolerated for hand testing. */
const readBody = async (request: Request): Promise<Record<string, string>> => {
  const type = request.headers.get('content-type') ?? '';
  const text = await request.text();
  if (type.includes('application/json')) {
    try {
      const json = JSON.parse(text);
      return Object.fromEntries(
        Object.entries(json ?? {}).filter(([, v]) => typeof v === 'string') as [string, string][]
      );
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(text));
};

const basicCredentials = (request: Request): { id: string; secret: string } | null => {
  const header = request.headers.get('authorization') ?? '';
  const match = /^Basic\s+(.+)$/i.exec(header);
  if (!match) return null;
  try {
    const decoded = Buffer.from(match[1].trim(), 'base64').toString('utf8');
    const colon = decoded.indexOf(':');
    if (colon === -1) return null;
    return {
      id: decodeURIComponent(decoded.slice(0, colon)),
      secret: decodeURIComponent(decoded.slice(colon + 1)),
    };
  } catch {
    return null;
  }
};

const secretMatches = (client: McpClient, secret: string | undefined) => {
  if (!client.clientSecretHash) return true; // public client
  if (!secret) return false;
  const a = Buffer.from(hashToken(secret));
  const b = Buffer.from(client.clientSecretHash);
  return a.length === b.length && timingSafeEqual(a, b);
};

/**
 * OAuth 2.1 token endpoint: `authorization_code` (+ PKCE S256, single-use
 * codes bound to client/redirect_uri/resource) and `refresh_token` (rotating,
 * family revocation on reuse; Gemini clients keep one persistent refresh
 * token because Google requires it). Dead refresh tokens answer
 * `invalid_grant`, which is what makes the hosts prompt the user to reconnect
 * instead of retrying forever.
 */
export const POST = async (request: Request) => {
  const origin = request.headers.get('origin');
  const headers = { ...mcpCorsHeaders(origin), ...NO_STORE };
  const body = await readBody(request);
  void pruneExpired();

  const basic = basicCredentials(request);
  const clientId = basic?.id ?? body.client_id;
  const clientSecret = basic?.secret ?? body.client_secret;
  if (!clientId) return oauthError(401, 'invalid_client', 'client_id is required.', headers);
  const client = await getClient(clientId);
  if (!client) return oauthError(401, 'invalid_client', 'Unknown client.', headers);
  if (!secretMatches(client, clientSecret)) {
    return oauthError(401, 'invalid_client', 'Client authentication failed.', headers);
  }

  const grantType = body.grant_type;
  if (grantType === 'authorization_code') {
    if (!client.grantTypes.includes('authorization_code')) {
      return oauthError(400, 'unauthorized_client', 'This client may not use authorization_code.', headers);
    }
    const code = await consumeCode(body.code ?? '');
    if (!code || code.clientId !== client.id) {
      return oauthError(400, 'invalid_grant', 'The authorization code is invalid, expired, or already used.', headers);
    }
    if (body.redirect_uri && body.redirect_uri !== code.redirectUri) {
      return oauthError(400, 'invalid_grant', 'redirect_uri does not match the authorization request.', headers);
    }
    if (!verifyS256(body.code_verifier, code.codeChallenge)) {
      return oauthError(400, 'invalid_grant', 'PKCE verification failed.', headers);
    }
    if (body.resource) {
      let allowed = false;
      try {
        allowed = checkResourceAllowed({
          requestedResource: body.resource,
          configuredResource: code.resource ?? mcpServerUrl(),
        });
      } catch {
        allowed = false;
      }
      if (!allowed) return oauthError(400, 'invalid_target', 'resource does not match.', headers);
    }
    const grant = await getGrant(code.grantId);
    if (!grant || grant.revokedAt) {
      return oauthError(400, 'invalid_grant', 'The grant was revoked.', headers);
    }
    const tokens = await issueTokens(grant.id, grant.scope);
    return Response.json(tokens, { status: 200, headers });
  }

  if (grantType === 'refresh_token') {
    if (!client.grantTypes.includes('refresh_token')) {
      return oauthError(400, 'unauthorized_client', 'This client may not use refresh_token.', headers);
    }
    const outcome = await rotateRefreshToken(body.refresh_token ?? '', {
      rotate: !client.redirectUris.every(isGeminiRedirect),
    });
    if (!outcome.ok || outcome.clientId !== client.id) {
      return oauthError(400, 'invalid_grant', 'The refresh token is invalid, expired, or revoked. Reconnect the connector.', headers);
    }
    return Response.json(outcome.tokens, { status: 200, headers });
  }

  return oauthError(400, 'unsupported_grant_type', 'Supported: authorization_code, refresh_token.', headers);
};
