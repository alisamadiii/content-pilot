import 'dotenv/config';
import { createHash } from 'crypto';

/**
 * MCP connector configuration. URL-shaped values are env-driven so the
 * connector can be pointed at a tunnel or staging host without code changes.
 *  - MCP_PUBLIC_URL: pilot's public origin (defaults to BETTER_AUTH_URL). The
 *    MCP endpoint users paste into Claude/ChatGPT is `<origin>/api/mcp`.
 *  - HUB_URL: the Client Hub web origin (OAuth consent bounce).
 *  - HUB_API_URL: the hub's API origin for projects/publish (defaults to HUB_URL).
 */
const trimSlash = (url: string) => url.replace(/\/+$/, '');

export const mcpPublicUrl = () =>
  trimSlash(process.env.MCP_PUBLIC_URL || process.env.BETTER_AUTH_URL || 'http://localhost:3010');

/** The exact MCP server URL — also the OAuth `resource` indicator. */
export const mcpServerUrl = () => `${mcpPublicUrl()}/api/mcp`;

/** The Client Hub's web origin: OAuth consent bounce + preview frame-ancestors. */
export const hubUrl = () => trimSlash(process.env.HUB_URL || '');

/** The hub's API origin for server-to-server calls (projects, publish); defaults to HUB_URL. */
export const hubApiUrl = () => trimSlash(process.env.HUB_API_URL || process.env.HUB_URL || '');

export const mcpConfig = {
  accessTokenTtlSec: Number(process.env.MCP_ACCESS_TOKEN_TTL_SECONDS) || 3600,
  refreshTokenTtlSec: (Number(process.env.MCP_REFRESH_TOKEN_TTL_DAYS) || 30) * 86_400,
  codeTtlSec: 300,
  authzRequestTtlSec: 600,
  /** Hub round trips (projects, publish) time out after this. */
  hubTimeoutMs: Number(process.env.MCP_HUB_TIMEOUT_MS) || 120_000,
};

export const OAUTH_PATHS = {
  authorize: '/mcp/oauth/authorize',
  callback: '/mcp/oauth/callback',
  token: '/mcp/oauth/token',
  register: '/mcp/oauth/register',
  /** Served by rewrites in next.config.ts from /.well-known/*. */
  asMetadata: '/.well-known/oauth-authorization-server',
  resourceMetadata: '/.well-known/oauth-protected-resource/api/mcp',
} as const;

export const SCOPES_SUPPORTED = ['offline_access'] as const;

/**
 * Claude renders MCP Apps from a dedicated sandbox origin derived from the
 * server URL: `<first 32 hex of sha256(serverUrl)>.claudemcpcontent.com`. The
 * preview's frame-ancestors must allow it, and the app resource declares it
 * as `_meta.ui.domain` so it stays stable across conversations.
 */
export const claudeSandboxHost = (serverUrl: string = mcpServerUrl()) =>
  `${createHash('sha256').update(serverUrl).digest('hex').slice(0, 32)}.claudemcpcontent.com`;
