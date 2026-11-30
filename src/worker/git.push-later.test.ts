import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// commitAndPush({ pushLater }): the hub chat replies before GitHub hears about
// the edit. Real git against a local bare origin, same setup as
// git.squash.test.ts.
const ws = mkdtempSync(join(tmpdir(), 'cp-pushlater-'));
process.env.WORKSPACE_DIR = ws;
process.env.GIT_AUTHOR_NAME = 'Fallback Bot';
process.env.GIT_AUTHOR_EMAIL = 'bot@fallback.local';
process.env.GITHUB_APP_ID = '';
process.env.GITHUB_APP_PRIVATE_KEY = '';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const sh = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Seed', '-c', 'user.email=seed@test', ...args], { cwd, encoding: 'utf8' }).trim();

const origin = join(ws, 'origin.git');
const seed = join(ws, 'seed');
type Mod = typeof import('./git');
let g: Mod;
let work: string;

const remoteHead = (branch: string) =>
  execFileSync('git', ['--git-dir', origin, 'rev-parse', '--verify', '-q', branch], { encoding: 'utf8' }).trim();

before(async () => {
  g = await import('./git');
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  execFileSync('git', ['clone', '-q', origin, seed]);
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  sh(seed, ['add', '-A']);
  sh(seed, ['commit', '-qm', 'init']);
  sh(seed, ['push', '-q', 'origin', 'main']);
  work = g.repoDir('44444444-4444-4444-8444-444444444444');
  execFileSync('git', ['clone', '-q', origin, work]);
  sh(work, ['checkout', '-qb', 'preview/p1']);
});

test('pushLater returns the local sha, and settlePushes lands it on origin', async () => {
  writeFileSync(join(work, 'hero.txt'), 'hero\n');
  const sha = await g.commitAndPush({ dir: work, branch: 'preview/p1', message: 'edit 1', pushLater: true });
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(sh(work, ['rev-parse', 'HEAD']), sha);
  await g.settlePushes(work);
  assert.equal(remoteHead('preview/p1'), sha);
});

test('two quick pushLater commits push in order; the next commit settles the previous push', async () => {
  writeFileSync(join(work, 'hero.txt'), 'hero v2\n');
  await g.commitAndPush({ dir: work, branch: 'preview/p1', message: 'edit 2', pushLater: true });
  writeFileSync(join(work, 'hero.txt'), 'hero v3\n');
  const last = await g.commitAndPush({ dir: work, branch: 'preview/p1', message: 'edit 3', pushLater: true });
  await g.settlePushes(work);
  assert.equal(remoteHead('preview/p1'), last);
});

test('settlePushes on a workspace with nothing pending is a no-op', async () => {
  await g.settlePushes(join(ws, 'nowhere'));
});

test('without pushLater the push still happens before commitAndPush returns', async () => {
  writeFileSync(join(work, 'hero.txt'), 'hero v4\n');
  const sha = await g.commitAndPush({ dir: work, branch: 'preview/p1', message: 'edit 4' });
  assert.equal(remoteHead('preview/p1'), sha);
});
