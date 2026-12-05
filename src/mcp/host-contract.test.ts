import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpAuthContext } from './auth-context';

// Per-host contract for the MCP App resource. Claude and ChatGPT read the
// same standard `_meta.ui` keys but want different values; a new host must
// slot into `hostKind` without changing what the two existing ones receive.

process.env.MCP_PUBLIC_URL = 'https://pilot.example.com';
process.env.PREVIEW_URL_BASE = 'https://{id}.preview.example.dev';
delete process.env.MCP_CHATGPT_FRAME_DOMAINS;

// Loaded inside the tests, after the env above is set: preview config reads
// PREVIEW_URL_BASE at module load (CJS test output has no top-level await).
const mods = async () => ({
  ...(await import('./config')),
  ...(await import('./resources')),
  ...(await import('./tools/meta')),
});

const ctxFor = (clientName: string): McpAuthContext => ({
  token: 't',
  grantId: 1,
  clientId: 'c',
  clientName,
  sub: 'u',
  email: null,
  projects: [],
  allowedProjectIds: null,
  scopes: [],
  expiresAt: 0,
});

/** Reads the app resource the way a host does: over a real MCP client. */
const readAppResource = async (clientName: string) => {
  const { registerAppResource, APP_RESOURCE_URI } = await mods();
  const server = new McpServer({ name: 'test', version: '0' });
  registerAppResource(server, ctxFor(clientName));
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'host', version: '0' });
  await client.connect(clientTransport);
  const listed = (await client.listResources()).resources.find((r) => r.uri === APP_RESOURCE_URI);
  const read = (await client.readResource({ uri: APP_RESOURCE_URI })).contents[0] as {
    uri: string;
    mimeType?: string;
    text?: string;
    _meta?: Record<string, any>;
  };
  await client.close();
  await server.close();
  return { listed, read };
};

test('hostKind recognises Claude and ChatGPT client names, anything else is "other"', async () => {
  const { hostKind } = await mods();
  for (const name of ['Claude', 'claude', 'Claude Desktop', 'Anthropic Claude']) assert.equal(hostKind(name), 'claude');
  for (const name of ['ChatGPT', 'OpenAI', 'openai-mcp', 'ChatGPT (dev)']) assert.equal(hostKind(name), 'chatgpt');
  for (const name of ['E2E Tester', 'inspector', 'Cursor', '']) assert.equal(hostKind(name), 'other');
});

test('the resource is an MCP App document with the standard mime type, for every host', async () => {
  const { APP_MIME } = await mods();
  for (const name of ['Claude', 'ChatGPT', 'Something Else']) {
    const { listed, read } = await readAppResource(name);
    assert.ok(listed, `${name}: resource listed`);
    assert.equal(listed!.mimeType, APP_MIME);
    assert.equal(read.mimeType, 'text/html;profile=mcp-app');
    assert.match(read.text ?? '', /^<!doctype html>/i);
    assert.ok(read._meta?.ui, `${name}: _meta.ui on the content item (Claude reads it there)`);
    assert.ok(listed!._meta?.ui, `${name}: _meta.ui on the listing too`);
  }
});

test('Claude gets its hash-based sandbox host as ui.domain and the wildcard preview origin in frameDomains', async () => {
  const { claudeSandboxHost } = await mods();
  const { read } = await readAppResource('Claude');
  const ui = read._meta!.ui;
  assert.equal(ui.domain, claudeSandboxHost('https://pilot.example.com/api/mcp'));
  assert.match(ui.domain, /^[0-9a-f]{32}\.claudemcpcontent\.com$/);
  assert.deepEqual(ui.csp.frameDomains, ['https://*.preview.example.dev']);
  assert.deepEqual(ui.csp.connectDomains, []);
  assert.deepEqual(ui.csp.resourceDomains, []);
});

test('ChatGPT gets an https origin as ui.domain and no frame domains unless opted in', async () => {
  const { read } = await readAppResource('ChatGPT');
  const meta = read._meta!;
  assert.equal(meta.ui.domain, 'https://pilot.example.com');
  assert.deepEqual(meta.ui.csp.frameDomains, []);
  // Legacy aliases ChatGPT still reads.
  assert.equal(meta['openai/widgetDomain'], 'https://pilot.example.com');
  assert.deepEqual(meta['openai/widgetCSP'], { connect_domains: [], resource_domains: [], frame_domains: [] });
  assert.equal(meta['openai/widgetPrefersBorder'], true);
  assert.equal(typeof meta['openai/widgetDescription'], 'string');

  process.env.MCP_CHATGPT_FRAME_DOMAINS = '1';
  try {
    const opted = (await readAppResource('ChatGPT')).read._meta!;
    assert.deepEqual(opted.ui.csp.frameDomains, ['https://*.preview.example.dev']);
    assert.deepEqual(opted['openai/widgetCSP'].frame_domains, ['https://*.preview.example.dev']);
    process.env.MCP_CHATGPT_FRAME_DOMAINS = 'https://a.example, https://b.example';
    const explicit = (await readAppResource('ChatGPT')).read._meta!;
    assert.deepEqual(explicit.ui.csp.frameDomains, ['https://a.example', 'https://b.example']);
  } finally {
    delete process.env.MCP_CHATGPT_FRAME_DOMAINS;

// Loaded inside the tests, after the env above is set: preview config reads
// PREVIEW_URL_BASE at module load (CJS test output has no top-level await).
const mods = async () => ({
  ...(await import('./config')),
  ...(await import('./resources')),
  ...(await import('./tools/meta')),
});
  }
});

test('unknown hosts are treated like ChatGPT for the domain (an origin) and like Claude for frames', async () => {
  const { read } = await readAppResource('Some Future Host');
  assert.equal(read._meta!.ui.domain, 'https://pilot.example.com');
  assert.deepEqual(read._meta!.ui.csp.frameDomains, ['https://*.preview.example.dev']);
});

test('the app resource stays small enough for every host (ChatGPT choked on 520 KB)', async () => {
  const { read } = await readAppResource('ChatGPT');
  assert.ok((read.text ?? '').length < 64_000, `app html is ${read.text?.length} chars`);
});

test('hostKind recognises Gemini client names', async () => {
  const { hostKind } = await mods();
  for (const name of ['Gemini', 'gemini', 'Google Gemini', 'google']) assert.equal(hostKind(name), 'gemini');
  // Still the first two: Gemini matching must not steal their names.
  assert.equal(hostKind('Claude'), 'claude');
  assert.equal(hostKind('ChatGPT'), 'chatgpt');
});

test('Gemini gets the public origin as ui.domain and the wildcard preview origin in frameDomains', async () => {
  const { read } = await readAppResource('Gemini');
  assert.equal(read._meta?.ui.domain, 'https://pilot.example.com');
  assert.deepEqual(read._meta?.ui.csp.frameDomains, ['https://*.preview.example.dev']);
});
