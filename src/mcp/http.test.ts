import assert from 'node:assert/strict';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { McpAuthContext } from './auth-context';
import { acceptsSse, firstJsonRpcPayload, frameMethod, handleMcpNotAllowed, handleMcpPost, handleMcpPreflight, isServerDiscover, toolCallNote } from './http';

// The HTTP contract both hosts depend on, exercised without Next or a
// database: a fake token verifier and a tiny McpServer stand in for the real
// ones. Every case here corresponds to a failure seen live in Claude.ai or
// ChatGPT on 2026-11-29.

process.env.MCP_PUBLIC_URL = 'https://pilot.example.com';

const ctx: McpAuthContext = {
  token: 'good',
  grantId: 1,
  clientId: 'mcp_test',
  clientName: 'ChatGPT',
  sub: 'user_1',
  email: 'a@b.c',
  projects: [],
  allowedProjectIds: null,
  scopes: [],
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
};

const createServer = () => {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  server.registerTool(
    'echo',
    { description: 'echo', inputSchema: { text: z.string() } },
    async ({ text }) => ({ content: [{ type: 'text', text }] })
  );
  return server;
};

const deps = {
  verifyAccessToken: async (token: string) => (token === 'good' ? ctx : null),
  createServer,
  serverUrl: () => 'https://pilot.example.com/api/mcp',
  log: () => undefined,
};

const INIT = {
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'probe', version: '1' } },
};

const post = (body: unknown, headers: Record<string, string> = {}) =>
  handleMcpPost(
    new Request('https://pilot.example.com/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://chatgpt.com', ...headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
    deps
  );

const AUTH = { authorization: 'Bearer good' };
const BOTH = { accept: 'application/json, text/event-stream' };

/** First JSON-RPC payload out of an SSE or JSON body. */
const firstPayload = async (res: Response) => {
  const text = await res.text();
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const line = text.split('\n').find((l) => l.startsWith('data: '));
    assert.ok(line, `no data line in SSE body: ${text.slice(0, 120)}`);
    return JSON.parse(line.slice(6));
  }
  return JSON.parse(text);
};

test('a missing bearer answers 401 with the resource-metadata challenge and CORS', async () => {
  const res = await post(INIT, BOTH);
  assert.equal(res.status, 401);
  assert.equal(
    res.headers.get('www-authenticate'),
    'Bearer realm="pilot", resource_metadata="https://pilot.example.com/.well-known/oauth-protected-resource/api/mcp"'
  );
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://chatgpt.com');
  assert.match(res.headers.get('access-control-expose-headers') ?? '', /WWW-Authenticate/);
  assert.deepEqual(await res.json(), {
    error: 'unauthorized',
    error_description: 'A valid bearer token is required.',
  });
});

test('a bad bearer answers 401 invalid_token (hosts then refresh or re-auth)', async () => {
  const res = await post(INIT, { ...BOTH, authorization: 'Bearer nope' });
  assert.equal(res.status, 401);
  assert.match(res.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
  assert.equal((await res.json()).error, 'invalid_token');
});

test('server/discover (MCP 2026-07-28 probe with top-level _meta) gets JSON-RPC -32601 on HTTP 200', async () => {
  const frame = {
    jsonrpc: '2.0',
    id: 7,
    method: 'server/discover',
    _meta: { protocolVersion: '2026-07-28', clientInfo: { name: 'openai-mcp', version: '1.0.0' } },
  };
  const res = await post(frame, { ...BOTH, ...AUTH });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('access-control-allow-origin'), 'https://chatgpt.com');
  const body = await res.json();
  assert.equal(body.id, 7);
  assert.equal(body.error.code, -32601);
  assert.match(body.error.message, /initialize/);
});

test('server/discover without an id still answers (id null), never a 4xx', async () => {
  const res = await post({ jsonrpc: '2.0', method: 'server/discover' }, { ...BOTH, ...AUTH });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).id, null);
});

test('the same new-spec frame for any other method is a 4xx from the transport (why discover is special-cased)', async () => {
  const res = await post({ jsonrpc: '2.0', id: 1, method: 'foo/bar', _meta: { protocolVersion: '2026-07-28' } }, { ...BOTH, ...AUTH });
  assert.equal(res.status, 400);
});

test('initialize with the spec Accept header streams SSE', async () => {
  const res = await post(INIT, { ...BOTH, ...AUTH });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
  const payload = await firstPayload(res);
  assert.equal(payload.result.serverInfo.name, 'test');
});

for (const [label, accept] of [
  ['application/json only', 'application/json'],
  ['*/*', '*/*'],
  ['no Accept header', ''],
] as const) {
  test(`initialize with ${label} answers plain JSON instead of 406`, async () => {
    const headers: Record<string, string> = { ...AUTH };
    if (accept) headers.accept = accept;
    const res = await post(INIT, headers);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /application\/json/);
    const payload = await res.json();
    assert.equal(payload.result.protocolVersion, '2025-06-18');
  });
}

