import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtemp, mkdir, writeFile } from 'fs/promises';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  bareSkillRequest,
  buildSkillBlock,
  loadSkill,
  parseSkillInvocation,
  parseUploadsDir,
  scrubSkillJargon,
} from './skills';

test('bareSkillRequest tells the model to ask before touching files', () => {
  assert.match(bareSkillRequest('add-page'), /Do not read or change any file yet/);
});

test('scrubSkillJargon strips the skill token, "using the … skill" and backticks', () => {
  assert.equal(
    scrubSkillJargon(
      "I can help you build the new page (`/bathroom-remodeling`) using the `/add-page` skill. Shall we create it now?",
      'add-page'
    ),
    'I can help you build the new page (/bathroom-remodeling). Shall we create it now?'
  );
  assert.equal(scrubSkillJargon('Done with /manage-faqs .', 'manage-faqs'), 'Done.');
  assert.equal(scrubSkillJargon('I updated `site.ts` for you!', null), 'I updated site.ts for you!');
});

test('parseSkillInvocation reads /name and the rest of the message', () => {
  assert.deepEqual(parseSkillInvocation('/add-page Careers page'), {
    name: 'add-page',
    rest: 'Careers page',
  });
  assert.deepEqual(parseSkillInvocation('  /Manage-FAQs  '), { name: 'manage-faqs', rest: '' });
  assert.deepEqual(parseSkillInvocation('/seo_setup\nline two'), {
    name: 'seo_setup',
    rest: 'line two',
  });
});

test('parseSkillInvocation ignores ordinary messages and paths', () => {
  assert.equal(parseSkillInvocation('change the headline'), null);
  assert.equal(parseSkillInvocation('see /about page'), null);
  assert.equal(parseSkillInvocation('/images/x.png is broken'), null);
  assert.equal(parseSkillInvocation('/'), null);
});

// DELIBERATE CHANGE (root-only sites): app-folder override removed; the
// app-folder skill lookups (`only-app`, app shadowed by root) were dropped.
test('loadSkill reads SKILL.md without frontmatter from the repo root', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-skill-'));
  await mkdir(join(dir, '.claude/skills/add-page'), { recursive: true });
  await mkdir(join(dir, '.gemini/skills/gem'), { recursive: true });
  await writeFile(
    join(dir, '.claude/skills/add-page/SKILL.md'),
    '---\nname: add-page\ndescription: Adds a page\n---\n\n# Root version\nDo X.'
  );
  await writeFile(join(dir, '.gemini/skills/gem/SKILL.md'), 'Gemini-only skill');
  assert.deepEqual(await loadSkill(dir, 'add-page'), {
    name: 'add-page',
    body: '# Root version\nDo X.',
    dir: '.claude/skills/add-page',
  });
  assert.deepEqual(await loadSkill(dir, 'gem'), {
    name: 'gem',
    body: 'Gemini-only skill',
    dir: '.gemini/skills/gem',
  });
  assert.equal(await loadSkill(dir, 'missing'), null);
  assert.equal(await loadSkill(dir, '../etc'), null);
});

