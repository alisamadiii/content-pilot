import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findSessionForbiddenPaths, SESSION_PROMPT } from './guardrails';

// The denylist is the last line between an AI edit and a committed secret or a
// broken preview. Every pattern below guards a real incident class.

test('secrets: .env at the root and in any subfolder are forbidden', () => {
  assert.deepEqual(
    findSessionForbiddenPaths(['.env', '.env.local', 'apps/web/.env', 'src/.env.production']),
    ['.env', '.env.local', 'apps/web/.env', 'src/.env.production']
  );
});

test('a file merely containing "env" in its name is allowed', () => {
  assert.deepEqual(findSessionForbiddenPaths(['src/environment.ts', 'docs/env-setup.md']), []);
});

test('package.json is forbidden at any depth, but only the exact file', () => {
  assert.deepEqual(
    findSessionForbiddenPaths(['package.json', 'marketing/package.json', 'src/package.json.bak']),
    ['package.json', 'marketing/package.json']
  );
});

test('lockfiles for npm, pnpm, yarn and bun are forbidden', () => {
  assert.deepEqual(
    findSessionForbiddenPaths([
      'package-lock.json',
      'pnpm-lock.yaml',
      'yarn.lock',
      'bun.lockb',
      'bun.lock',
      'app/pnpm-lock.yaml',
    ]),
    ['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock', 'app/pnpm-lock.yaml']
  );
});

test('lockfile rule is anchored: Block.astro, yarn.lock.bak, xpnpm-lock.yaml all pass', () => {
  assert.deepEqual(
    findSessionForbiddenPaths([
      'src/components/Block.astro',
      'src/lock.ts',
      'docs/yarn.lock.bak',
      'src/xpnpm-lock.yaml',
      'mypackage-lock.json',
    ]),
    []
  );
});

test('.github/ is forbidden only at the repo root', () => {
  assert.deepEqual(
    findSessionForbiddenPaths(['.github/workflows/ci.yml', 'docs/.github/x.md']),
    ['.github/workflows/ci.yml']
  );
});

test('node_modules is forbidden at any depth', () => {
  assert.deepEqual(
    findSessionForbiddenPaths(['node_modules/x/index.js', 'app/node_modules/y.js']),
    ['node_modules/x/index.js', 'app/node_modules/y.js']
  );
});

test('ordinary content, CMS and config-looking files pass through', () => {
  assert.deepEqual(
    findSessionForbiddenPaths([
      '_site.json',
      '_collections/team.json',
      'src/pages/index.astro',
      'public/images/hero.webp',
      'astro.config.mjs',
      'tsconfig.json',
    ]),
    []
  );
});

test('result preserves input order and only the offending paths', () => {
  assert.deepEqual(
    findSessionForbiddenPaths(['a.ts', 'package.json', 'b.ts', '.env']),
    ['package.json', '.env']
  );
  assert.deepEqual(findSessionForbiddenPaths([]), []);
});

// DELIBERATELY TRIMMED 2026-12-05: the "two forbidden actions" assertions
// went with the scope limits (see the full-control test below); the
// no-image-read and strict-JSON rules stay.
test('session prompt carries the no-image-read rule and strict JSON', () => {
  assert.match(SESSION_PROMPT, /Never open, read, or view image files/);
  assert.match(SESSION_PROMPT, /strictly valid JSON/);
});

test('session prompt forbids claiming a change that was not made (2026-10-18)', async () => {
  const { SESSION_PROMPT } = await import('../worker/guardrails');
  assert.match(SESSION_PROMPT, /Only say you changed something when your edit actually succeeded/);
  assert.match(SESSION_PROMPT, /already exists, say it is already there/);
});

test('session prompt tells replies to drop greetings and preamble (2026-10-19)', async () => {
  const { SESSION_PROMPT } = await import('../worker/guardrails');
  assert.match(SESSION_PROMPT, /Lead with the result in one short sentence/);
  assert.match(SESSION_PROMPT, /No greeting, no "Welcome"/);
});

// DELIBERATELY REPLACED 2026-12-05: 'session prompt forbids guessing between
// several matching elements (2026-10-18)'. The make-NO-edits-and-list-
// candidates rule is gone with the scope limits; the model asks in one line
// only when several elements clearly match, otherwise it acts.
test('session prompt: ambiguous singular request → one-line question, else act (2026-12-05)', async () => {
  const { SESSION_PROMPT } = await import('./guardrails');
  assert.match(SESSION_PROMPT, /clearly matches several elements on the page, ask which one in one short line/);
  assert.doesNotMatch(SESSION_PROMPT, /Never guess the target/);
  assert.doesNotMatch(SESSION_PROMPT, /make NO edits/);
});

