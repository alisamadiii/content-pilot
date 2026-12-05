import { createHash, randomBytes } from 'crypto';
import { and, desc, eq, gt, isNull, lt, max, or } from 'drizzle-orm';
import { db } from '@/db';
import {
  mcpOauthAuthzRequest,
  mcpOauthClient,
  mcpOauthCode,
  mcpOauthGrant,
  mcpOauthToken,
  type McpClientKind,
} from '@/db/schema';
import { type GrantProject, type McpAuthContext, parseAllowlist, parseGrantProjects } from '../auth-context';
import { mcpConfig } from '../config';

/**
 * Persistence for pilot's OAuth 2.1 server. Every secret-bearing value (codes,
 * access/refresh tokens, client secrets) is stored as sha256 hex, so a DB
 * read-out yields nothing usable; the plaintext is returned once to the
 * caller. Codes are single-use; refresh tokens rotate with family revocation
 * on reuse.
 */
export const hashToken = (value: string) => createHash('sha256').update(value).digest('hex');

const randomToken = (prefix: string) => `${prefix}${randomBytes(32).toString('base64url')}`;

const seconds = (n: number) => new Date(Date.now() + n * 1000);

const parseJsonArray = (raw: string): string[] => {
  try {
    const value = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
};

// ---------------------------------------------------------------------------
// Clients
// ---------------------------------------------------------------------------

export interface McpClient {
  id: string;
  kind: McpClientKind;
  clientName: string;
  redirectUris: string[];
  tokenEndpointAuthMethod: string;
  clientSecretHash: string | null;
  grantTypes: string[];
}

const toClient = (row: typeof mcpOauthClient.$inferSelect): McpClient => ({
  id: row.id,
  kind: row.kind,
  clientName: row.clientName || 'MCP client',
  redirectUris: parseJsonArray(row.redirectUris),
  tokenEndpointAuthMethod: row.tokenEndpointAuthMethod,
  clientSecretHash: row.clientSecretHash,
  grantTypes: parseJsonArray(row.grantTypes),
});

export const createClient = async (input: {
  id?: string;
  kind?: McpClientKind;
  clientName: string | undefined;
  redirectUris: string[];
  tokenEndpointAuthMethod: string;
  clientSecret: string | null;
  grantTypes: string[];
  metadata: unknown;
}): Promise<McpClient> => {
  const id = input.id ?? `mcp_${randomBytes(24).toString('hex')}`;
  const [row] = await db
    .insert(mcpOauthClient)
    .values({
      id,
      kind: input.kind ?? 'dcr',
      clientName: input.clientName ?? null,
      redirectUris: JSON.stringify(input.redirectUris),
      tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
      clientSecretHash: input.clientSecret ? hashToken(input.clientSecret) : null,
      grantTypes: JSON.stringify(input.grantTypes),
      metadata: JSON.stringify(input.metadata ?? {}),
    })
    .onConflictDoUpdate({
      target: mcpOauthClient.id,
      set: {
        clientName: input.clientName ?? null,
        redirectUris: JSON.stringify(input.redirectUris),
        tokenEndpointAuthMethod: input.tokenEndpointAuthMethod,
        grantTypes: JSON.stringify(input.grantTypes),
        metadata: JSON.stringify(input.metadata ?? {}),
        refreshedAt: new Date(),
      },
    })
    .returning();
  return toClient(row);
};

export const getClient = async (id: string): Promise<McpClient | null> => {
  const [row] = await db.select().from(mcpOauthClient).where(eq(mcpOauthClient.id, id)).limit(1);
  return row ? toClient(row) : null;
};

// ---------------------------------------------------------------------------
// Authorization requests (pending while the user is on the hub)
// ---------------------------------------------------------------------------

export const createAuthzRequest = async (input: {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  clientState: string | null;
  scope: string | null;
  resource: string | null;
}): Promise<string> => {
  const id = randomBytes(32).toString('base64url');
  await db.insert(mcpOauthAuthzRequest).values({
    id,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    clientState: input.clientState,
    scope: input.scope,
    resource: input.resource,
    expiresAt: seconds(mcpConfig.authzRequestTtlSec),
  });
  return id;
};

/** Marks the request consumed and returns it; null when unknown, expired, or already consumed. */
export const consumeAuthzRequest = async (id: string) => {
  if (!id || id.length > 200) return null;
  const [row] = await db
    .update(mcpOauthAuthzRequest)
    .set({ consumedAt: new Date() })
    .where(
      and(
        eq(mcpOauthAuthzRequest.id, id),
        isNull(mcpOauthAuthzRequest.consumedAt),
        gt(mcpOauthAuthzRequest.expiresAt, new Date())
      )
    )
    .returning();
  return row ?? null;
};

/** Read-only peek (for the error path: redirect the client even when the request is stale). */
export const peekAuthzRequest = async (id: string) => {
  if (!id || id.length > 200) return null;
  const [row] = await db
    .select()
    .from(mcpOauthAuthzRequest)
    .where(eq(mcpOauthAuthzRequest.id, id))
    .limit(1);
  return row ?? null;
};

// ---------------------------------------------------------------------------
// Grants
// ---------------------------------------------------------------------------

export const createGrant = async (input: {
  clientId: string;
  sub: string;
  email: string | null;
  name: string | null;
  projects: GrantProject[];
  /** Consent-time allowlist; null = unrestricted. */
  allowedProjectIds: string[] | null;
  scope: string | null;
}) => {
  const [row] = await db
    .insert(mcpOauthGrant)
    .values({
      clientId: input.clientId,
      sub: input.sub,
      email: input.email,
      name: input.name,
      projects: JSON.stringify(input.projects),
      projectsRefreshedAt: input.projects.length ? new Date() : null,
      allowedProjects: input.allowedProjectIds ? JSON.stringify(input.allowedProjectIds) : null,
      scope: input.scope,
    })
    .returning();
  return row;
};

export const getGrant = async (grantId: number) => {
  const [row] = await db.select().from(mcpOauthGrant).where(eq(mcpOauthGrant.id, grantId)).limit(1);
  return row ?? null;
};

export const updateGrantProjects = async (grantId: number, projects: GrantProject[]) => {
  await db
    .update(mcpOauthGrant)
    .set({ projects: JSON.stringify(projects), projectsRefreshedAt: new Date() })
    .where(eq(mcpOauthGrant.id, grantId));
};

export const revokeGrant = async (grantId: number) => {
  const now = new Date();
  await db.update(mcpOauthGrant).set({ revokedAt: now }).where(eq(mcpOauthGrant.id, grantId));
  await db
    .update(mcpOauthToken)
    .set({ revokedAt: now })
    .where(and(eq(mcpOauthToken.grantId, grantId), isNull(mcpOauthToken.revokedAt)));
};

/** A user's live connections for the hub's Connected apps list, newest first. */
export const listGrantsForSub = async (sub: string) => {
  const rows = await db
    .select({
      id: mcpOauthGrant.id,
      clientId: mcpOauthGrant.clientId,
      clientName: mcpOauthClient.clientName,
      allowedProjects: mcpOauthGrant.allowedProjects,
      createdAt: mcpOauthGrant.createdAt,
      lastUsedAt: max(mcpOauthToken.lastUsedAt),
    })
    .from(mcpOauthGrant)
    .innerJoin(mcpOauthClient, eq(mcpOauthClient.id, mcpOauthGrant.clientId))
    .leftJoin(mcpOauthToken, eq(mcpOauthToken.grantId, mcpOauthGrant.id))
    .where(and(eq(mcpOauthGrant.sub, sub), isNull(mcpOauthGrant.revokedAt)))
    .groupBy(mcpOauthGrant.id, mcpOauthClient.clientName)
    .orderBy(desc(mcpOauthGrant.createdAt));
  return rows.map(({ allowedProjects, ...row }) => ({
    ...row,
    clientName: row.clientName || 'MCP client',
    allowedProjectIds: parseAllowlist(allowedProjects),
  }));
};

/** Replaces the consent-time allowlist; null = unrestricted. Read on every call, so it applies right away. */
export const setGrantAllowlist = async (grantId: number, allowedProjectIds: string[] | null) => {
  await db
    .update(mcpOauthGrant)
    .set({ allowedProjects: allowedProjectIds ? JSON.stringify(allowedProjectIds) : null })
    .where(eq(mcpOauthGrant.id, grantId));
};

// ---------------------------------------------------------------------------
// Authorization codes
// ---------------------------------------------------------------------------

export const issueCode = async (input: {
  grantId: number;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  resource: string | null;
}): Promise<string> => {
  const code = randomToken('mcp_ac_');
  await db.insert(mcpOauthCode).values({
    codeHash: hashToken(code),
    grantId: input.grantId,
    clientId: input.clientId,
    redirectUri: input.redirectUri,
    codeChallenge: input.codeChallenge,
    resource: input.resource,
    expiresAt: seconds(mcpConfig.codeTtlSec),
  });
  return code;
};

/** Single use: marks the code used and returns it; null when unknown, used, or expired. */
export const consumeCode = async (code: string) => {
  if (!code || code.length > 200) return null;
  const [row] = await db
    .update(mcpOauthCode)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(mcpOauthCode.codeHash, hashToken(code)),
        isNull(mcpOauthCode.usedAt),
        gt(mcpOauthCode.expiresAt, new Date())
      )
    )
    .returning();
  return row ?? null;
};

