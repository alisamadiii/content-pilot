import assert from 'node:assert/strict';
import { before, test } from 'node:test';
import { execFileSync } from 'child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Real git against a local bare "origin" — no network, no GitHub. Env is read
// by worker/config at import, so it's pinned before the dynamic import.
const ws = mkdtempSync(join(tmpdir(), 'cp-git-'));
process.env.WORKSPACE_DIR = ws;
process.env.GIT_AUTHOR_NAME = 'Test Bot';
process.env.GIT_AUTHOR_EMAIL = 'bot@test.local';
process.env.GIT_CONFIG_GLOBAL = '/dev/null';
process.env.GIT_CONFIG_NOSYSTEM = '1';

const sh = (cwd: string, args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Seed', '-c', 'user.email=seed@test', ...args], { cwd, encoding: 'utf8' }).trim();

const origin = join(ws, 'origin.git');
const seed = join(ws, 'seed');
type Mod = typeof import('./git');
let g: Mod;
let work: string;

before(async () => {
  g = await import('./git');
  // config captured the bot identity; drop the env so git itself can't fall
  // back on it — the `-c user.*` flags in commitAndPush must do the work.
  delete process.env.GIT_AUTHOR_NAME;
  delete process.env.GIT_AUTHOR_EMAIL;
  execFileSync('git', ['init', '--bare', '-b', 'main', origin]);
  // Origin refuses pushes to preview/new (see the brand-new-branch test).
  writeFileSync(
    join(origin, 'hooks', 'pre-receive'),
    '#!/bin/sh\nwhile read old new ref; do case "$ref" in refs/heads/preview/new) echo "preview/new is locked" >&2; exit 1;; esac; done\nexit 0\n'
  );
  chmodSync(join(origin, 'hooks', 'pre-receive'), 0o755);
  execFileSync('git', ['clone', '-q', origin, seed]);
  writeFileSync(join(seed, 'a.txt'), 'one\n');
  writeFileSync(join(seed, '_site.json'), '{}\n');
  sh(seed, ['add', '-A']);
  sh(seed, ['commit', '-qm', 'init']);
  sh(seed, ['push', '-q', 'origin', 'main']);
  work = g.repoDir('11111111-1111-4111-8111-111111111111');
  execFileSync('git', ['clone', '-q', origin, work]);
});

// ------------------------------------------------------------------ pure

// STALE ASSERTION UPDATED (deliberate behavior change, GitHub App cutover
// 2026-10-20): the global PAT no longer exists, so sanitize no longer redacts
// a PAT substring — minted installation tokens + Basic headers remain covered.
test('sanitize redacts any basic auth header, leaves the rest', async () => {
  assert.equal(
    g.sanitize('fatal: push failed; Authorization: Basic abc+/= done'),
    'fatal: push failed; Authorization: [REDACTED] done'
  );
  assert.equal(g.sanitize('clean message'), 'clean message');
});

// DELIBERATE CHANGE (2026-10-29 projectId switch): workspaces are keyed by the
// hub projectId (uuid) instead of the old numeric repo id.
test('repoDir is <WORKSPACE_DIR>/<projectId>', () => {
  assert.equal(g.repoDir('11111111-1111-4111-8111-111111111111'), join(ws, '11111111-1111-4111-8111-111111111111'));
});

test('repoDir refuses a missing or non-uuid project id (never the workspace root)', () => {
  assert.throws(() => g.repoDir(null), /no project id/);
  assert.throws(() => g.repoDir('42'), /no project id/);
  assert.throws(() => g.repoDir('../etc'), /no project id/);
});

test('ensureGitExclude appends once, handles a missing trailing newline, never throws', () => {
  const dir = mkdtempSync(join(tmpdir(), 'cp-excl-'));
  mkdirSync(join(dir, '.git', 'info'), { recursive: true });
  const file = join(dir, '.git', 'info', 'exclude');
  g.ensureGitExclude(dir, 'ai-analyzer/');
  g.ensureGitExclude(dir, 'ai-analyzer/');
  assert.equal(readFileSync(file, 'utf8'), 'ai-analyzer/\n');
  writeFileSync(file, 'existing');
  g.ensureGitExclude(dir, 'next.config.mjs');
  assert.equal(readFileSync(file, 'utf8'), 'existing\nnext.config.mjs\n');
  // A line already present (even with stray whitespace in the file) is not re-added.
  writeFileSync(file, 'existing\n  next.config.mjs  \n');
  g.ensureGitExclude(dir, 'next.config.mjs');
  assert.equal(readFileSync(file, 'utf8'), 'existing\n  next.config.mjs  \n');
  assert.doesNotThrow(() => g.ensureGitExclude(join(tmpdir(), 'cp-no-git'), 'x'));
});

// ------------------------------------------------------------ working tree

test('changedFiles: clean → [], then untracked + modified (first porcelain line survives trim)', async () => {
  assert.deepEqual(await g.changedFiles(work), []);
  writeFileSync(join(work, 'a.txt'), 'changed\n');
  writeFileSync(join(work, 'b new.txt'), 'x');
  assert.deepEqual(await g.changedFiles(work), ['a.txt', 'b new.txt']);
});

test('discardChanges restores tracked files and removes untracked ones', async () => {
  await g.discardChanges(work);
  assert.deepEqual(await g.changedFiles(work), []);
  assert.equal(readFileSync(join(work, 'a.txt'), 'utf8'), 'one\n');
  assert.equal(existsSync(join(work, 'b new.txt')), false);
});

// STALE ASSERTION UPDATED (deliberate behavior change, GitHub App cutover
// 2026-10-20): the second assertion checked that a global-PAT substring was
// scrubbed from git error text; the PAT no longer exists. Error passthrough
// still asserted; token redaction is covered by the sanitize tests.
test('git() rejects with a sanitized message on failure', async () => {
  await assert.rejects(g.git(work, ['rev-parse', 'does-not-exist-ref']), /does-not-exist-ref/);
});

// ------------------------------------------------------------- commit/push

test('commitAndPush commits with the bot identity and pushes the branch to origin', async () => {
  sh(work, ['checkout', '-qb', 'preview/t1']);
  writeFileSync(join(work, 'hero.txt'), 'hero');
  const sha = await g.commitAndPush({ dir: work, branch: 'preview/t1', message: 'AI session edit: hero' });
  assert.match(sha, /^[0-9a-f]{40}$/);
  assert.equal(sh(origin, ['rev-parse', 'preview/t1']), sha);
  assert.equal(sh(work, ['log', '-1', '--format=%an|%ae|%s']), 'Test Bot|bot@test.local|AI session edit: hero');
  assert.deepEqual(await g.changedFiles(work), []);
});

test('commitAndPush rebases and retries when the remote branch moved under us', async () => {
  sh(seed, ['fetch', '-q', 'origin']);
  sh(seed, ['checkout', '-qB', 'preview/t1', 'origin/preview/t1']);
  writeFileSync(join(seed, 'remote.txt'), 'from elsewhere');
  sh(seed, ['add', '-A']);
  sh(seed, ['commit', '-qm', 'remote edit']);
  sh(seed, ['push', '-q', 'origin', 'preview/t1']);

  writeFileSync(join(work, 'local.txt'), 'local');
  const sha = await g.commitAndPush({ dir: work, branch: 'preview/t1', message: 'local edit' });
  assert.equal(sh(origin, ['rev-parse', 'preview/t1']), sha);
  const subjects = sh(work, ['log', '--format=%s', '-3']).split('\n');
  assert.deepEqual(subjects, ['local edit', 'remote edit', 'AI session edit: hero']);
  assert.equal(existsSync(join(work, 'remote.txt')), true);
});

test('commitAndPush on a brand-new branch rethrows the real push error (no rebase attempt)', async () => {
  sh(work, ['checkout', '-qb', 'preview/new']);
  writeFileSync(join(work, 'n.txt'), 'n');
  try {
    // The hook's message is the push error; a rebase attempt against the
    // (nonexistent) remote branch would surface a different error instead.
    await assert.rejects(
      g.commitAndPush({ dir: work, branch: 'preview/new', message: 'x' }),
      /preview\/new is locked/
    );
  } finally {
    sh(work, ['checkout', '-q', 'preview/t1']);
    sh(work, ['branch', '-qD', 'preview/new']);
  }
});

// ------------------------------------------------------------------ reset

test('resetBranchToDefault points the branch back at origin/main, cleans, and force-pushes', async () => {
  writeFileSync(join(work, 'junk.txt'), 'untracked');
  const mainSha = sh(origin, ['rev-parse', 'main']);
  assert.notEqual(sh(origin, ['rev-parse', 'preview/t1']), mainSha, 'precondition: branch has edits');
  await g.resetBranchToDefault({ dir: work, branch: 'preview/t1' });
  assert.equal(sh(work, ['rev-parse', 'HEAD']), mainSha);
  assert.equal(sh(work, ['rev-parse', '--abbrev-ref', 'HEAD']), 'preview/t1');
  assert.equal(sh(origin, ['rev-parse', 'preview/t1']), mainSha);
  assert.equal(existsSync(join(work, 'junk.txt')), false);
  assert.equal(existsSync(join(work, 'hero.txt')), false);
});

// ------------------------------------------------- freshenPreviewBranch
// 2026-12-05: Bunny's preview showed a nav link that was already gone on the
// live site. A revived session kept the main it was cut from. Every session
// start now moves its preview/<id> branch onto the freshly fetched base.
const freshClone = (id: string) => {
  const dir = g.repoDir(id);
  execFileSync('git', ['clone', '-q', origin, dir]);
  return dir;
};
const advanceMain = (file: string, text: string) => {
  // Earlier tests leave seed on other branches.
  sh(seed, ['checkout', '-q', 'main']);
  sh(seed, ['pull', '-q', '--rebase', 'origin', 'main']);
  writeFileSync(join(seed, file), text);
  sh(seed, ['add', '-A']);
  sh(seed, ['commit', '-qm', `main: ${file}`]);
  sh(seed, ['push', '-q', 'origin', 'main']);
  return sh(seed, ['rev-parse', 'HEAD']);
};

test('freshenPreviewBranch: a preview branch with no edits is reset onto the newer origin/main (and force-pushed when origin had it)', async () => {
  const dir = freshClone('22222222-2222-4222-8222-222222222221');
  sh(dir, ['checkout', '-q', '-B', 'preview/f1', 'origin/main']);
  sh(dir, ['push', '-q', 'origin', 'preview/f1']);
  const newMain = advanceMain('f1.txt', 'moved\n');
  sh(dir, ['fetch', '-q', 'origin']);
  assert.equal(await g.freshenPreviewBranch({ dir, branch: 'preview/f1' }), 'reset');
  assert.equal(sh(dir, ['rev-parse', 'HEAD']), newMain);
  assert.equal(sh(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'preview/f1');
  assert.equal(existsSync(join(dir, 'f1.txt')), true);
  assert.equal(sh(origin, ['rev-parse', 'preview/f1']), newMain);
});

test('freshenPreviewBranch: session edits are rebased onto the newer origin/main and kept', async () => {
  const dir = freshClone('22222222-2222-4222-8222-222222222222');
  sh(dir, ['checkout', '-q', '-B', 'preview/f2', 'origin/main']);
  writeFileSync(join(dir, 'edit.txt'), 'session edit\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'AI session edit: hero']);
  sh(dir, ['push', '-q', 'origin', 'preview/f2']);
  const newMain = advanceMain('f2.txt', 'moved again\n');
  sh(dir, ['fetch', '-q', 'origin']);
  assert.equal(await g.freshenPreviewBranch({ dir, branch: 'preview/f2' }), 'rebased');
  assert.equal(sh(dir, ['rev-parse', 'HEAD~1']), newMain, 'rebased on top of the new main');
  assert.equal(readFileSync(join(dir, 'edit.txt'), 'utf8'), 'session edit\n');
  assert.equal(existsSync(join(dir, 'f2.txt')), true);
  assert.equal(sh(dir, ['log', '-1', '--format=%s']), 'AI session edit: hero');
  assert.equal(sh(origin, ['rev-parse', 'preview/f2']), sh(dir, ['rev-parse', 'HEAD']));
});

test('freshenPreviewBranch: a never-pushed branch is rewritten locally but not pushed', async () => {
  const dir = freshClone('22222222-2222-4222-8222-222222222223');
  sh(dir, ['checkout', '-q', '-B', 'preview/f3', 'origin/main']);
  const newMain = advanceMain('f3.txt', 'x\n');
  sh(dir, ['fetch', '-q', 'origin']);
  assert.equal(await g.freshenPreviewBranch({ dir, branch: 'preview/f3' }), 'reset');
  assert.equal(sh(dir, ['rev-parse', 'HEAD']), newMain);
  assert.equal(sh(origin, ['ls-remote', '--heads', origin, 'preview/f3']), '');
});

test('freshenPreviewBranch: conflicting edits leave the branch exactly as it was', async () => {
  const dir = freshClone('22222222-2222-4222-8222-222222222224');
  sh(dir, ['checkout', '-q', '-B', 'preview/f4', 'origin/main']);
  writeFileSync(join(dir, 'a.txt'), 'session version\n');
  sh(dir, ['add', '-A']);
  sh(dir, ['commit', '-qm', 'AI session edit: a']);
  const before = sh(dir, ['rev-parse', 'HEAD']);
  advanceMain('a.txt', 'production version\n');
  sh(dir, ['fetch', '-q', 'origin']);
  assert.equal(await g.freshenPreviewBranch({ dir, branch: 'preview/f4' }), 'conflict');
  assert.equal(sh(dir, ['rev-parse', 'HEAD']), before);
  assert.equal(sh(dir, ['rev-parse', '--abbrev-ref', 'HEAD']), 'preview/f4');
  assert.equal(sh(dir, ['status', '--porcelain']), '');
  assert.equal(readFileSync(join(dir, 'a.txt'), 'utf8'), 'session version\n');
});

test('freshenPreviewBranch: already on the latest main → fresh, nothing rewritten; named branches are skipped', async () => {
  const dir = freshClone('22222222-2222-4222-8222-222222222225');
  sh(dir, ['checkout', '-q', '-B', 'preview/f5', 'origin/main']);
  const head = sh(dir, ['rev-parse', 'HEAD']);
  assert.equal(await g.freshenPreviewBranch({ dir, branch: 'preview/f5' }), 'fresh');
  assert.equal(sh(dir, ['rev-parse', 'HEAD']), head);
  // A named branch behind main is what the owner asked to see: untouched.
  sh(dir, ['fetch', '-q', 'origin']);
  sh(dir, ['checkout', '-q', '-B', 'feature/redesign', 'origin/main~1']);
  assert.equal(await g.freshenPreviewBranch({ dir, branch: 'feature/redesign' }), 'skipped');
  assert.equal(sh(dir, ['rev-parse', 'HEAD']), sh(dir, ['rev-parse', 'origin/main~1']));
});
