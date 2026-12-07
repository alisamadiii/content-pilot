import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { execFileSync } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// syncMainWithOrigin (2026-12-07): linking an uploaded workspace to its GitHub
// repo must never overwrite commits pushed there outside the editor (Bunny's
// Dec 2 commits were nearly force-pushed away). Real git, a local bare repo
// stands in for GitHub.
const ws = mkdtempSync(join(tmpdir(), 'cp-origin-'));
process.env.WORKSPACE_DIR = ws;
process.env.GITHUB_APP_ID = '';
process.env.GITHUB_APP_PRIVATE_KEY = '';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';
process.env.GIT_AUTHOR_NAME = 'Seed';
process.env.GIT_AUTHOR_EMAIL = 'seed@test';
process.env.GIT_COMMITTER_NAME = 'Seed';
process.env.GIT_COMMITTER_EMAIL = 'seed@test';

const sh = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Seed', '-c', 'user.email=seed@test', ...args], {
    cwd,
    encoding: 'utf8',
  }).trim();

type Mod = typeof import('./origin');
let o: Mod;
let n = 0;

before(async () => {
  o = await import('./origin');
});

const commit = (dir: string, file: string, body: string) => {
  writeFileSync(join(dir, file), body);
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', `${file}: ${body}`]);
  return sh(dir, ['rev-parse', 'HEAD']);
};

/** A workspace on a preview branch (like a live session) plus an empty bare "GitHub". */
const setup = () => {
  const id = n++;
  const work = join(ws, `work-${id}`);
  const bare = join(ws, `remote-${id}.git`);
  execFileSync('git', ['init', '-q', work]);
  sh(work, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  commit(work, 'index.html', 'v1');
  sh(work, ['checkout', '-qb', 'preview/s1']);
  execFileSync('git', ['init', '-q', '--bare', bare]);
  sh(work, ['remote', 'add', 'origin', bare]);
  return { work, bare };
};

/** A second clone that pushes to "GitHub" behind the workspace's back. */
const pushFromElsewhere = (bare: string, file: string, body: string) => {
  const other = join(ws, `other-${n++}`);
  execFileSync('git', ['clone', '-q', '-b', 'main', bare, other]);
  const sha = commit(other, file, body);
  sh(other, ['push', '-q', 'origin', 'HEAD:main']);
  return sha;
};

const remoteMain = (bare: string) => sh(bare, ['rev-parse', 'refs/heads/main']);

test('an empty GitHub repo gets the workspace main pushed', async () => {
  const { work, bare } = setup();
  assert.equal(await o.syncMainWithOrigin(work), 'pushed');
  assert.equal(remoteMain(bare), sh(work, ['rev-parse', 'main']));
});

test('GitHub ahead: local main moves up to it, nothing is pushed, the preview branch is untouched', async () => {
  const { work, bare } = setup();
  await o.syncMainWithOrigin(work);
  const branchBefore = sh(work, ['rev-parse', 'preview/s1']);
  const ahead = pushFromElsewhere(bare, 'about.html', 'new from github');
  assert.equal(await o.syncMainWithOrigin(work), 'pulled');
  assert.equal(sh(work, ['rev-parse', 'main']), ahead);
  assert.equal(remoteMain(bare), ahead);
  assert.equal(sh(work, ['rev-parse', 'preview/s1']), branchBefore);
  assert.equal(sh(work, ['symbolic-ref', '--short', 'HEAD']), 'preview/s1');
});

test('GitHub ahead while main is checked out: fast-forwards the tree', async () => {
  const { work, bare } = setup();
  await o.syncMainWithOrigin(work);
  sh(work, ['checkout', '-q', 'main']);
  const ahead = pushFromElsewhere(bare, 'menu.html', 'menu');
  assert.equal(await o.syncMainWithOrigin(work), 'pulled');
  assert.equal(sh(work, ['rev-parse', 'HEAD']), ahead);
});

test('workspace ahead (published in the editor): plain push', async () => {
  const { work, bare } = setup();
  await o.syncMainWithOrigin(work);
  sh(work, ['checkout', '-q', 'main']);
  const local = commit(work, 'index.html', 'published edit');
  assert.equal(await o.syncMainWithOrigin(work), 'pushed');
  assert.equal(remoteMain(bare), local);
});

test('already in sync is a no-op', async () => {
  const { work } = setup();
  await o.syncMainWithOrigin(work);
  assert.equal(await o.syncMainWithOrigin(work), 'in-sync');
});

test('diverged: throws and leaves both mains exactly as they were', async () => {
  const { work, bare } = setup();
  await o.syncMainWithOrigin(work);
  const theirs = pushFromElsewhere(bare, 'a.html', 'github side');
  sh(work, ['checkout', '-q', 'main']);
  const ours = commit(work, 'b.html', 'workspace side');
  await assert.rejects(() => o.syncMainWithOrigin(work), (e: unknown) => e instanceof o.OriginDivergedError);
  assert.equal(remoteMain(bare), theirs);
  assert.equal(sh(work, ['rev-parse', 'main']), ours);
});
