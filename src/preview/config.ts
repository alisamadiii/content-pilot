import 'dotenv/config';
import { createHash } from 'crypto';

/**
 * Preview-supervisor configuration. Everything URL-shaped is env-driven so the
 * whole feature runs locally without DNS/TLS:
 *  - local:  PREVIEW_URL_BASE=http://{id}.localhost:3020
 *  - prod:   PREVIEW_URL_BASE=https://{id}.alisamadii.dev
 * The `{id}` placeholder is replaced with the session id; the proxy routes by
 * the leftmost Host label in both cases.
 */
export const previewConfig = {
  urlBase: process.env.PREVIEW_URL_BASE || 'http://{id}.localhost:3020',
  proxyPort: Number(process.env.PREVIEW_PROXY_PORT) || 3020,
  portMin: Number(process.env.PREVIEW_PORT_MIN) || 4100,
  portMax: Number(process.env.PREVIEW_PORT_MAX) || 4109,
  maxSessions: Number(process.env.MAX_PREVIEW_SESSIONS) || 3,
  idleMinutes: Number(process.env.SESSION_IDLE_MINUTES) || 30,
  // Warn the client this many minutes before the idle kill (i.e. once the
  // session has been idle for idleMinutes - idleWarnMinutes). Default 20 →
  // warning fires at 10 min idle for a 30 min TTL.
  idleWarnMinutes: Number(process.env.SESSION_IDLE_WARN_MINUTES) || 20,
  installTimeoutMs: Number(process.env.INSTALL_TIMEOUT_MS) || 300_000,
  devReadyTimeoutMs: Number(process.env.DEV_READY_TIMEOUT_MS) || 120_000,
  messageTimeoutMs: Number(process.env.SESSION_MESSAGE_TIMEOUT_MS) || 600_000,
  // Match the batch jobs model (haiku) — cheap + fast for content edits. Bump
  // via SESSION_CLAUDE_MODEL if a client's edits need a stronger model.
  claudeModel: process.env.SESSION_CLAUDE_MODEL || 'haiku',
  // Extended-thinking budget per Claude turn; 0 turns thinking off. A small
  // budget lets haiku plan multi-file edits instead of guessing.
  claudeThinkingTokens: Number(process.env.SESSION_CLAUDE_THINKING_TOKENS ?? 4000) || 0,
  // Gemini is the default provider for unpaid projects. 3.1 Flash-Lite is the
  // cheap tier (1M context); plain `gemini-3.1-flash` is not offered on the
  // Gemini API — only the `-lite` variant is callable. Override via env.
  geminiModel: process.env.SESSION_GEMINI_MODEL || 'gemini-3.1-flash-lite',
  // Gemini 3 thinking level (MINIMAL, LOW, MEDIUM, HIGH). MEDIUM trades a
  // little latency for far fewer wrong-element and half-done edits.
  geminiThinkingLevel: (process.env.SESSION_GEMINI_THINKING || 'MEDIUM').toUpperCase(),
  // Gemini emits token counts, not dollars — cost is computed from these.
  // Defaults track Gemini 3.1 Flash-Lite pricing (USD per 1M tokens); override
  // per model via env.
  geminiInPricePerM: Number(process.env.SESSION_GEMINI_IN_PRICE) || 0.15,
  geminiOutPricePerM: Number(process.env.SESSION_GEMINI_OUT_PRICE) || 0.6,
};

export const previewUrlFor = (sessionId: string) =>
  previewConfig.urlBase.replace('{id}', sessionId);

const originOf = (value: string | undefined): string | null => {
  if (!value) return null;
  try {
    return new URL(value).origin;
  } catch {
    return null;
  }
};

/**
 * Who may embed a preview in an iframe (CSP frame-ancestors on every proxied
 * HTML page): the preview itself, the Client Hub canvas, and the MCP App
 * sandboxes of Claude (hash-based host derived from the MCP server URL),
 * ChatGPT and Gemini (`scf.usercontent.goog`, Google's MCP Apps sandbox).
 * PREVIEW_FRAME_ANCESTORS overrides the whole list (space separated).
 */
export const previewFrameAncestors = (
  env: Record<string, string | undefined> = process.env
): string[] => {
  const override = env.PREVIEW_FRAME_ANCESTORS?.trim();
  if (override) return override.split(/\s+/).filter(Boolean);
  const out = new Set<string>(["'self'"]);
  const hub = originOf(env.HUB_URL);
  if (hub) out.add(hub);
  const pilot = originOf(env.MCP_PUBLIC_URL || env.BETTER_AUTH_URL);
  if (pilot) {
    out.add(pilot);
    const serverUrl = `${pilot.replace(/\/+$/, '')}/api/mcp`;
    const hash = createHash('sha256').update(serverUrl).digest('hex').slice(0, 32);
    out.add(`https://${hash}.claudemcpcontent.com`);
  }
  out.add('https://claude.ai');
  out.add('https://chatgpt.com');
  out.add('https://*.oaiusercontent.com');
  out.add('https://gemini.google.com');
  out.add('https://scf.usercontent.goog');
  out.add('https://*.scf.usercontent.goog');
  return [...out];
};
