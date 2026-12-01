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
import type { McpAuthContext } from '../auth-context';
import { fetchImage, type FetchedImage, imageFromBytes, pathForImage } from '../fetch-image';
import { mcpPublicUrl } from '../config';
import { signUploadToken, UPLOAD_TOKEN_TTL_SECONDS, verifyUploadToken } from '../upload-token';
import { appOnlyMeta, uiToolMeta } from './meta';
import { db } from '@/db';
import { previewSession } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { applyEdits, MAX_WRITE_CHARS, MAX_WRITE_TOTAL_CHARS, safeRepoPath } from '../files';
import { withProjectLock } from '../project-lock';
import { loadSessionForMcp, recordMcpCommit, sessionAuthor, type SessionRow, touchActivity } from '../session-access';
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

type WriteInput = {
  summary: string;
  commitMessage: string;
  apply: (dir: string) => Promise<void> | void;
  extra?: () => Record<string, unknown>;
  describe?: () => string | null;
};

/**
 * Shared write path for a ready session: project lock → no chat edit in
 * flight → runWriteCycle (apply, verify, commit-or-discard) → transcript row
 * + event. Also used by the upload-link route, which has no MCP context.
 */
export const commitToSession = async (
  session: SessionRow,
  clientName: string,
  input: WriteInput
): Promise<CallToolResult> => {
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
      commitMessage: `${input.commitMessage} (via ${clientName})`,
      apply: () => input.apply(dir),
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
    await recordMcpCommit(session.id, outcome.sha, outcome.changedFiles, input.summary, clientName);
    return ok(
      `${described ? `${described}\n` : ''}Committed ${short(outcome.sha)}: ${input.summary}. Changed: ${listText(outcome.changedFiles)}. The preview at ${previewUrl} has updated; nothing is live until publish.`,
      { ok: true, sha: outcome.sha, sessionId: session.id, previewUrl, changedFiles: outcome.changedFiles, summary: input.summary, ...extra }
    );
  });
};

const runWrite = async (ctx: McpAuthContext, input: WriteInput & { sessionId: string }): Promise<CallToolResult> => {
  const access = await loadSessionForMcp(ctx, input.sessionId, { requireReady: true });
  if (!access.ok) return fail(access.error);
  return commitToSession(access.session, ctx.clientName, input);
};

