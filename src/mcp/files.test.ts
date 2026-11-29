import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyEdits, globToRegExp, listFiles, readFileCapped, safeRepoPath, searchFiles } from './files';

const makeRepo = () => {
  const dir = mkdtempSync(join(tmpdir(), 'mcp-files-'));
  execFileSync('git', ['init', '-q'], { cwd: dir });
  mkdirSync(join(dir, 'src/pages'), { recursive: true });
  mkdirSync(join(dir, 'node_modules/x'), { recursive: true });
  writeFileSync(join(dir, 'src/pages/index.astro'), '<h1>Hello World</h1>\n<p>hello again</p>\n');
  writeFileSync(join(dir, 'src/pages/about.astro'), '<h1>About</h1>\n');
  writeFileSync(join(dir, '_site.json'), '{"name":"Acme"}\n');
  writeFileSync(join(dir, '.env'), 'SECRET=1\n');
  writeFileSync(join(dir, 'package.json'), '{}\n');
  writeFileSync(join(dir, 'node_modules/x/index.js'), 'module.exports = 1\n');
  writeFileSync(join(dir, '.gitignore'), 'node_modules\n.env\n');
  execFileSync('git', ['add', '-A'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'init'], { cwd: dir });
  return dir;
};

test('safeRepoPath rejects escapes, .git and protected files', () => {
  const dir = makeRepo();
  assert.deepEqual(safeRepoPath(dir, 'src/pages/index.astro'), { ok: true, path: 'src/pages/index.astro' });
  assert.equal(safeRepoPath(dir, '../etc/passwd').ok, false);
  assert.equal(safeRepoPath(dir, '/etc/passwd').ok, false);
  assert.equal(safeRepoPath(dir, '.git/config').ok, false);
  assert.equal(safeRepoPath(dir, '.env').ok, false);
  assert.equal(safeRepoPath(dir, 'package.json').ok, false);
  assert.equal(safeRepoPath(dir, 'node_modules/x/index.js').ok, false);
  assert.equal(safeRepoPath(dir, '').ok, false);
});

test('listFiles respects gitignore, hides protected files, filters by dir and glob', async () => {
  const dir = makeRepo();
  writeFileSync(join(dir, 'src/pages/new.astro'), 'untracked\n');
  const all = await listFiles(dir);
  const paths = all.files.map((f) => f.path);
  assert.ok(paths.includes('src/pages/index.astro'));
  assert.ok(paths.includes('src/pages/new.astro'), 'untracked files are listed');
  assert.ok(!paths.includes('.env'));
  assert.ok(!paths.includes('package.json'));
  assert.ok(!paths.some((p) => p.startsWith('node_modules/')));
  const scoped = await listFiles(dir, { dir: 'src/pages', glob: '*.astro', limit: 2 });
  assert.equal(scoped.files.length, 2);
  assert.equal(scoped.truncated, true);
  assert.deepEqual((await listFiles(dir, { glob: '**/about.astro' })).files.map((f) => f.path), ['src/pages/about.astro']);
  await assert.rejects(listFiles(dir, { dir: '../' }));
});

test('globToRegExp handles ** and *', () => {
  assert.equal(globToRegExp('**/*.astro').test('src/pages/index.astro'), true);
  assert.equal(globToRegExp('**/*.astro').test('index.astro'), true);
  assert.equal(globToRegExp('*.astro').test('src/pages/index.astro'), false);
  assert.equal(globToRegExp('src/**').test('src/a/b/c.ts'), true);
});

test('readFileCapped reads ranges, refuses binaries and protected paths', async () => {
  const dir = makeRepo();
  const whole = await readFileCapped(dir, 'src/pages/index.astro');
  assert.ok(whole.ok && whole.content.startsWith('<h1>Hello World</h1>') && whole.totalLines === 3);
  const range = await readFileCapped(dir, 'src/pages/index.astro', { startLine: 2, endLine: 2 });
  assert.ok(range.ok && range.content === '<p>hello again</p>' && range.truncated);
  assert.equal((await readFileCapped(dir, '.env')).ok, false);
  assert.equal((await readFileCapped(dir, 'logo.png')).ok, false);
  assert.equal((await readFileCapped(dir, 'missing.astro')).ok, false);
  assert.equal((await readFileCapped(dir, 'src')).ok, false);
});

test('searchFiles is literal, case-insensitive, scoped and silent on no match', async () => {
  const dir = makeRepo();
  const hits = await searchFiles(dir, 'hello');
  assert.deepEqual(
    hits.hits.map((h) => `${h.path}:${h.line}`),
    ['src/pages/index.astro:1', 'src/pages/index.astro:2']
  );
  assert.deepEqual((await searchFiles(dir, 'nothing-here')).hits, []);
  assert.equal((await searchFiles(dir, 'SECRET')).hits.length, 0, 'ignored .env never matches');
  const scoped = await searchFiles(dir, 'h1', { include: ['src/pages/about.astro'] });
  assert.deepEqual(scoped.hits.map((h) => h.path), ['src/pages/about.astro']);
  const capped = await searchFiles(dir, 'hello', { maxResults: 1 });
  assert.equal(capped.hits.length, 1);
  assert.equal(capped.truncated, true);
});

test('applyEdits requires unique matches unless replaceAll', () => {
  const text = 'a b a c';
  assert.deepEqual(applyEdits(text, [{ find: 'b', replace: 'B' }]), { ok: true, text: 'a B a c', applied: 1 });
  assert.equal(applyEdits(text, [{ find: 'a', replace: 'A' }]).ok, false);
  assert.deepEqual(applyEdits(text, [{ find: 'a', replace: 'A', replaceAll: true }]), {
    ok: true,
    text: 'A b A c',
    applied: 2,
  });
  assert.equal(applyEdits(text, [{ find: 'zzz', replace: 'y' }]).ok, false);
  assert.equal(applyEdits(text, [{ find: '', replace: 'y' }]).ok, false);
  // `$` in replacement text is literal.
  assert.deepEqual(applyEdits('price: X', [{ find: 'X', replace: '$1.00' }]), {
    ok: true,
    text: 'price: $1.00',
    applied: 1,
  });
});
