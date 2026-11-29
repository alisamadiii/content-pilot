import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openHmacToken } from '../lib/hmac-token';
import { fetchHubProjects, HubError, hubPublish, isHubConfigured, signHubToken } from './hub-client';

// Pilot → hub contract (Portfolio apps/api /api/pilot/mcp/*), with a fake fetch.

process.env.EDIT_TOKEN_SECRET = 'test-secret';
process.env.HUB_URL = 'https://app.example.com';
process.env.HUB_API_URL = 'https://api.example.com/';

const P1 = '11111111-1111-4111-8111-111111111111';

const fakeFetch = (handler: (url: string, init: RequestInit) => { status: number; body: unknown }) => {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init: init ?? {} });
    const { status, body } = handler(url, init ?? {});
    return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { fetchImpl, calls };
};

test('signHubToken mints a short-lived mcp-hub token the hub can verify', () => {
  const token = signHubToken('user_1', 60);
  const payload = openHmacToken(token, 'test-secret') as { scope: string; sub: string; exp: number };
  assert.equal(payload.scope, 'mcp-hub');
  assert.equal(payload.sub, 'user_1');
  const now = Math.floor(Date.now() / 1000);
  assert.ok(payload.exp > now && payload.exp <= now + 60);
  assert.equal(openHmacToken(token, 'other'), null);
});

test('isHubConfigured needs the web origin, the API origin and the secret', () => {
  assert.equal(isHubConfigured(), true);
  const saved = process.env.HUB_URL;
  delete process.env.HUB_URL;
  assert.equal(isHubConfigured(), false);
  process.env.HUB_URL = saved;
});

test('fetchHubProjects posts to the API origin with a bearer and validates the shape', async () => {
  const { fetchImpl, calls } = fakeFetch(() => ({
    status: 200,
    body: {
      projects: [
        { id: P1, name: 'Site', owner: 'o', repo: 'r', source: 'upload', canPublish: true, websiteUrl: 'https://site.example' },
      ],
    },
  }));
  const projects = await fetchHubProjects('user_1', fetchImpl);
  assert.equal(projects.length, 1);
  assert.equal(projects[0].id, P1);
  assert.equal(calls[0].url, 'https://api.example.com/api/pilot/mcp/projects');
  assert.equal(calls[0].init.method, 'POST');
  assert.match(String(new Headers(calls[0].init.headers).get('authorization')), /^Bearer .+\..+$/);
});

test('fetchHubProjects rejects bad shapes and non-200s with a HubError', async () => {
  await assert.rejects(
    fetchHubProjects('u', fakeFetch(() => ({ status: 200, body: { projects: [{ id: 'nope' }] } })).fetchImpl),
    (e: unknown) => e instanceof HubError && /unexpected project list/.test(e.message)
  );
  await assert.rejects(
    fetchHubProjects('u', fakeFetch(() => ({ status: 401, body: { error: 'Unauthorized.' } })).fetchImpl),
    (e: unknown) => e instanceof HubError && e.status === 401 && e.message === 'Unauthorized.'
  );
});

test('hubPublish maps success and the hub error codes pilot relays to the model', async () => {
  const ok = await hubPublish('u', { projectId: P1, sessionId: 'abc' }, fakeFetch((_u, init) => {
    assert.deepEqual(JSON.parse(String(init.body)), { projectId: P1, sessionId: 'abc' });
    return { status: 200, body: { merged: true, sha: 'deadbeef', netlify: 'deploying' } };
  }).fetchImpl);
  assert.deepEqual(ok, { ok: true, merged: true, sha: 'deadbeef', netlify: 'deploying' });

  const refused = await hubPublish('u', { projectId: P1, sessionId: 'abc' }, fakeFetch(() => ({
    status: 409,
    body: { error: 'Connect Netlify to host your website.', code: 'needs_netlify' },
  })).fetchImpl);
  assert.deepEqual(refused, { ok: false, code: 'needs_netlify', message: 'Connect Netlify to host your website.' });

  const unknown = await hubPublish('u', { projectId: P1, sessionId: 'abc' }, fakeFetch(() => ({ status: 502, body: null })).fetchImpl);
  assert.equal(unknown.ok, false);
  assert.equal(!unknown.ok && unknown.code, 'http_502');
});

test('an unreachable hub surfaces as a HubError the model can relay', async () => {
  const dead = (async () => {
    throw new Error('ECONNREFUSED');
  }) as unknown as typeof fetch;
  await assert.rejects(fetchHubProjects('u', dead), (e: unknown) => e instanceof HubError && e.code === 'hub_unreachable');
  const saved = process.env.HUB_API_URL;
  const savedWeb = process.env.HUB_URL;
  delete process.env.HUB_API_URL;
  delete process.env.HUB_URL;
  await assert.rejects(fetchHubProjects('u', dead), (e: unknown) => e instanceof HubError && e.code === 'not_configured');
  process.env.HUB_API_URL = saved;
  process.env.HUB_URL = savedWeb;
});
