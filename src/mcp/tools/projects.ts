import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { applyAllowlist, type GrantProject, type McpAuthContext } from '../auth-context';
import { fetchHubProjects, isHubConfigured } from '../hub-client';
import { updateGrantProjects } from '../oauth/store';
import { ok } from './shared';

/**
 * Pulls the user's current project list from the hub and refreshes the
 * grant's snapshot; falls back to the snapshot when the hub is unreachable.
 * Mutates `ctx.projects` so the rest of the request sees the fresh list.
 */
export const refreshProjects = async (ctx: McpAuthContext): Promise<{ projects: GrantProject[]; stale: boolean }> => {
  if (!isHubConfigured()) return { projects: ctx.projects, stale: true };
  try {
    // The consent-time allowlist wins over whatever the hub lists today.
    const projects = applyAllowlist(await fetchHubProjects(ctx.sub), ctx.allowedProjectIds);
    ctx.projects = projects;
    await updateGrantProjects(ctx.grantId, projects);
    return { projects, stale: false };
  } catch (error) {
    console.error('[mcp] project refresh failed', error);
    return { projects: ctx.projects, stale: true };
  }
};

export const publicProject = (project: GrantProject) => ({
  id: project.id,
  name: project.name,
  source: project.source,
  owner: project.owner,
  repo: project.repo,
  websiteUrl: project.websiteUrl ?? null,
  canPublish: project.canPublish,
});

export const registerProjectTools = (server: McpServer, ctx: McpAuthContext) => {
  server.registerTool(
    'list_projects',
    {
      title: 'List websites',
      description:
        'List the websites (Client Hub projects) this user can edit through the connector. Call this first when the user has more than one site or you do not know the projectId.',
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    },
    async () => {
      const { projects, stale } = await refreshProjects(ctx);
      if (!projects.length) {
        return ok(
          'No websites are available for this account yet. The user can add a project in their Client Hub, then ask again.',
          { projects: [], stale }
        );
      }
      const lines = projects.map(
        (p) =>
          `- ${p.name} (projectId: ${p.id}, ${p.source === 'upload' ? 'uploaded site' : `GitHub ${p.owner}/${p.repo}`}${p.websiteUrl ? `, live at ${p.websiteUrl}` : ''})`
      );
      return ok(
        `${projects.length} website${projects.length === 1 ? '' : 's'}:\n${lines.join('\n')}${stale ? '\n(Showing the last known list; the Client Hub could not be reached.)' : ''}`,
        { projects: projects.map(publicProject), stale }
      );
    }
  );
};
