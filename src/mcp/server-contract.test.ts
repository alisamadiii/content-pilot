import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { McpAuthContext } from './auth-context';

// The real server as hosts see it: tool names, annotations and UI metadata.
// Built with a dummy DATABASE_URL — nothing here touches the database, but the
// tool modules import it at load time.
process.env.DATABASE_URL ||= 'postgres://test:test@127.0.0.1:1/test';
process.env.MCP_PUBLIC_URL = 'https://pilot.example.com';
process.env.EDIT_TOKEN_SECRET ||= 'test-secret';

const ctx: McpAuthContext = {
  token: 't',
  grantId: 1,
  clientId: 'c',
  clientName: 'Claude',
  sub: 'u',
  email: null,
  projects: [],
  allowedProjectIds: null,
  scopes: [],
  expiresAt: 0,
};

const connect = async () => {
  const { createMcpServer, SERVER_INSTRUCTIONS } = await import('./server');
  const server = createMcpServer(ctx);
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: 'host', version: '0' });
  await client.connect(clientTransport);
  return { client, server, SERVER_INSTRUCTIONS };
};

/** Tools whose results render the preview panel. Adding one means another panel per call. */
const UI_TOOLS = ['open_preview', 'publish', 'upload_image'];
/** Tools only the panel may call (hidden from the model). */
const APP_ONLY_TOOLS = ['app_preview_status', 'app_upload_image'];
const EXPECTED_TOOLS = [
  'app_preview_status', 'app_upload_image', 'close_preview', 'edit_file', 'get_preview_status', 'get_site_overview', 'get_skill', 'list_changes',
  'list_files', 'list_projects', 'open_preview', 'publish', 'read_file', 'replace_in_files', 'revert_files',
  'search_files', 'upload_image', 'write_files',
];

test('initialize advertises name, icons (same-origin) and short instructions', async () => {
  const { client, server, SERVER_INSTRUCTIONS } = await connect();
  const info = client.getServerVersion() as { name: string; icons?: Array<{ src: string; mimeType?: string }>; websiteUrl?: string };
  assert.equal(info.name, 'content-pilot');
  assert.equal(info.websiteUrl, 'https://pilot.example.com');
  assert.ok(info.icons && info.icons.length >= 1);
  for (const icon of info.icons!) {
    assert.ok(icon.src.startsWith('https://pilot.example.com/'), 'icons must be same-origin as the server');
    assert.equal(icon.mimeType, 'image/png');
  }
  assert.equal(client.getInstructions(), SERVER_INSTRUCTIONS);
  // ChatGPT: "keep the most important details in the first 512 characters" — the workflow line comes first.
  assert.match(SERVER_INSTRUCTIONS.slice(0, 512), /open_preview/);
  await client.close();
  await server.close();
});

test('the tool list is exactly the documented set (rename = breaking change for hosts)', async () => {
  const { client, server } = await connect();
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, EXPECTED_TOOLS);
  await client.close();
  await server.close();
});