// ---------------------------------------------------------------------------
// Tokens
// ---------------------------------------------------------------------------

export interface IssuedTokens {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  refresh_token: string;
  scope?: string;
}

export const issueTokens = async (
  grantId: number,
  scope: string | null,
  familyId: string = randomBytes(16).toString('hex'),
  /** Hand back this live refresh token instead of minting one (persistent refresh, see rotateRefreshToken). */
  keepRefresh?: string
): Promise<IssuedTokens> => {
  const access = randomToken('mcp_at_');
  const refresh = keepRefresh ?? randomToken('mcp_rt_');
  const rows: (typeof mcpOauthToken.$inferInsert)[] = [
    {
      tokenHash: hashToken(access),
      kind: 'access',
      grantId,
      familyId,
      expiresAt: seconds(mcpConfig.accessTokenTtlSec),
    },
  ];
  if (!keepRefresh) {
    rows.push({
      tokenHash: hashToken(refresh),
      kind: 'refresh',
      grantId,
      familyId,
      expiresAt: seconds(mcpConfig.refreshTokenTtlSec),
    });
  }
  await db.insert(mcpOauthToken).values(rows);
  return {
    access_token: access,
    token_type: 'Bearer',
    expires_in: mcpConfig.accessTokenTtlSec,
    refresh_token: refresh,
    ...(scope ? { scope } : {}),
  };
};

