import { and, eq, inArray } from 'drizzle-orm';
import { existsSync } from 'fs';
import { join } from 'path';
import { client, db } from '@/db';
import { PREVIEW_SESSION_LIVE_STATUSES, previewSession } from '@/db/schema';
import { newSessionId } from '@/lib/request-credentials';
import { getMaxSessions, getProvider } from '@/lib/settings';
import { previewUrlFor } from '@/preview/config';
import { isPreviewBranch } from '@/preview/branch-name';
import { repoDir } from '@/worker/git';
import { isReplacing } from '@/worker/replace';

const LIVE = [...PREVIEW_SESSION_LIVE_STATUSES];

export type SessionRow = typeof previewSession.$inferSelect;

export interface CreateSessionInput {
  /** The hub project (hub_project.id). Keys the workspace dir + settings. */
  projectId: string;
  requestedBy?: string;
  /**
   * Named branch to run the session ON (commits land there and persist).
   * Omitted = the default-branch preview on an ephemeral `preview/<id>`.
   * Must already be validated (isValidBranchName).
   */
  branch?: string;
  owner?: string;
  repo?: string;
  commitAuthorName?: string;
  commitAuthorEmail?: string;
  /** 'upload' = extracted zip with local-only git; omitted/'github' = clone-and-push. */
  source?: 'github' | 'upload';
}

export type CreateSessionResult =
  | { ok: true; session: SessionRow; created: boolean }
  | {
      ok: false;
      code: 'replace_in_progress' | 'slots_busy' | 'owner_repo_required' | 'workspace_missing';
      message: string;
    }
  | { ok: false; code: 'branch_mismatch'; message: string; session: SessionRow };

export const SLOTS_BUSY_MESSAGE =
  'All preview slots are busy right now. Please try again in a few minutes.';
export const REPLACE_IN_PROGRESS_MESSAGE =
  'A new version of this site is being imported. Try again in a moment.';
export const WORKSPACE_MISSING_MESSAGE =
  "This uploaded project's files are missing from the preview server. Re-import the project to continue.";

/** Two sessions are "the same branch" when both are named-and-equal, or both are default previews. */
const sameBranch = (existing: string, requested: string | undefined) =>
  requested === undefined ? isPreviewBranch(existing) : existing === requested;

/** The session shape every caller sees (hub API + MCP tools). */
export const publicSession = (row: SessionRow) => ({
  id: row.id,
  projectId: row.projectId,
  source: row.source,
  owner: row.owner,
  repo: row.repo,
  status: row.status,
  branch: row.branch,
  previewUrl: previewUrlFor(row.id),
  error: row.error,
  provider: row.provider,
  createdAt: row.createdAt,
});

const notifySupervisor = async () => {
  try {
    await client.notify('cp_preview', '');
  } catch {
    // supervisor also polls
  }
};

/**
 * Create-or-join for a project's live preview. One live session per project —
 * a second start joins the existing session (two hub tabs / two collaborators
 * / a hub tab and a Claude chat share one preview). A paused session is
 * revived in place instead of creating a fresh one, so the branch,
 * conversation, and any unpublished edits carry over. Shared by
 * POST /api/v1/sessions and the MCP `open_preview` tool.
 */
export const createOrJoinSession = async (
  input: CreateSessionInput
): Promise<CreateSessionResult> => {
  // A source replace is swapping the workspace; nothing may boot on it.
  if (isReplacing(input.projectId)) {
    return { ok: false, code: 'replace_in_progress', message: REPLACE_IN_PROGRESS_MESSAGE };
  }

  const [existing] = await db
    .select()
    .from(previewSession)
    .where(
      and(
        eq(previewSession.projectId, input.projectId),
        inArray(previewSession.status, [...LIVE, 'paused'])
      )
    )
    .limit(1);
  // A session on another branch can't be joined: one clone per project means one
  // checked-out branch. The hub closes the old session before asking for a new
  // branch, so this only fires on a race between two tabs.
  if (existing && !sameBranch(existing.branch, input.branch)) {
    return {
      ok: false,
      code: 'branch_mismatch',
      message: `The project already has a live session on branch "${existing.branch}". Close it first.`,
      session: existing,
    };
  }
  if (existing && existing.status !== 'paused') {
    return { ok: true, session: existing, created: false };
  }

  const activeRows = await db
    .select({ id: previewSession.id })
    .from(previewSession)
    .where(inArray(previewSession.status, LIVE));
  if (activeRows.length >= (await getMaxSessions())) {
    return { ok: false, code: 'slots_busy', message: SLOTS_BUSY_MESSAGE };
  }

  // Revive a paused session in place: flip back to 'starting' and let the
  // supervisor relaunch against the warm workspace. Same slot accounting as a
  // fresh session (checked above).
  if (existing) {
    const [revived] = await db
      .update(previewSession)
      .set({
        status: 'starting',
        error: null,
        lastActivityAt: new Date(),
        idleWarnedAt: null,
        updatedAt: new Date(),
      })
      .where(eq(previewSession.id, existing.id))
      .returning();
    await notifySupervisor();
    return { ok: true, session: revived, created: false };
  }

  if (!input.owner || !input.repo) {
    return { ok: false, code: 'owner_repo_required', message: 'owner and repo are required.' };
  }
  if (input.source === 'upload') {
    // Upload workspaces must already exist (imports route); they can never
    // be re-cloned.
    if (!existsSync(join(repoDir(input.projectId), '.git'))) {
      return { ok: false, code: 'workspace_missing', message: WORKSPACE_MISSING_MESSAGE };
    }
  }

  const id = newSessionId();
  // Provider is bound now and never re-read — a mid-life setting change only
  // affects the next fresh session (resume ids are provider-specific).
  const provider = await getProvider(input.projectId);
  const [created] = await db
    .insert(previewSession)
    .values({
      id,
      projectId: input.projectId,
      source: input.source ?? 'github',
      owner: input.owner,
      repo: input.repo,
      branch: input.branch ?? `preview/${id}`,
      status: 'starting',
      provider,
      requestedBy: input.requestedBy,
      commitAuthorName: input.commitAuthorName,
      commitAuthorEmail: input.commitAuthorEmail,
    })
    .returning();
  await notifySupervisor();
  return { ok: true, session: created, created: true };
};
