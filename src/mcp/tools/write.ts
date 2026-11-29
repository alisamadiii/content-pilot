import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { existsSync } from 'fs';
import { mkdir, readFile, writeFile } from 'fs/promises';
import { dirname, join } from 'path';
import { z } from 'zod';
import { hasInFlightMessage, IN_FLIGHT_MESSAGE } from '@/lib/session-inflight';
import { previewUrlFor } from '@/preview/config';
import { buildRepoContext } from '@/preview/repo-context';
import { describeReplace, REPLACE_TOOL_DESCRIPTION, replaceInFiles, type ReplaceResult } from '@/preview/replace-in-files';
import { MAX_RESTORE_PATHS, restoreFiles, type RestoreResult } from '@/preview/restore-files';
import { repoDir } from '@/worker/git';
import { replaceToolInput } from '@/preview/replace-mcp-server';
import type { Tier } from '@/lib/settings-rules';
import { tierAllowsNewPages } from '@/lib/settings-rules';
import type { McpAuthContext } from '../auth-context';
import { applyEdits, MAX_WRITE_CHARS, MAX_WRITE_TOTAL_CHARS, safeRepoPath } from '../files';
import { isPageRoutePath, NEW_PAGE_REFUSAL } from '../page-paths';
import { withProjectLock } from '../project-lock';
import { loadSessionForMcp, recordMcpCommit, sessionAuthor, touchActivity } from '../session-access';
import { runWriteCycle } from '../write-cycle';
import { fail, listText, ok, sessionIdSchema, short } from './shared';

const summarySchema = z
  .string()
  .trim()
  .min(3)
  .max(120)
  .describe('One line for the commit and the owner\'s transcript, e.g. "Update hero headline".');

// Route maps are rebuilt per write (cheap walk) but cached briefly so a burst
// of edits does not re-walk the tree each time.
const routeCache = new Map<string, { at: number; routes: Map<string, string> }>();
const routesFor = async (dir: string) => {
  const cached = routeCache.get(dir);
  if (cached && Date.now() - cached.at < 60_000) return cached.routes;
  try {
    const { routes } = await buildRepoContext(dir);
    routeCache.set(dir, { at: Date.now(), routes });
    return routes;
  } catch {
    return null;
  }
};

/**
 * Shared write path: ready session → project lock → no chat edit in flight →
 * runWriteCycle (apply, verify, commit-or-discard) → transcript row + event.
 */
const runWrite = async (
  ctx: McpAuthContext,
  input: {
    sessionId: string;
    summary: string;
    commitMessage: string;
    apply: (dir: string, tier: Tier) => Promise<void> | void;
    extra?: () => Record<string, unknown>;
    describe?: () => string | null;
  }
): Promise<CallToolResult> => {
  const access = await loadSessionForMcp(ctx, input.sessionId, { requireReady: true });
  if (!access.ok) return fail(access.error);
  const { session, tier } = access;
  const dir = repoDir(session.projectId);
  const previewUrl = previewUrlFor(session.id);
  return withProjectLock(session.projectId ?? session.id, async () => {
    if (await hasInFlightMessage(session.id)) return fail(IN_FLIGHT_MESSAGE);
    const outcome = await runWriteCycle({
      dir,
      branch: session.branch,
      author: sessionAuthor(session),
      port: session.port,
      routes: await routesFor(dir),
      commitMessage: `${input.commitMessage} (via ${ctx.clientName})`,
      apply: () => input.apply(dir, tier),
    });
    await touchActivity(session.id);
    const extra = input.extra?.() ?? {};
    if (!outcome.ok) {
      return fail(outcome.error, { sessionId: session.id, previewUrl, changedFiles: outcome.changedFiles, ...extra });
    }
    const described = input.describe?.();
    if (!outcome.sha) {
      return ok(`${described ? `${described}\n` : ''}Nothing changed on disk, so nothing was committed.`, {
        ok: true,
        sha: null,
        sessionId: session.id,
        previewUrl,
        changedFiles: [],
        ...extra,
      });
    }
    await recordMcpCommit(session.id, outcome.sha, outcome.changedFiles, input.summary, ctx.clientName);
    return ok(
      `${described ? `${described}\n` : ''}Committed ${short(outcome.sha)}: ${input.summary}. Changed: ${listText(outcome.changedFiles)}. The preview at ${previewUrl} has updated; nothing is live until publish.`,
      { ok: true, sha: outcome.sha, sessionId: session.id, previewUrl, changedFiles: outcome.changedFiles, summary: input.summary, ...extra }
    );
  });
};

