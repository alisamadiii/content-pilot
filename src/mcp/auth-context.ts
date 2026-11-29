import { z } from 'zod';

/**
 * A project as the hub describes it for a connected user. Pilot has no
 * project table of its own: owner/repo/source/author come from the hub at
 * session-create time (same fields the hub sends on POST /api/v1/sessions).
 */
export const grantProjectSchema = z.object({
  id: z.string().uuid(),
  name: z.string().trim().min(1).max(200),
  owner: z.string().trim().min(1).max(100),
  repo: z.string().trim().min(1).max(200),
  source: z.enum(['github', 'upload']),
  branch: z.string().trim().min(1).max(100).optional(),
  commitAuthorName: z.string().trim().min(1).max(200).optional(),
  commitAuthorEmail: z.string().trim().min(1).max(320).optional(),
  websiteUrl: z.string().url().optional(),
  canPublish: z.boolean().default(true),
});
export type GrantProject = z.infer<typeof grantProjectSchema>;

export const grantProjectsSchema = z.array(grantProjectSchema).max(200);

/** What a verified bearer token says about the caller. Built by the OAuth store. */
export interface McpAuthContext {
  token: string;
  grantId: number;
  clientId: string;
  clientName: string;
  /** Hub user id. */
  sub: string;
  email: string | null;
  projects: GrantProject[];
  /** Consent-time allowlist of project ids; null = everything the hub lists. */
  allowedProjectIds: string[] | null;
  scopes: string[];
  /** Access-token expiry, unix seconds. */
  expiresAt: number;
}

export const parseGrantProjects = (raw: string | null | undefined): GrantProject[] => {
  if (!raw) return [];
  try {
    const parsed = grantProjectsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
};

export const projectFromGrant = (ctx: McpAuthContext, projectId: string) =>
  ctx.projects.find((project) => project.id === projectId) ?? null;

/** The hub's list, narrowed to what the user allowed at consent. */
export const applyAllowlist = (projects: GrantProject[], allowed: string[] | null) =>
  allowed === null ? projects : projects.filter((project) => allowed.includes(project.id));

export const parseAllowlist = (raw: string | null | undefined): string[] | null => {
  if (raw === null || raw === undefined) return null;
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : null;
  } catch {
    return null;
  }
};
