import { z } from 'zod';
import {
  listSessionChanges,
  MAX_RESTORE_PATHS,
  restoreFiles,
  sessionCommits,
} from './restore-files';

/**
 * The session tools the hub chat shares with the MCP connector, as plain
 * functions over a clone directory. Both chat servers register them: the
 * Claude Agent SDK in-process server (run-session-claude.ts) and the Gemini
 * stdio server (replace-mcp-server.ts). Text formats match the MCP tools in
 * src/mcp/tools/read.ts (list_changes) and write.ts (revert_files), so the
 * model sees the same thing whichever way it reaches the site. Nothing here
 * commits: the chat turn commits the working tree afterwards, exactly as it
 * does for an Edit.
 */

export const LIST_CHANGES_DESCRIPTION =
  'Files changed in this session compared to the live site, and the commits that would be published.';

export const REVERT_FILES_DESCRIPTION =
  'Put files (or folders, or "." for everything) back to their live-site version, discarding this session\'s edits to them. Use this to undo; never retype old content from memory.';

export const revertToolInput = {
  paths: z
    .array(z.string().min(1).max(500))
    .min(1)
    .max(MAX_RESTORE_PATHS)
    .describe('Paths relative to the site root, folders allowed; "." reverts everything this session changed.'),
};

export const listChangesText = async (dir: string): Promise<string> => {
  const changes = await listSessionChanges(dir);
  if (!changes.files.length) return 'No unpublished changes.';
  const commits = await sessionCommits(dir, changes.base);
  return [
    `${changes.files.length} changed file(s):`,
    ...changes.files.map((f) => `${f.status} ${f.path}`),
    '',
    'Commits:',
    ...commits.map((c) => `${c.sha.slice(0, 7)} ${c.message}`),
  ].join('\n');
};

export const revertText = async (
  dir: string,
  paths: string[]
): Promise<{ ok: boolean; text: string }> => {
  const result = await restoreFiles({ dir, paths });
  if (!result.ok) return { ok: false, text: result.error };
  const skipped = result.skipped.length ? `, skipped protected ${result.skipped.join(', ')}` : '';
  return {
    ok: true,
    text: `Restored ${result.restored.length}, removed ${result.removed.length}${skipped}.`,
  };
};
