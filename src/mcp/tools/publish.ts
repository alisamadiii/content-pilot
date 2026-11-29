import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { hasInFlightMessage, IN_FLIGHT_MESSAGE } from '@/lib/session-inflight';
import { previewUrlFor } from '@/preview/config';
import type { McpAuthContext } from '../auth-context';
import { HubError, hubPublish, isHubConfigured } from '../hub-client';
import { withProjectLock } from '../project-lock';
import { loadSessionForMcp } from '../session-access';
import { uiToolMeta } from './meta';
import { fail, ok, sessionIdSchema, short } from './shared';

const NETLIFY_TEXT: Record<string, string> = {
  deploying: 'Netlify is building and deploying the site now (a few minutes).',
  needs_netlify: 'The edits are saved, but the site has no Netlify host yet — the owner must connect Netlify in the Client Hub to put it online.',
  failed: 'The edits are saved, but the Netlify deploy failed; the owner can redeploy from the Client Hub.',
};

export const registerPublishTools = (server: McpServer, ctx: McpAuthContext) => {
  server.registerTool(
    'publish',
    {
      title: 'Publish to live site',
      description:
        "Publish every change in the preview session to the live website (GitHub projects: one commit pushed to the default branch, the site's host deploys it; uploaded projects: Netlify deploy). This is the only step that affects the real site — ALWAYS confirm with the user first and pass confirm: true. The preview session ends afterwards.",
      inputSchema: {
        sessionId: sessionIdSchema,
        confirm: z.literal(true).describe('The user explicitly asked to publish.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
      _meta: uiToolMeta(['model', 'app']),
    },
    async ({ sessionId }) => {
      const access = await loadSessionForMcp(ctx, sessionId);
      if (!access.ok) return fail(access.error);
      const { session, project } = access;
      if (!project.canPublish) {
        return fail('Publishing is not enabled for this website on this account. The owner can publish from the Client Hub.');
      }
      if (!isHubConfigured()) return fail('Publishing is not configured on this server (HUB_URL / HUB_API_URL).');
      return withProjectLock(session.projectId ?? session.id, async () => {
        if (await hasInFlightMessage(session.id)) return fail(IN_FLIGHT_MESSAGE);
        let result;
        try {
          result = await hubPublish(ctx.sub, { projectId: project.id, sessionId: session.id });
        } catch (error) {
          return fail(error instanceof HubError ? error.message : 'Publishing failed. Try again in a moment.');
        }
        if (!result.ok) {
          const text =
            result.code === 'merge_conflict'
              ? 'The live site changed while you were editing, so these edits cannot be published automatically. They are saved on the session branch — the owner should contact their developer to finish publishing.'
              : result.message;
          return fail(text, { code: result.code, sessionId: session.id });
        }
        const netlifyNote = result.netlify ? NETLIFY_TEXT[result.netlify] ?? '' : '';
        const text = result.merged
          ? `Published commit ${short(result.sha)} to ${project.name}. ${netlifyNote || (project.source === 'github' ? "The site's host is deploying it now." : '')} The preview session has ended.`.trim()
          : `Nothing new to publish for ${project.name}; the live site already matches. The preview session has ended.`;
        return ok(text, {
          ok: true,
          sessionId: session.id,
          status: 'published',
          merged: result.merged,
          sha: result.sha,
          netlify: result.netlify,
          previewUrl: previewUrlFor(session.id),
          websiteUrl: project.websiteUrl ?? null,
          changedFiles: [],
          commits: [],
          canPublish: false,
        });
      });
    }
  );
};
