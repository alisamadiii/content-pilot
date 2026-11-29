import { handleMcpNotAllowed, handleMcpPost, handleMcpPreflight } from '@/mcp/http';
import { verifyAccessToken } from '@/mcp/oauth/store';
import { createMcpServer } from '@/mcp/server';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
// publish can take a while (hub → squash → push → deploy kick-off).
export const maxDuration = 300;

/**
 * The MCP endpoint (Streamable HTTP, stateless). Behaviour lives in
 * src/mcp/http.ts (unit-tested); this file only binds the database-backed
 * token verifier and the real server factory.
 */
export const POST = (request: Request) =>
  handleMcpPost(request, { verifyAccessToken, createServer: createMcpServer });

export const OPTIONS = async (request: Request) => handleMcpPreflight(request);
export const GET = async (request: Request) => handleMcpNotAllowed(request);
export const DELETE = async (request: Request) => handleMcpNotAllowed(request);
