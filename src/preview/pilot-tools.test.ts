import assert from 'node:assert/strict';
import { test } from 'node:test';
import { execFile } from 'child_process';
import { existsSync } from 'fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import {
  END_SESSION_DESCRIPTION,
  END_SESSION_TOOL_TEXT,
  listChangesText,
  PUBLISH_DESCRIPTION,
  PUBLISH_TOOL_TEXT,
  revertText,
  revertToolInput,
} from './pilot-tools';

// The session tools the hub chat shares with the MCP connector (2026-12-05).
// Same fixture shape as restore-files.test.ts: production on origin/main, a
// preview branch with one committed turn and one uncommitted turn.

const execFileAsync = promisify(execFile);
const sh = async (cwd: string, args: string[]) =>
  (await execFileAsync('git', args, { cwd })).stdout.trim();
const identity = ['-c', 'user.name=t', '-c', 'user.email=t@t'];
const commit = (cwd: string, message: string) =>
  sh(cwd, ['add', '-A']).then(() => sh(cwd, [...identity, 'commit', '-q', '-m', message]));

const site = async () => {
  const root = await mkdtemp(join(tmpdir(), 'cp-pilot-tools-'));
  const origin = join(root, 'origin.git');
  const work = join(root, 'work');
  await sh(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  await sh(root, ['init', '-q', '-b', 'main', work]);
  await mkdir(join(work, 'src/components'), { recursive: true });
  await writeFile(join(work, 'src/components/Hero.astro'), '<h1>Welcome</h1>');
  await writeFile(join(work, 'package.json'), '{"name":"site"}');
  await commit(work, 'production');
  await sh(work, ['remote', 'add', 'origin', origin]);
  await sh(work, ['push', '-q', '-u', 'origin', 'main']);
  await sh(work, ['remote', 'set-head', 'origin', 'main']);
  await sh(work, ['checkout', '-q', '-b', 'preview/abc']);
  await writeFile(join(work, 'src/components/Hero.astro'), '<h1>Hello</h1>');
  await writeFile(join(work, 'package.json'), '{"name":"site","broken":true}');
  await commit(work, 'AI session edit: hero');
  await writeFile(join(work, 'src/pages.txt'), 'new');
  return work;
};

test('listChangesText: MCP list_changes format — status + path lines, then the session commits', async () => {
  const work = await site();
  const text = await listChangesText(work);
  assert.match(text, /^3 changed file\(s\):\n/);
  assert.match(text, /\nM package\.json\n/);
  assert.match(text, /\nA src\/pages\.txt\n/);
  assert.match(text, /\nM src\/components\/Hero\.astro\n/);
  assert.match(text, /\nCommits:\n[0-9a-f]{7} AI session edit: hero$/);
});

test('listChangesText: nothing changed → "No unpublished changes."', async () => {
  const work = await site();
  await rm(join(work, 'src/pages.txt'));
  await sh(work, ['reset', '-q', '--hard', 'origin/main']);
  assert.equal(await listChangesText(work), 'No unpublished changes.');
});

test('revertText: restores an edited file, removes an added one, skips the protected package.json, and reports it', async () => {
  const work = await site();
  const result = await revertText(work, ['.']);
  assert.equal(result.ok, true);
  assert.equal(result.text, 'Restored 1, removed 1, skipped protected package.json.');
  assert.equal(await readFile(join(work, 'src/components/Hero.astro'), 'utf8'), '<h1>Welcome</h1>');
  assert.equal(existsSync(join(work, 'src/pages.txt')), false);
  // package.json stays as the AI left it; the denylist in chat.ts handles it.
  assert.match(await readFile(join(work, 'package.json'), 'utf8'), /broken/);
});

test('revertText: a path that escapes the site is refused with the restore error, no changes made', async () => {
  const work = await site();
  const result = await revertText(work, ['../outside.txt']);
  assert.equal(result.ok, false);
  assert.match(result.text, /outside the site/);
  assert.equal(await readFile(join(work, 'src/components/Hero.astro'), 'utf8'), '<h1>Hello</h1>');
});

test('revertToolInput: 1..50 non-empty paths, nothing else', () => {
  const schema = revertToolInput.paths;
  assert.equal(schema.safeParse(['.']).success, true);
  assert.equal(schema.safeParse([]).success, false);
  assert.equal(schema.safeParse(['']).success, false);
  assert.equal(schema.safeParse(Array.from({ length: 51 }, (_, i) => `f${i}`)).success, false);
});

// publish / end_session (2026-12-05): clients told the chat "publish it" and
// nothing went live. The tools record intent only; the hub acts after the turn.
test('publish / end_session descriptions tell the model to act only on the owner\'s ask, and the tool texts say the action runs after the reply', () => {
  assert.match(PUBLISH_DESCRIPTION, /only when the owner asks to publish, go live or make it live/);
  assert.match(PUBLISH_DESCRIPTION, /runs right after your reply/);
  assert.match(END_SESSION_DESCRIPTION, /only when the owner asks to end, cancel or discard/);
  assert.match(END_SESSION_DESCRIPTION, /Irreversible/);
  assert.match(PUBLISH_TOOL_TEXT, /as soon as this reply is finished/);
  assert.match(END_SESSION_TOOL_TEXT, /discarded as soon as this reply is finished/);
  for (const text of [PUBLISH_DESCRIPTION, END_SESSION_DESCRIPTION, PUBLISH_TOOL_TEXT, END_SESSION_TOOL_TEXT]) {
    assert.doesNotMatch(text, /—/);
  }
});