const revokeFamily = async (familyId: string) => {
  await db
    .update(mcpOauthToken)
    .set({ revokedAt: new Date() })
    .where(and(eq(mcpOauthToken.familyId, familyId), isNull(mcpOauthToken.revokedAt)));
};

export type RefreshOutcome =
  | { ok: true; tokens: IssuedTokens; clientId: string }
  | { ok: false; reason: 'unknown' | 'expired' | 'revoked' | 'reused' | 'grant_revoked' };

/**
 * Rotating refresh: the presented token is spent and a new pair is issued in
 * the same family. Presenting a spent token again is treated as theft — the
 * whole family (including the live pair) is revoked.
 *
 * `rotate: false` (Gemini: Google requires the refresh token to stay the same
 * for "persistent linking") issues a new access token only; the refresh token
 * stays live and its expiry slides forward on every use.
 */
export const rotateRefreshToken = async (
  refresh: string,
  { rotate = true }: { rotate?: boolean } = {}
): Promise<RefreshOutcome> => {
  if (!refresh || refresh.length > 200) return { ok: false, reason: 'unknown' };
  const [row] = await db
    .select({ token: mcpOauthToken, grant: mcpOauthGrant })
    .from(mcpOauthToken)
    .innerJoin(mcpOauthGrant, eq(mcpOauthGrant.id, mcpOauthToken.grantId))
    .where(and(eq(mcpOauthToken.tokenHash, hashToken(refresh)), eq(mcpOauthToken.kind, 'refresh')))
    .limit(1);
  if (!row) return { ok: false, reason: 'unknown' };
  const { token, grant } = row;
  if (token.revokedAt) return { ok: false, reason: 'revoked' };
  if (grant.revokedAt) return { ok: false, reason: 'grant_revoked' };
  if (token.rotatedAt) {
    await revokeFamily(token.familyId);
    return { ok: false, reason: 'reused' };
  }
  if (token.expiresAt.getTime() <= Date.now()) return { ok: false, reason: 'expired' };
  if (!rotate) {
    await db
      .update(mcpOauthToken)
      .set({ lastUsedAt: new Date(), expiresAt: seconds(mcpConfig.refreshTokenTtlSec) })
      .where(eq(mcpOauthToken.tokenHash, token.tokenHash));
    const tokens = await issueTokens(grant.id, grant.scope, token.familyId, refresh);
    return { ok: true, tokens, clientId: grant.clientId };
  }
  // Spend it first so a concurrent replay sees rotatedAt and triggers revocation.
  const [spent] = await db
    .update(mcpOauthToken)
    .set({ rotatedAt: new Date(), lastUsedAt: new Date() })
    .where(and(eq(mcpOauthToken.tokenHash, token.tokenHash), isNull(mcpOauthToken.rotatedAt)))
    .returning({ tokenHash: mcpOauthToken.tokenHash });
  if (!spent) {
    await revokeFamily(token.familyId);
    return { ok: false, reason: 'reused' };
  }
  const tokens = await issueTokens(grant.id, grant.scope, token.familyId);
  return { ok: true, tokens, clientId: grant.clientId };
};

