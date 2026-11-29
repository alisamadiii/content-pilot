import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpAuthContext } from './auth-context';
import { registerAppResource } from './resources';
import { registerTools } from './tools';

export const SERVER_INSTRUCTIONS = `Content Pilot lets you edit the user's website while they watch a live preview, then publish.
Workflow: list_projects → open_preview (poll get_preview_status until "ready") → get_site_overview → search_files / read_file → edit_file / write_files / replace_in_files (each call is verified against the running site and committed) → ask the user → publish { confirm: true }.
Nothing is live until publish. Keep replies short: say what changed in one sentence; the preview updates on its own.`;

/**
 * One McpServer per request (stateless Streamable HTTP): tools close over the
 * caller's auth context, so every tool call is scoped to the grant's user and
 * projects without a session registry.
 */
export const createMcpServer = (ctx: McpAuthContext) => {
  const server = new McpServer(
    { name: 'content-pilot', title: 'Content Pilot', version: '1.0.0' },
    { instructions: SERVER_INSTRUCTIONS }
  );
  registerTools(server, ctx);
  registerAppResource(server);
  return server;
};