test('tools/list works in JSON mode and lists the server tools', async () => {
  const res = await post({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, { accept: 'application/json', ...AUTH });
  assert.equal(res.status, 200);
  const payload = await res.json();
  assert.deepEqual(payload.result.tools.map((t: { name: string }) => t.name), ['echo']);
});

test('tools/call round-trips through the stateless transport', async () => {
  const res = await post(
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'echo', arguments: { text: 'hi' } } },
    { ...BOTH, ...AUTH }
  );
  assert.equal(res.status, 200);
  const payload = await firstPayload(res);
  assert.equal(payload.result.content[0].text, 'hi');
});

test('an unknown method is a JSON-RPC error on 200, not an HTTP error', async () => {
  const res = await post({ jsonrpc: '2.0', id: 4, method: 'nope/nothing', params: {} }, { ...BOTH, ...AUTH });
  assert.equal(res.status, 200);
  const payload = await firstPayload(res);
  assert.equal(payload.error.code, -32601);
});

test('notifications are accepted with 202', async () => {
  const res = await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, { ...BOTH, ...AUTH });
  assert.equal(res.status, 202);
});

test('malformed JSON is a 400 from the transport, after auth', async () => {
  const res = await post('{not json', { ...BOTH, ...AUTH });
  assert.equal(res.status, 400);
});

test('preflight and non-POST methods carry CORS; GET/DELETE are 405 in stateless mode', async () => {
  const pre = handleMcpPreflight(new Request('https://pilot.example.com/api/mcp', { method: 'OPTIONS', headers: { origin: 'https://claude.ai' } }));
  assert.equal(pre.status, 204);
  assert.equal(pre.headers.get('access-control-allow-origin'), 'https://claude.ai');
  assert.match(pre.headers.get('access-control-allow-headers') ?? '', /Mcp-Session-Id/);
  assert.match(pre.headers.get('access-control-allow-methods') ?? '', /DELETE/);
  const get = handleMcpNotAllowed(new Request('https://pilot.example.com/api/mcp', { method: 'GET' }));
  assert.equal(get.status, 405);
  assert.equal(get.headers.get('allow'), 'POST, OPTIONS');
});

test('helpers: acceptsSse, frameMethod, isServerDiscover', () => {
  assert.equal(acceptsSse('application/json, text/event-stream'), true);
  assert.equal(acceptsSse('application/json'), false);
  assert.equal(acceptsSse(null), false);
  assert.equal(frameMethod({ jsonrpc: '2.0', method: 'x' }), 'x');
  assert.equal(frameMethod([{ method: 'x' }]), null);
  assert.equal(frameMethod('x'), null);
  assert.equal(isServerDiscover({ method: 'server/discover' }), true);
  assert.equal(isServerDiscover({ method: 'initialize' }), false);
});

test('the request log line names status, method, client, user-agent and accept', async () => {
  const lines: string[] = [];
  await handleMcpPost(
    new Request('https://pilot.example.com/api/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'openai-mcp/1.0.0', ...BOTH, ...AUTH },
      body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }),
    }),
    { ...deps, log: (l) => lines.push(l) }
  );
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^\[mcp\] 200 tools\/list client=ChatGPT bytes=\d+ ua="openai-mcp\/1\.0\.0" accept="application\/json, text\/event-stream"$/);
});

test('tools/call log lines name the tool and whether it errored (SSE and JSON modes)', async () => {
  const lines: string[] = [];
  const call = (accept: string, text: string) =>
    handleMcpPost(
      new Request('https://pilot.example.com/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept, ...AUTH },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { text } } }),
      }),
      { ...deps, log: (l) => lines.push(l) }
    );
  await call('application/json, text/event-stream', 'hi');
  await call('application/json', 'hi');
  assert.match(lines[0], / tools\/call client=ChatGPT tool=echo isError=false /);
  assert.match(lines[1], / tools\/call client=ChatGPT tool=echo isError=false /);
});

test('toolCallNote reports isError, and the project count + reason for list_projects', () => {
  const body = { params: { name: 'list_projects' } };
  const json = JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: false, structuredContent: { projects: [{}, {}] } } });
  assert.equal(toolCallNote(body, json), ' tool=list_projects isError=false n=2');
  const sse = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: 1, result: { isError: true, structuredContent: { projects: [], reason: 'hub_unavailable' } } })}\n\n`;
  assert.equal(toolCallNote(body, sse), ' tool=list_projects isError=true n=0 reason=hub_unavailable');
  assert.equal(toolCallNote({ params: { name: 'x' } }, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32602, message: 'bad' } })), ' tool=x isError=rpc');
  assert.equal(toolCallNote({}, 'garbage'), ' tool=- isError=false');
  assert.equal(firstJsonRpcPayload(''), null);
});
