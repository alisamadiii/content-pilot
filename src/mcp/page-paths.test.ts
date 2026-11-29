import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isPageRoutePath } from './page-paths';

test('isPageRoutePath: routing folders and app-router pages', () => {
  assert.equal(isPageRoutePath('src/pages/about.astro'), true);
  assert.equal(isPageRoutePath('src/pages/blog/[slug].astro'), true);
  assert.equal(isPageRoutePath('pages/contact.tsx'), true);
  assert.equal(isPageRoutePath('src/routes/+page.svelte'), true);
  assert.equal(isPageRoutePath('app/about/page.tsx'), true);
  assert.equal(isPageRoutePath('src/app/page.tsx'), true);
  assert.equal(isPageRoutePath('app/api/hello/route.ts'), true);
  assert.equal(isPageRoutePath('./src/pages/new.astro'), true);
});

test('isPageRoutePath: components, data and assets are not pages', () => {
  assert.equal(isPageRoutePath('src/components/Hero.astro'), false);
  assert.equal(isPageRoutePath('app/about/hero.tsx'), false);
  assert.equal(isPageRoutePath('_pages.json'), false);
  assert.equal(isPageRoutePath('_collections/team.json'), false);
  assert.equal(isPageRoutePath('public/images/pages/a.webp'), false);
  assert.equal(isPageRoutePath('src/styles/pages.css'), false);
});