export const registerWriteTools = (server: McpServer, ctx: McpAuthContext) => {
  server.registerTool(
    'edit_file',
    {
      title: 'Edit file',
      description:
        'Make exact text replacements in one existing file. Each `find` must match exactly once (include surrounding context) unless replaceAll is set. All edits are applied together, verified against the running preview, and committed as one change; if the page breaks, everything is reverted and the error comes back. The live preview IS the confirmation step: for small, clear requests call this directly instead of proposing a plan; the owner can revert from the preview panel. Do not re-read the file afterwards — the result is authoritative.',
      inputSchema: {
        sessionId: sessionIdSchema,
        path: z.string().min(1).max(500),
        edits: z
          .array(
            z.object({
              find: z.string().min(1).max(20_000),
              replace: z.string().max(100_000),
              replaceAll: z.boolean().optional(),
            })
          )
          .min(1)
          .max(20),
        summary: summarySchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    async ({ sessionId, path, edits, summary }) =>
      runWrite(ctx, {
        sessionId,
        summary,
        commitMessage: `Edit ${path}: ${summary}`,
        apply: async (dir) => {
          const checked = safeRepoPath(dir, path);
          if (!checked.ok) throw new Error(checked.error);
          let before: string;
          try {
            before = await readFile(join(dir, checked.path), 'utf8');
          } catch {
            throw new Error(`"${checked.path}" does not exist. Use write_files to create a file.`);
          }
          const result = applyEdits(before, edits);
          if (!result.ok) throw new Error(result.error);
          await writeFile(join(dir, checked.path), result.text, 'utf8');
        },
      })
  );

  server.registerTool(
    'write_files',
    {
      title: 'Write files',
      description:
        'Create or overwrite up to 10 files with full contents in one verified commit. Prefer edit_file for small changes to existing files. Never use this for package.json, lockfiles, .env or config.',
      inputSchema: {
        sessionId: sessionIdSchema,
        files: z
          .array(z.object({ path: z.string().min(1).max(500), content: z.string().max(MAX_WRITE_CHARS) }))
          .min(1)
          .max(10),
        summary: summarySchema,
      },
      // Reversible: one commit on the preview branch, undone with revert_files;
      // nothing is live until publish.
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId, files, summary }) => {
      const total = files.reduce((sum, f) => sum + f.content.length, 0);
      if (total > MAX_WRITE_TOTAL_CHARS) return fail(`Too much content in one call (${total} chars). Split it up.`);
      return runWrite(ctx, {
        sessionId,
        summary,
        commitMessage: `Write ${files.length === 1 ? files[0].path : `${files.length} files`}: ${summary}`,
        apply: async (dir, tier) => {
          const targets = files.map((f) => ({ ...f, checked: safeRepoPath(dir, f.path) }));
          const bad = targets.find((t) => !t.checked.ok);
          if (bad && !bad.checked.ok) throw new Error(bad.checked.error);
          // Basic tier: overwriting an existing page is fine, a new one isn't.
          if (!tierAllowsNewPages(tier)) {
            const newPage = targets.find(
              (t) => t.checked.ok && isPageRoutePath(t.checked.path) && !existsSync(join(dir, t.checked.path))
            );
            if (newPage) throw new Error(NEW_PAGE_REFUSAL);
          }
          for (const target of targets) {
            if (!target.checked.ok) continue;
            const full = join(dir, target.checked.path);
            await mkdir(dirname(full), { recursive: true });
            await writeFile(full, target.content, 'utf8');
          }
        },
      });
    }
  );

  server.registerTool(
    'replace_in_files',
    {
      title: 'Replace across site',
      description: `${REPLACE_TOOL_DESCRIPTION} Verified and committed like every write.`,
      inputSchema: { sessionId: sessionIdSchema, ...replaceToolInput, summary: summarySchema },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId, find, replace, include, summary }) => {
      let result: ReplaceResult | null = null;
      return runWrite(ctx, {
        sessionId,
        summary,
        commitMessage: `Replace "${find.slice(0, 40)}": ${summary}`,
        apply: (dir) => {
          result = replaceInFiles({ dir, find, replace, include });
          if (!result.ok) throw new Error(result.error);
        },
        describe: () => (result ? describeReplace(result) : null),
        extra: () => (result?.ok ? { files: result.files, total: result.total } : {}),
      });
    }
  );

  server.registerTool(
    'revert_files',
    {
      title: 'Revert to live site',
      description:
        'Put files (or folders, or "." for everything) back to their live-site version, discarding this session\'s edits to them. Committed like a normal change so the preview updates.',
      inputSchema: {
        sessionId: sessionIdSchema,
        paths: z.array(z.string().min(1).max(500)).min(1).max(MAX_RESTORE_PATHS),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    async ({ sessionId, paths }) => {
      let result: RestoreResult | null = null;
      const label = paths.length === 1 ? (paths[0] === '.' ? 'all changes' : paths[0]) : `${paths.length} paths`;
      return runWrite(ctx, {
        sessionId,
        summary: `Revert ${label} to the live site`,
        commitMessage: `Reverted ${label} to the live site`,
        apply: async (dir) => {
          result = await restoreFiles({ dir, paths });
          if (!result.ok) throw new Error(result.error);
        },
        describe: () =>
          result?.ok
            ? `Restored ${result.restored.length}, removed ${result.removed.length}${result.skipped.length ? `, skipped protected ${result.skipped.join(', ')}` : ''}.`
            : null,
        extra: () =>
          result?.ok ? { restored: result.restored, removed: result.removed, skipped: result.skipped } : {},
      });
    }
  );
};
