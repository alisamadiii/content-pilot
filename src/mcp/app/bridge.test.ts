import assert from 'node:assert/strict';
import { test } from 'node:test';

// The panel's postMessage bridge, driven by a fake host. Node has no window:
// install minimal stubs before importing the module.

type Listener = (event: { source: unknown; data: unknown }) => void;
const listeners: Listener[] = [];
const sentToHost: any[] = [];
const parent = { postMessage: (message: unknown) => sentToHost.push(message) };
(globalThis as any).window = {
  parent,
  addEventListener: (_type: string, fn: Listener) => listeners.push(fn),
};
(globalThis as any).document = {
  documentElement: { dataset: {} as Record<string, string>, style: { setProperty: (k: string, v: string) => ((globalThis as any).__vars ??= {})[k] = v } },
};

const deliver = (data: unknown, source: unknown = parent) => listeners.forEach((fn) => fn({ source, data }));
const lastSent = () => sentToHost[sentToHost.length - 1];
const nextSent = async (predicate: (m: any) => boolean) => {
  for (let i = 0; i < 50; i++) {
    const hit = sentToHost.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 2));
  }
  throw new Error('message not sent');
};

// CJS test output: no top-level await, so the module loads inside the tests
// (after the window/document stubs above exist).
type Bridge = typeof import('./bridge');
let mod: Bridge | undefined;
const load = async () => (mod ??= await import('./bridge'));

test('connect sends ui/initialize with the spec shape and follows up with initialized', async () => {
  const { McpAppBridge, UI_PROTOCOL_VERSION } = await load();
  const app = new McpAppBridge({ name: 'panel', version: '1' });
  const connecting = app.connect(1000);
  const init = await nextSent((m) => m.method === 'ui/initialize');
  assert.equal(init.jsonrpc, '2.0');
  assert.deepEqual(init.params, {
    protocolVersion: UI_PROTOCOL_VERSION,
    appInfo: { name: 'panel', version: '1' },
    appCapabilities: {},
  });
  deliver({
    jsonrpc: '2.0',
    id: init.id,
    result: {
      protocolVersion: UI_PROTOCOL_VERSION,
      hostInfo: { name: 'fake', version: '0' },
      hostCapabilities: { sandbox: { csp: { frameDomains: ['https://*.x.dev'] } } },
      hostContext: { theme: 'dark', displayMode: 'inline', availableDisplayModes: ['inline', 'fullscreen'] },
    },
  });
  const result = await connecting;
  assert.equal(result.hostInfo?.name, 'fake');
  assert.deepEqual(app.getHostCapabilities()?.sandbox?.csp?.frameDomains, ['https://*.x.dev']);
  assert.equal(app.getHostContext()?.theme, 'dark');
  assert.equal(lastSent().method, 'ui/notifications/initialized');
});

test('tools/call, ui/message, ui/open-link and display-mode requests round-trip by id', async () => {
  const { McpAppBridge } = await load();
  const app = new McpAppBridge({ name: 'panel', version: '1' });
  const call = app.callServerTool({ name: 'app_preview_status', arguments: { sessionId: 'abc' } });
  const req = await nextSent((m) => m.method === 'tools/call');
  assert.deepEqual(req.params, { name: 'app_preview_status', arguments: { sessionId: 'abc' } });
  deliver({ jsonrpc: '2.0', id: req.id, result: { content: [], structuredContent: { status: 'ready' } } });
  assert.deepEqual((await call).structuredContent, { status: 'ready' });

  const msg = app.sendMessage({ role: 'user', content: [{ type: 'text', text: 'Publish it' }] });
  const m = await nextSent((x) => x.method === 'ui/message');
  assert.equal(m.params.content[0].text, 'Publish it');
  deliver({ jsonrpc: '2.0', id: m.id, result: {} });
  await msg;

  const link = app.openLink({ url: 'https://x.dev' });
  const l = await nextSent((x) => x.method === 'ui/open-link');
  deliver({ jsonrpc: '2.0', id: l.id, result: {} });
  await link;

  const mode = app.requestDisplayMode({ mode: 'fullscreen' });
  const d = await nextSent((x) => x.method === 'ui/request-display-mode');
  deliver({ jsonrpc: '2.0', id: d.id, result: { mode: 'fullscreen' } });
  await mode;

  app.sendSizeChanged({ width: 800, height: 400 });
  assert.deepEqual(lastSent(), { jsonrpc: '2.0', method: 'ui/notifications/size-changed', params: { width: 800, height: 400 } });
});

