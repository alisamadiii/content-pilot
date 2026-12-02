import 'dotenv/config';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { request as httpRequest } from 'node:http';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';

/**
 * End-to-end check of the MCP connector against a running pilot (`pnpm dev` +
 * `pnpm preview`) and the stub hub (scripts/mcp-stub-hub.ts): OAuth discovery
 * → DCR → authorize bounce → code → tokens → refresh rotation, then every tool
 * through a real MCP client, verifying edits land in the live preview and
 * publish squashes into main. Exits non-zero on the first failed assertion.
 *
 *   pnpm exec tsx scripts/mcp-e2e.ts [projectId]
 *
 * Against the REAL hub (consent page needs a browser login) run it in two
 * halves: `E2E_MANUAL_AUTH=1` prints the authorize URL and writes the PKCE
 * state to .e2e-auth.json; open the URL in a signed-in browser, approve, and
 * copy the `code` from the final redirect; then `E2E_CODE=<code>` resumes with
 * the token exchange and the tool run. Set E2E_SKIP_PUBLISH=1 to stop before
 * publishing (e.g. when the project would really deploy).
 */
const PILOT = (process.env.MCP_PUBLIC_URL || 'http://localhost:3010').replace(/\/+$/, '');
const MCP = `${PILOT}/api/mcp`;
const PROJECT_ID = process.argv[2] || '5e5e5e5e-0000-4000-8000-00000000d3e0';
const REDIRECT = 'http://127.0.0.1:9/callback';

const step = (name: string) => console.log(`\n▶ ${name}`);
const pass = (msg: string) => console.log(`  ✓ ${msg}`);

const location = (res: Response) => {
  const value = res.headers.get('location');
  assert.ok(value, `expected a redirect, got ${res.status}`);
  return value;
};

/** http.request so the Host header can name the preview subdomain without DNS. */
const previewFetch = (previewUrl: string, path = '/') =>
  new Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }>((resolve, reject) => {
    const url = new URL(previewUrl);
    const req = httpRequest(
      { host: '127.0.0.1', port: url.port || 80, path, headers: { host: url.host } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
      }
    );
    req.on('error', reject);
    req.end();
  });

/** Reads the body once; asserts the status with the body as the message. */
const expectJson = async (res: Response, status: number) => {
  const body = await res.text();
  assert.equal(res.status, status, body);
  return body ? JSON.parse(body) : null;
};

const text = (result: CallToolResult) => result.content.find((c) => c.type === 'text')?.text ?? '';
const sc = (result: CallToolResult) => (result.structuredContent ?? {}) as Record<string, any>;

