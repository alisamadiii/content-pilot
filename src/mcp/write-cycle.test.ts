import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { changedFiles, discardChanges, git } from '../worker/git';
import { probePathsFor, runWriteCycle, type WriteCycleDeps } from './write-cycle';

const makeRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-write-'));
  const run = (args: string[]) => execFileSync('git', args, { cwd: dir });
  run(['init', '-q', '-b', 'main']);
  writeFileSync(join(dir, 'index.html'), '<h1>Hi</h1>\n');
  writeFileSync(join(dir, 'data.json'), '{"a":1}\n');
  run(['add', '-A']);
  run(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init']);
  run(['checkout', '-qb', 'preview/abc']);
  return dir;
};

// Local commit without the real push path (no origin → commitAndPush already
// skips pushing; we still stub it to keep the test independent of env identity).
const localCommit: WriteCycleDeps['commitAndPush'] = async ({ dir, message }) => {
  await git(dir, ['add', '-A']);
  await git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-m', message]);
  return git(dir, ['rev-parse', 'HEAD']);
};

const depsWith = (verify: WriteCycleDeps['verifyChanges']): WriteCycleDeps => ({
  changedFiles,
  discardChanges,
  commitAndPush: localCommit,
  verifyChanges: verify,
});

test('a verified write becomes one commit and leaves the tree clean', async () => {
  const dir = makeRepo();
  const probed: string[] = [];
  const outcome = await runWriteCycle(
    {
      dir,
      branch: 'preview/abc',
      author: null,
      port: 4100,
      routes: new Map([['/', 'index.html']]),
      commitMessage: 'MCP edit: headline',
      apply: () => writeFileSync(join(dir, 'index.html'), '<h1>Hello</h1>\n'),
    },
    depsWith(async (_dir, _port, _changed, page) => {
      probed.push(page);
      return null;
    })
  );
  assert.ok(outcome.ok && outcome.sha);
  assert.deepEqual(outcome.changedFiles, ['index.html']);
  assert.deepEqual(probed, ['/']);
  assert.deepEqual(await changedFiles(dir), []);
  assert.equal(await git(dir, ['log', '-1', '--format=%s']), 'MCP edit: headline');
});

test('a write that breaks the preview is discarded, nothing committed', async () => {
  const dir = makeRepo();
  const before = await git(dir, ['rev-parse', 'HEAD']);
  const outcome = await runWriteCycle(
    {
      dir,
      branch: 'preview/abc',
      author: null,
      port: 4100,
      routes: null,
      commitMessage: 'MCP edit: break it',
      apply: () => writeFileSync(join(dir, 'data.json'), '{"a":1,}\n'),
    },
    depsWith(async () => 'GET / now returns 500. Dev server error: Unexpected token')
  );
  assert.equal(outcome.ok, false);
  assert.match(!outcome.ok ? outcome.error : '', /discarded.*500/);
  assert.deepEqual(await changedFiles(dir), []);
  assert.equal(await git(dir, ['rev-parse', 'HEAD']), before);
  assert.equal(await git(dir, ['show', 'HEAD:data.json']), '{"a":1}');
});

test('touching a protected file is discarded even when apply succeeds', async () => {
  const dir = makeRepo();
  const outcome = await runWriteCycle(
    {
      dir,
      branch: 'preview/abc',
      author: null,
      port: null,
      routes: null,
      commitMessage: 'MCP edit: deps',
      apply: () => writeFileSync(join(dir, 'package.json'), '{}\n'),
    },
    depsWith(async () => null)
  );
  assert.equal(outcome.ok, false);
  assert.match(!outcome.ok ? outcome.error : '', /package\.json/);
  assert.deepEqual(await changedFiles(dir), []);
});

test('a no-op write commits nothing and reports no files', async () => {
  const dir = makeRepo();
  const outcome = await runWriteCycle(
    {
      dir,
      branch: 'preview/abc',
      author: null,
      port: 4100,
      routes: null,
      commitMessage: 'MCP edit: same',
      apply: () => writeFileSync(join(dir, 'index.html'), '<h1>Hi</h1>\n'),
    },
    depsWith(async () => null)
  );
  assert.deepEqual(outcome, { ok: true, sha: null, changedFiles: [] });
});

test('an apply error discards and reports', async () => {
  const dir = makeRepo();
  const outcome = await runWriteCycle(
    {
      dir,
      branch: 'preview/abc',
      author: null,
      port: null,
      routes: null,
      commitMessage: 'x',
      apply: () => {
        writeFileSync(join(dir, 'index.html'), 'half\n');
        throw new Error('find text not found');
      },
    },
    depsWith(async () => null)
  );
  assert.deepEqual(outcome, { ok: false, error: 'find text not found', changedFiles: [] });
  assert.deepEqual(await changedFiles(dir), []);
});

test('probePathsFor picks touched routes (capped) and always ends with /', () => {
  const routes = new Map([
    ['/', 'src/pages/index.astro'],
    ['/about', 'src/pages/about.astro'],
    ['/blog/[slug]', 'src/pages/blog/[slug].astro'],
    ['/a', 'a.astro'],
    ['/b', 'b.astro'],
    ['/c', 'c.astro'],
    ['/d', 'd.astro'],
  ]);
  assert.deepEqual(probePathsFor(routes, ['src/pages/about.astro', 'src/components/Nav.astro']), ['/about', '/']);
  assert.deepEqual(probePathsFor(routes, ['src/pages/blog/[slug].astro']), ['/']);
  assert.deepEqual(probePathsFor(routes, ['a.astro', 'b.astro', 'c.astro', 'd.astro']), ['/a', '/b', '/c', '/']);
  assert.deepEqual(probePathsFor(null, ['x']), ['/']);
});
