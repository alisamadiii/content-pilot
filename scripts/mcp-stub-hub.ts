import 'dotenv/config';
import { createServer } from 'http';
import { isLiveExpiry, nowSeconds, openHmacToken, signHmacToken } from '../src/lib/hmac-token';

/**
 * A stand-in for the Client Hub's three MCP endpoints, for local testing of
 * the connector without the Portfolio repo running:
 *   GET  /mcp/authorize?return_to&state  → auto-consents and redirects back with a signed grant
 *   POST /api/pilot/mcp/projects         → the project list for the user (STUB_PROJECTS json)
 *   POST /api/pilot/mcp/publish          → runs pilot's publish + close with the api key
 *
 * Usage:
 *   HUB_URL=http://127.0.0.1:3999 and HUB_API_URL=http://127.0.0.1:3999 in pilot's .env, then
 *   CONTENT_PILOT_API_KEY=cp_… STUB_PROJECTS='[{"id":"<uuid>","name":"Demo","owner":"upload","repo":"demo","source":"upload"}]' \
 *     pnpm exec tsx scripts/mcp-stub-hub.ts
 */
const PORT = Number(process.env.STUB_HUB_PORT) || 3999;
const PILOT = (process.env.MCP_PUBLIC_URL || process.env.BETTER_AUTH_URL || 'http://localhost:3010').replace(/\/+$/, '');
const SECRET = process.env.EDIT_TOKEN_SECRET;
const API_KEY = process.env.CONTENT_PILOT_API_KEY;
const USER = { sub: process.env.STUB_SUB || 'hub-user-1', email: 'owner@example.com', name: 'Demo Owner' };
const PROJECTS = JSON.parse(
  process.env.STUB_PROJECTS ||
    '[{"id":"5e5e5e5e-0000-4000-8000-00000000d3e0","name":"Sunny Side Plumbing","owner":"upload","repo":"sunny-side-plumbing","source":"upload","canPublish":true}]'
);
if (!SECRET) throw new Error('EDIT_TOKEN_SECRET is required');

const readJson = (req: import('http').IncomingMessage) =>
  new Promise<Record<string, unknown>>((resolve) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        resolve({});
      }
    });
  });

const bearerSub = (req: import('http').IncomingMessage): string | null => {
  const m = /^Bearer\s+(.+)$/i.exec(req.headers.authorization ?? '');
  const payload = openHmacToken(m?.[1] ?? null, SECRET) as { scope?: string; sub?: string; exp?: number } | null;
  if (!payload || payload.scope !== 'mcp-hub' || typeof payload.sub !== 'string' || !isLiveExpiry(payload.exp)) return null;
  return payload.sub;
};

const pilot = async (path: string, body: unknown) => {
  const res = await fetch(`${PILOT}${path}`, {
    method: 'POST',
    headers: { 'x-api-key': API_KEY ?? '', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json().catch(() => null)) as Record<string, unknown> | null };
};

createServer(async (req, res) => {
  const url = new URL(req.url ?? '/', `http://127.0.0.1:${PORT}`);
  const json = (status: number, body: unknown) => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  console.log(`[stub-hub] ${req.method} ${url.pathname}`);

  if (req.method === 'GET' && url.pathname === '/mcp/authorize') {
    const returnTo = url.searchParams.get('return_to') ?? '';
    const state = url.searchParams.get('state') ?? '';
    if (!returnTo.startsWith(`${PILOT}/mcp/oauth/callback`)) return json(400, { error: 'bad return_to' });
    if (url.searchParams.get('deny')) {
      res.writeHead(302, { location: `${returnTo}?state=${encodeURIComponent(state)}&error=access_denied` });
      return res.end();
    }
    // STUB_GRANT_PROJECT_IDS=uuid,uuid simulates the consent-page checkboxes.
    const allow = (process.env.STUB_GRANT_PROJECT_IDS || '').split(',').map((s) => s.trim()).filter(Boolean);
    const grant = signHmacToken(
      { scope: 'mcp-grant', ...USER, nonce: state, exp: nowSeconds() + 300, ...(allow.length ? { projectIds: allow } : {}) },
      SECRET
    );
    res.writeHead(302, {
      location: `${returnTo}?state=${encodeURIComponent(state)}&grant=${encodeURIComponent(grant)}`,
    });
    return res.end();
  }

  if (req.method === 'POST' && url.pathname === '/api/pilot/mcp/projects') {
    const sub = bearerSub(req);
    if (!sub) return json(401, { error: 'unauthorized' });
    return json(200, {
      projects: sub === USER.sub ? PROJECTS : [],
      // Mirrors the hub: visible websites the connector leaves out, with the reason.
      excluded:
        sub === USER.sub
          ? []
          : [{ id: '99999999-9999-4999-8999-999999999999', name: 'dad-portfolio', reason: 'plan', plan: 'Free' }],
    });
  }

  if (req.method === 'POST' && url.pathname === '/api/pilot/mcp/publish') {
    const sub = bearerSub(req);
    if (!sub) return json(401, { error: 'unauthorized' });
    const body = await readJson(req);
    const project = PROJECTS.find((p: { id: string }) => p.id === body.projectId);
    if (!project) return json(403, { error: 'No access to this project.', code: 'forbidden' });
    if (!API_KEY) return json(500, { error: 'stub hub has no CONTENT_PILOT_API_KEY' });
    const published = await pilot(`/api/v1/sessions/${body.sessionId}`, { action: 'publish' });
    if (published.status === 409) {
      const code = published.json?.error === 'merge_conflict' ? 'merge_conflict' : 'busy';
      return json(409, { error: String(published.json?.error ?? 'busy'), code });
    }
    if (published.status !== 200) return json(502, { error: `pilot publish failed (${published.status})` });
    await pilot(`/api/v1/sessions/${body.sessionId}`, { action: 'close', reason: 'published' });
    return json(200, { merged: Boolean(published.json?.changed), sha: published.json?.sha ?? null, netlify: null });
  }

  json(404, { error: 'not found' });
}).listen(PORT, '127.0.0.1', () => {
  console.log(`[stub-hub] listening on http://127.0.0.1:${PORT} for pilot ${PILOT}; user ${USER.sub}, ${PROJECTS.length} project(s)`);
});
