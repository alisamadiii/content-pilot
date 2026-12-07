import { and, eq, gte, sql } from 'drizzle-orm';
import { db } from '@/db';
import { previewMessage, previewSession } from '@/db/schema';
import { utcDayStart, utcMonthStart, type EditUsage } from './edit-limits';

/**
 * How many AI edits a project made since `since`: every `role:'user'` row in
 * its sessions' transcripts. One hub-chat message = one edit, whatever
 * happened to it afterwards (a failed or rejected run still cost a model
 * turn, and not counting it would make failures free to spam).
 *
 * Edits made from the owner's own Claude/ChatGPT over MCP are never counted:
 * `recordMcpCommit` (src/mcp/session-access.ts) writes only `role:'assistant'`
 * rows. Bring-your-own-AI is unlimited by design.
 */
export const countUserEdits = async (
  projectId: string,
  since: Date
): Promise<number> => {
  const [row] = await db
    .select({ n: sql<number>`count(*)::int` })
    .from(previewMessage)
    .innerJoin(previewSession, eq(previewSession.id, previewMessage.sessionId))
    .where(
      and(
        eq(previewSession.projectId, projectId),
        eq(previewMessage.role, 'user'),
        gte(previewMessage.createdAt, since)
      )
    );
  return row?.n ?? 0;
};

export const projectEditUsage = async (
  projectId: string,
  now = new Date()
): Promise<EditUsage> => {
  const [day, month] = await Promise.all([
    countUserEdits(projectId, utcDayStart(now)),
    countUserEdits(projectId, utcMonthStart(now)),
  ]);
  return { day, month };
};
