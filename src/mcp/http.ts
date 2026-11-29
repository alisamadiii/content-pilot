import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { McpAuthContext } from './auth-context';
import { mcpServerUrl } from './config';
import { mcpCorsHeaders, preflight, withCors } from './cors';
import { bearerChallenge } from './oauth/metadata';

/**
 * The MCP endpoint's HTTP behaviour, independent of Next and of the database
 * so it can be exercised in unit tests with a fake token verifier. Everything
 * host-specific that bit us lives here and is covered by src/mcp/http.test.ts:
 *
 *  - no/invalid bearer → 401 + `WWW-Authenticate: Bearer resource_metadata=…`
 *    (what makes Claude.ai / ChatGPT start the OAuth flow)
 *  - `server/discover` (MCP 2026-07-28 probe sent by ChatGPT and Claude) →
 *    JSON-RPC -32601 on HTTP 200, never the SDK's HTTP 400 schema error
 *  - JSON-only `Accept` → plain JSON responses instead of 406
 *  - stateless transport: one McpServer per request, no Mcp-Session-Id
 */
export interface McpHttpDeps {
  verifyAccessToken: (token: string) => Promise<McpAuthContext | null>;
  createServer: (ctx: McpAuthContext) => McpServer;
  /** The exact MCP server URL (OAuth resource indicator). */
  serverUrl?: () => string;
  log?: (line: string) => void;
}

export const acceptsSse = (accept: string | null | undefined) =>
  (accept ?? '').includes('text/event-stream');

export const bearerToken = (request: Request) =>
  /^Bearer\s+(.+)$/i.exec(request.headers.get('authorization') ?? '')?.[1]?.trim() ?? null;

type JsonRpcProbe = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };

/** A single (non-batch) JSON-RPC frame's method, or null. */
export const frameMethod = (body: unknown): string | null => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const method = (body as JsonRpcProbe).method;
  return typeof method === 'string' ? method : null;
};

export const isServerDiscover = (body: unknown) => frameMethod(body) === 'server/discover';

/** The legacy answer to the 2026-07-28 discovery probe: "ask me with initialize". */
export const serverDiscoverResponse = (body: unknown, origin: string | null) => {
  const id = (body as JsonRpcProbe)?.id;
  return Response.json(
    {
      jsonrpc: '2.0',
      id: id === undefined ? null : id,
      error: { code: -32601, message: 'Method not found: this server speaks MCP 2025-11-25; use initialize.' },
    },
    { headers: mcpCorsHeaders(origin) }
  );
};

export const unauthorizedResponse = (origin: string | null, error: 'invalid_token' | null) =>
  Response.json(
    { error: error ?? 'unauthorized', error_description: 'A valid bearer token is required.' },
    {
      status: 401,
      headers: { ...mcpCorsHeaders(origin), 'WWW-Authenticate': bearerChallenge(error) },
    }
  );

/** First JSON-RPC payload in a JSON or SSE response body, or null. */
export const firstJsonRpcPayload = (text: string): { result?: unknown; error?: unknown } | null => {
  const raw = text.startsWith('{')
    ? text
    : (text.split('\n').find((line) => line.startsWith('data: '))?.slice(6) ?? '');
  try {
    return raw ? (JSON.parse(raw) as { result?: unknown; error?: unknown }) : null;
  } catch {
    return null;
  }
};

/** ` tool=<name> isError=<bool>` (+ ` n=<projects>` for list_projects) so the container log says what the model got. */
export const toolCallNote = (body: unknown, responseText: string): string => {
  const params = (body as { params?: { name?: unknown } } | undefined)?.params;
  const name = typeof params?.name === 'string' ? params.name : '-';
  const payload = firstJsonRpcPayload(responseText);
  const result = payload?.result as
    | { isError?: boolean; structuredContent?: { projects?: unknown[]; reason?: unknown } }
    | undefined;
  let note = ` tool=${name} isError=${payload?.error ? 'rpc' : Boolean(result?.isError)}`;
  if (name === 'list_projects' && result?.structuredContent) {
    const sc = result.structuredContent;
    note += ` n=${Array.isArray(sc.projects) ? sc.projects.length : '?'}`;
    if (typeof sc.reason === 'string') note += ` reason=${sc.reason}`;
  }
  return note;
};

const describe = (request: Request, status: number, note: string, body?: unknown) => {
  const ua = (request.headers.get('user-agent') ?? '-').slice(0, 60);
  const accept = request.headers.get('accept') ?? '-';
  return `[mcp] ${status} ${frameMethod(body) ?? '-'} ${note} ua="${ua}" accept="${accept}"`;
};

export const handleMcpPost = async (request: Request, deps: McpHttpDeps): Promise<Response> => {
  const log = deps.log ?? console.log;
  const origin = request.headers.get('origin');
  const token = bearerToken(request);
  if (!token) {
    log(describe(request, 401, 'no-token'));
    return unauthorizedResponse(origin, null);
  }
  const ctx = await deps.verifyAccessToken(token);
  if (!ctx) {
    log(describe(request, 401, 'bad-token'));
    return unauthorizedResponse(origin, 'invalid_token');
  }

  // Read the body once; the transport gets the parsed copy.
  const parsedBody = await request.json().catch(() => undefined);

  if (isServerDiscover(parsedBody)) {
    log(describe(request, 200, `client=${ctx.clientName} legacy-answer`, parsedBody));
    return serverDiscoverResponse(parsedBody, origin);
  }

  // Streamable HTTP wants `Accept: application/json, text/event-stream`. Some
  // hosts send JSON-only; answer in plain JSON rather than 406 them.
  const jsonOnly = !acceptsSse(request.headers.get('accept'));
  const upstream = jsonOnly
    ? new Request(request.url, {
        method: request.method,
        headers: new Headers([...request.headers.entries(), ['accept', 'application/json, text/event-stream']]),
      })
    : request;

  const server = deps.createServer(ctx);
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
    resource: new URL((deps.serverUrl ?? mcpServerUrl)()),
    extra: { grantId: ctx.grantId, sub: ctx.sub },
  };
  const response = await transport.handleRequest(upstream, { authInfo, parsedBody });

  let note = `client=${ctx.clientName}`;
  const method = frameMethod(parsedBody);
  if (method === 'initialize') {
    const params = (parsedBody as { params?: { protocolVersion?: unknown; clientInfo?: unknown } }).params;
    note += ` req=${JSON.stringify({ protocolVersion: params?.protocolVersion, clientInfo: params?.clientInfo })}`;
  }
  if (response.status < 400 && (method === 'resources/read' || method === 'tools/list')) {
    note += ` bytes=${(await response.clone().text().catch(() => '')).length}`;
  }
  if (response.status < 400 && method === 'tools/call') {
    note += toolCallNote(parsedBody, await response.clone().text().catch(() => ''));
  }
  if (response.status >= 400) {
    const reply = await response.clone().text().catch(() => '');
    note += ` req=${JSON.stringify(parsedBody ?? null).slice(0, 300)} res=${reply.slice(0, 200)}`;
  }
  log(describe(request, response.status, note, parsedBody));
  return withCors(response, origin);
};

export const handleMcpPreflight = (request: Request) => preflight(request);

/** Stateless mode: no standalone SSE stream to resume and no session to delete. */
export const handleMcpNotAllowed = (request: Request) =>
  new Response(null, {
    status: 405,
    headers: { ...mcpCorsHeaders(request.headers.get('origin')), Allow: 'POST, OPTIONS' },
  });
