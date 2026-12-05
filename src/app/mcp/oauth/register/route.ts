import { randomBytes } from 'crypto';
import { OAuthClientMetadataSchema } from '@modelcontextprotocol/sdk/shared/auth.js';
import { mcpCorsHeaders, preflight } from '@/mcp/cors';
import { NO_STORE, oauthError } from '@/mcp/oauth/errors';
import { displayClientName, isAllowedRedirectUri } from '@/mcp/oauth/redirect-uri';
import { createClient } from '@/mcp/oauth/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export const OPTIONS = async (request: Request) => preflight(request);

const AUTH_METHODS = new Set(['none', 'client_secret_post', 'client_secret_basic']);
const GRANT_TYPES = new Set(['authorization_code', 'refresh_token']);

// Registration is unauthenticated by design (RFC 7591 open registration, what
// Claude/ChatGPT/Gemini expect) — the redirect-URI allowlist is the real gate. A
// small per-IP budget keeps a script from filling the table.
const buckets = new Map<string, number[]>();
const RATE_LIMIT = 20;
const WINDOW_MS = 60_000;
const rateLimited = (ip: string) => {
  const now = Date.now();
  const hits = (buckets.get(ip) ?? []).filter((t) => now - t < WINDOW_MS);
  hits.push(now);
  buckets.set(ip, hits);
  if (buckets.size > 10_000) buckets.clear();
  return hits.length > RATE_LIMIT;
};

/**
 * RFC 7591 dynamic client registration. Public clients (`none`) by default,
 * which is how the hosts register; a client asking for `client_secret_*`
 * gets a secret returned once (stored hashed).
 */
export const POST = async (request: Request) => {
  const origin = request.headers.get('origin');
  const headers = { ...mcpCorsHeaders(origin), ...NO_STORE };
  const ip = request.headers.get('x-forwarded-for')?.split(',')[0].trim() || 'unknown';
  if (rateLimited(ip)) {
    return oauthError(429, 'temporarily_unavailable', 'Too many registrations. Try again in a minute.', headers);
  }

  const json = await request.json().catch(() => null);
  const parsed = OAuthClientMetadataSchema.safeParse(json);
  if (!parsed.success) {
    return oauthError(400, 'invalid_client_metadata', 'Malformed client metadata.', headers);
  }
  const meta = parsed.data;
  if (!meta.redirect_uris.length) {
    return oauthError(400, 'invalid_redirect_uri', 'At least one redirect_uri is required.', headers);
  }
  const rejected = meta.redirect_uris.find((uri) => !isAllowedRedirectUri(uri));
  if (rejected) {
    return oauthError(
      400,
      'invalid_redirect_uri',
      `redirect_uri not allowed: ${rejected}. This connector accepts Claude, ChatGPT, Gemini and loopback callbacks.`,
      headers
    );
  }
  const grantTypes = meta.grant_types ?? ['authorization_code'];
  if (grantTypes.some((g) => !GRANT_TYPES.has(g))) {
    return oauthError(400, 'invalid_client_metadata', 'Supported grant_types: authorization_code, refresh_token.', headers);
  }
  if (!grantTypes.includes('authorization_code')) {
    return oauthError(400, 'invalid_client_metadata', 'grant_types must include authorization_code.', headers);
  }
  const responseTypes = meta.response_types ?? ['code'];
  if (responseTypes.some((r) => r !== 'code')) {
    return oauthError(400, 'invalid_client_metadata', 'Only response_type code is supported.', headers);
  }
  const authMethod = meta.token_endpoint_auth_method ?? 'none';
  if (!AUTH_METHODS.has(authMethod)) {
    return oauthError(400, 'invalid_client_metadata', 'Unsupported token_endpoint_auth_method.', headers);
  }
  const clientSecret = authMethod === 'none' ? null : randomBytes(32).toString('base64url');
  // Refresh tokens are always issued, so make sure the client may use them.
  const effectiveGrantTypes = grantTypes.includes('refresh_token')
    ? grantTypes
    : [...grantTypes, 'refresh_token'];

  const client = await createClient({
    clientName: displayClientName(meta.client_name, meta.redirect_uris),
    redirectUris: meta.redirect_uris,
    tokenEndpointAuthMethod: authMethod,
    clientSecret,
    grantTypes: effectiveGrantTypes,
    metadata: meta,
  });

  return Response.json(
    {
      ...meta,
      client_id: client.id,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      grant_types: effectiveGrantTypes,
      response_types: ['code'],
      token_endpoint_auth_method: authMethod,
      ...(clientSecret ? { client_secret: clientSecret, client_secret_expires_at: 0 } : {}),
    },
    { status: 201, headers }
  );
};
