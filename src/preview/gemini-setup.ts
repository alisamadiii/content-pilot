import { existsSync, mkdirSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';
import { config } from '../worker/config';
import { previewConfig } from './config';
import { AI_MODELS } from '@/lib/ai-models';

/**
 * Gemini CLI runtime for headless edit sessions. Everything lives under an
 * isolated home (`<WORKSPACE_DIR>/.gemini-home`, passed as GEMINI_CLI_HOME) so
 * the supervisor never touches `~/.gemini` and the config is identical on every
 * machine / container. Written idempotently at boot.
 *
 * Two layers:
 *  - settings.json — the token/latency diet. Removes the tools the editor must
 *    never use from the model's declarations (a policy deny only throws at call
 *    time; the declaration is still sent on every request), drops topic
 *    narration (`update_topic` calls), the directory tree, plan mode and
 *    subagents, and overrides the CLI's forced `thinkingLevel: HIGH` for the
 *    gemini-3 family with LOW. Our per-session system prompt (GEMINI_SYSTEM_MD)
 *    replaces the CLI's ~8k-token coding-agent prompt — see gemini-system-prompt.
 *  - admin policy — the hard safety floor (deny shell + network, deny image
 *    reads) in case a tool ever slips back into the set. `interactive = false`
 *    is required for the rule to apply in headless runs; loaded per-invocation
 *    via `--admin-policy` (tier 5, beats the default ask_user rules) because
 *    repo/workspace policies are non-functional upstream (gemini-cli #18186).
 *
 * The only behavioral floor (secrets, lockfiles, CI) is the post-edit
 * forbidden-path revert in chat.ts, same as the Claude path and the MCP
 * connector. No scope limits beyond that.
 */

export const GEMINI_HOME = join(config.workspaceDir, '.gemini-home');
const GEMINI_DIR = join(GEMINI_HOME, '.gemini');

/** Absolute path to the deny policy — passed to the CLI via --admin-policy. */
export const GEMINI_POLICY_PATH = join(
  GEMINI_DIR,
  'policies',
  'content-pilot-lockdown.toml'
);

const POLICY = `# Written by content-pilot at boot. Denies shell + network tools for
# headless preview edit sessions.
[[rule]]
toolName = ["run_shell_command", "web_fetch", "google_web_search"]
decision = "deny"
priority = 200
interactive = false

# Chat uploads are described to the agent, never shown (token cost). An
# argsPattern rule denies the call without hiding read_file itself.
[[rule]]
toolName = ["read_file", "read_many_files"]
argsPattern = '\\.(webp|jpe?g|png|gif|avif)"'
decision = "deny"
priority = 210
interactive = false
`;

/**
 * Registry name the CLI gives an MCP tool: `mcp_<server>_<tool>`. The
 * `tools.core` allowlist filters MCP tools too (verified 2026-10-18: with
 * only built-ins listed the model got "Tool replace_in_files not found"),
 * so our server's tools must be listed under this name.
 */
export const GEMINI_MCP_TOOL_NAMES = [
  'mcp_pilot_replace_in_files',
  'mcp_pilot_list_changes',
  'mcp_pilot_revert_files',
  'mcp_pilot_publish',
  'mcp_pilot_end_session',
];

/** The only tools an edit session needs. Everything else is unlisted. */
export const GEMINI_CORE_TOOLS = [
  'read_file',
  'replace',
  'write_file',
  'glob',
  'grep_search',
  'list_directory',
  ...GEMINI_MCP_TOOL_NAMES,
];

/**
 * Agentic turns per run before the CLI stops (exit 53). A locate-and-edit
 * finishes in 2–5; a new page or a redesign needs far more (was 16 until
 * 2026-12-05, when the chat got the same full control as MCP). This is the
 * runaway guard, not a target.
 */
export const GEMINI_MAX_TURNS = 60;

/**
 * The CLI's `chat-base-3` alias forces thinkingLevel HIGH on every gemini-3
 * model; flash-lite's own API default is minimal. The level is the single
 * biggest latency lever: SESSION_GEMINI_THINKING (default MEDIUM, was LOW
 * until 2026-11-30, when owners found the chat less sharp than MCP). Overriding the
 * base alias (not the model's own) also covers the CLI's silent model
 * resolution (e.g. `gemini-3.1-flash-lite` → `gemini-3.5-flash-lite`); the
 * explicit entry pins whatever model name the env configures.
 */
const modelAliases = (models: readonly string[], thinkingLevel = 'MEDIUM') => ({
  'chat-base-3': {
    extends: 'chat-base',
    modelConfig: {
      generateContentConfig: { thinkingConfig: { thinkingLevel } },
    },
  },
  ...Object.fromEntries(
    models.map((model) => [model, { extends: 'chat-base-3', modelConfig: { model } }])
  ),
});

/**
 * Every model a project may pick on /workspaces plus the env default, each
 * pinned once at boot so `-m <model>` per run needs no settings rewrite.
 */
export const geminiRuntimeModels = (): string[] => [
  ...new Set([...AI_MODELS.gemini, previewConfig.geminiModel]),
];

/**
 * Our one custom tool (bulk literal replace) as a stdio MCP server. `trust`
 * skips the per-call confirmation headless runs would otherwise auto-deny.
 * The CLI spawns it with the session clone as cwd — that is the server's
 * only input. Paths are absolute: settings live outside the repo.
 */
export const pilotMcpServer = (root = process.cwd()) => {
  // Prebuilt bundle (scripts/build-replace-server.mjs) starts several times
  // faster than tsx compiling the source on every chat message.
  const bundle = resolve(root, 'src', 'preview', 'generated', 'replace-mcp-server.js');
  return {
    ...(existsSync(bundle)
      ? { command: process.execPath, args: [bundle] }
      : {
          command: resolve(root, 'node_modules', '.bin', 'tsx'),
          args: [resolve(root, 'src', 'preview', 'replace-mcp-server.ts')],
        }),
    trust: true,
    timeout: 30_000,
  };
};

export const buildGeminiSettings = (
  models: readonly string[] = geminiRuntimeModels(),
  root = process.cwd()
) => ({
  general: {
    topicUpdateNarration: false,
    enableAutoUpdate: false,
    enableAutoUpdateNotification: false,
    plan: { enabled: false },
    checkpointing: { enabled: false },
    sessionRetention: { enabled: true, maxAge: '2d' },
  },
  privacy: { usageStatisticsEnabled: false },
  context: { includeDirectoryTree: false },
  tools: { core: GEMINI_CORE_TOOLS },
  model: { maxSessionTurns: GEMINI_MAX_TURNS, skipNextSpeakerCheck: true },
  experimental: { enableAgents: false, gemma: false },
  modelConfigs: { aliases: modelAliases(models, previewConfig.geminiThinkingLevel) },
  mcpServers: { pilot: pilotMcpServer(root) },
});

export const writeGeminiRuntime = (log: (message: string) => void): void => {
  try {
    mkdirSync(join(GEMINI_DIR, 'policies'), { recursive: true });
    writeFileSync(GEMINI_POLICY_PATH, POLICY);
    writeFileSync(
      join(GEMINI_DIR, 'settings.json'),
      JSON.stringify(buildGeminiSettings(), null, 2)
    );
    log(`gemini runtime written (${GEMINI_HOME})`);
  } catch (error) {
    log(`gemini runtime write failed: ${(error as Error).message}`);
  }
};
