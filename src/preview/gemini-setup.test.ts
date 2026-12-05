import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// config.workspaceDir is read at import, so pin WORKSPACE_DIR to a temp dir
// before the dynamic import below.
const ws = mkdtempSync(join(tmpdir(), 'cp-gemini-'));
process.env.WORKSPACE_DIR = ws;
process.env.SESSION_GEMINI_MODEL = 'gemini-test-model';

test('settings expose only the six edit tools plus our MCP tools — never shell or web; the only MCP server is ours', async () => {
  const { buildGeminiSettings, GEMINI_CORE_TOOLS } = await import('./gemini-setup');
  const s = buildGeminiSettings(['m']);
  // 2026-10-18: the pilot MCP tool joins the allowlist under the CLI registry
  // name (tools.core also filters MCP tools) — deliberate change, see the
  // dedicated test below. 2026-12-05: list_changes + revert_files join it
  // (the chat shares the MCP connector's session tools). DELIBERATELY changed
  // again 2026-12-05: publish + end_session join it.
  assert.deepEqual(s.tools.core, [
    'read_file',
    'replace',
    'write_file',
    'glob',
    'grep_search',
    'list_directory',
    'mcp_pilot_replace_in_files',
    'mcp_pilot_list_changes',
    'mcp_pilot_revert_files',
    'mcp_pilot_publish',
    'mcp_pilot_end_session',
  ]);
  assert.deepEqual(s.tools.core, GEMINI_CORE_TOOLS);
  for (const banned of ['run_shell_command', 'web_fetch', 'google_web_search', 'activate_skill']) {
    assert.ok(!s.tools.core.includes(banned), banned);
  }
  assert.deepEqual(Object.keys(s.mcpServers), ['pilot']);
});

test('token diet: no narration, no dir tree, no plan/agents, turn cap, skip next-speaker check', async () => {
  const { buildGeminiSettings, GEMINI_MAX_TURNS } = await import('./gemini-setup');
  const s = buildGeminiSettings(['m']);
  assert.equal(s.general.topicUpdateNarration, false);
  assert.equal(s.context.includeDirectoryTree, false);
  assert.equal(s.general.plan.enabled, false);
  assert.equal(s.experimental.enableAgents, false);
  assert.equal(s.model.maxSessionTurns, GEMINI_MAX_TURNS);
  // DELIBERATELY RAISED 2026-12-05: 16 → 60, a new page or redesign needs
  // more than a locate-and-edit now that the chat has full control.
  assert.equal(GEMINI_MAX_TURNS, 60);
  assert.equal(s.model.skipNextSpeakerCheck, true);
  assert.equal(s.privacy.usageStatisticsEnabled, false);
});

// DELIBERATELY UPDATED 2026-11-30: default thinking LOW → MEDIUM (chat
// smartness pass); the level is now SESSION_GEMINI_THINKING-configurable.
test('model aliases force MEDIUM thinking (was LOW) on the gemini-3 base and pin the configured model', async () => {
  const { buildGeminiSettings } = await import('./gemini-setup');
  const aliases = buildGeminiSettings(['gemini-x']).modelConfigs.aliases as Record<string, {
    extends: string;
    modelConfig: Record<string, unknown>;
  }>;
  assert.equal(aliases['chat-base-3'].extends, 'chat-base');
  assert.deepEqual(aliases['chat-base-3'].modelConfig, {
    generateContentConfig: { thinkingConfig: { thinkingLevel: 'MEDIUM' } },
  });
  assert.equal(aliases['gemini-x'].extends, 'chat-base-3');
  assert.deepEqual(aliases['gemini-x'].modelConfig, { model: 'gemini-x' });
  assert.equal(Object.keys(aliases).length, 2);
});