test('a JSON-RPC error from the host rejects the pending request', async () => {
  const { McpAppBridge } = await load();
  const app = new McpAppBridge({ name: 'panel', version: '1' });
  const call = app.callServerTool({ name: 'x' });
  const req = await nextSent((m) => m.method === 'tools/call' && m.params.name === 'x');
  deliver({ jsonrpc: '2.0', id: req.id, error: { code: -32601, message: 'Method not found' } });
  await assert.rejects(call, /Method not found/);
});

test('host notifications reach the handlers; context changes merge', async () => {
  const { McpAppBridge } = await load();
  const app = new McpAppBridge({ name: 'panel', version: '1' });
  const seen: string[] = [];
  app.ontoolinput = (p) => seen.push(`input:${JSON.stringify(p.arguments)}`);
  app.ontoolresult = (r) => seen.push(`result:${r.structuredContent?.status}`);
  app.onhostcontextchanged = (c) => seen.push(`ctx:${c.theme}/${c.displayMode}`);
  deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-input', params: { arguments: { sessionId: 's' } } });
  deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: { content: [], structuredContent: { status: 'ready' } } });
  deliver({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { theme: 'light' } });
  deliver({ jsonrpc: '2.0', method: 'ui/notifications/host-context-changed', params: { displayMode: 'fullscreen' } });
  assert.deepEqual(seen, ['input:{"sessionId":"s"}', 'result:ready', 'ctx:light/undefined', 'ctx:light/fullscreen']);
});

test('messages not from the parent frame (e.g. the nested preview) are ignored; ping and teardown are answered', async () => {
  const { McpAppBridge } = await load();
  listeners.length = 0; // detach the bridges from earlier tests so replies are counted once
  const app = new McpAppBridge({ name: 'panel', version: '1' });
  let results = 0;
  app.ontoolresult = () => results++;
  deliver({ jsonrpc: '2.0', method: 'ui/notifications/tool-result', params: {} }, { not: 'parent' });
  deliver({ cms: 1, type: 'element-pick' });
  assert.equal(results, 0);
  const before = sentToHost.length;
  deliver({ jsonrpc: '2.0', id: 'p1', method: 'ping' });
  deliver({ jsonrpc: '2.0', id: 'p2', method: 'ui/resource-teardown', params: {} });
  deliver({ jsonrpc: '2.0', id: 'p3', method: 'ui/unknown-thing', params: {} });
  const replies = sentToHost.slice(before);
  assert.equal(replies.length, 3);
  assert.deepEqual(replies[0], { jsonrpc: '2.0', id: 'p1', result: {} });
  assert.deepEqual(replies[1], { jsonrpc: '2.0', id: 'p2', result: {} });
  assert.equal(replies[2].error.code, -32601);
});

test('connect times out without a host', async () => {
  const { McpAppBridge } = await load();
  const app = new McpAppBridge({ name: 'panel', version: '1' });
  await assert.rejects(app.connect(20), /timed out/);
});

test('applyHostTheme sets data-theme and CSS variables', async () => {
  const { applyHostTheme } = await load();
  applyHostTheme({ theme: 'dark', styles: { variables: { '--font-sans': 'Inter', bogus: 'x' } } });
  assert.equal((globalThis as any).document.documentElement.dataset.theme, 'dark');
  assert.equal((globalThis as any).__vars['--font-sans'], 'Inter');
  assert.equal((globalThis as any).__vars.bogus, undefined);
  applyHostTheme(undefined); // no throw
});