/** Writes one image into the session's clone (upload_image and the upload link share it). */
export const saveImageToSession = (
  session: SessionRow,
  clientName: string,
  input: { path: string; image: FetchedImage; summary: string }
): Promise<CallToolResult> => {
  const { image, path } = input;
  const target = pathForImage(path, image.ext);
  let replaced = false;
  return commitToSession(session, clientName, {
    summary: input.summary,
    commitMessage: `Upload ${target}: ${input.summary}`,
    apply: async (dir) => {
      const checked = safeRepoPath(dir, target);
      if (!checked.ok) throw new Error(checked.error);
      const full = join(dir, checked.path);
      replaced = existsSync(full);
      await mkdir(dirname(full), { recursive: true });
      await writeFile(full, image.bytes);
    },
    extra: () => ({ path: target, bytes: image.bytes.byteLength, mime: image.mime, replaced }),
    describe: () =>
      [
        `${replaced ? 'Replaced' : 'Added'} ${target} (${image.mime}, ${Math.round(image.bytes.byteLength / 1024)} KB).`,
        target !== path
          ? `The image is a ${image.ext.toUpperCase()}, so it was saved as ${target} instead of ${path}: update every reference to the old path (search_files), and the old file is still there.`
          : '',
        image.bytes.byteLength > 1024 * 1024 ? 'It is over 1 MB; that is fine for the preview but a smaller export loads faster.' : '',
      ]
        .filter(Boolean)
        .join(' '),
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
        apply: async (dir) => {
          const targets = files.map((f) => ({ ...f, checked: safeRepoPath(dir, f.path) }));
          const bad = targets.find((t) => !t.checked.ok);
          if (bad && !bad.checked.ok) throw new Error(bad.checked.error);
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
    'upload_image',
    {
      title: 'Upload image',
      description:
        "Save an image into the site (new file or replacing an existing one) in one verified commit. Use it whenever the user attaches a photo or gives an image link: pass the attached file as `image` (ChatGPT) or an https link as `url`. Keep the existing file's path to replace it in place (e.g. the current owner photo), so nothing else has to change; the extension is matched to the real image type and the result says if the path changed. JPG, PNG, WebP or GIF, up to 10 MB. If you cannot pass the attached file (Claude), call it with neither: an upload box appears in the chat (plus a fallback link) and the user drops the photo there.",
      inputSchema: {
        sessionId: sessionIdSchema,
        path: z.string().min(1).max(500).describe('Repo path to write, e.g. "src/assets/owners/josh.webp".'),
        image: z
          .object({
            download_url: z.string(),
            file_id: z.string(),
            mime_type: z.string().optional(),
            file_name: z.string().optional(),
          })
          .strict()
          .optional()
          .describe('The image the user attached in the chat.'),
        url: z.string().max(2000).optional().describe('A public https link to the image, when there is no attached file.'),
        summary: summarySchema,
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: true },
      _meta: { ...uiToolMeta(['model', 'app']), 'openai/fileParams': ['image'] },
    },
    async ({ sessionId, path, image, url, summary }) => {
      const source = image?.download_url ?? url;
      if (!source) {
        // Claude can't pass chat attachments to tools: the panel shows an
        // upload box (app_upload_image), with a link as the fallback.
        const access = await loadSessionForMcp(ctx, sessionId, { requireReady: true });
        if (!access.ok) return fail(access.error);
        const token = signUploadToken({ sid: sessionId, path, summary, client: ctx.clientName });
        if (!token) return fail('Image uploads are not configured on this server. Ask the user for a public https link to the image.');
        const link = `${mcpPublicUrl()}/mcp/upload/${token}`;
        return ok(
          `An upload box for ${path} is now showing in the chat: tell the user to drop the photo there (it saves into this preview; the panel tells you when it's done). If they can't see the box, give them this link instead (valid 30 minutes): ${link}`,
          {
            sessionId,
            projectName: access.project.name,
            status: access.session.status,
            uploadToken: token,
            uploadUrl: link,
            path,
            expiresInSeconds: UPLOAD_TOKEN_TTL_SECONDS,
          }
        );
      }
      let fetched: FetchedImage;
      try {
        fetched = await fetchImage(source);
      } catch (error) {
        return fail(error instanceof Error ? error.message : 'Could not download the image.');
      }
      const access = await loadSessionForMcp(ctx, sessionId, { requireReady: true });
      if (!access.ok) return fail(access.error);
      return saveImageToSession(access.session, ctx.clientName, { path, image: fetched, summary });
    }
  );

  // The panel's upload box (Claude can't hand chat attachments to tools). The
  // signed token from upload_image is the authorization: one session, one path.
  server.registerTool(
    'app_upload_image',
    {
      title: 'Upload image (panel)',
      description: 'Internal: used by the preview panel upload box. Not for the model.',
      inputSchema: {
        token: z.string().min(10).max(4000),
        data: z.string().min(1).max(14_500_000).describe('Base64 image bytes.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: appOnlyMeta(),
    },
    async ({ token, data }) => {
      const payload = verifyUploadToken(token);
      if (!payload) return fail('This upload box has expired. Ask the AI for a new one.');
      let image: FetchedImage;
      try {
        image = imageFromBytes(new Uint8Array(Buffer.from(data, 'base64')));
      } catch (error) {
        return fail(error instanceof Error ? error.message : 'That file is not an image.');
      }
      const [session] = await db.select().from(previewSession).where(eq(previewSession.id, payload.sid)).limit(1);
      if (!session || session.status !== 'ready' || !session.port) {
        return fail('The preview is not running. Ask the AI to open the preview again.');
      }
      return saveImageToSession(session, payload.client, { path: payload.path, image, summary: payload.summary });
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
