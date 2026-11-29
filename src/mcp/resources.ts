import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { APP_HTML } from './app/generated/app-html';
import { claudeSandboxHost, mcpPublicUrl } from './config';
import { APP_MIME, APP_RESOURCE_URI, previewFrameDomain } from './tools/meta';

/**
 * The MCP App: one self-contained HTML document (built by
 * scripts/build-mcp-app.mjs) that hosts render in a sandboxed iframe next to
 * the tool result. Its only CSP ask is `frameDomains` for the live preview
 * origin; no external scripts, styles or fetches.
 *
 * `_meta.ui.domain` is host-dependent: Claude wants its hash-based sandbox
 * host (so the preview's frame-ancestors can allow it), ChatGPT reads the
 * legacy `openai/widgetDomain` (our own origin).
 */
const resourceMeta = () => {
  const frameDomains = [previewFrameDomain()];
  return {
    ui: {
      csp: { connectDomains: [], resourceDomains: [], frameDomains, baseUriDomains: [] },
      domain: claudeSandboxHost(),
      prefersBorder: true,
    },
    'openai/widgetCSP': { connect_domains: [], resource_domains: [], frame_domains: frameDomains },
    'openai/widgetDomain': mcpPublicUrl(),
    'openai/widgetPrefersBorder': true,
    'openai/widgetDescription': 'Live preview of the website being edited, with unpublished changes and a Publish button.',
  };
};

export const registerAppResource = (server: McpServer) => {
  server.registerResource(
    'pilot-preview-app',
    APP_RESOURCE_URI,
    {
      title: 'Live preview',
      description: 'Interactive live preview of the website being edited.',
      mimeType: APP_MIME,
      _meta: resourceMeta(),
    },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: APP_MIME, text: APP_HTML, _meta: resourceMeta() }],
    })
  );
};
