import assert from 'node:assert/strict';
import { test } from 'node:test';
import { denyImageReads, IMAGE_PATH, PILOT_TOOL_NAMES, REPLACE_TOOL_NAME } from './run-session-claude';

const call = (tool_input: unknown) =>
  denyImageReads(
    { hook_event_name: 'PreToolUse', tool_name: 'Read', tool_input, session_id: 's', transcript_path: '', cwd: '' } as never,
    undefined,
    { signal: new AbortController().signal }
  );

test('Read on an image file is denied with a reason that points at the description', async () => {
  for (const file_path of ['public/hero.webp', '/abs/a.JPG', 'x.jpeg', 'y.png', 'z.gif', 'w.avif']) {
    const out = (await call({ file_path })) as { hookSpecificOutput?: Record<string, string> };
    assert.equal(out.hookSpecificOutput?.permissionDecision, 'deny', file_path);
    assert.equal(out.hookSpecificOutput?.hookEventName, 'PreToolUse');
    assert.match(out.hookSpecificOutput?.permissionDecisionReason ?? '', /Image files must not be opened/);
  }
});

test('Read on anything else passes through untouched', async () => {
  for (const file_path of ['src/pages/index.astro', '_site.json', 'img.webp.md', 'notes/png']) {
    assert.deepEqual(await call({ file_path }), {}, file_path);
  }
  assert.deepEqual(await call({}), {});
  assert.deepEqual(await call(undefined), {});
  assert.deepEqual(await call({ file_path: 42 }), {});
});

test('IMAGE_PATH mirrors the Gemini policy: raster formats only, svg is not blocked', () => {
  assert.ok(IMAGE_PATH.test('a.webp'));
  assert.ok(!IMAGE_PATH.test('a.svg'));
  assert.ok(!IMAGE_PATH.test('a.heic'));
});

// 2026-12-05: the chat gets the MCP connector's session tools (undo for real
// instead of a canned "use the Changes button" reply).
// DELIBERATELY changed 2026-12-05 (later the same day): publish and end_session
// joined the list, so the exact-array assertion grew by two.
test('chat allowlist names replace_in_files, list_changes, revert_files, publish and end_session under the SDK mcp__pilot__ prefix (2026-12-05)', () => {
  assert.deepEqual(PILOT_TOOL_NAMES, [
    REPLACE_TOOL_NAME,
    'mcp__pilot__list_changes',
    'mcp__pilot__revert_files',
    'mcp__pilot__publish',
    'mcp__pilot__end_session',
  ]);
  assert.equal(REPLACE_TOOL_NAME, 'mcp__pilot__replace_in_files');
});

// 2026-12-06: prod ran with ~/.claude root-owned (Coolify volume), so Claude
// Code never saved a transcript and every message after the first failed to
// resume. The SDK subprocess now gets a config home inside the workspace.
import { CLAUDE_HOME, claudeRuntimeEnv, modelCostsFrom, pickMainModel } from './run-session-claude';
import { config } from '../worker/config';
import { sep } from 'node:path';

test('CLAUDE_HOME is <WORKSPACE_DIR>/.claude-home and claudeRuntimeEnv points CLAUDE_CONFIG_DIR at it', () => {
  assert.equal(CLAUDE_HOME, `${config.workspaceDir}${sep}.claude-home`);
  const env = claudeRuntimeEnv({ PATH: '/bin', EMPTY: undefined, CLAUDE_CONFIG_DIR: '/elsewhere' });
  assert.equal(env.CLAUDE_CONFIG_DIR, CLAUDE_HOME);
  assert.equal(env.PATH, '/bin');
  assert.ok(!('EMPTY' in env));
});

// 2026-12-06: the session page said "claude-haiku-4-5" for a Sonnet project
// because the label was Object.keys(modelUsage)[0] and the map also lists
// Claude Code's Haiku helper calls.
test('pickMainModel takes the highest-cost entry, not the first key', () => {
  const modelUsage = {
    'claude-haiku-4-5-20251001': { costUSD: 0.0028 },
    'claude-sonnet-4-6': { costUSD: 0.0702 },
  };
  assert.equal(pickMainModel(modelUsage), 'claude-sonnet-4-6');
  assert.equal(pickMainModel({}), null);
  assert.equal(pickMainModel(undefined), null);
  assert.equal(pickMainModel({ only: {} }), 'only');
});

test('modelCostsFrom rounds each model cost to 4 dp and is null when empty', () => {
  assert.deepEqual(modelCostsFrom({ a: { costUSD: 0.07019999 }, b: { costUSD: 0.00284 } }), { a: 0.0702, b: 0.0028 });
  assert.equal(modelCostsFrom({}), null);
  assert.equal(modelCostsFrom(null), null);
});
