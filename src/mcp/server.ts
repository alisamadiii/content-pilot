import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpAuthContext } from './auth-context';
import { mcpPublicUrl } from './config';
import { registerAppResource } from './resources';
import { registerTools } from './tools';

export const SERVER_INSTRUCTIONS = `Content Pilot lets you edit the user's website while they watch a live preview, then publish.
Workflow: list_projects → open_preview (if it says "starting", poll get_preview_status every ~5 s until "ready") → the overview and editing rules arrive with open_preview (or get_site_overview) → search_files (hits include context) → edit_file / write_files / replace_in_files → publish { confirm: true } only when the user asks to go live.
Behaviour: small, unambiguous changes (copy, one image, one colour or size, removing one item, centering, making something bigger) — do them immediately in ONE write call and report in one sentence; the live preview is the confirmation and the owner can revert from the panel. Never present a plan, options or "my thoughts" for small changes. Ask first only when the target is genuinely ambiguous, when the change adds a section / restructures a page / touches more than ~3 files, or before publishing. Read each file at most once; a write tool's result is authoritative, do not re-read to verify. Nothing is live until publish; do not offer to publish unless the user mentions it.`;

/**
 * One McpServer per request (stateless Streamable HTTP): tools close over the
 * caller's auth context, so every tool call is scoped to the grant's user and
 * projects without a session registry.
 */
export const createMcpServer = (ctx: McpAuthContext) => {
  const origin = mcpPublicUrl();
  const server = new McpServer(
    {
      name: 'content-pilot',
      title: 'Content Pilot',
      version: '1.0.0',
      websiteUrl: origin,
      // Same-origin per the MCP icon rules; the hub logo with rounded corners.
      icons: [
        { src: `${origin}/mcp-icon.png`, mimeType: 'image/png', sizes: ['512x512'] },
        { src: `${origin}/mcp-icon-256.png`, mimeType: 'image/png', sizes: ['256x256'] },
      ],
    },
    { instructions: SERVER_INSTRUCTIONS }
  );
  registerTools(server, ctx);
  registerAppResource(server, ctx);
  return server;
};
