import type {
  OAuthMetadata,
  OAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { mcpPublicUrl, mcpServerUrl, OAUTH_PATHS, SCOPES_SUPPORTED } from '../config';

/**
 * RFC 8414 authorization-server metadata. Pilot is both the authorization
 * server (issuer = its public origin) and the protected resource (the MCP
 * endpoint). Both Claude and ChatGPT require PKCE S256 to be advertised and
 * `authorization_code` + `refresh_token`; DCR via `registration_endpoint`.
 */
export const authorizationServerMetadata = (origin: string = mcpPublicUrl()): OAuthMetadata => ({
  issuer: origin,
  authorization_endpoint: `${origin}${OAUTH_PATHS.authorize}`,
  token_endpoint: `${origin}${OAUTH_PATHS.token}`,
  registration_endpoint: `${origin}${OAUTH_PATHS.register}`,
  response_types_supported: ['code'],
  response_modes_supported: ['query'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  token_endpoint_auth_methods_supported: ['none', 'client_secret_post', 'client_secret_basic'],
  code_challenge_methods_supported: ['S256'],
  scopes_supported: [...SCOPES_SUPPORTED],
  authorization_response_iss_parameter_supported: true,
});

/**
 * RFC 9728 protected-resource metadata. `resource` must equal the server URL
 * exactly as the user pastes it into the host; `authorization_servers[0]` is
 * the only entry hosts consult.
 */
export const protectedResourceMetadata = (
  origin: string = mcpPublicUrl(),
  resource: string = mcpServerUrl()
): OAuthProtectedResourceMetadata => ({
  resource,
  authorization_servers: [origin],
  scopes_supported: [...SCOPES_SUPPORTED],
  bearer_methods_supported: ['header'],
  resource_name: 'Content Pilot',
});

/** The challenge the MCP endpoint sends on a missing/invalid token (triggers the host's sign-in). */
export const bearerChallenge = (
  error: 'invalid_token' | 'insufficient_scope' | null,
  origin: string = mcpPublicUrl()
) => {
  const parts = ['realm="pilot"'];
  if (error) parts.push(`error="${error}"`);
  parts.push(`resource_metadata="${origin}${OAUTH_PATHS.resourceMetadata}"`);
  return `Bearer ${parts.join(', ')}`;
};
