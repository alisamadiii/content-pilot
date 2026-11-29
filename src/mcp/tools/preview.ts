import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { eq } from 'drizzle-orm';
import { existsSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { db } from '@/db';
import { PREVIEW_SESSION_LIVE_STATUSES, previewSession } from '@/db/schema';
import { closeSession } from '@/lib/close-session';
import { createOrJoinSession } from '@/lib/session-service';
import { hasInFlightMessage } from '@/lib/session-inflight';
import { previewConfig, previewUrlFor } from '@/preview/config';
import { buildRepoContext } from '@/preview/repo-context';
import { listSessionChanges } from '@/preview/restore-files';
import { git, repoDir } from '@/worker/git';
import { type McpAuthContext, projectFromGrant } from '../auth-context';
import { loadSessionForMcp, touchActivity } from '../session-access';
import { appOnlyMeta, uiToolMeta } from './meta';
import { emptyProjectsResult, refreshProjects } from './projects';
import { getTier } from '@/lib/settings';
import { FREE_TIER_MESSAGE, tierAllowsAi } from '@/lib/settings-rules';
import { editingRulesFor } from './read';
import { fail, ok, sessionIdSchema, short } from './shared';

const LIVE = new Set<string>(PREVIEW_SESSION_LIVE_STATUSES);

export type PreviewCommit = { sha: string; message: string; at: string };

/** Last commits on the session branch since production (what publish would ship). */
export const sessionCommits = async (dir: string, base: string, limit = 20): Promise<PreviewCommit[]> => {
  try {
    const raw = await git(dir, ['log', `--max-count=${limit}`, '--format=%H%x1f%s%x1f%cI', `${base}..HEAD`]);
    return raw
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [sha, message, at] = line.split('\x1f');
        return { sha, message, at };
      });
  } catch {
    return [];
  }
};

export const previewStatusPayload = async (
  ctx: McpAuthContext,
  session: typeof previewSession.$inferSelect
) => {
  const project = session.projectId ? projectFromGrant(ctx, session.projectId) : null;
  const dir = session.projectId ? repoDir(session.projectId) : null;
  const canInspect = Boolean(dir && existsSync(join(dir, '.git')) && (LIVE.has(session.status) || session.status === 'paused'));
  let changedFiles: Array<{ path: string; status: string }> = [];
  let commits: PreviewCommit[] = [];
  if (canInspect && dir) {
    try {
      const changes = await listSessionChanges(dir);
      changedFiles = changes.files;
      commits = await sessionCommits(dir, changes.base);
    } catch {
      // A clone mid-sync answers nothing rather than failing the poll.
    }
  }
  const chatBusy = LIVE.has(session.status) ? await hasInFlightMessage(session.id) : false;
  const idleMs = Date.now() - new Date(session.lastActivityAt ?? session.createdAt).getTime();
  return {
    sessionId: session.id,
    projectId: session.projectId,
    projectName: project?.name ?? session.repo,
    status: session.status,
    error: session.error,
    previewUrl: previewUrlFor(session.id),
    branch: session.branch,
    changedFiles,
    commits,
    chatBusy,
    canPublish: Boolean(project?.canPublish) && changedFiles.length > 0 && !chatBusy && LIVE.has(session.status),
    idleMinutes: Math.floor(idleMs / 60_000),
    idleLimitMinutes: previewConfig.idleMinutes,
  };
};

