import assert from 'node:assert/strict';
import { test } from 'node:test';
import { appOnlyMeta, APP_MIME, APP_RESOURCE_URI, previewFrameDomain, uiToolMeta } from './meta';

test('previewFrameDomain turns the session URL template into a wildcard origin', () => {
  assert.equal(previewFrameDomain('https://{id}.alisamadii.dev'), 'https://*.alisamadii.dev');
  assert.equal(previewFrameDomain('http://{id}.localhost:3020'), 'http://*.localhost:3020');
  assert.equal(previewFrameDomain('https://{id}.preview.example.com/'), 'https://*.preview.example.com');
});

test('uiToolMeta links the tool to the panel for both the standard key and the ChatGPT alias', () => {
  const meta = uiToolMeta(['model', 'app']) as Record<string, any>;
  assert.deepEqual(meta.ui, { resourceUri: APP_RESOURCE_URI, visibility: ['model', 'app'] });
  assert.equal(meta['openai/outputTemplate'], APP_RESOURCE_URI);
  assert.equal(meta['openai/widgetAccessible'], true);
  assert.equal((uiToolMeta(['model']) as any)['openai/widgetAccessible'], false);
});

test('appOnlyMeta hides a tool from the model on both hosts and never names a resource', () => {
  const meta = appOnlyMeta() as Record<string, any>;
  assert.deepEqual(meta.ui, { visibility: ['app'] });
  assert.equal(meta['openai/widgetAccessible'], true);
  assert.equal(meta['openai/visibility'], 'private');
  assert.equal((meta.ui as Record<string, unknown>).resourceUri, undefined);
});

test('constants match the MCP Apps spec', () => {
  assert.equal(APP_MIME, 'text/html;profile=mcp-app');
  assert.match(APP_RESOURCE_URI, /^ui:\/\//);
});
