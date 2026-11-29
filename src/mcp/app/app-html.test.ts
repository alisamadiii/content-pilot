import assert from 'node:assert/strict';
import { test } from 'node:test';
import { APP_HTML } from './generated/app-html';

// Invariants of the built panel (scripts/build-mcp-app.mjs runs in `pretest`).

test('the panel is a single small self-contained document', () => {
  assert.match(APP_HTML, /^<!doctype html>/i);
  assert.match(APP_HTML, /<meta charset="utf-8">/);
  assert.ok(APP_HTML.length < 64_000, `panel is ${APP_HTML.length} chars; ChatGPT rejected a 520 KB resource`);
});

test('the panel loads nothing from the network (its CSP declares no connect/resource domains)', () => {
  assert.doesNotMatch(APP_HTML, /<script[^>]+src=/i, 'external scripts');
  assert.doesNotMatch(APP_HTML, /<link[^>]+href=/i, 'external stylesheets');
  assert.doesNotMatch(APP_HTML, /url\(\s*['"]?https?:/i, 'remote CSS assets');
  assert.doesNotMatch(APP_HTML, /\bfetch\(\s*['"`]https?:/, 'remote fetches');
});

test('the panel polls the app-only status tool, never the model-facing one', () => {
  assert.match(APP_HTML, /app_preview_status/);
  assert.doesNotMatch(APP_HTML, /["'`]get_preview_status["'`]/);
});

test('the panel speaks the MCP Apps protocol and keeps publish in the transcript', () => {
  assert.match(APP_HTML, /ui\/initialize/);
  assert.match(APP_HTML, /ui\/notifications\/initialized/);
  assert.match(APP_HTML, /ui\/notifications\/tool-result/);
  assert.match(APP_HTML, /ui\/message/, 'Publish button goes through the model, not a silent tools/call');
  assert.match(APP_HTML, /ui\/open-link/);
  assert.match(APP_HTML, /2026-01-26/);
});

test('the panel ships light and dark hub palettes', () => {
  assert.match(APP_HTML, /--accent:\s*#fc8464/);
  assert.match(APP_HTML, /data-theme="dark"/);
  assert.match(APP_HTML, /prefers-color-scheme: dark/);
});
