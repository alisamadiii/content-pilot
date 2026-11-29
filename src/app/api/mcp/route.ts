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

/** One line per MCP request in the server log: who called, with what, and how it went. */
const logRequest = (request: Request, status: number, note: string, body?: unknown) => {
  const ua = (request.headers.get('user-agent') ?? '-').slice(0, 60);
  const accept = request.headers.get('accept') ?? '-';
  const method =
    body && typeof body === 'object' && 'method' in body ? String((body as { method: unknown }).method) : '-';
  console.log(`[mcp] ${status} ${method} ${note} ua="${ua}" accept="${accept}"`);
};

export const POST = async (request: Request) => {
  const origin = request.headers.get('origin');
  const match = /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '');
  const token = match?.[1]?.trim();
  if (!token) {
    logRequest(request, 401, 'no-token');
    return unauthorized(origin, null);
  }
  const ctx = await verifyAccessToken(token);
  if (!ctx) {
    logRequest(request, 401, 'bad-token');
    return unauthorized(origin, 'invalid_token');
  }

  // Streamable HTTP wants `Accept: application/json, text/event-stream`. Some
  // hosts send JSON-only; rather than 406 them, answer in plain JSON (one
  // response per request anyway in stateless mode).
  const accept = request.headers.get('accept') ?? '';
  const jsonOnly = !accept.includes('text/event-stream');
  const upstream = jsonOnly
    ? new Request(request.url, {
        method: request.method,
        headers: new Headers([...request.headers.entries(), ['accept', 'application/json, text/event-stream']]),
      })
    : request;

  const server = createMcpServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: jsonOnly,
  });
  await server.connect(transport);
  const authInfo: AuthInfo = {
    token,
    clientId: ctx.clientId,
    scopes: ctx.scopes,
    expiresAt: ctx.expiresAt,
    resource: new URL(mcpServerUrl()),
    extra: { grantId: ctx.grantId, sub: ctx.sub },
  };
  // Read the body once for the log line; hand the parsed copy to the transport.
  const parsedBody = await request.json().catch(() => undefined);

  // MCP 2026-07-28 clients (ChatGPT) probe `server/discover` before falling
  // back to `initialize`. The frame carries a top-level `_meta` the 2025-11
  // schema rejects, so the SDK answers HTTP 400 — which hosts read as a broken
  // server. A legacy server is supposed to answer "method not found" instead.
  const probe = parsedBody as { jsonrpc?: string; id?: unknown; method?: unknown } | undefined;
  if (probe && !Array.isArray(probe) && probe.method === 'server/discover') {
    logRequest(request, 200, `client=${ctx.clientName} legacy-answer`, parsedBody);
    return Response.json(
      {
        jsonrpc: '2.0',
        id: probe.id ?? null,
        error: { code: -32601, message: 'Method not found: this server speaks MCP 2025-11-25; use initialize.' },
      },
      { headers: mcpCorsHeaders(origin) }
    );
  }

  const response = await transport.handleRequest(upstream, { authInfo, parsedBody });
  let note = `client=${ctx.clientName}`;
  if (probe?.method === 'initialize') {
    const params = (parsedBody as { params?: { protocolVersion?: unknown; clientInfo?: unknown } }).params;
    note += ` req=${JSON.stringify({ protocolVersion: params?.protocolVersion, clientInfo: params?.clientInfo })}`;
  }
  if (response.status < 400 && (probe?.method === 'resources/read' || probe?.method === 'tools/list')) {
    const bytes = (await response.clone().text().catch(() => '')).length;
    note += ` bytes=${bytes}`;
  }
  if (response.status >= 400) {
    // A host we don't understand yet: keep the shapes (truncated) so the
    // container log explains the rejection. Bodies here are protocol frames,
    // not user content.
    const reply = await response.clone().text().catch(() => '');
    note += ` req=${JSON.stringify(parsedBody ?? null).slice(0, 300)} res=${reply.slice(0, 200)}`;
  }
  logRequest(request, response.status, note, parsedBody);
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
