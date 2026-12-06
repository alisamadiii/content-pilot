import {
  query,
  AbortError,
  createSdkMcpServer,
  tool,
  type HookCallback,
  type PreToolUseHookInput,
} from '@anthropic-ai/claude-agent-sdk';
import { mkdirSync } from 'fs';
import { join } from 'path';
import { config } from '../worker/config';
import { SESSION_PROMPT } from '../worker/guardrails';
import type { ClaudeUsage } from './usage';
import { previewConfig } from './config';
import { describeReplace, REPLACE_TOOL_DESCRIPTION, replaceInFiles } from './replace-in-files';
import { replaceToolInput } from './replace-mcp-server';
import {
  END_SESSION_DESCRIPTION,
  END_SESSION_TOOL_TEXT,
  LIST_CHANGES_DESCRIPTION,
  listChangesText,
  PUBLISH_DESCRIPTION,
  PUBLISH_TOOL_TEXT,
  REVERT_FILES_DESCRIPTION,
  revertText,
  revertToolInput,
} from './pilot-tools';

/**
 * Claude Code's config home for chat runs (`CLAUDE_CONFIG_DIR`): transcripts
 * under `projects/`, `.claude.json`, settings. Lives in the workspace volume
 * like Gemini's `.gemini-home` because the default `~/.claude` is a Coolify
 * volume mounted root-owned, which the app user cannot write. Without a
 * writable home no transcript is saved, so `resume` fails on every message
 * after the first and each one re-caches the whole context (found 2026-12-06).
 */
export const CLAUDE_HOME = join(config.workspaceDir, '.claude-home');

export const ensureClaudeHome = (log: (message: string) => void): void => {
  try {
    mkdirSync(CLAUDE_HOME, { recursive: true });
    log(`claude home ${CLAUDE_HOME}`);
  } catch (error) {
    log(`claude home not writable (${(error as Error).message}) — resume will not work`);
  }
};

/** Env for the SDK subprocess: the parent's env plus the config home. */
export const claudeRuntimeEnv = (
  base: Record<string, string | undefined> = process.env
): Record<string, string> => {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(base)) {
    if (typeof value === 'string') env[key] = value;
  }
  env.CLAUDE_CONFIG_DIR = CLAUDE_HOME;
  return env;
};

/**
 * The model that did the work, from the SDK result's per-model usage map. The
 * map also lists Claude Code's small helper calls (Haiku), in no useful order;
 * `Object.keys()[0]` labelled a Sonnet run "haiku" (2026-12-06). Highest cost
 * wins. Used only when no assistant message carried a model id.
 */
export const pickMainModel = (modelUsage: unknown): string | null => {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  let best: { model: string; cost: number } | null = null;
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const cost = Number((entry as { costUSD?: unknown } | null)?.costUSD ?? 0);
    if (!best || cost > best.cost) best = { model, cost };
  }
  return best?.model ?? null;
};

/** `{ model: costUSD }` from the result's per-model usage, rounded for logs. */
export const modelCostsFrom = (modelUsage: unknown): Record<string, number> | null => {
  if (!modelUsage || typeof modelUsage !== 'object') return null;
  const out: Record<string, number> = {};
  for (const [model, entry] of Object.entries(modelUsage as Record<string, unknown>)) {
    const cost = Number((entry as { costUSD?: unknown } | null)?.costUSD ?? 0);
    out[model] = Math.round(cost * 10000) / 10000;
  }
  return Object.keys(out).length ? out : null;
};

/** Tool names as the SDK exposes them (`mcp__<server>__<tool>`). */
export const REPLACE_TOOL_NAME = 'mcp__pilot__replace_in_files';
export const PILOT_TOOL_NAMES = [
  REPLACE_TOOL_NAME,
  'mcp__pilot__list_changes',
  'mcp__pilot__revert_files',
  'mcp__pilot__publish',
  'mcp__pilot__end_session',
];

/**
 * In-process MCP server with the session tools the chat shares with the MCP
 * connector: bulk literal replace (a brand-value swap is one call instead of
 * a Read+Edit per file), what changed, and revert to the live site. Bound to
 * the session clone.
 */
