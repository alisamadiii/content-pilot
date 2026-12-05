import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { McpAuthContext } from './auth-context';

/**
 * Replays, over HTTP, the exact request sequence each host sends when a user
 * adds the connector (captured from the production `[mcp]` log on
 * 2026-11-29). Every step must keep answering the way it did when both hosts
 * were verified working; a change that breaks one of these sequences breaks
 * that host, whatever the reason.
 */
process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';
process.env.EDIT_TOKEN_SECRET ||= 'test-secret';
process.env.MCP_PUBLIC_URL = 'https://pilot.example.com';
process.env.PREVIEW_URL_BASE = 'https://{id}.preview.example.dev';
delete process.env.MCP_CHATGPT_FRAME_DOMAINS;

const SERVER = 'https://pilot.example.com/api/mcp';

interface Host {
  clientName: string;
  origin: string;
  userAgent: string;
  accept: string;
  clientInfo: { name: string; version: string };
  protocolVersion: string;
  /** JSON-RPC frames in the order the host sends them. */
  sequence: Array<Record<string, unknown>>;
  expectDomain: string;
  expectFrameDomains: string[];
}

const HOSTS: Host[] = [
  {
    clientName: 'ChatGPT',
    origin: 'https://chatgpt.com',
    userAgent: 'openai-mcp/1.0.0',
    // ChatGPT sometimes asks for JSON only.
    accept: 'application/json',
    clientInfo: { name: 'openai-mcp', version: '1.0.0' },
    protocolVersion: '2025-06-18',
    sequence: [
      { id: 0, method: 'server/discover', _meta: { protocolVersion: '2026-07-28' } },
      { id: 1, method: 'initialize' },
      { id: 2, method: 'initialize' },
      { method: 'notifications/initialized' },
      { id: 3, method: 'tools/list', params: {} },
      { id: 4, method: 'resources/read', params: { uri: 'ui://pilot/preview.html' } },
      { id: 5, method: 'resources/read', params: { uri: 'ui://pilot/preview.html' } },
    ],
    expectDomain: 'https://pilot.example.com',
    expectFrameDomains: [],
  },
  {
    clientName: 'Claude',
    origin: 'https://claude.ai',
    userAgent: 'Claude-User',
    accept: 'application/json, text/event-stream',
    clientInfo: { name: 'claude-ai', version: '0.1.0' },
    protocolVersion: '2025-11-25',
    sequence: [
      { id: 0, method: 'server/discover', _meta: { protocolVersion: '2026-07-28' } },
      { id: 1, method: 'initialize' },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list', params: {} },
      { id: 3, method: 'resources/list', params: {} },
      { id: 4, method: 'resources/read', params: { uri: 'ui://pilot/preview.html' } },
      { id: 5, method: 'resources/templates/list', params: {} },
      { id: 6, method: 'prompts/list', params: {} },
    ],
    expectDomain: '',
    expectFrameDomains: ['https://*.preview.example.dev'],
  },
  {
    // PROVISIONAL (2026-12-05): written from the MCP spec and Google's
    // connected-apps docs, not captured from the `[mcp]` log. Replace with the
    // real sequence after the first live connect from gemini.google.com.
    clientName: 'Gemini',
    origin: 'https://gemini.google.com',
    userAgent: 'Google-Gemini',
    accept: 'application/json, text/event-stream',
    clientInfo: { name: 'gemini', version: '1.0' },
    protocolVersion: '2025-11-25',
    sequence: [
      { id: 1, method: 'initialize' },
      { method: 'notifications/initialized' },
      { id: 2, method: 'tools/list', params: {} },
      { id: 3, method: 'resources/list', params: {} },
      { id: 4, method: 'resources/read', params: { uri: 'ui://pilot/preview.html' } },
    ],
    expectDomain: 'https://pilot.example.com',
    expectFrameDomains: ['https://*.preview.example.dev'],
  },
];

/** Probed by Claude.ai even when the server does not advertise the capability. */
const OPTIONAL_CAPABILITY_METHODS = new Set(['prompts/list', 'resources/templates/list']);

const ctxFor = (clientName: string): McpAuthContext => ({
  token: 'good',
  grantId: 1,
  clientId: 'mcp_' + clientName.toLowerCase(),
  clientName,
  sub: 'user_1',
  email: null,
  projects: [],
  allowedProjectIds: null,
  scopes: ['offline_access'],
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
});