// 2026-12-05: the "override the general editing limits" precedence note went
// with the limits themselves; the skill is still followed exactly.
test('buildSkillBlock wraps the body with the invocation and follow-exactly note', () => {
  const skill = { name: 'add-page', body: 'Do X.', dir: '.gemini/skills/add-page' };
  const block = buildSkillBlock(skill, 'Careers');
  assert.match(block, /invoked the skill `\/add-page` with: "Careers"/);
  assert.match(block, /Follow the skill instructions below exactly; they were written by this site's developer for this repo\./);
  assert.doesNotMatch(block, /editing limits/);
  assert.match(block, /relative to the skill's own folder \(`\.gemini\/skills\/add-page\/`\)/);
  assert.match(block, /--- skill: add-page ---\nDo X\.\n--- end of skill ---/);
  // 2026-10-19: wording tightened to drop "friendly"/greeting (terse replies).
  assert.match(block, /the website editor talking to the person who runs this site/);
  assert.match(block, /No greeting or preamble — lead with the answer/);
  assert.match(block, /Never say "the site owner", "invoked", "skill"/);
  assert.doesNotMatch(buildSkillBlock({ ...skill, name: 'x' }, ''), /with:/);
});

// ---------------------------------------------------------------------------
// Catalog (hub "/" menu)
// ---------------------------------------------------------------------------

import { listSkills, parseSkillFrontmatter, scanSkillsDir } from './skills';

test('parseSkillFrontmatter reads name + description, stripping quotes', () => {
  assert.deepEqual(
    parseSkillFrontmatter('---\nname: add-page\ndescription: "Adds a page"\nextra: ignored\n---\n# Body'),
    { name: 'add-page', description: 'Adds a page' }
  );
  assert.deepEqual(parseSkillFrontmatter("---\nname: 'x'\n---"), { name: 'x', description: '' });
});

test('parseSkillFrontmatter rejects files without frontmatter or without a name', () => {
  assert.equal(parseSkillFrontmatter('# Just a heading\nname: nope'), null);
  assert.equal(parseSkillFrontmatter('---\ndescription: only\n---'), null);
  assert.equal(parseSkillFrontmatter(''), null);
  // Frontmatter must open on the very first line.
  assert.equal(parseSkillFrontmatter('\n---\nname: x\n---'), null);
});

test('scanSkillsDir lists valid skills only; missing dir and bad entries are skipped', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-skillcat-'));
  await mkdir(join(dir, '.claude/skills/b-skill'), { recursive: true });
  await mkdir(join(dir, '.claude/skills/a-skill'), { recursive: true });
  await mkdir(join(dir, '.claude/skills/no-md'), { recursive: true });
  await mkdir(join(dir, '.claude/skills/bad-md'), { recursive: true });
  await writeFile(join(dir, '.claude/skills/b-skill/SKILL.md'), '---\nname: b-skill\ndescription: B\n---');
  await writeFile(join(dir, '.claude/skills/a-skill/SKILL.md'), '---\nname: a-skill\ndescription: A\n---');
  await writeFile(join(dir, '.claude/skills/bad-md/SKILL.md'), 'no frontmatter');
  await writeFile(join(dir, '.claude/skills/stray-file'), 'x');
  const found = await scanSkillsDir(dir);
  assert.deepEqual(
    found.sort((a, b) => a.name.localeCompare(b.name)),
    [{ name: 'a-skill', description: 'A' }, { name: 'b-skill', description: 'B' }]
  );
  assert.deepEqual(await scanSkillsDir(join(dir, 'nope')), []);
});

// DELIBERATE CHANGE (root-only sites): app-folder override removed; listSkills
// no longer merges a subfolder's skills, so only the root-only case remains.
test('listSkills lists root skills sorted by name', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-skilllist-'));
  for (const [base, name, desc] of [
    [join(dir, 'site'), 'zeta', 'app zeta'],
    [dir, 'shared', 'root shared'],
    [dir, 'alpha', 'root alpha'],
  ]) {
    await mkdir(join(base, '.claude/skills', name), { recursive: true });
    await writeFile(join(base, '.claude/skills', name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---`);
  }
  // A subfolder's skills are never picked up.
  assert.deepEqual(await listSkills(dir), [
    { name: 'alpha', description: 'root alpha' },
    { name: 'shared', description: 'root shared' },
  ]);
});

// ------------------------------------------------- skill carry-over (2026-10-18)

test('carrySkillFromPrevious: details after a bare /skill inherit that skill', async () => {
  const { carrySkillFromPrevious } = await import('./skills');
  assert.deepEqual(
    carrySkillFromPrevious('/manage-resources', 'New\n\ntitle: Maria Rosario Lazzati Niada Scholarship'),
    { name: 'manage-resources', rest: 'New\n\ntitle: Maria Rosario Lazzati Niada Scholarship' }
  );
  assert.deepEqual(carrySkillFromPrevious('  /Manage-Team  ', 'add Sara F'), {
    name: 'manage-team',
    rest: 'add Sara F',
  });
});

test('carrySkillFromPrevious: a previous invocation WITH details does not re-arm', async () => {
  const { carrySkillFromPrevious } = await import('./skills');
  assert.equal(carrySkillFromPrevious('/manage-team add Sara F', 'thanks, now the hero'), null);
});

test('carrySkillFromPrevious: an explicit new /skill, a plain previous message, or empty input → null', async () => {
  const { carrySkillFromPrevious } = await import('./skills');
  assert.equal(carrySkillFromPrevious('/manage-team', '/manage-partners reorder'), null);
  assert.equal(carrySkillFromPrevious('change the heading', 'and the subheading'), null);
  assert.equal(carrySkillFromPrevious(null, 'hello'), null);
  assert.equal(carrySkillFromPrevious('/manage-team', '   '), null);
});

test('parseUploadsDir reads a safe repo-relative uploads folder from the frontmatter', () => {
  const fm = (line: string) => `---\nname: x\ndescription: y\n${line}\n---\nBody`;
  assert.equal(parseUploadsDir(fm('uploads: src/assets/promotions')), 'src/assets/promotions');
  assert.equal(parseUploadsDir(fm('uploads: "./src/assets/work/"')), 'src/assets/work');
  assert.equal(parseUploadsDir(fm('uploads: public/images/team')), 'public/images/team');
  assert.equal(parseUploadsDir('---\nname: x\n---\nuploads: src/assets'), undefined); // body, not frontmatter
  for (const bad of ['/etc', '../outside', 'src/../..', '.git/hooks', 'node_modules/x', 'src\\assets', 'src/a b', '']) {
    assert.equal(parseUploadsDir(fm(`uploads: ${bad}`)), undefined, bad);
  }
});

test('loadSkill exposes the uploads folder only when the frontmatter sets one', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'cp-skill-up-'));
  await mkdir(join(dir, '.claude/skills/manage-promotion'), { recursive: true });
  await writeFile(
    join(dir, '.claude/skills/manage-promotion/SKILL.md'),
    '---\nname: manage-promotion\ndescription: Promo\nuploads: src/assets/promotions\n---\nDo X.'
  );
  assert.deepEqual(await loadSkill(dir, 'manage-promotion'), {
    name: 'manage-promotion',
    body: 'Do X.',
    dir: '.claude/skills/manage-promotion',
    uploads: 'src/assets/promotions',
  });
});
