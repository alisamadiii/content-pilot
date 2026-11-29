import { verifyMcpGrantToken } from '@/lib/mcp-grant-token';
import { mcpPublicUrl } from '@/mcp/config';
import { applyAllowlist } from '@/mcp/auth-context';
import { fetchHubProjects } from '@/mcp/hub-client';
import { oauthErrorPage, oauthRedirectError } from '@/mcp/oauth/errors';
import { consumeAuthzRequest, createGrant, issueCode, peekAuthzRequest } from '@/mcp/oauth/store';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * Where the hub sends the browser after sign-in + consent:
 *   /mcp/oauth/callback?state=<authz request id>&grant=<signed mcp-grant>
 *   /mcp/oauth/callback?state=<id>&error=access_denied
 * Verifies the grant (signature, scope, nonce = state, expiry), snapshots the
 * user's projects from the hub, and completes the OAuth flow with a code.
 */
export const GET = async (request: Request) => {
  const params = new URL(request.url).searchParams;
  const state = params.get('state') ?? '';
  const pending = await peekAuthzRequest(state);
  if (!pending) return oauthErrorPage(400, 'This sign-in link has expired. Start again from your AI app.');

  const deny = (description: string) =>
    oauthRedirectError(pending.redirectUri, pending.clientState, 'access_denied', description);

  if (params.get('error')) {
    await consumeAuthzRequest(state);
    return deny('You declined to connect your Client Hub account.');
  }

  const grant = verifyMcpGrantToken(params.get('grant'), state);
  if (!grant) return deny('The Client Hub sign-in could not be verified. Please try again.');

  const consumed = await consumeAuthzRequest(state);
  if (!consumed) return deny('This sign-in was already used or has expired. Please try again.');

  let projects: Awaited<ReturnType<typeof fetchHubProjects>>['projects'] = [];
  let excluded = 0;
  try {
    const list = await fetchHubProjects(grant.sub);
    projects = list.projects;
    excluded = list.excluded.length;
  } catch (error) {
    // The grant still goes through — list_projects refreshes from the hub later.
    console.error('[mcp-oauth] project snapshot failed', error);
  }

  const allowedProjectIds = grant.projectIds ?? null;
  const granted = applyAllowlist(projects, allowedProjectIds);
  console.log(
    `[mcp-oauth] grant client=${consumed.clientId} sub=${grant.sub} hub=${projects.length} excluded=${excluded} allowlist=${
      allowedProjectIds ? allowedProjectIds.length : 'all'
    } granted=${granted.length}`
  );
  const row = await createGrant({
    clientId: consumed.clientId,
    sub: grant.sub,
    email: grant.email ?? null,
    name: grant.name ?? null,
    projects: granted,
    allowedProjectIds,
    scope: consumed.scope,
  });
  const code = await issueCode({
    grantId: row.id,
    clientId: consumed.clientId,
    redirectUri: consumed.redirectUri,
    codeChallenge: consumed.codeChallenge,
    resource: consumed.resource,
  });

  const target = new URL(consumed.redirectUri);
  target.searchParams.set('code', code);
  if (consumed.clientState) target.searchParams.set('state', consumed.clientState);
  // RFC 9207: lets the client confirm which issuer answered.
  target.searchParams.set('iss', mcpPublicUrl());
  return Response.redirect(target.toString(), 302);
};
