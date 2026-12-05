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
