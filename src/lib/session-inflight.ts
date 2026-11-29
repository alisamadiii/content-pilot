import { and, eq, inArray } from 'drizzle-orm';
import { db } from '@/db';
import { previewMessage } from '@/db/schema';

/**
 * Whether a chat message is queued or running for the session — i.e. the
 * supervisor's agent owns the working tree right now. Every out-of-band write
 * (revert, publish, MCP file tools) refuses while this is true: two writers on
 * one clone would race, and a failed agent turn `discardChanges` everything.
 */
export const hasInFlightMessage = async (sessionId: string): Promise<boolean> => {
  const [row] = await db
    .select({ id: previewMessage.id })
    .from(previewMessage)
    .where(
      and(
        eq(previewMessage.sessionId, sessionId),
        inArray(previewMessage.status, ['queued', 'running'])
      )
    )
    .limit(1);
  return Boolean(row);
};

export const IN_FLIGHT_MESSAGE =
  'The AI is still working on a request. Wait for it to finish, then try again.';