const main = async () => {
  // ------------------------------------------------------------ discovery
  step('OAuth discovery');
  let res = await fetch(MCP, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.equal(res.status, 401);
  const challenge = res.headers.get('www-authenticate') ?? '';
  assert.match(challenge, /resource_metadata="(.+?)"/);
  pass(`401 challenge: ${challenge}`);
  const prmUrl = /resource_metadata="(.+?)"/.exec(challenge)![1];
  const prm = await (await fetch(prmUrl)).json();
  assert.equal(prm.resource, MCP);
  const asMeta = await (await fetch(`${prm.authorization_servers[0]}/.well-known/oauth-authorization-server`)).json();
  assert.deepEqual(asMeta.code_challenge_methods_supported, ['S256']);
  pass(`metadata ok (issuer ${asMeta.issuer})`);

  // ------------------------------------------------------------ DCR
  step('Dynamic client registration');
  res = await fetch(asMeta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      client_name: 'E2E Tester',
      redirect_uris: [REDIRECT],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    }),
  });
  const client = await expectJson(res, 201);
  pass(`client_id ${client.client_id}`);
  res = await fetch(asMeta.registration_endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ redirect_uris: ['https://evil.example.com/cb'] }),
  });
  assert.equal(res.status, 400);
  pass('foreign redirect_uri refused');

  // ------------------------------------------------------------ authorize
  step('Authorization code flow via hub bounce');
  const verifier = randomBytes(32).toString('base64url');
  const challengeS256 = createHash('sha256').update(verifier).digest('base64url');
  const authz = new URL(asMeta.authorization_endpoint);
  authz.searchParams.set('response_type', 'code');
  authz.searchParams.set('client_id', client.client_id);
  authz.searchParams.set('redirect_uri', 'http://127.0.0.1:51234/callback'); // loopback: any port
  authz.searchParams.set('code_challenge', challengeS256);
  authz.searchParams.set('code_challenge_method', 'S256');
  authz.searchParams.set('state', 'client-state-xyz');
  authz.searchParams.set('scope', 'offline_access');
  authz.searchParams.set('resource', MCP);
  const authFile = new URL('../.e2e-auth.json', import.meta.url);
  if (process.env.E2E_MANUAL_AUTH) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(authFile, JSON.stringify({ clientId: client.client_id, verifier, authorize: authz.toString() }, null, 2));
    console.log(`\nOpen this in a browser signed in to the hub, approve, then copy the code from the final redirect URL:\n${authz}\n\nThen: E2E_CODE=<code> pnpm exec tsx scripts/mcp-e2e.ts ${PROJECT_ID}`);
    return;
  }
  let access: string;
  if (process.env.E2E_CODE) {
    step('Token exchange with the browser-approved code');
    const { readFileSync } = await import('node:fs');
    const saved = JSON.parse(readFileSync(authFile, 'utf8')) as { clientId: string; verifier: string };
    res = await fetch(asMeta.token_endpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: process.env.E2E_CODE,
        client_id: saved.clientId,
        code_verifier: saved.verifier,
        redirect_uri: 'http://127.0.0.1:51234/callback',
        resource: MCP,
      }),
    });
    const tokens = await expectJson(res, 200);
    access = tokens.access_token as string;
    pass('tokens issued from the real hub grant');
  } else {
    res = await fetch(authz, { redirect: 'manual' });
    const hubUrl = location(res);
    assert.match(hubUrl, /\/mcp\/authorize\?return_to=/);
    pass(`bounced to hub: ${hubUrl.slice(0, 60)}…`);
    res = await fetch(hubUrl, { redirect: 'manual' });
    const callbackUrl = location(res);
    assert.match(callbackUrl, /\/mcp\/oauth\/callback\?state=.+&grant=/);
    res = await fetch(callbackUrl, { redirect: 'manual' });
    const final = new URL(location(res));
    assert.equal(final.origin + final.pathname, 'http://127.0.0.1:51234/callback');
    assert.equal(final.searchParams.get('state'), 'client-state-xyz');
    assert.equal(final.searchParams.get('iss'), asMeta.issuer);
    const code = final.searchParams.get('code')!;
    pass(`code issued (${code.slice(0, 12)}…), iss + state echoed`);
    res = await fetch(callbackUrl, { redirect: 'manual' });
    assert.match(location(res), /error=access_denied/);
    pass('replaying the callback is refused');

    // ------------------------------------------------------------ tokens
    step('Token exchange + refresh rotation');
    const tokenReq = (body: Record<string, string>) =>
      fetch(asMeta.token_endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams(body),
      });
    res = await tokenReq({ grant_type: 'authorization_code', code, client_id: client.client_id, code_verifier: 'wrong-verifier-wrong-verifier-wrong-verifier-123', redirect_uri: 'http://127.0.0.1:51234/callback' });
    assert.equal(res.status, 400);
    pass('wrong PKCE verifier refused (and the code is now spent)');
    // Codes are single-use even on failure; run the flow again for a good exchange.
    res = await fetch(authz, { redirect: 'manual' });
    res = await fetch(location(res), { redirect: 'manual' });
    res = await fetch(location(res), { redirect: 'manual' });
    const code2 = new URL(location(res)).searchParams.get('code')!;
    res = await tokenReq({ grant_type: 'authorization_code', code: code2, client_id: client.client_id, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:51234/callback', resource: MCP });
    let tokens = await expectJson(res, 200);
    assert.equal(tokens.token_type, 'Bearer');
    assert.ok(tokens.refresh_token);
    pass(`access token (expires_in ${tokens.expires_in}s) + refresh token`);
    const firstRefresh = tokens.refresh_token;
    res = await tokenReq({ grant_type: 'refresh_token', refresh_token: firstRefresh, client_id: client.client_id });
    tokens = await expectJson(res, 200);
    pass('refresh rotated');
    res = await tokenReq({ grant_type: 'refresh_token', refresh_token: firstRefresh, client_id: client.client_id });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, 'invalid_grant');
    pass('reusing the spent refresh token → invalid_grant (family revoked)');
    res = await tokenReq({ grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: client.client_id });
    assert.equal(res.status, 400, 'the live token in the revoked family must die too');
    pass('family revocation confirmed; re-authorizing for a clean token');
    res = await fetch(authz, { redirect: 'manual' });
    res = await fetch(location(res), { redirect: 'manual' });
    res = await fetch(location(res), { redirect: 'manual' });
    const code3 = new URL(location(res)).searchParams.get('code')!;
    res = await tokenReq({ grant_type: 'authorization_code', code: code3, client_id: client.client_id, code_verifier: verifier, redirect_uri: 'http://127.0.0.1:51234/callback' });
    tokens = await res.json();
    res = await fetch(MCP, { method: 'POST', headers: { authorization: 'Bearer mcp_at_bogus', 'content-type': 'application/json' }, body: '{}' });
    assert.equal(res.status, 401);
    assert.match(res.headers.get('www-authenticate') ?? '', /error="invalid_token"/);
    pass('bogus bearer → 401 invalid_token');

    access = tokens.access_token as string;
  }

  if (process.env.E2E_PRINT_TOKEN) {
    const { writeFileSync } = await import('node:fs');
    writeFileSync(process.env.E2E_PRINT_TOKEN, access);
    console.log(`access token written to ${process.env.E2E_PRINT_TOKEN}`);
    return;
  }

  // ------------------------------------------------------------ MCP client
  step('MCP handshake');
  const mcp = new Client({ name: 'e2e', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL(MCP), {
    requestInit: { headers: { Authorization: `Bearer ${access}` } },
  });
  await mcp.connect(transport);
  const tools = (await mcp.listTools()).tools;
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'app_preview_status', 'close_preview', 'edit_file', 'get_preview_status', 'get_site_overview', 'list_changes', 'list_files',
    'list_projects', 'open_preview', 'publish', 'read_file', 'replace_in_files', 'revert_files', 'search_files', 'write_files',
  ]);
  const statusTool = tools.find((t) => t.name === 'get_preview_status')!;
  assert.equal((statusTool._meta as any)?.ui, undefined, 'model-facing status tool must not render a panel');
  const appStatus = tools.find((t) => t.name === 'app_preview_status')!;
  assert.deepEqual((appStatus._meta as any)?.ui?.visibility, ['app']);
  for (const name of ['edit_file', 'write_files', 'replace_in_files', 'revert_files']) {
    const t = tools.find((x) => x.name === name)!;
    assert.equal((t._meta as any)?.ui, undefined, `${name} must not render a panel`);
    assert.equal(t.annotations?.destructiveHint, false, `${name} is reversible`);
  }
  const openTool = tools.find((t) => t.name === 'open_preview')!;
  assert.equal((openTool._meta as any)?.ui?.resourceUri, 'ui://pilot/preview.html');
  assert.equal((openTool._meta as any)?.['openai/outputTemplate'], 'ui://pilot/preview.html');
  pass(`${tools.length} tools, UI meta on open_preview`);
  const resource = await mcp.readResource({ uri: 'ui://pilot/preview.html' });
  const content = resource.contents[0] as any;
  assert.equal(content.mimeType, 'text/html;profile=mcp-app');
  assert.match(content.text, /<!doctype html>/i);
  assert.ok(content.text.length > 10_000);
  assert.ok(Array.isArray(content._meta?.ui?.csp?.frameDomains));
  pass(`app resource ${Math.round(content.text.length / 1024)} KB, frameDomains ${JSON.stringify(content._meta.ui.csp.frameDomains)}, domain ${content._meta.ui.domain}`);

  const call = async (name: string, args: Record<string, unknown>, expectError = false) => {
    const result = (await mcp.callTool({ name, arguments: args })) as CallToolResult;
    if (Boolean(result.isError) !== expectError) {
      throw new Error(`${name} ${expectError ? 'should have failed' : 'failed'}: ${text(result)}`);
    }
    return result;
  };

  step('list_projects');
  let r = await call('list_projects', {});
  assert.ok(sc(r).projects.some((p: any) => p.id === PROJECT_ID), text(r));
  pass(text(r).split('\n')[0]);

  step('open_preview + wait for ready');
  r = await call('open_preview', { projectId: PROJECT_ID });
  const sessionId = sc(r).sessionId as string;
  const previewUrl = sc(r).previewUrl as string;
  assert.match(sessionId, /^[a-z0-9]{12}$/);
  pass(`${text(r).split('\n')[0]} → ${previewUrl}`);
  const started = Date.now();
  let status = sc(r).status;
  while (status !== 'ready') {
    assert.ok(Date.now() - started < 240_000, `preview never became ready (last: ${status})`);
    assert.ok(!['failed', 'closed', 'expired'].includes(status), `preview ${status}: ${sc(r).error}`);
    await new Promise((d) => setTimeout(d, 3000));
    r = await call('get_preview_status', { sessionId, heartbeat: true });
    status = sc(r).status;
  }
  pass(`ready after ${Math.round((Date.now() - started) / 1000)}s`);
  r = await call('app_preview_status', { sessionId, heartbeat: true });
  assert.equal(sc(r).status, 'ready');
  r = await call('open_preview', { projectId: PROJECT_ID });
  assert.ok(sc(r).overview?.framework, 'open_preview on a ready session inlines the overview');
  assert.match(text(r), /no need to call get_site_overview/);
  pass('re-open joins and inlines the site overview');
  r = await call('edit_file', { sessionId: 'zzzzzzzzzzzz', path: 'index.html', edits: [{ find: 'a', replace: 'b' }], summary: 'nope' }, true);
  pass(`unknown session refused: ${text(r)}`);

  step('Preview is served with frame-ancestors');
  let page = await previewFetch(previewUrl);
  assert.equal(page.status, 200);
  assert.match(String(page.headers['content-security-policy']), /frame-ancestors 'self' /);
  assert.equal(page.headers['x-frame-options'], undefined);
  pass(`CSP: ${String(page.headers['content-security-policy']).slice(0, 80)}…`);
  const originalTitle = /<title>(.*?)<\/title>/.exec(page.body)?.[1];
  assert.ok(originalTitle);

  step('Read tools');
  r = await call('get_site_overview', { sessionId });
  assert.ok(sc(r).framework, text(r));
  assert.match(text(r), /Editing rules/);
  pass(`framework ${sc(r).framework}, ${sc(r).routes.length} route(s)`);
  r = await call('list_files', { sessionId });
  const files = sc(r).files.map((f: any) => f.path);
  assert.ok(files.includes('index.html'), text(r));
  assert.ok(!files.some((f: string) => f.startsWith('ai-analyzer/')), 'injected analyzer stays hidden');
  pass(`${files.length} files`);
  r = await call('search_files', { sessionId, query: originalTitle!.slice(0, 10) });
  assert.ok(sc(r).hits.length >= 1, text(r));
  pass(`search hit: ${sc(r).hits[0].path}:${sc(r).hits[0].line}`);
  r = await call('read_file', { sessionId, path: 'index.html', startLine: 1, endLine: 8 });
  assert.match(text(r), /<title>/);
  pass('read_file range ok');
  r = await call('read_file', { sessionId, path: '.env' }, true);
  r = await call('read_file', { sessionId, path: '../../.env' }, true);
  pass('secrets and escapes refused');

  step('edit_file → live preview updates → committed');
  const newTitle = `E2E ${Date.now()}`;
  r = await call('edit_file', {
    sessionId,
    path: 'index.html',
    edits: [{ find: `<title>${originalTitle}</title>`, replace: `<title>${newTitle}</title>` }],
    summary: 'Change the page title',
  });
  const editSha = sc(r).sha as string;
  assert.match(editSha, /^[0-9a-f]{40}$/);
  assert.deepEqual(sc(r).changedFiles, ['index.html']);
  pass(text(r));
  for (let i = 0; i < 10; i++) {
    page = await previewFetch(previewUrl);
    if (page.body.includes(newTitle)) break;
    await new Promise((d) => setTimeout(d, 500));
  }
  assert.ok(page.body.includes(newTitle), 'live preview did not pick up the edit');
  pass('live preview shows the new title');
  r = await call('edit_file', { sessionId, path: 'index.html', edits: [{ find: '<', replace: '<' }], summary: 'noop' });
  assert.equal(sc(r).sha, null);
  pass('identical edit → nothing committed');
  r = await call('edit_file', { sessionId, path: 'index.html', edits: [{ find: 'a', replace: 'b' }], summary: 'ambiguous' }, true);
  assert.match(text(r), /occurs \d+ times/);
  pass('ambiguous find refused');
  r = await call('write_files', { sessionId, files: [{ path: 'package.json', content: '{}' }], summary: 'nope' }, true);
  assert.match(text(r), /protected/);
  pass('protected write refused');

  step('write_files, replace_in_files, list_changes, revert_files');
  r = await call('write_files', {
    sessionId,
    files: [{ path: 'e2e/hello.html', content: '<!doctype html><title>Hello E2E</title><p>new page</p>' }],
    summary: 'Add e2e page',
  });
  assert.ok(sc(r).sha);
  page = await previewFetch(previewUrl, '/e2e/hello.html');
  assert.equal(page.status, 200);
  assert.match(page.body, /new page/);
  pass('new file served by the preview');
  r = await call('replace_in_files', { sessionId, find: 'new page', replace: 'fresh page', summary: 'Reword e2e page' });
  assert.match(text(r), /Replaced 1 occurrence/);
  pass(text(r).split('\n')[0]);
  r = await call('list_changes', { sessionId });
  const changed = sc(r).files.map((f: any) => f.path);
  assert.ok(changed.includes('index.html') && changed.includes('e2e/hello.html'), text(r));
  assert.ok(sc(r).commits.length >= 3);
  pass(`${changed.length} changed files, ${sc(r).commits.length} commits`);
  r = await call('revert_files', { sessionId, paths: ['e2e/hello.html'] });
  assert.ok(sc(r).sha);
  page = await previewFetch(previewUrl, '/e2e/hello.html');
  assert.equal(page.status, 404);
  pass('reverted the added file (preview 404s it again)');
  r = await call('get_preview_status', { sessionId });
  assert.deepEqual(sc(r).changedFiles.map((f: any) => f.path), ['index.html']);
  assert.equal(sc(r).canPublish, true);
  pass('status: 1 unpublished change, canPublish');

  if (process.env.E2E_SKIP_PUBLISH) {
    await call('close_preview', { sessionId });
    await mcp.close();
    console.log('\n✅ E2E passed (publish skipped)');
    return;
  }
  step('publish (via hub)');
  const expectedCode = process.env.E2E_EXPECT_PUBLISH_CODE;
  if (expectedCode) {
    // Real hub with a project that cannot publish yet (e.g. publishing disabled): the
    // hub must refuse BEFORE squashing and pilot must relay the code.
    r = await call('publish', { sessionId, confirm: true }, true);
    assert.equal(sc(r).code, expectedCode, text(r));
    pass(`publish refused as expected (${expectedCode}): ${text(r)}`);
    r = await call('get_preview_status', { sessionId });
    assert.equal(sc(r).status, 'ready', 'session must survive a refused publish');
    assert.equal(sc(r).changedFiles.length, 1, 'edits must survive a refused publish');
    await call('close_preview', { sessionId });
    await mcp.close();
    console.log('\n✅ E2E passed (publish refused by the hub as expected)');
    return;
  }
  r = await call('publish', { sessionId, confirm: true });
  assert.equal(sc(r).status, 'published');
  assert.equal(sc(r).merged, true, text(r));
  pass(text(r));
  r = await call('get_preview_status', { sessionId });
  assert.equal(sc(r).status, 'published');
  r = await call('edit_file', { sessionId, path: 'index.html', edits: [{ find: 'x', replace: 'y' }], summary: 'after publish' }, true);
  assert.match(text(r), /published/);
  pass('session is terminal after publish');

  await mcp.close();
  console.log('\n✅ E2E passed');
};

main().catch((error) => {
  console.error('\n❌ E2E failed:', error);
  process.exit(1);
});