export const registerPreviewTools = (server: McpServer, ctx: McpAuthContext) => {
  server.registerTool(
    'open_preview',
    {
      title: 'Open live preview',
      description:
        "Start (or join) the live preview session for one of the user's websites and show it in the chat. Returns a sessionId every other tool needs, plus the preview URL. The dev server takes 10-60 seconds to boot: the result may say `starting` or `installing` — poll get_preview_status until it is `ready` before editing. Only one preview per website runs at a time; calling this again joins it.",
      inputSchema: {
        projectId: z
          .string()
          .uuid()
          .optional()
          .describe('From list_projects. Optional when the user has exactly one website.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
      _meta: uiToolMeta(['model', 'app']),
    },
    async ({ projectId }) => {
      const refresh = await refreshProjects(ctx);
      const { projects } = refresh;
      if (!projects.length) return emptyProjectsResult(refresh, ctx.email);
      let project = projectId ? projects.find((p) => p.id === projectId) : null;
      if (!projectId) {
        if (projects.length === 1) project = projects[0];
        else
          return fail(
            `Which website? Pass projectId. Options:\n${projects.map((p) => `- ${p.name}: ${p.id}`).join('\n')}`
          );
      }
      if (!project) return fail(`No website with projectId ${projectId} is available to this account. Call list_projects.`);
      const tier = await getTier(project.id);
      if (!tierAllowsAi(tier)) return fail(FREE_TIER_MESSAGE, { code: 'tier_free' });

      const result = await createOrJoinSession({
        projectId: project.id,
        owner: project.owner,
        repo: project.repo,
        source: project.source,
        branch: project.branch,
        commitAuthorName: project.commitAuthorName,
        commitAuthorEmail: project.commitAuthorEmail,
        requestedBy: `mcp:${ctx.clientName}:${ctx.email ?? ctx.sub}`,
      });
      if (!result.ok) {
        if (result.code === 'branch_mismatch') {
          return fail(
            `${result.message} (session ${result.session.id} on branch ${result.session.branch}). Ask the user to close it from the Client Hub, or call close_preview with that sessionId.`,
            { sessionId: result.session.id, status: result.session.status }
          );
        }
        return fail(result.message, { code: result.code });
      }
      const { session, created } = result;
      await touchActivity(session.id);
      const payload = await previewStatusPayload(ctx, session);
      const booting = session.status !== 'ready';
      // Already serving (joined/revived): hand over the site map right away so
      // the model can go straight to search/edit without another round trip.
      let overviewText = '';
      let overview: Record<string, unknown> | undefined;
      if (!booting) {
        try {
          const context = await buildRepoContext(repoDir(project.id));
          overviewText = `${context.text}\n\n${editingRulesFor(tier)}`;
          overview = {
            framework: context.framework,
            routes: [...context.routes.entries()].map(([path, file]) => ({ path, file })),
            components: context.components,
            cmsFiles: context.cmsFiles,
            imageDirs: context.imageDirs,
            publicDir: context.publicRel,
          };
        } catch {
          // Fall back to get_site_overview.
        }
      }
      return ok(
        [
          `${created ? 'Started' : 'Joined'} preview session ${session.id} for ${project.name} (${session.status}).`,
          `Preview URL: ${payload.previewUrl}`,
          booting
            ? 'The dev server is booting; poll get_preview_status every ~5 seconds until status is "ready" before reading or editing files, then call get_site_overview once.'
            : overviewText
              ? 'The preview is ready. Site overview and editing rules follow — no need to call get_site_overview.'
              : 'The preview is ready. Call get_site_overview to learn the site structure before editing.',
          payload.changedFiles.length
            ? `This session already has ${payload.changedFiles.length} unpublished change(s).`
            : '',
          overviewText,
        ]
          .filter(Boolean)
          .join('\n'),
        { ...payload, created, ...(overview ? { overview } : {}) }
      );
    }
  );

  const statusHandler = async ({ sessionId, heartbeat }: { sessionId: string; heartbeat?: boolean }) => {
    const [session] = await db.select().from(previewSession).where(eq(previewSession.id, sessionId)).limit(1);
    if (!session) return fail(`No preview session "${sessionId}". Call open_preview.`);
    if (!session.projectId || !projectFromGrant(ctx, session.projectId)) {
      return fail("This preview belongs to a project you don't have access to.");
    }
    if (heartbeat && LIVE.has(session.status)) await touchActivity(session.id);
    const payload = await previewStatusPayload(ctx, session);
    const lines = [`Session ${session.id}: ${session.status}${session.error ? ` — ${session.error}` : ''}.`];
    if (session.status === 'ready') lines.push(`Preview: ${payload.previewUrl}`);
    if (payload.changedFiles.length) {
      lines.push(
        `${payload.changedFiles.length} unpublished change(s): ${payload.changedFiles.map((f) => f.path).slice(0, 15).join(', ')}`
      );
    }
    if (payload.chatBusy) lines.push('A Client Hub chat edit is in flight; wait before writing.');
    return ok(lines.join('\n'), payload);
  };

  // Model-facing: no UI meta, so polling never spawns another preview panel.
  server.registerTool(
    'get_preview_status',
    {
      title: 'Preview status',
      description:
        'Current state of a preview session: status (starting/installing/ready/paused/…), preview URL, files changed since the live site, recent commits, and whether a Client Hub chat edit is in flight. Poll this every ~5 seconds after open_preview until status is "ready"; no need to call it after edits.',
      inputSchema: { sessionId: sessionIdSchema },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    ({ sessionId }) => statusHandler({ sessionId })
  );

  // Panel-facing twin: hidden from the model, called by the preview app to
  // refresh itself (and to keep the session alive while the user watches).
  server.registerTool(
    'app_preview_status',
    {
      title: 'Preview status (panel)',
      description: 'Internal: used by the preview panel to refresh. Not for the model.',
      inputSchema: {
        sessionId: sessionIdSchema,
        heartbeat: z.boolean().optional().describe('True while the user is looking at the panel.'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      _meta: appOnlyMeta(),
    },
    statusHandler
  );

  server.registerTool(
    'close_preview',
    {
      title: 'Close preview',
      description:
        'End the preview session without publishing. Unpublished edits stay on the session branch (not live) unless `discard` is true. Use when the user is done or wants to abandon the changes.',
      inputSchema: {
        sessionId: sessionIdSchema,
        discard: z.boolean().optional().describe('Also throw away the unpublished edits.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
    },
    async ({ sessionId, discard }) => {
      const access = await loadSessionForMcp(ctx, sessionId);
      if (!access.ok) return fail(access.error);
      const status = await closeSession(sessionId, discard ? 'discard' : undefined);
      return ok(
        `Preview session ${sessionId} closed${discard ? '; unpublished edits discarded' : ''}. Nothing was published.`,
        { sessionId, status, previewUrl: previewUrlFor(sessionId), changedFiles: [], commits: [], canPublish: false }
      );
    }
  );
};

export { short };
