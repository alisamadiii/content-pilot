import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GrantProject, McpAuthContext } from '../auth-context';
import { HubError } from '../hub-client';

// The three ways "no websites" can happen must read differently to the model:
// hub down (an error), websites exist but are excluded (reasons), nothing
// linked (sign in with the owner email). Also: the stored snapshot is only a
// fallback, and the consent allowlist still applies to fresh hub lists.
process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';
process.env.EDIT_TOKEN_SECRET ||= 'test-secret';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const site = (id: string, name: string): GrantProject => ({
  id,
  name,
  owner: 'uploads',
  repo: name,
  source: 'upload',
  canPublish: true,
});

const ctxWith = (over: Partial<McpAuthContext> = {}): McpAuthContext => ({
  token: 't',
  grantId: 7,
  clientId: 'c',
  clientName: 'Claude',
  sub: 'user_1',
  email: 'client@example.com',
  projects: [],
  allowedProjectIds: null,
  scopes: [],
  expiresAt: 0,
  ...over,
});

const load = () => import('./projects');
const textOf = (result: { content: Array<{ type: string; text?: string }> }) => result.content[0]?.text ?? '';

const deps = (fetch: (sub: string) => Promise<{ projects: GrantProject[]; excluded: any[] }>) => {
  const persisted: Array<[number, GrantProject[]]> = [];
  return {
    deps: { fetch, persist: async (id: number, p: GrantProject[]) => void persisted.push([id, p]), configured: () => true },
    persisted,
  };
};

test('a fresh hub list replaces the snapshot and is persisted on the grant', async () => {
  const { refreshProjects } = await load();
  const ctx = ctxWith({ projects: [site(P2, 'old')] });
  const d = deps(async () => ({ projects: [site(P1, 'Shop')], excluded: [] }));
  const r = await refreshProjects(ctx, d.deps);
  assert.deepEqual(r.projects.map((p) => p.name), ['Shop']);
  assert.equal(r.stale, false);
  assert.equal(ctx.projects[0].id, P1, 'ctx sees the fresh list');
  assert.deepEqual(d.persisted.map(([id, p]) => [id, p.length]), [[7, 1]]);
});

test('the consent allowlist still filters a fresh hub list, and the drop is counted', async () => {
  const { refreshProjects, emptyProjectsResult } = await load();
  const ctx = ctxWith({ allowedProjectIds: [P2] });
  const r = await refreshProjects(ctx, deps(async () => ({ projects: [site(P1, 'Shop')], excluded: [] })).deps);
  assert.equal(r.projects.length, 0);
  assert.equal(r.allowlistDropped, 1);
  const result = emptyProjectsResult(r, ctx.email);
  assert.equal(result.isError, undefined);
  assert.match(textOf(result), /chose not to share any of the 1 website/);
  assert.equal(result.structuredContent?.reason, 'allowlist');
});

test('hub down: the snapshot is used, and with an empty snapshot the model gets an error, not "no websites"', async () => {
  const { refreshProjects, emptyProjectsResult } = await load();
  const errors: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void errors.push(args);
  try {
    const kept = ctxWith({ projects: [site(P1, 'Shop')] });
    const r1 = await refreshProjects(kept, deps(async () => { throw new HubError('Unauthorized.', 'hub_error', 401); }).deps);
    assert.equal(r1.stale, true);
    assert.equal(r1.error, 'Unauthorized. (HTTP 401)');
    assert.deepEqual(r1.projects.map((p) => p.name), ['Shop'], 'snapshot survives');

    const empty = ctxWith();
    const r2 = await refreshProjects(empty, deps(async () => { throw new HubError('The Client Hub did not respond (fetch failed).', 'hub_unreachable'); }).deps);
    const result = emptyProjectsResult(r2, empty.email);
    assert.equal(result.isError, true);
    assert.match(textOf(result), /Could not load the user's websites from the Client Hub: The Client Hub did not respond/);
    assert.match(textOf(result), /connection problem, not an empty account/);
    assert.equal(result.structuredContent?.reason, 'hub_unavailable');
  } finally {
    console.error = original;
  }
  assert.equal(errors.length, 2, 'both failures logged for the operator');
});

test('websites exist but are excluded: each one is named with its reason', async () => {
  const { refreshProjects, emptyProjectsResult } = await load();
  const ctx = ctxWith();
  const r = await refreshProjects(
    ctx,
    deps(async () => ({
      projects: [],
      excluded: [
        { id: P1, name: 'dad-portfolio', reason: 'plan', plan: 'Free' },
        { id: P2, name: 'Shop', reason: 'role', plan: '' },
      ],
    })).deps
  );
  const result = emptyProjectsResult(r, ctx.email);
  assert.equal(result.isError, undefined);
  const text = textOf(result);
  assert.match(text, /has 2 websites, but none can be edited/);
  assert.match(text, /- dad-portfolio: AI editing isn't included in its Free plan/);
  assert.match(text, /- Shop: the user has view-only access/);
  assert.equal(result.structuredContent?.reason, 'excluded');
});

test('nothing linked at all: tell the user which account this is and what to do', async () => {
  const { refreshProjects, emptyProjectsResult } = await load();
  const ctx = ctxWith();
  const r = await refreshProjects(ctx, deps(async () => ({ projects: [], excluded: [] })).deps);
  const result = emptyProjectsResult(r, ctx.email);
  assert.match(textOf(result), /account \(client@example\.com\) isn't linked to any website/);
  assert.match(textOf(result), /sign in to the Client Hub with the email that owns the website/);
  assert.equal(result.structuredContent?.reason, 'not_linked');
});

test('an unconfigured hub is reported as such', async () => {
  const { refreshProjects, emptyProjectsResult } = await load();
  const ctx = ctxWith();
  const r = await refreshProjects(ctx, { fetch: async () => ({ projects: [], excluded: [] }), persist: async () => undefined, configured: () => false });
  assert.equal(r.stale, true);
  assert.match(textOf(emptyProjectsResult(r, null)), /HUB_URL \/ HUB_API_URL is not configured/);
});