// DELIBERATELY REMOVED 2026-12-05:
// - 'session prompt: payment/login/checkout forms are never faked (round 3 #18b)'
// - 'session prompt: AI cannot see images, so it defers photo reframing to an
//   edited upload (2026-10-18)'
// Both were scope limits on the chat; MCP never had them and the chat now
// runs the same logic. The no-image-read rule itself is still asserted above.
test('session prompt no longer carries the payments or photo-reframe refusals (2026-12-05)', async () => {
  const { SESSION_PROMPT } = await import('./guardrails');
  assert.doesNotMatch(SESSION_PROMPT, /you cannot wire these up/);
  assert.doesNotMatch(SESSION_PROMPT, /reposition, recenter, zoom, crop/);
});

// DELIBERATELY REMOVED 2026-12-05: 'session prompt: missing field/capability —
// judge, do it when simple, defer when tricky (2026-10-18)'. The "needs their
// developer" deferral went with the scope limits: the chat has full control.
// DELIBERATELY REPLACED 2026-12-05: 'hub chat prompt is always limited and
// points to MCP for pages/redesigns (2026-12-01)'. One logic for chat and MCP.
test('hub chat prompt grants full control: no forbidden scope, no MCP refusal (2026-12-05)', async () => {
  const guardrails = (await import('./guardrails')) as Record<string, unknown>;
  assert.equal(guardrails.sessionPromptFor, undefined);
  const prompt = guardrails.SESSION_PROMPT as string;
  assert.match(prompt, /full control of the site: new pages, redesigns/);
  assert.doesNotMatch(prompt, /FORBIDDEN/);
  assert.doesNotMatch(prompt, /Creating or deleting pages or routes/);
  assert.doesNotMatch(prompt, /MCP Servers page/);
  assert.doesNotMatch(prompt, /needs their developer/);
  assert.doesNotMatch(prompt, /Do not open package\.json, config files, README, AGENTS\.md/);
  assert.doesNotMatch(prompt, /ALSO ALLOWED on this plan/);
  assert.doesNotMatch(prompt, /Pro plan/);
});

test('session prompt keeps the denylist mirror: secrets, package.json, lockfiles, .github (2026-12-05)', async () => {
  const { SESSION_PROMPT: prompt } = await import('./guardrails');
  assert.match(prompt, /Never touch \.env files/);
  assert.match(prompt, /never edit package\.json, lockfiles, CI workflows, or anything in \.github\//);
  assert.match(prompt, /cannot install dependencies or run commands/);
});

test('session prompt tells the model to undo with revert_files, never from memory (2026-12-05)', async () => {
  const { SESSION_PROMPT: prompt } = await import('./guardrails');
  assert.match(prompt, /call revert_files with the file paths/);
  assert.match(prompt, /list_changes shows what changed/);
  assert.match(prompt, /Never reconstruct old text from memory/);
});

test('session prompt points at the inlined AGENTS.md as the description of the site (2026-12-05)', async () => {
  const { SESSION_PROMPT: prompt } = await import('./guardrails');
  assert.match(prompt, /developer notes below \(the repo's AGENTS\.md\) describe what this site is about/);
});

// Was 'on both tiers' until the tiers were removed (2026-12-01); the "ask
// first when adding a section / restructuring / >3 files" clause was
// DELIBERATELY dropped 2026-12-05 with the scope limits.
test('session prompt carries the MCP-style working rules (2026-11-30)', async () => {
  const { SESSION_PROMPT: prompt } = await import('./guardrails');
  assert.ok(prompt.includes('How to work: do the work, then reply'));
  assert.ok(prompt.includes('never re-read a file to check your own edit'));
  assert.ok(prompt.includes('otherwise pick the obvious one and go'));
  assert.ok(!prompt.includes('touch more than ~3 files'));
});

// Clients said "publish it" in the chat and nothing went live (2026-12-05).
test('session prompt: publish on the owner\'s ask without confirmation, end_session only after a one-line confirm when edits exist', async () => {
  const { SESSION_PROMPT: prompt } = await import('./guardrails');
  assert.match(prompt, /the live preview alone never changes the live site/);
  assert.match(prompt, /asks to publish, go live or make it live, call publish \(no confirmation needed/);
  assert.match(prompt, /first call list_changes; if anything changed, ask in one short line/);
  assert.match(prompt, /call end_session only after they confirm; with nothing changed call end_session right away/);
  assert.match(prompt, /Never call publish or end_session unless the owner asked for it/);
  assert.match(prompt, /Only say the site is published or publishing after you called publish/);
});