/** Resolves a bearer token to its auth context; null for anything not live. */
export const verifyAccessToken = async (access: string): Promise<McpAuthContext | null> => {
  if (!access || access.length > 200) return null;
  const [row] = await db
    .select({ token: mcpOauthToken, grant: mcpOauthGrant, client: mcpOauthClient })
    .from(mcpOauthToken)
    .innerJoin(mcpOauthGrant, eq(mcpOauthGrant.id, mcpOauthToken.grantId))
    .innerJoin(mcpOauthClient, eq(mcpOauthClient.id, mcpOauthGrant.clientId))
    .where(and(eq(mcpOauthToken.tokenHash, hashToken(access)), eq(mcpOauthToken.kind, 'access')))
    .limit(1);
  if (!row) return null;
  const { token, grant, client } = row;
  if (token.revokedAt || grant.revokedAt) return null;
  if (token.expiresAt.getTime() <= Date.now()) return null;
  void db
    .update(mcpOauthToken)
    .set({ lastUsedAt: new Date() })
    .where(eq(mcpOauthToken.tokenHash, token.tokenHash))
    .catch(() => undefined);
  return {
    token: access,
    grantId: grant.id,
    clientId: client.id,
    clientName: client.clientName || 'MCP client',
    sub: grant.sub,
    email: grant.email,
    projects: parseGrantProjects(grant.projects),
    allowedProjectIds: parseAllowlist(grant.allowedProjects),
    scopes: grant.scope ? grant.scope.split(' ').filter(Boolean) : [],
    expiresAt: Math.floor(token.expiresAt.getTime() / 1000),
  };
};

// ---------------------------------------------------------------------------
// Housekeeping
// ---------------------------------------------------------------------------

let lastPrune = 0;
/** Deletes long-expired codes, authz requests and tokens; throttled to once an hour per process. */
export const pruneExpired = async () => {
  const now = Date.now();
  if (now - lastPrune < 3_600_000) return;
  lastPrune = now;
  const cutoff = new Date(now - 86_400_000);
  try {
    await db.delete(mcpOauthCode).where(lt(mcpOauthCode.expiresAt, cutoff));
    await db.delete(mcpOauthAuthzRequest).where(lt(mcpOauthAuthzRequest.expiresAt, cutoff));
    await db
      .delete(mcpOauthToken)
      .where(or(lt(mcpOauthToken.expiresAt, cutoff), lt(mcpOauthToken.revokedAt, cutoff)));
  } catch (error) {
    console.error('[mcp-oauth] prune failed', error);
  }
};
