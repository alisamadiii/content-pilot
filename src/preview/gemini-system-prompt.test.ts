import assert from 'node:assert/strict';
import { test } from 'node:test';
import { existsSync, mkdtempSync, readFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { SESSION_PROMPT } from '../worker/guardrails';
import type { RepoContext } from './repo-context';

const ws = mkdtempSync(join(tmpdir(), 'cp-gsp-'));
process.env.WORKSPACE_DIR = ws;

const repo = (text: string): RepoContext => ({
  framework: 'astro',
  routes: new Map(),
  components: [],
  cmsFiles: [],
  imageDirs: [],
  publicRel: 'public',
  agentNotes: '',
  text,
});

test('system prompt = shared editing rules, then tool rules, then repo facts', async () => {
  const { buildGeminiSystemPrompt, GEMINI_TOOL_RULES } = await import('./gemini-system-prompt');
  const out = buildGeminiSystemPrompt(repo('# This site\nFramework: astro.'));
  assert.ok(out.startsWith(SESSION_PROMPT), 'starts with SESSION_PROMPT');
  assert.ok(out.endsWith('# This site\nFramework: astro.'), 'ends with repo text');
  assert.equal(out, `${SESSION_PROMPT}\n\n${GEMINI_TOOL_RULES}\n\n# This site\nFramework: astro.`);
  // Was `> indexOf('FORBIDDEN')` until the scope limits were removed (2026-12-05).
  assert.ok(out.indexOf(GEMINI_TOOL_RULES) > out.indexOf('full control of the site'));
});

test('tool rules tell the model not to re-read pinned files and never to run commands', async () => {
  const { GEMINI_TOOL_RULES } = await import('./gemini-system-prompt');
  assert.match(GEMINI_TOOL_RULES, /Do not read a file that was given to you/);
  assert.match(GEMINI_TOOL_RULES, /cannot run commands or reach the network/);
  assert.match(GEMINI_TOOL_RULES, /strictly valid JSON/);
  assert.match(GEMINI_TOOL_RULES, /skill block/);
});

// DELIBERATE CHANGE 2026-12-05: the "two reads at most" / "never open README
// or docs" diet and the "outranks the general editing limits" clause went
// with the scope limits; the chat has the same control as MCP.
test('tool rules no longer cap reads or forbid docs, and name the revert tools (2026-12-05)', async () => {
  const { GEMINI_TOOL_RULES } = await import('./gemini-system-prompt');
  assert.doesNotMatch(GEMINI_TOOL_RULES, /two reads at most/);
  assert.doesNotMatch(GEMINI_TOOL_RULES, /README or docs/);
  assert.doesNotMatch(GEMINI_TOOL_RULES, /editing limits/);
  assert.match(GEMINI_TOOL_RULES, /revert_files/);
  assert.match(GEMINI_TOOL_RULES, /list_changes/);
});

test('prompt file lives outside any clone, under <WORKSPACE_DIR>/.cp-prompts/<session>.md', async () => {
  const { geminiPromptPath, writeGeminiSystemPrompt, removeGeminiSystemPrompt, buildGeminiSystemPrompt } =
    await import('./gemini-system-prompt');
  assert.equal(geminiPromptPath('abc'), join(ws, '.cp-prompts', 'abc.md'));
  const path = await writeGeminiSystemPrompt('abc', repo('facts'));
  assert.equal(path, geminiPromptPath('abc'));
  assert.equal(readFileSync(path, 'utf8'), buildGeminiSystemPrompt(repo('facts')));
  // Rewritten per message: new facts replace old.
  await writeGeminiSystemPrompt('abc', repo('newer facts'));
  assert.ok(readFileSync(path, 'utf8').endsWith('newer facts'));
  await removeGeminiSystemPrompt('abc');
  assert.equal(existsSync(path), false);
  // Removing twice (torn down session) is a no-op, not an error.
  await assert.doesNotReject(() => removeGeminiSystemPrompt('abc'));
});
