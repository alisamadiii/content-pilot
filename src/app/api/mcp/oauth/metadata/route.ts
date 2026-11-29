import { mcpCorsHeaders, preflight } from '@/mcp/cors';
import { authorizationServerMetadata } from '@/mcp/oauth/metadata';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/** RFC 8414 — served at /.well-known/oauth-authorization-server via next.config rewrites. */
export const GET = async (request: Request) =>
  Response.json(authorizationServerMetadata(), {
    headers: {
      ...mcpCorsHeaders(request.headers.get('origin')),
      'Cache-Control': 'public, max-age=300',
    },
  });

export const OPTIONS = async (request: Request) => preflight(request);
