import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpAuthContext } from './auth-context';
import { mcpPublicUrl } from './config';
import { registerAppResource } from './resources';
import { registerTools } from './tools';

export const SERVER_INSTRUCTIONS = `Content Pilot gives you full control of the user's website (any edit, new pages, redesigns) while they watch a live preview, then publish.
Workflow: list_projects → (more than one website: show the list and ask which one, never pick yourself) → open_preview (if it says "starting", poll get_preview_status every ~5 s until "ready") → the site overview (routes, files, the site's AGENTS.md notes and skills) arrives with open_preview (or get_site_overview); read its AGENTS.md notes before the first edit, they say what the site is and how it is built → search_files → edit_file / write_files / replace_in_files → publish { confirm: true } only when the user asks to go live.
If the user only mentions Content Pilot with no request: call list_projects; with one website open_preview it, with several list them and wait for the user's choice; then reply with the website, a few things they can ask, and every skill from the overview as "/name: description".
Skills: when the user types /name or asks for a skill, call get_skill and follow its steps.
Images: when the user attaches a photo or gives an image link, save it with upload_image (keep the existing file's path to replace it).`;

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
