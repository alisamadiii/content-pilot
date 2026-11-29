import { checkResourceAllowed } from '@modelcontextprotocol/sdk/shared/auth-utils.js';
import { hubUrl, mcpPublicUrl, mcpServerUrl, OAUTH_PATHS, SCOPES_SUPPORTED } from '@/mcp/config';
import { oauthErrorPage, oauthRedirectError } from '@/mcp/oauth/errors';
import { isValidCodeChallenge } from '@/mcp/oauth/pkce';
import { redirectUriMatches } from '@/mcp/oauth/redirect-uri';
import { createAuthzRequest, getClient } from '@/mcp/oauth/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * OAuth 2.1 authorization endpoint. Pilot has no users of its own, so after
 * validating the request it parks it and bounces the browser to the hub,
 * which signs the user in, asks for consent, and redirects back to
 * /mcp/oauth/callback with a signed grant. Anything wrong with the client or
 * redirect_uri is shown as a page (never redirected: an unverified
 * redirect_uri must not receive anything); later errors go back to the client.
 */
export const GET = async (request: Request) => {
  const params = new URL(request.url).searchParams;
  const clientId = params.get('client_id') ?? '';
  if (!clientId) return oauthErrorPage(400, 'client_id is required.');
  const client = await getClient(clientId);
  if (!client) return oauthErrorPage(400, 'Unknown client. Register it first (dynamic client registration).');

  let redirectUri = params.get('redirect_uri');
  if (!redirectUri) {
    if (client.redirectUris.length !== 1) return oauthErrorPage(400, 'redirect_uri is required.');
    redirectUri = client.redirectUris[0];
  } else if (!redirectUriMatches(client.redirectUris, redirectUri)) {
    return oauthErrorPage(400, 'redirect_uri does not match the registered redirect URIs.');
  }

  const state = params.get('state');
  if (params.get('response_type') !== 'code') {
    return oauthRedirectError(redirectUri, state, 'unsupported_response_type', 'Only response_type=code is supported.');
  }
  const codeChallenge = params.get('code_challenge');
  const method = params.get('code_challenge_method') ?? 'plain';
  if (!isValidCodeChallenge(codeChallenge) || method !== 'S256') {
    return oauthRedirectError(redirectUri, state, 'invalid_request', 'PKCE with code_challenge_method=S256 is required.');
  }
  const scope = (params.get('scope') ?? '').trim();
  const scopes = scope ? scope.split(/\s+/) : [];
  if (scopes.some((s) => !(SCOPES_SUPPORTED as readonly string[]).includes(s))) {
    return oauthRedirectError(redirectUri, state, 'invalid_scope', `Supported scopes: ${SCOPES_SUPPORTED.join(' ')}.`);
  }
  const resource = params.get('resource');
  if (resource) {
    let allowed = false;
    try {
      allowed = checkResourceAllowed({ requestedResource: resource, configuredResource: mcpServerUrl() });
    } catch {
      allowed = false;
    }
    if (!allowed) {
      return oauthRedirectError(redirectUri, state, 'invalid_target', `resource must be ${mcpServerUrl()}.`);
    }
  }
  if (!hubUrl() || !process.env.EDIT_TOKEN_SECRET) {
    return oauthRedirectError(redirectUri, state, 'server_error', 'The connector is not configured (HUB_URL / EDIT_TOKEN_SECRET).');
  }

  const requestId = await createAuthzRequest({
    clientId: client.id,
    redirectUri,
    codeChallenge,
    clientState: state,
    scope: scopes.length ? scopes.join(' ') : null,
    resource: resource ?? null,
  });

  const target = new URL(`${hubUrl()}/mcp/authorize`);
  target.searchParams.set('return_to', `${mcpPublicUrl()}${OAUTH_PATHS.callback}`);
  target.searchParams.set('state', requestId);
  target.searchParams.set('client_name', client.clientName);
  return Response.redirect(target.toString(), 302);
};