test('writeGeminiRuntime writes the deny policy + settings under the isolated home', async () => {
  const mod = await import('./gemini-setup');
  const logs: string[] = [];
  mod.writeGeminiRuntime((m) => logs.push(m));
  assert.equal(mod.GEMINI_HOME, join(ws, '.gemini-home'));
  assert.equal(mod.GEMINI_POLICY_PATH, join(ws, '.gemini-home', '.gemini', 'policies', 'content-pilot-lockdown.toml'));
  const policy = readFileSync(mod.GEMINI_POLICY_PATH, 'utf8');
  assert.match(policy, /toolName = \["run_shell_command", "web_fetch", "google_web_search"\]\ndecision = "deny"/);
  assert.ok(
    policy.includes(`toolName = ["read_file", "read_many_files"]\nargsPattern = '\\.(webp|jpe?g|png|gif|avif)"'\ndecision = "deny"`),
    'image-read deny rule present'
  );
  assert.equal((policy.match(/interactive = false/g) ?? []).length, 2);
  const settings = JSON.parse(readFileSync(join(ws, '.gemini-home', '.gemini', 'settings.json'), 'utf8'));
  // DELIBERATELY CHANGED 2026-12-05: the runtime pins every /workspaces Gemini
  // model plus the env default, so `-m <model>` per run needs no rewrite.
  assert.deepEqual(settings, mod.buildGeminiSettings());
  const pinned = settings.modelConfigs.aliases as Record<string, { extends: string; modelConfig: { model?: string } }>;
  for (const name of [...mod.geminiRuntimeModels()]) {
    assert.equal(pinned[name]?.extends, 'chat-base-3', name);
    assert.equal(pinned[name]?.modelConfig.model, name);
  }
  assert.ok(mod.geminiRuntimeModels().includes('gemini-test-model'));
  assert.ok(mod.geminiRuntimeModels().includes('gemini-2.5-flash'));
  assert.equal(new Set(mod.geminiRuntimeModels()).size, mod.geminiRuntimeModels().length, 'no duplicates');
  assert.deepEqual(logs, [`gemini runtime written (${mod.GEMINI_HOME})`]);
});

test('writeGeminiRuntime is idempotent and never throws — a write failure is logged', async () => {
  const mod = await import('./gemini-setup');
  const logs: string[] = [];
  mod.writeGeminiRuntime((m) => logs.push(m));
  mod.writeGeminiRuntime((m) => logs.push(m));
  assert.equal(logs.length, 2);
  // Make settings.json a directory so writeFileSync fails.
  writeFileSync(mod.GEMINI_POLICY_PATH, 'tampered');
  const { rmSync, mkdirSync } = await import('fs');
  rmSync(join(mod.GEMINI_HOME, '.gemini', 'settings.json'));
  mkdirSync(join(mod.GEMINI_HOME, '.gemini', 'settings.json'));
  const failLogs: string[] = [];
  assert.doesNotThrow(() => mod.writeGeminiRuntime((m) => failLogs.push(m)));
  assert.equal(failLogs.length, 1);
  assert.match(failLogs[0], /^gemini runtime write failed: /);
  // Policy was rewritten before the failure (policy first, settings second).
  assert.notEqual(readFileSync(mod.GEMINI_POLICY_PATH, 'utf8'), 'tampered');
});

test('gemini settings register the pilot replace tool as a trusted stdio MCP server', async () => {
  const { buildGeminiSettings } = await import('./gemini-setup');
  const settings = buildGeminiSettings(['gemini-3.1-flash-lite'], '/srv/app');
  assert.deepEqual(settings.mcpServers.pilot, {
    command: '/srv/app/node_modules/.bin/tsx',
    args: ['/srv/app/src/preview/replace-mcp-server.ts'],
    trust: true,
    timeout: 30_000,
  });
});

test('tools.core lists the pilot MCP tool under the CLI registry name, or the model cannot call it (2026-10-18)', async () => {
  const { buildGeminiSettings, GEMINI_MCP_TOOL_NAMES } = await import('./gemini-setup');
  const s = buildGeminiSettings(['gemini-3.1-flash-lite']);
  // 2026-12-05: list_changes + revert_files join replace_in_files.
  // DELIBERATELY changed 2026-12-05 (later the same day): publish + end_session added.
  assert.deepEqual(GEMINI_MCP_TOOL_NAMES, [
    'mcp_pilot_replace_in_files',
    'mcp_pilot_list_changes',
    'mcp_pilot_revert_files',
    'mcp_pilot_publish',
    'mcp_pilot_end_session',
  ]);
  for (const name of GEMINI_MCP_TOOL_NAMES) assert.ok(s.tools.core.includes(name), name);
  // Built-ins the editor relies on stay listed.
  for (const name of ['read_file', 'replace', 'write_file', 'glob', 'grep_search', 'list_directory']) {
    assert.ok(s.tools.core.includes(name), name);
  }
});

test('pilot MCP server runs the prebuilt bundle with node when it exists (2026-11-30)', async () => {
  const { mkdirSync } = await import('fs');
  const { pilotMcpServer } = await import('./gemini-setup');
  const root = mkdtempSync(join(tmpdir(), 'cp-bundle-'));
  mkdirSync(join(root, 'src', 'preview', 'generated'), { recursive: true });
  writeFileSync(join(root, 'src', 'preview', 'generated', 'replace-mcp-server.js'), '');
  assert.deepEqual(pilotMcpServer(root), {
    command: process.execPath,
    args: [join(root, 'src', 'preview', 'generated', 'replace-mcp-server.js')],
    trust: true,
    timeout: 30_000,
  });
});
