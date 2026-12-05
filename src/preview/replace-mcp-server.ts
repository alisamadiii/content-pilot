import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { describeReplace, REPLACE_TOOL_DESCRIPTION, replaceInFiles } from './replace-in-files';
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
 * Stdio MCP server exposing the session tools (`replace_in_files`,
 * `list_changes`, `revert_files`, `publish`, `end_session`) to the Gemini CLI (Claude gets the same
 * tools in-process via createSdkMcpServer). Registered once in the
 * isolated Gemini settings (gemini-setup.ts); the CLI spawns it per run with
 * the session clone as cwd, which is the only thing it reads — so a server
 * started outside a clone refuses rather than editing the wrong tree.
 *
 * Run with: tsx src/preview/replace-mcp-server.ts
 */
export const replaceToolInput = {
  find: z.string().describe('Exact text to find (case-sensitive, not a regex). At least 3 characters.'),
  replace: z.string().describe('Replacement text.'),
  include: z
    .array(z.string())
    .optional()
    .describe('Optional path fragments; only files whose path contains one are touched, e.g. ["src/components"].'),
};

const main = async () => {
  const dir = process.cwd();
  const server = new McpServer({ name: 'pilot', version: '1.0.0' });
  server.registerTool(
    'replace_in_files',
    { description: REPLACE_TOOL_DESCRIPTION, inputSchema: replaceToolInput },
    async ({ find, replace, include }) => {
      const result = replaceInFiles({ dir, find, replace, include });
      return {
        content: [{ type: 'text', text: describeReplace(result) }],
        isError: !result.ok,
      };
    }
  );
  server.registerTool(
    'list_changes',
    { description: LIST_CHANGES_DESCRIPTION, inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: await listChangesText(dir) }] })
  );
  server.registerTool(
    'revert_files',
    { description: REVERT_FILES_DESCRIPTION, inputSchema: revertToolInput },
    async ({ paths }) => {
      const result = await revertText(dir, paths);
      return { content: [{ type: 'text', text: result.text }], isError: !result.ok };
    }
  );
  // Intent only; chat.ts acts on the call after the turn (see pilot-tools.ts).
  server.registerTool(
    'publish',
    { description: PUBLISH_DESCRIPTION, inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: PUBLISH_TOOL_TEXT }] })
  );
  server.registerTool(
    'end_session',
    { description: END_SESSION_DESCRIPTION, inputSchema: {} },
    async () => ({ content: [{ type: 'text', text: END_SESSION_TOOL_TEXT }] })
  );
  await server.connect(new StdioServerTransport());
};

// Only start the server when executed directly (tests import the schema).
if (process.argv[1] && /replace-mcp-server\.(ts|js)$/.test(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`replace-mcp-server: ${(error as Error).message}\n`);
    process.exit(1);
  });
}
