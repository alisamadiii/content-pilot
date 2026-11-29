import { isLiveExpiry, openHmacToken } from './hmac-token';
import { isProjectId } from './project-id';

/**
 * The hub's answer to an MCP authorization request: after the user signs in
 * and consents on the hub, it redirects back to pilot's OAuth callback with
 * this signed assertion. Pilot then issues its own OAuth code/tokens bound to
 * `sub` (the hub user). Same HMAC scheme and EDIT_TOKEN_SECRET as the edit
 * token; `scope: 'mcp-grant'` plus the `nonce` (pilot's authorization-request
 * id) make it single-purpose: verifyEditToken rejects any payload with a
 * scope, and a grant replayed against another request fails the nonce check.
 */
export interface McpGrantPayload {
  scope: 'mcp-grant';
  /** Hub user id. */
  sub: string;
  email?: string;
  name?: string;
  /** Pilot's authorization-request id, echoed back. */
  nonce: string;
  /**
   * Projects the user ticked on the consent page. Absent = everything the
   * hub later lists for them; present = pilot never exposes anything else to
   * the AI, even if the hub's list grows. Never empty: an empty allowlist
   * would silently mean "nothing, forever", so such a grant is rejected.
   */
  projectIds?: string[];
  exp: number;
}

export const MAX_GRANT_PROJECTS = 200;

/** Assertions are minted on redirect; anything longer-lived is suspicious. */
export const MAX_GRANT_TTL_SECONDS = 900;

export const verifyMcpGrantToken = (
  value: string | null,
  expectedNonce: string
): McpGrantPayload | null => {
  const payload = openHmacToken(value, process.env.EDIT_TOKEN_SECRET) as
    | Partial<McpGrantPayload>
    | null;
  if (!payload || typeof payload !== 'object') return null;
  if (payload.scope !== 'mcp-grant') return null;
  if (typeof payload.sub !== 'string' || !payload.sub || payload.sub.length > 200) return null;
  if (typeof payload.nonce !== 'string' || !expectedNonce || payload.nonce !== expectedNonce) {
    return null;
  }
  if (!isLiveExpiry(payload.exp, MAX_GRANT_TTL_SECONDS)) return null;
  if (payload.email !== undefined && typeof payload.email !== 'string') return null;
  if (payload.name !== undefined && typeof payload.name !== 'string') return null;
  let projectIds: string[] | undefined;
  if (payload.projectIds !== undefined) {
    if (
      !Array.isArray(payload.projectIds) ||
      payload.projectIds.length === 0 ||
      payload.projectIds.length > MAX_GRANT_PROJECTS ||
      !payload.projectIds.every((id) => isProjectId(id))
    ) {
      return null;
    }
    projectIds = [...new Set(payload.projectIds)];
  }
  return {
    scope: 'mcp-grant',
    sub: payload.sub,
    email: payload.email?.slice(0, 320),
    name: payload.name?.slice(0, 200),
    nonce: payload.nonce,
    ...(projectIds ? { projectIds } : {}),
    exp: payload.exp,
  };
};
