/**
 * CORS for the MCP endpoint and OAuth metadata. Hosts (Claude.ai, ChatGPT) and
 * the MCP Inspector call from a browser origin; the bearer token is the
 * security boundary, so any origin may ask. Wider than `sessionCorsHeaders`
 * on purpose: the Streamable HTTP transport uses DELETE plus the
 * Mcp-Session-Id / MCP-Protocol-Version headers.
 */
export const mcpCorsHeaders = (origin: string | null) => ({
  'Access-Control-Allow-Origin': origin || '*',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers':
    'Content-Type, Authorization, Mcp-Session-Id, MCP-Protocol-Version, Last-Event-ID',
  'Access-Control-Expose-Headers': 'Mcp-Session-Id, WWW-Authenticate',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin',
});

export const preflight = (request: Request) =>
  new Response(null, { status: 204, headers: mcpCorsHeaders(request.headers.get('origin')) });

export const withCors = (response: Response, origin: string | null) => {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(mcpCorsHeaders(origin))) headers.set(key, value);
  return new Response(response.body, { status: response.status, headers });
};
