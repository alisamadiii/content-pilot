import { eq } from 'drizzle-orm';
import { client, db } from '@/db';
import { previewAttachment, previewSession } from '@/db/schema';
import { removeSessionUploads } from '@/lib/uploads';

export type CloseReason = 'discard' | 'published';

/**
 * Marks a session terminal (`published` when the reason says so, else
 * `closed`) and cleans up its uploads; the supervisor tears the dev server
 * down on its next reconcile pass. Shared by the hub's `close` action and the
 * MCP `close_preview` / `publish` tools.
 *
 * Uploaded images die with the chat. The supervisor's teardown also does
 * this, but only for sessions it still has live — a paused session closed
 * from the hub never reaches it, so this cleans up as well (idempotent; the
 * staging dir is on the shared workspace volume).
 */
export const closeSession = async (id: string, reason?: CloseReason) => {
  const status = reason === 'published' ? 'published' : 'closed';
  await db
    .update(previewSession)
    .set({ status, closedAt: new Date(), updatedAt: new Date() })
    .where(eq(previewSession.id, id));
  await db.delete(previewAttachment).where(eq(previewAttachment.sessionId, id));
  await removeSessionUploads(id);
  try {
    await client.notify('cp_preview', '');
  } catch {
    // supervisor also polls
  }
  return status;
};
