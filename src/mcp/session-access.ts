import { eq } from 'drizzle-orm';
import { db } from '@/db';
import { previewMessage, previewSession } from '@/db/schema';
import { TERMINAL_SESSION_STATUSES } from '@/lib/request-credentials';
import { getTier } from '@/lib/settings';
import { FREE_TIER_MESSAGE, tierAllowsAi, type Tier } from '@/lib/settings-rules';
import { emitEvent } from '@/preview/events';
import { type GrantProject, type McpAuthContext, projectFromGrant } from './auth-context';

export type SessionRow = typeof previewSession.$inferSelect;

export type SessionAccess =
  | { ok: true; session: SessionRow; project: GrantProject; tier: Tier }
  | { ok: false; error: string };

const TERMINAL = new Set<string>(TERMINAL_SESSION_STATUSES);

/**
 * The MCP counterpart of `loadSessionForEdit`: the session must exist, belong
 * to a project the grant covers, and (for writes) be serving. Errors are
 * written for the model to relay to the user.
 */
export const loadSessionForMcp = async (
  ctx: McpAuthContext,
  sessionId: string,
  options: { requireReady?: boolean } = {}
): Promise<SessionAccess> => {
  const [session] = await db
    .select()
    .from(previewSession)
    .where(eq(previewSession.id, sessionId))
    .limit(1);
  if (!session) return { ok: false, error: `No preview session "${sessionId}". Call open_preview first.` };
  const project = session.projectId ? projectFromGrant(ctx, session.projectId) : null;
  if (!project) {
    return { ok: false, error: "This preview belongs to a project you don't have access to." };
  }
  // The hub already leaves Free websites out of the grant; this catches a
  // downgrade while a connector session is still open.
  const tier = await getTier(session.projectId as string);
  if (!tierAllowsAi(tier)) return { ok: false, error: FREE_TIER_MESSAGE };
  if (TERMINAL.has(session.status)) {
    return {
      ok: false,
      error: `This preview session has ${session.status === 'published' ? 'been published' : 'ended'}. Call open_preview to start a new one.`,
    };
  }
  if (options.requireReady) {
    if (session.status === 'paused') {
      return { ok: false, error: 'The preview is paused. Call open_preview to wake it, then retry.' };
    }
    if (session.status !== 'ready' || !session.port) {
      return {
        ok: false,
        error: `The preview is still ${session.status}${session.error ? ` (${session.error})` : ''}. Poll get_preview_status until it is ready, then retry.`,
      };
    }
  }
  return { ok: true, session, project, tier };
};

/** Model-driven activity keeps the session from idle-parking, like chat messages do. */
export const touchActivity = async (sessionId: string) => {
  await db
    .update(previewSession)
    .set({ lastActivityAt: new Date(), idleWarnedAt: null, updatedAt: new Date() })
    .where(eq(previewSession.id, sessionId));
};

/**
 * Records an MCP commit the way a chat turn would: an assistant transcript
 * row carrying the sha (the hub's Changes/Diff dialog only accepts shas it
 * finds there) plus the `commit` and `message-done` events the hub tab
 * listens for, so an open hub chat sees "Edited from Claude: …" live.
 */
export const recordMcpCommit = async (
  sessionId: string,
  sha: string,
  files: string[],
  summary: string,
  clientName: string
) => {
  const content = `Edited from ${clientName}: ${summary}`;
  const [row] = await db
    .insert(previewMessage)
    .values({
      sessionId,
      role: 'assistant',
      content,
      status: 'done',
      commitSha: sha,
      startedAt: new Date(),
      finishedAt: new Date(),
    })
    .returning({ id: previewMessage.id });
  await emitEvent(sessionId, 'commit', { sha, files }, row.id);
  await emitEvent(
    sessionId,
    'message-done',
    { messageId: row.id, status: 'done', commitSha: sha, error: null, reply: content },
    row.id
  );
};

export const sessionAuthor = (session: SessionRow) =>
  session.commitAuthorName && session.commitAuthorEmail
    ? { name: session.commitAuthorName, email: session.commitAuthorEmail }
    : null;