export const pilotTools = (cwd: string) =>
  createSdkMcpServer({
    name: 'pilot',
    version: '1.0.0',
    tools: [
      tool('replace_in_files', REPLACE_TOOL_DESCRIPTION, replaceToolInput, async ({ find, replace, include }) => {
        const result = replaceInFiles({ dir: cwd, find, replace, include });
        return {
          content: [{ type: 'text', text: describeReplace(result) }],
          isError: !result.ok,
        };
      }),
      tool('list_changes', LIST_CHANGES_DESCRIPTION, {}, async () => ({
        content: [{ type: 'text', text: await listChangesText(cwd) }],
      })),
      tool('revert_files', REVERT_FILES_DESCRIPTION, revertToolInput, async ({ paths }) => {
        const result = await revertText(cwd, paths);
        return { content: [{ type: 'text', text: result.text }], isError: !result.ok };
      }),
      // Intent only; chat.ts acts on the call after the turn (see pilot-tools.ts).
      tool('publish', PUBLISH_DESCRIPTION, {}, async () => ({
        content: [{ type: 'text', text: PUBLISH_TOOL_TEXT }],
      })),
      tool('end_session', END_SESSION_DESCRIPTION, {}, async () => ({
        content: [{ type: 'text', text: END_SESSION_TOOL_TEXT }],
      })),
    ],
  });

// Chat uploads are described to the agent, never shown (token cost); the
// bytes also live outside cwd. This hook is the in-process backstop for any
// other image in the repo: Read returns images as vision content, so deny it.
export const IMAGE_PATH = /\.(webp|jpe?g|png|gif|avif)$/i;
export const denyImageReads: HookCallback = async (input) => {
  const pre = input as PreToolUseHookInput;
  const path = String(
    (pre.tool_input as { file_path?: unknown } | undefined)?.file_path ?? ''
  );
  if (!IMAGE_PATH.test(path)) return {};
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason:
        'Image files must not be opened. Use the description given in the request instead.',
    },
  };
};

export type SessionClaudeRun = {
  resultText: string;
  claudeSessionId: string | null;
  timedOut: boolean;
  exitCode: number;
  usage: ClaudeUsage;
  /** Tail of the failure message — only meaningful when exitCode !== 0. */
  stderr: string;
  /**
   * True when the SDK emitted its final `result` message — the transcript is
   * durably written and the run's session id is a safe `resume` target.
   * Aborted (timed-out) runs never emit it; persisting their session id
   * would make the next message resume a conversation that doesn't exist.
   */
  gotResult: boolean;
  /** Per-model cost split from the SDK result (main loop + helper calls). */
  modelCosts?: Record<string, number> | null;
};

/**
 * One chat message = one headless Agent SDK run in the session's working tree.
 * `resume` carries the conversation across messages; the session id comes from
 * the first run's messages and is persisted on the session row. Every
 * assistant stream message is forwarded to `onEvent` so the hub chat renders
 * thinking/tool/text activity live. Message shapes mirror the CLI's
 * stream-json output, so the hub reducer needs no changes.
 */
