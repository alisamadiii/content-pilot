import { z } from 'zod';
import { nowSeconds, signHmacToken } from '@/lib/hmac-token';
import { type GrantProject, grantProjectsSchema } from './auth-context';
import { hubApiUrl, hubUrl, mcpConfig } from './config';

/**
 * Pilot → hub calls on behalf of a connected hub user. Authenticated with a
 * short-lived `scope: 'mcp-hub'` token (same HMAC scheme + EDIT_TOKEN_SECRET
 * as every other hub ↔ pilot token) carrying the user's `sub`; the hub
 * evaluates project access and publish preconditions as that user.
 *
 * Contract (hub side, Portfolio repo — apps/api):
 *   POST {HUB_API_URL}/api/pilot/mcp/projects → { projects: GrantProject[] }
 *   POST {HUB_API_URL}/api/pilot/mcp/publish  { projectId, sessionId } → { merged, sha, netlify } | { error, code }
 * HUB_URL (the web origin) only hosts the consent bounce; HUB_API_URL defaults to it.
 */
export class HubError extends Error {
  constructor(
    message: string,
    readonly code: string = 'hub_error',
    readonly status: number = 0
  ) {
    super(message);
  }
}

export const signHubToken = (sub: string, ttlSeconds = 60) => {
  const secret = process.env.EDIT_TOKEN_SECRET;
  if (!secret) throw new HubError('EDIT_TOKEN_SECRET is not configured.', 'not_configured');
  return signHmacToken({ scope: 'mcp-hub', sub, exp: nowSeconds() + ttlSeconds }, secret);
};

export const isHubConfigured = () =>
  Boolean(hubUrl() && hubApiUrl() && process.env.EDIT_TOKEN_SECRET);

const hubFetch = async (
  path: string,
  sub: string,
  body: unknown,
  fetchImpl: typeof fetch = fetch
): Promise<{ status: number; json: unknown }> => {
  const base = hubApiUrl();
  if (!base) throw new HubError('HUB_URL / HUB_API_URL is not configured.', 'not_configured');
  let res: Response;
  try {
    res = await fetchImpl(`${base}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${signHubToken(sub)}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(mcpConfig.hubTimeoutMs),
    });
  } catch (error) {
    throw new HubError(
      `The Client Hub did not respond (${error instanceof Error ? error.message : 'network error'}).`,
      'hub_unreachable'
    );
  }
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
};

/** A website the hub shows the user but keeps away from the connector, and why. */
export const hubExcludedProjectSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(200),
  reason: z.enum(['role', 'plan']),
  plan: z.string().max(100).default(''),
});
export type HubExcludedProject = z.infer<typeof hubExcludedProjectSchema>;

const projectsResponse = z.object({
  projects: grantProjectsSchema,
  // Older hubs omit it.
  excluded: z.array(hubExcludedProjectSchema).max(200).default([]),
});

export type HubProjectList = { projects: GrantProject[]; excluded: HubExcludedProject[] };

/** One sentence per excluded website, mirroring the hub's consent page. */
export const describeExcluded = (project: HubExcludedProject) =>
  project.reason === 'plan'
    ? `${project.name}: AI editing isn't included in its ${project.plan || 'current'} plan. Upgrade the website's plan in the Client Hub to enable it.`
    : `${project.name}: the user has view-only access. The website's owner must grant content-editor access.`;

/**
 * The projects `sub` may edit through the connector, as the hub sees them
 * right now, plus the visible websites it left out (role / plan) so the AI
 * can explain an empty list.
 */
export const fetchHubProjects = async (
  sub: string,
  fetchImpl: typeof fetch = fetch
): Promise<HubProjectList> => {
  const { status, json } = await hubFetch('/api/pilot/mcp/projects', sub, {}, fetchImpl);
  if (status !== 200) {
    const message =
      (json as { error?: string } | null)?.error ?? `The Client Hub answered ${status}.`;
    throw new HubError(message, 'hub_error', status);
  }
  const parsed = projectsResponse.safeParse(json);
  if (!parsed.success) throw new HubError('The Client Hub returned an unexpected project list.');
  return parsed.data;
};

const publishResponse = z.object({
  merged: z.boolean(),
  sha: z.string().nullable(),
  netlify: z.string().nullable().optional(),
});
const publishError = z.object({
  error: z.string(),
  code: z.string().optional(),
});

export type HubPublishResult =
  | { ok: true; merged: boolean; sha: string | null; netlify: string | null }
  | { ok: false; code: string; message: string };

/**
 * Runs the hub's publish for `sub` (same code path as the hub's Publish
 * button: Netlify precondition, squash via pilot's API, close, deploy or
 * GitHub branch cleanup).
 */
export const hubPublish = async (
  sub: string,
  input: { projectId: string; sessionId: string },
  fetchImpl: typeof fetch = fetch
): Promise<HubPublishResult> => {
  const { status, json } = await hubFetch('/api/pilot/mcp/publish', sub, input, fetchImpl);
  if (status === 200) {
    const parsed = publishResponse.safeParse(json);
    if (!parsed.success) throw new HubError('The Client Hub returned an unexpected publish result.');
    return { ok: true, ...parsed.data, netlify: parsed.data.netlify ?? null };
  }
  const parsed = publishError.safeParse(json);
  return {
    ok: false,
    code: parsed.success ? (parsed.data.code ?? `http_${status}`) : `http_${status}`,
    message: parsed.success ? parsed.data.error : `The Client Hub answered ${status}.`,
  };
};
