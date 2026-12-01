import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { applyAllowlist, type GrantProject, type McpAuthContext } from '../auth-context';
import { describeExcluded, fetchHubProjects, HubError, type HubExcludedProject, isHubConfigured } from '../hub-client';
import { updateGrantProjects } from '../oauth/store';
import { fail, ok } from './shared';

export interface ProjectRefresh {
  projects: GrantProject[];
  /** Websites the hub showed the user but kept away from the connector. */
  excluded: HubExcludedProject[];
  /** True when `projects` is the stored snapshot because the hub could not answer. */
  stale: boolean;
  /** Why the hub could not answer (set when `stale`). */
  error: string | null;
  /** How many hub-listed projects the consent allowlist removed. */
  allowlistDropped: number;
}

export interface ProjectRefreshDeps {
  fetch: (sub: string) => Promise<Awaited<ReturnType<typeof fetchHubProjects>>>;
  persist: (grantId: number, projects: GrantProject[]) => Promise<void>;
  configured: () => boolean;
}

const defaultDeps: ProjectRefreshDeps = {
  fetch: (sub) => fetchHubProjects(sub),
  persist: updateGrantProjects,
  configured: isHubConfigured,
};

const errorText = (error: unknown) =>
  error instanceof HubError
    ? `${error.message}${error.status ? ` (HTTP ${error.status})` : ''}`
    : error instanceof Error
      ? error.message
      : 'unknown error';

/**
 * Pulls the user's current project list from the hub and refreshes the
 * grant's snapshot; falls back to the snapshot when the hub is unreachable.
 * Mutates `ctx.projects` so the rest of the request sees the fresh list.
 */
export const refreshProjects = async (
  ctx: McpAuthContext,
  deps: ProjectRefreshDeps = defaultDeps
): Promise<ProjectRefresh> => {
  if (!deps.configured()) {
    return {
      projects: ctx.projects,
      excluded: [],
      stale: true,
      error: 'HUB_URL / HUB_API_URL is not configured on the connector.',
      allowlistDropped: 0,
    };
  }
  try {
    const list = await deps.fetch(ctx.sub);
    // The consent-time allowlist wins over whatever the hub lists today.
    const projects = applyAllowlist(list.projects, ctx.allowedProjectIds);
    ctx.projects = projects;
    await deps.persist(ctx.grantId, projects);
    return {
      projects,
      excluded: list.excluded,
      stale: false,
      error: null,
      allowlistDropped: list.projects.length - projects.length,
    };
  } catch (error) {
    console.error('[mcp] project refresh failed', error);
    return { projects: ctx.projects, excluded: [], stale: true, error: errorText(error), allowlistDropped: 0 };
  }
};

/**
 * The tool answer when no website is available: three different situations,
 * three different messages. Never a bare "no websites" — the user must be
 * able to act on it (and the operator must be able to tell them apart).
 */
export const emptyProjectsResult = (refresh: ProjectRefresh, email: string | null): CallToolResult => {
  if (refresh.stale) {
    return fail(
      `Could not load the user's websites from the Client Hub: ${refresh.error ?? 'no response'}. This is a connection problem, not an empty account. Tell the user exactly this and suggest trying again in a moment.`,
      { reason: 'hub_unavailable', projects: [], stale: true }
    );
  }
  if (refresh.excluded.length) {
    return ok(
      `The user's Client Hub account has ${refresh.excluded.length} website${refresh.excluded.length === 1 ? '' : 's'}, but none can be edited through this connector yet:\n${refresh.excluded
        .map((p) => `- ${describeExcluded(p)}`)
        .join('\n')}\nTell the user the exact reason for each website.`,
      { reason: 'excluded', projects: [], excluded: refresh.excluded, stale: false }
    );
  }
  if (refresh.allowlistDropped) {
    return ok(
      `When connecting, the user chose not to share any of the ${refresh.allowlistDropped} website${refresh.allowlistDropped === 1 ? '' : 's'} on this account with this AI app. To change that, remove this connector and connect again, ticking the websites to share.`,
      { reason: 'allowlist', projects: [], stale: false }
    );
  }
  return ok(
    `This Client Hub account${email ? ` (${email})` : ''} isn't linked to any website. The user should sign in to the Client Hub with the email that owns the website, or ask its owner to invite them as a collaborator, then connect again.`,
    { reason: 'not_linked', projects: [], stale: false }
  );
};

/** Appended to list_projects so a bare "@Content Pilot" can greet with real options. */
/** Several websites: the model must not choose one for the user. */
export const PICK_ONE =
  'Show the user these websites and ask which one to open. Do not pick one yourself and do not call open_preview until the user names it, unless their request already names one.';

export const CAN_ASK =
  'The user can ask for anything on these websites: change text, images or colours, add sections or new pages, redesign a page, improve SEO, review or undo changes, and publish. Each site\'s own skills (/name) are listed in the overview once open_preview runs.';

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
      const refresh = await refreshProjects(ctx);
      const { projects, stale, excluded } = refresh;
      if (!projects.length) return emptyProjectsResult(refresh, ctx.email);
      const lines = projects.map(
        (p) =>
          `- ${p.name} (projectId: ${p.id}, ${p.source === 'upload' ? 'uploaded site' : `GitHub ${p.owner}/${p.repo}`}${p.websiteUrl ? `, live at ${p.websiteUrl}` : ''})`
      );
      const notes = [
        stale ? `(Showing the last known list; the Client Hub could not be reached: ${refresh.error ?? 'no response'}.)` : '',
        excluded.length
          ? `Not available through the connector:\n${excluded.map((p) => `- ${describeExcluded(p)}`).join('\n')}`
          : '',
      ].filter(Boolean);
      return ok(
        `${projects.length} website${projects.length === 1 ? '' : 's'}:\n${lines.join('\n')}${notes.length ? `\n${notes.join('\n')}` : ''}${projects.length > 1 ? `\n\n${PICK_ONE}` : ''}\n\n${CAN_ASK}`,
        { projects: projects.map(publicProject), excluded, stale }
      );
    }
  );
};