export const runSessionClaude = async (params: {
  cwd: string;
  /** SDK model alias (sonnet / opus / haiku), resolved per project by chat.ts. */
  model: string;
  prompt: string;
  claudeSessionId: string | null;
  onEvent: (event: unknown) => void;
  /** External abort (user "pause"); aborts the run without the timeout label. */
  signal?: AbortSignal;
  /** Gemini-only (its replacement system prompt file); ignored here. */
  systemPromptPath?: string;
  /** The hub chat's system prompt (worker/guardrails SESSION_PROMPT). */
  sessionPrompt?: string;
}): Promise<SessionClaudeRun> => {
  let resultText = '';
  let claudeSessionId = params.claudeSessionId;
  let timedOut = false;
  let gotResult = false;
  let failed = false;
  let stderr = '';
  let modelCosts: Record<string, number> | null = null;
  const usage: ClaudeUsage = {
    model: null,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    costUsd: null,
  };

  const controller = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, previewConfig.messageTimeoutMs);
  // User "pause": abort the run. `timedOut` stays false so the caller can tell
  // a pause apart from a timeout (the external signal is the source of truth).
  if (params.signal) {
    if (params.signal.aborted) controller.abort();
    else params.signal.addEventListener("abort", () => controller.abort());
  }

  const run = query({
    prompt: params.prompt,
    options: {
      cwd: params.cwd,
      env: claudeRuntimeEnv(),
      model: params.model,
      ...(previewConfig.claudeThinkingTokens > 0
        ? { thinking: { type: 'enabled' as const, budgetTokens: previewConfig.claudeThinkingTokens } }
        : {}),
      systemPrompt: { type: 'preset', preset: 'claude_code', append: params.sessionPrompt ?? SESSION_PROMPT },
      allowedTools: ['Read', 'Edit', 'Write', 'Glob', 'Grep', ...PILOT_TOOL_NAMES],
      mcpServers: { pilot: pilotTools(params.cwd) },
      // Hard backstop: acceptEdits only auto-approves edits; anything that
      // could reach outside the working tree is removed from context entirely.
      disallowedTools: ['Bash', 'WebFetch', 'WebSearch', 'Task'],
      permissionMode: 'acceptEdits',
      hooks: { PreToolUse: [{ matcher: 'Read', hooks: [denyImageReads] }] },
      // Load the client repo's .claude/ tree (skills, commands) from cwd.
      settingSources: ['project'],
      // Auto-configures the Skill tool; without this the tool allowlist above
      // would leave skill invocations un-approved in headless mode.
      skills: 'all',
      includePartialMessages: true,
      resume: params.claudeSessionId ?? undefined,
      abortController: controller,
    },
  });

  try {
    for await (const message of run) {
      const sessionId = (message as { session_id?: unknown }).session_id;
      if (typeof sessionId === 'string') {
        claudeSessionId = sessionId;
      }
      if (message.type === 'result') {
        gotResult = true;
        const event = message as unknown as Record<string, unknown>;
        if (typeof event.result === 'string') {
          resultText = event.result;
        }
        if (event.is_error === true) {
          failed = true;
          stderr = typeof event.result === 'string' ? event.result : 'agent run errored';
        }
        const eventUsage = event.usage as
          | Record<string, number | undefined>
          | undefined;
        if (eventUsage) {
          const cacheRead = eventUsage.cache_read_input_tokens ?? 0;
          const cacheCreate = eventUsage.cache_creation_input_tokens ?? 0;
          usage.inputTokens =
            (eventUsage.input_tokens ?? 0) + cacheRead + cacheCreate;
          // Shown separately in the hub: most of a resumed run's input is
          // cache reads, which cost ~10% of fresh tokens.
          usage.cacheReadTokens = cacheRead;
          usage.outputTokens = eventUsage.output_tokens ?? null;
        }
        if (typeof event.total_cost_usd === 'number') {
          usage.costUsd = event.total_cost_usd;
        }
        if (event.modelUsage && typeof event.modelUsage === 'object') {
          usage.model ??= pickMainModel(event.modelUsage);
          modelCosts = modelCostsFrom(event.modelUsage);
        }
        continue; // the pump emits its own message-done event
      }
      // The main loop's model id rides on every assistant message; the first
      // one is the label (helper calls never appear here).
      if (message.type === 'assistant' && !usage.model) {
        const model = (message as { message?: { model?: unknown } }).message?.model;
        if (typeof model === 'string' && model) usage.model = model;
      }
      // Forward assistant activity: whole content blocks (tool_use) plus
      // partial-message deltas (thinking/text) for the live-typing feel.
      // Tool results and init noise stay server-side.
      if (message.type === 'assistant' || message.type === 'stream_event') {
        params.onEvent(message);
      }
    }
  } catch (error) {
    failed = true;
    if (!(error instanceof AbortError) && !timedOut) {
      stderr = ((error as Error)?.message ?? 'agent sdk error').slice(-2000);
    }
  } finally {
    clearTimeout(timer);
  }

  return {
    resultText,
    claudeSessionId,
    timedOut,
    exitCode: failed || timedOut ? 1 : 0,
    usage,
    stderr,
    gotResult,
    modelCosts,
  };
};
