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

/**
 * publish / end_session record intent only. A turn cannot publish itself:
 * the pilot refuses while a message is in flight and the turn's edits are
 * committed after the agent finishes. chat.ts spots the call in the agent
 * stream and emits a `session-action` event once the turn is done; the hub
 * runs its own publish / close mutation (role check, feature gate, GitHub
 * branch cleanup all live there). The MCP connector's publish /
 * close_preview do the same work directly because they know the user.
 */
export const PUBLISH_DESCRIPTION =
  'Publish this session\'s changes to the live site. Call it only when the owner asks to publish, go live or make it live. The publish runs right after your reply; tell the owner the site is being published.';

export const END_SESSION_DESCRIPTION =
  'End this preview session and throw away every unpublished change. Call it only when the owner asks to end, cancel or discard the session. Irreversible.';

export const PUBLISH_TOOL_TEXT =
  'Publish queued: it runs as soon as this reply is finished. Tell the owner the site is being published.';

export const END_SESSION_TOOL_TEXT =
  'Session end queued: unpublished changes are discarded as soon as this reply is finished.';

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
