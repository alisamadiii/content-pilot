import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { APP_HTML } from './app/generated/app-html';
import type { McpAuthContext } from './auth-context';
import { claudeSandboxHost, mcpPublicUrl } from './config';
import { APP_MIME, APP_RESOURCE_URI, previewFrameDomain } from './tools/meta';

/**
 * The MCP App: one self-contained HTML document (built by
 * scripts/build-mcp-app.mjs) that hosts render in a sandboxed iframe next to
 * the tool result. Its only CSP ask is `frameDomains` for the live preview
 * origin; no external scripts, styles or fetches.
 *
 * `_meta.ui.domain` is host-dependent and the hosts disagree: Claude wants
 * its hash-based sandbox host (bare host, so the preview's frame-ancestors
 * can allow it); ChatGPT types it as an https origin unique per plugin and
 * rejects anything else ("Couldn't load connector"). The OAuth client's
 * registered name tells us who is asking.
 *
 * Frame domains: Claude documents wildcard origins; ChatGPT documents exact
 * origins only, so ChatGPT gets none until MCP_CHATGPT_FRAME_DOMAINS opts in
 * (the panel falls back to the "open preview" card).
 */
export type HostKind = 'claude' | 'chatgpt' | 'other';

export const hostKind = (clientName: string): HostKind =>
  /claude|anthropic/i.test(clientName) ? 'claude' : /chatgpt|openai/i.test(clientName) ? 'chatgpt' : 'other';

const chatgptFrameDomains = () => {
  const raw = process.env.MCP_CHATGPT_FRAME_DOMAINS?.trim();
  if (!raw) return [];
  return raw === '1' || raw === 'true' ? [previewFrameDomain()] : raw.split(/[\s,]+/).filter(Boolean);
};

const resourceMeta = (host: HostKind) => {
  const frameDomains = host === 'chatgpt' ? chatgptFrameDomains() : [previewFrameDomain()];
  const domain = host === 'claude' ? claudeSandboxHost() : mcpPublicUrl();
  return {
    ui: {
      csp: { connectDomains: [], resourceDomains: [], frameDomains, baseUriDomains: [] },
      domain,
      prefersBorder: true,
    },
    'openai/widgetCSP': { connect_domains: [], resource_domains: [], frame_domains: frameDomains },
    'openai/widgetDomain': mcpPublicUrl(),
    'openai/widgetPrefersBorder': true,
    'openai/widgetDescription': 'Live preview of the website being edited, with unpublished changes and a Publish button.',
  };
};

// Diagnostic: ChatGPT accepts every call yet reports "couldn't confirm the
// connection"; the only outsized response is this 520 KB resource. Serve it a
// small placeholder to see whether size is the blocker. (Temporary.)
const CHATGPT_PLACEHOLDER_HTML = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Live preview</title>
<style>body{margin:0;font:14px system-ui;color:#221f1c;background:#fff;padding:16px}a{color:#c2502f}</style></head>
<body><p><b>Content Pilot</b> preview panel is loading in ChatGPT soon. For now, open the preview link the assistant gives you in a new tab.</p></body></html>`;

export const registerAppResource = (server: McpServer, ctx: McpAuthContext) => {
  const host = hostKind(ctx.clientName);
  const html = host === 'chatgpt' && process.env.MCP_CHATGPT_FULL_APP !== '1' ? CHATGPT_PLACEHOLDER_HTML : APP_HTML;
  server.registerResource(
    'pilot-preview-app',
    APP_RESOURCE_URI,
    {
      title: 'Live preview',
      description: 'Interactive live preview of the website being edited.',
      mimeType: APP_MIME,
      _meta: resourceMeta(host),
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: APP_MIME, text: html, _meta: resourceMeta(host) }],
    })
  );
};
