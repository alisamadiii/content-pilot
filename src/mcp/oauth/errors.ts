/**
 * RFC 6749 error responses. JSON for the token/register endpoints, a redirect
 * back to the client for /authorize once the redirect_uri is known to be safe.
 */
export type OAuthErrorCode =
  | 'invalid_request'
  | 'invalid_client'
  | 'invalid_grant'
  | 'unauthorized_client'
  | 'unsupported_grant_type'
  | 'unsupported_response_type'
  | 'invalid_scope'
  | 'access_denied'
  | 'invalid_target'
  | 'invalid_client_metadata'
  | 'invalid_redirect_uri'
  | 'server_error'
  | 'temporarily_unavailable';

export const NO_STORE = { 'Cache-Control': 'no-store', Pragma: 'no-cache' } as const;

export const oauthError = (
  status: number,
  error: OAuthErrorCode,
  description: string,
  headers: Record<string, string> = {}
) =>
  Response.json(
    { error, error_description: description },
    { status, headers: { ...NO_STORE, ...headers } }
  );

export const oauthRedirectError = (
  redirectUri: string,
  state: string | null | undefined,
  error: OAuthErrorCode,
  description: string
) => {
  const url = new URL(redirectUri);
  url.searchParams.set('error', error);
  url.searchParams.set('error_description', description);
  if (state) url.searchParams.set('state', state);
  return Response.redirect(url.toString(), 302);
};

/** Plain-text error page for /authorize failures before a safe redirect_uri exists. */
export const oauthErrorPage = (status: number, description: string) =>
  new Response(`Authorization failed: ${description}`, {
    status,
    headers: { 'Content-Type': 'text/plain; charset=utf-8', ...NO_STORE },
  });
