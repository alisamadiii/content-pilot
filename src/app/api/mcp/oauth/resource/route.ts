import { mcpCorsHeaders, preflight } from '@/mcp/cors';
import { protectedResourceMetadata } from '@/mcp/oauth/metadata';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

/**
 * RFC 9728 — served at /.well-known/oauth-protected-resource and
 * /.well-known/oauth-protected-resource/api/mcp via next.config rewrites.
 */
export const GET = async (request: Request) =>
  Response.json(protectedResourceMetadata(), {
    headers: {
      ...mcpCorsHeaders(request.headers.get('origin')),
      'Cache-Control': 'public, max-age=300',
    },
  });

export const OPTIONS = async (request: Request) => preflight(request);
