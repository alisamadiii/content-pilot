import assert from 'node:assert/strict';
import { test } from 'node:test';

// Env is read once at import, so set it before the (dynamic) import.
process.env.PREVIEW_URL_BASE = 'https://{id}.preview.example.com';
process.env.PREVIEW_PORT_MIN = 'abc';
process.env.PREVIEW_PORT_MAX = '0';
process.env.MAX_PREVIEW_SESSIONS = '7';
process.env.SESSION_GEMINI_IN_PRICE = '0.2';
process.env.SESSION_CLAUDE_MODEL = '';
// .env may set these; pin to empty so the code defaults are what we test.
process.env.SESSION_IDLE_MINUTES = '';
process.env.SESSION_IDLE_WARN_MINUTES = '';
process.env.SESSION_GEMINI_MODEL = '';
process.env.SESSION_GEMINI_PRICES = '{"gemini-2.5-flash":[0.3,2.5],"bad":[1],"neg":[-1,2],"str":["a","b"]}';

test('previewUrlFor substitutes the session id into the base', async () => {
  const { previewUrlFor } = await import('./config');
  assert.equal(previewUrlFor('abc123'), 'https://abc123.preview.example.com');
});

test('numeric env values: valid overrides win, NaN and 0 fall back to defaults', async () => {
  const { previewConfig } = await import('./config');
  assert.equal(previewConfig.maxSessions, 7);
  assert.equal(previewConfig.portMin, 4100);
  assert.equal(previewConfig.portMax, 4109);
  assert.equal(previewConfig.geminiInPricePerM, 0.2);
  assert.equal(previewConfig.geminiOutPricePerM, 0.6);
});

// DELIBERATELY CHANGED 2026-12-05: the Claude default is sonnet (was haiku);
// the Max plan's API credits pay for it and /workspaces overrides per project.
test('empty string model env falls back to the default model', async () => {
  const { previewConfig } = await import('./config');
  assert.equal(previewConfig.claudeModel, 'sonnet');
  assert.equal(previewConfig.geminiModel, 'gemini-3.1-flash-lite');
});

test('gemini prices: per-model table from SESSION_GEMINI_PRICES, env pair for unlisted models, junk entries dropped (2026-12-05)', async () => {
  const { previewConfig, geminiPriceFor, parseGeminiPrices } = await import('./config');
  assert.deepEqual(previewConfig.geminiPrices, { 'gemini-2.5-flash': { inPerM: 0.3, outPerM: 2.5 } });
  assert.deepEqual(geminiPriceFor('gemini-2.5-flash'), { inPerM: 0.3, outPerM: 2.5 });
  assert.deepEqual(geminiPriceFor('gemini-3.1-flash-lite'), { inPerM: 0.2, outPerM: 0.6 });
  assert.deepEqual(parseGeminiPrices(undefined), {});
  assert.deepEqual(parseGeminiPrices('  '), {});
  assert.deepEqual(parseGeminiPrices('not json'), {});
  assert.deepEqual(parseGeminiPrices('[1,2]'), {});
  assert.deepEqual(parseGeminiPrices('{"m":["0.5","1"]}'), { m: { inPerM: 0.5, outPerM: 1 } });
});

test('idle warning fires before the idle kill by default', async () => {
  const { previewConfig } = await import('./config');
  assert.equal(previewConfig.idleMinutes, 30);
  assert.equal(previewConfig.idleWarnMinutes, 20);
  assert.ok(previewConfig.idleWarnMinutes < previewConfig.idleMinutes);
});
