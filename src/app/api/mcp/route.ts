import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { mcpServerUrl } from '@/mcp/config';
import { mcpCorsHeaders, preflight, withCors } from '@/mcp/cors';
import { bearerChallenge } from '@/mcp/oauth/metadata';
import { verifyAccessToken } from '@/mcp/oauth/store';
import { createMcpServer } from '@/mcp/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// publish can take a while (hub → squash → push → deploy kick-off).
export const maxDuration = 300;

/**
 * The MCP endpoint (Streamable HTTP, stateless). Every POST carries a bearer
 * token minted by /mcp/oauth/token; a missing or dead token answers 401 with
 * the resource-metadata challenge, which is what makes Claude.ai / ChatGPT
 * start (or redo) the OAuth flow.
 */
const unauthorized = (origin: string | null, error: 'invalid_token' | null) =>
  Response.json(
    { error: error ?? 'unauthorized', error_description: 'A valid bearer token is required.' },
    {
      status: 401,
      headers: { ...mcpCorsHeaders(origin), 'WWW-Authenticate': bearerChallenge(error) },
    }
  );

export const POST = async (request: Request) => {
  const origin = request.headers.get('origin');
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '');
  const token = match?.[1]?.trim();
  if (!token) return unauthorized(origin, null);
  const ctx = await verifyAccessToken(token);
  if (!ctx) return unauthorized(origin, 'invalid_token');

  const server = createMcpServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  await server.connect(transport);
  const authInfo: AuthInfo = {
    token,
    clientId: ctx.clientId,
    scopes: ctx.scopes,
    expiresAt: ctx.expiresAt,
    resource: new URL(mcpServerUrl()),
    extra: { grantId: ctx.grantId, sub: ctx.sub },
  };
  const response = await transport.handleRequest(request, { authInfo });
  return withCors(response, origin);
};

export const OPTIONS = async (request: Request) => preflight(request);

// Stateless mode: no standalone SSE stream to resume and no session to delete.
const notAllowed = (request: Request) =>
  new Response(null, {
    status: 405,
    headers: { ...mcpCorsHeaders(request.headers.get('origin')), Allow: 'POST, OPTIONS' },
  });
export const GET = async (request: Request) => notAllowed(request);
export const DELETE = async (request: Request) => notAllowed(request);
