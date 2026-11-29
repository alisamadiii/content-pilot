import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { McpAuthContext } from '../auth-context';
import { registerPreviewTools } from './preview';
import { registerProjectTools } from './projects';
import { registerPublishTools } from './publish';
import { registerReadTools } from './read';
import { registerWriteTools } from './write';

export const registerTools = (server: McpServer, ctx: McpAuthContext) => {
  registerProjectTools(server, ctx);
  registerPreviewTools(server, ctx);
  registerReadTools(server, ctx);
  registerWriteTools(server, ctx);
  registerPublishTools(server, ctx);
};
