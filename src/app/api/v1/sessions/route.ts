import { and, desc, eq, inArray } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '@/db';
import {
  PREVIEW_SESSION_LIVE_STATUSES,
  previewSession,
} from '@/db/schema';
import { isProjectId } from '@/lib/project-id';
import { authenticateSessionRequest, sessionCorsHeaders } from '@/lib/session-auth';
import { createOrJoinSession, publicSession } from '@/lib/session-service';
import { isValidBranchName } from '@/preview/branch-name';

const LIVE = [...PREVIEW_SESSION_LIVE_STATUSES];

const createSchema = z.object({
  /** The hub project (hub_project.id). Keys the workspace dir + settings. */
  projectId: z.string().uuid(),
  requestedBy: z.string().trim().max(200).optional(),
  /**
   * Named branch to run the session ON (commits land there and persist).
   * Omitted = the default-branch preview on an ephemeral `preview/<id>`.
   */
  branch: z.string().trim().min(1).max(100).optional(),
  /**
   * The repo's slug. Required: GitHub ops (clone/fetch/push, installation
   * tokens) go by owner/repo; uploads use it as their display identity.
   */
  owner: z.string().trim().min(1).max(100).optional(),
  repo: z.string().trim().min(1).max(200).optional(),
  /**
   * Commit identity for this session's pushes (the project owner's GitHub
   * login + noreply email, derived from the App installation by the hub).
   * Omitted → the GIT_AUTHOR_* env fallback (the app bot).
   */
  commitAuthorName: z.string().trim().min(1).max(200).optional(),
  commitAuthorEmail: z.string().trim().min(1).max(320).optional(),
  /**
   * Workspace source. 'upload' = extracted zip with local-only git (no clone,
   * no pushes) — the hub passes it for projects it created via importUpload.
   * Omitted/'github' = today's clone-and-push flow.
   */
  source: z.enum(['github', 'upload']).optional(),
});

export const OPTIONS = async (request: Request) => {
  return new Response(null, {
    status: 204,
    headers: sessionCorsHeaders(request.headers.get('origin')),
  });
};

export const POST = async (request: Request) => {
  const headers = sessionCorsHeaders(request.headers.get('origin'));
  const auth = await authenticateSessionRequest(request);
  if (!auth) {
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
  }

  const parsed = createSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json(
      { error: 'Invalid body', issues: parsed.error.issues },
      { status: 400, headers }
    );
  }
  const input = parsed.data;
  if (auth.kind === 'edit-token' && auth.payload.projectId !== input.projectId) {
    return Response.json({ error: 'Forbidden' }, { status: 403, headers });
  }
  if (input.branch !== undefined && !isValidBranchName(input.branch)) {
    return Response.json(
      { error: 'Invalid branch name.' },
      { status: 400, headers }
    );
  }

  const result = await createOrJoinSession(input);
  if (!result.ok) {
    switch (result.code) {
      case 'replace_in_progress':
        return Response.json(
          { error: result.message, code: result.code },
          { status: 409, headers }
        );
      case 'branch_mismatch':
        return Response.json(
          { error: 'branch_mismatch', session: publicSession(result.session) },
          { status: 409, headers }
        );
      case 'slots_busy':
        return Response.json({ error: result.message }, { status: 429, headers });
      case 'owner_repo_required':
        return Response.json({ error: result.message }, { status: 400, headers });
      case 'workspace_missing':
        return Response.json({ error: result.message }, { status: 422, headers });
    }
  }
  return Response.json(publicSession(result.session), {
    status: result.created ? 201 : 200,
    headers,
  });
};

export const GET = async (request: Request) => {
  const headers = sessionCorsHeaders(request.headers.get('origin'));
  const auth = await authenticateSessionRequest(request);
  if (!auth) {
    return Response.json({ error: 'Unauthorized' }, { status: 401, headers });
  }
  const projectIdRaw = new URL(request.url).searchParams.get('projectId');
  // No projectId → all live sessions (server-to-server only: the hub dashboard
  // lists a user's active sessions and filters to their repos itself).
  if (!projectIdRaw) {
    if (auth.kind !== 'api-key') {
      return Response.json({ error: 'Forbidden' }, { status: 403, headers });
    }
    const liveRows = await db
      .select()
      .from(previewSession)
      .where(inArray(previewSession.status, LIVE))
      .orderBy(desc(previewSession.createdAt));
    return Response.json(
      { sessions: liveRows.map(publicSession) },
      { status: 200, headers }
    );
  }
  const projectId = projectIdRaw;
  if (!isProjectId(projectId)) {
    return Response.json({ error: 'projectId required' }, { status: 400, headers });
  }
  if (auth.kind === 'edit-token' && auth.payload.projectId !== projectId) {
    return Response.json({ error: 'Forbidden' }, { status: 403, headers });
  }
  // Failed sessions are returned too (newest first) so the hub can show the
  // client-facing error instead of silently resetting; closing one from the UI
  // marks it 'closed' and clears it from this lookup. Failed isn't live, so a
  // retry makes a fresh session.
  const [row] = await db
    .select()
    .from(previewSession)
    .where(
      and(
        eq(previewSession.projectId, projectId),
        inArray(previewSession.status, [...LIVE, 'paused', 'failed'])
      )
    )
    .orderBy(desc(previewSession.createdAt))
    .limit(1);
  return Response.json(
    {
      session: row ? publicSession(row) : null,
    },
    { status: 200, headers }
  );
};