test('every tool declares all three safety hints ChatGPT requires, a title and a description', async () => {
  const { client, server } = await connect();
  for (const tool of (await client.listTools()).tools) {
    const a = tool.annotations ?? {};
    for (const key of ['readOnlyHint', 'destructiveHint', 'openWorldHint'] as const) {
      assert.equal(typeof a[key], 'boolean', `${tool.name}.annotations.${key}`);
    }
    assert.ok(tool.title, `${tool.name} has a title`);
    assert.ok((tool.description ?? '').length > 20, `${tool.name} has a description`);
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} input is an object schema`);
  }
  await client.close();
  await server.close();
});

test('only open_preview, publish and upload_image render the panel; status/write tools carry no UI meta', async () => {
  const { client, server } = await connect();
  for (const tool of (await client.listTools()).tools) {
    const meta = (tool._meta ?? {}) as Record<string, any>;
    if (UI_TOOLS.includes(tool.name)) {
      assert.equal(meta.ui?.resourceUri, 'ui://pilot/preview.html', `${tool.name} renders the panel`);
      assert.equal(meta['openai/outputTemplate'], 'ui://pilot/preview.html', `${tool.name} ChatGPT alias`);
      assert.ok(meta.ui.visibility.includes('model'), `${tool.name} is model-callable`);
    } else if (APP_ONLY_TOOLS.includes(tool.name)) {
      assert.deepEqual(meta.ui?.visibility, ['app'], `${tool.name} is hidden from the model`);
      assert.equal(meta['openai/widgetAccessible'], true);
      assert.equal(meta.ui?.resourceUri, undefined, `${tool.name} must not render a panel`);
    } else {
      assert.equal(meta.ui?.resourceUri, undefined, `${tool.name} must not render a panel (one panel per poll bug)`);
      assert.equal(meta['openai/outputTemplate'], undefined, `${tool.name} no ChatGPT template`);
    }
  }
  await client.close();
  await server.close();
});

test('write tools are reversible (not destructive); publish and close are the destructive ones', async () => {
  const { client, server } = await connect();
  const byName = new Map((await client.listTools()).tools.map((t) => [t.name, t]));
  for (const name of ['edit_file', 'write_files', 'replace_in_files', 'revert_files', 'upload_image']) {
    assert.equal(byName.get(name)!.annotations!.destructiveHint, false, name);
    assert.equal(byName.get(name)!.annotations!.readOnlyHint, false, name);
  }
  for (const name of ['list_projects', 'get_preview_status', 'app_preview_status', 'get_site_overview', 'get_skill', 'list_files', 'read_file', 'search_files', 'list_changes']) {
    assert.equal(byName.get(name)!.annotations!.readOnlyHint, true, name);
  }
  assert.equal(byName.get('publish')!.annotations!.destructiveHint, true);
  assert.equal(byName.get('close_preview')!.annotations!.destructiveHint, true);
  // publish demands an explicit confirmation flag.
  const publishProps = (byName.get('publish')!.inputSchema as { properties: Record<string, unknown>; required?: string[] });
  assert.ok(publishProps.properties.confirm);
  assert.ok(publishProps.required?.includes('confirm'));
  await client.close();
  await server.close();
});

test('the app resource is registered and listed with the MCP App mime type', async () => {
  const { client, server } = await connect();
  const resource = (await client.listResources()).resources.find((r) => r.uri === 'ui://pilot/preview.html');
  assert.ok(resource);
  assert.equal(resource!.mimeType, 'text/html;profile=mcp-app');
  await client.close();
  await server.close();
});

test('instructions: full control, bare-mention onboarding and skills via get_skill (2026-12-01)', async () => {
  const { SERVER_INSTRUCTIONS } = await import('./server');
  assert.match(SERVER_INSTRUCTIONS, /full control/);
  assert.match(SERVER_INSTRUCTIONS, /only mentions Content Pilot with no request/);
  assert.match(SERVER_INSTRUCTIONS, /get_skill/);
  assert.doesNotMatch(SERVER_INSTRUCTIONS, /editing rules/);
});

test('MCP overview: skills section lists /name: description, nothing when there are none (2026-12-01)', async () => {
  const { skillsSection } = await import('./tools/read');
  assert.equal(skillsSection([]), '');
  const text = skillsSection([
    { name: 'manage-faq', description: 'Add, edit or remove FAQ items' },
    { name: 'manage-gallery', description: '' },
  ]);
  assert.match(text, /^# Skills for this site/);
  assert.match(text, /- \/manage-faq: Add, edit or remove FAQ items/);
  assert.match(text, /- \/manage-gallery$/m);
  assert.match(text, /get_skill/);
});

test('MCP tools carry no editing rules or tier gates any more (2026-12-01)', async () => {
  const read = (await import('./tools/read')) as Record<string, unknown>;
  assert.equal(read.editingRulesFor, undefined);
  assert.equal(read.EDITING_RULES, undefined);
});

test('upload_image takes ChatGPT chat attachments via openai/fileParams (2026-12-01)', async () => {
  const { client, server } = await connect();
  const tool = (await client.listTools()).tools.find((t) => t.name === 'upload_image')!;
  assert.deepEqual((tool._meta as Record<string, unknown>)['openai/fileParams'], ['image']);
  const props = (tool.inputSchema as { properties: Record<string, { properties?: Record<string, unknown>; required?: string[]; additionalProperties?: boolean }> }).properties;
  assert.deepEqual(Object.keys(props.image.properties!).sort(), ['download_url', 'file_id', 'file_name', 'mime_type']);
  assert.deepEqual([...props.image.required!].sort(), ['download_url', 'file_id']);
  assert.equal(props.image.additionalProperties, false);
  assert.ok(props.url);
  await client.close();
  await server.close();
});

test('several websites: instructions and list_projects say ask, never auto-pick (2026-12-01)', async () => {
  const { SERVER_INSTRUCTIONS } = await import('./server');
  assert.match(SERVER_INSTRUCTIONS, /more than one website: show the list and ask which one, never pick yourself/);
  const { PICK_ONE } = await import('./tools/projects');
  assert.match(PICK_ONE, /ask which one to open/);
  assert.match(PICK_ONE, /Do not pick one yourself/);
});

test('app_upload_image refuses a bad or expired token before touching anything (2026-12-01)', async () => {
  const { client, server } = await connect();
  const result = (await client.callTool({ name: 'app_upload_image', arguments: { token: 'not-a-real-token', data: 'AAAA' } })) as {
    isError?: boolean;
    content: Array<{ type: string; text?: string }>;
  };
  assert.equal(result.isError, true);
  assert.match(result.content[0].text ?? '', /expired/);
  await client.close();
  await server.close();
});