const payloadOf = async (res: Response) => {
  const text = await res.text();
  if (!text) return null;
  if ((res.headers.get('content-type') ?? '').includes('text/event-stream')) {
    const line = text.split('\n').find((l) => l.startsWith('data: '));
    return line ? JSON.parse(line.slice(6)) : null;
  }
  return JSON.parse(text);
};

const replay = async (host: Host) => {
  const { handleMcpPost } = await import('./http');
  const { createMcpServer } = await import('./server');
  const { claudeSandboxHost } = await import('./config');
  const ctx = ctxFor(host.clientName);
  const results: Array<{ method: string; status: number; payload: any }> = [];
  for (const frame of host.sequence) {
    const body: Record<string, unknown> = { jsonrpc: '2.0', ...frame };
    if (frame.method === 'initialize') {
      body.params = { protocolVersion: host.protocolVersion, capabilities: {}, clientInfo: host.clientInfo };
    }
    const res = await handleMcpPost(
      new Request(SERVER, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: host.accept,
          origin: host.origin,
          'user-agent': host.userAgent,
          authorization: 'Bearer good',
        },
        body: JSON.stringify(body),
      }),
      {
        verifyAccessToken: async (token) => (token === 'good' ? ctx : null),
        createServer: createMcpServer,
        serverUrl: () => SERVER,
        log: () => undefined,
      }
    );
    results.push({ method: String(frame.method), status: res.status, payload: await payloadOf(res) });
  }
  return { results, expectDomain: host.expectDomain || claudeSandboxHost(SERVER) };
};

for (const host of HOSTS) {
  test(`${host.clientName}: the connect sequence succeeds end to end`, async () => {
    const { results, expectDomain } = await replay(host);
    for (const step of results) {
      assert.ok(step.status === 200 || step.status === 202, `${host.clientName} ${step.method} → HTTP ${step.status}`);
      if (step.method === 'server/discover' || !step.payload) continue;
      if (OPTIONAL_CAPABILITY_METHODS.has(step.method)) {
        // Not advertised in `capabilities` → JSON-RPC method-not-found is the
        // correct answer and both hosts treat it as "none". Never an HTTP error.
        assert.ok(!step.payload.error || step.payload.error.code === -32601, `${host.clientName} ${step.method}`);
        continue;
      }
      assert.equal(step.payload.error, undefined, `${host.clientName} ${step.method} → ${JSON.stringify(step.payload.error)}`);
    }

    const discover = results.find((r) => r.method === 'server/discover');
    if (discover) assert.equal(discover.payload.error.code, -32601);

    for (const init of results.filter((r) => r.method === 'initialize')) {
      assert.equal(init.payload.result.protocolVersion, host.protocolVersion, 'negotiated version echoes the host');
      assert.equal(init.payload.result.serverInfo.name, 'content-pilot');
      assert.ok(init.payload.result.capabilities.tools, 'tools capability');
      assert.ok(init.payload.result.capabilities.resources, 'resources capability');
      assert.ok(typeof init.payload.result.instructions === 'string');
    }

    const tools = results.find((r) => r.method === 'tools/list')!.payload.result.tools as Array<any>;
    assert.ok(tools.length >= 15, `${tools.length} tools`);
    for (const tool of tools) {
      for (const key of ['readOnlyHint', 'destructiveHint', 'openWorldHint']) {
        assert.equal(typeof tool.annotations?.[key], 'boolean', `${tool.name}.${key}`);
      }
    }
    const openPreview = tools.find((t) => t.name === 'open_preview');
    assert.equal(openPreview._meta.ui.resourceUri, 'ui://pilot/preview.html');
    assert.equal(openPreview._meta['openai/outputTemplate'], 'ui://pilot/preview.html');

    const reads = results.filter((r) => r.method === 'resources/read');
    assert.ok(reads.length >= 1);
    for (const read of reads) {
      const content = read.payload.result.contents[0];
      assert.equal(content.mimeType, 'text/html;profile=mcp-app');
      assert.ok(content.text.length < 64_000, `app html ${content.text.length} chars`);
      assert.equal(content._meta.ui.domain, expectDomain);
      assert.deepEqual(content._meta.ui.csp.frameDomains, host.expectFrameDomains);
    }
  });
}

test('every host receives the identical tool list (host only changes app metadata)', async () => {
  const [a, ...rest] = await Promise.all(HOSTS.map(replay));
  const names = (r: typeof a) =>
    (r.results.find((x) => x.method === 'tools/list')!.payload.result.tools as Array<{ name: string }>).map((t) => t.name);
  for (const other of rest) assert.deepEqual(names(other), names(a));
});
