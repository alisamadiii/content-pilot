import { and, asc, eq, isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { client, db } from '@/db';
import { previewAttachment, previewMessage, previewSession } from '@/db/schema';
import { closeSession } from '@/lib/close-session';
import { publishSession } from '@/lib/publish-session';
import {
  authenticateSessionRequest,
  sessionCorsHeaders,
} from '@/lib/session-auth';
import { hasInFlightMessage } from '@/lib/session-inflight';
import { isBackupRepoName } from '@/worker/backup';
import { previewConfig, previewUrlFor } from '@/preview/config';

const actionSchema = z.discriminatedUnion('action', [
  z.object({
    action: z.literal('close'),
    reason: z.enum(['discard', 'published']).optional(),
  }),
  // Discard: reset the preview branch to production main, keep the session live.
  z.object({ action: z.literal('reset') }),
  // Restart: abort the AI run, discard changes + chat (as reset), and respawn
  // the dev server.
  z.object({ action: z.literal('restart') }),
  // Pause: abort the in-flight AI run, keep the session live.
  z.object({ action: z.literal('cancel') }),
  // Publish: squash the session branch into the default branch as one commit
  // authored by the project owner and push (GitHub projects). The site's own
  // host (Netlify etc.) deploys from there. The hub closes the session after.
  // Upload projects: `backupRepo` is the org repo the hub linked; main is
  // pushed there after a changed squash.
  z.object({
    action: z.literal('publish'),
    backupRepo: z.string().refine(isBackupRepoName).optional(),
  }),
]);

const loadAuthorized = async (request: Request, id: string) => {
  const auth = await authenticateSessionRequest(request);
  if (!auth) return { error: 401 as const };
  const [row] = await db
    .select()
    .from(previewSession)
    .where(eq(previewSession.id, id))
    .limit(1);
  if (!row) return { error: 404 as const };
  if (auth.kind === 'edit-token' && auth.payload.projectId !== row.projectId) {
    return { error: 403 as const };
  }
  return { row };
};

export const OPTIONS = async (request: Request) => {
  return new Response(null, {
    status: 204,
    headers: sessionCorsHeaders(request.headers.get('origin')),
  });
};

export const GET = async (
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) => {
  const headers = sessionCorsHeaders(request.headers.get('origin'));
  const { id } = await params;
  const result = await loadAuthorized(request, id);
  if ('error' in result) {
    return Response.json({ error: 'Not available' }, { status: result.error, headers });
  }
  const row = result.row;
  // Read-only on purpose: polling the transcript is NOT activity. Idle expiry
  // is driven only by user messages, so we return lastActivityAt + idleMinutes
  // and let the client compute the countdown / show the idle warning.
  const messages = await db
    .select({
      id: previewMessage.id,
      role: previewMessage.role,
      content: previewMessage.content,
      status: previewMessage.status,
      commitSha: previewMessage.commitSha,
      error: previewMessage.error,
      createdAt: previewMessage.createdAt,
      inputTokens: previewMessage.inputTokens,
      outputTokens: previewMessage.outputTokens,
      cacheReadTokens: previewMessage.cacheReadTokens,
    })
    .from(previewMessage)
    .where(eq(previewMessage.sessionId, id))
    .orderBy(asc(previewMessage.id))
    .limit(200);
  // Images attached to user messages, for the transcript thumbnails. The hub
  // fetches the bytes from /uploads/<id>; description stays server-side.
  const attachmentRows = await db
    .select({
      id: previewAttachment.id,
      messageId: previewAttachment.messageId,
      originalName: previewAttachment.originalName,
      width: previewAttachment.width,
      height: previewAttachment.height,
    })
    .from(previewAttachment)
    .where(
      and(eq(previewAttachment.sessionId, id), isNotNull(previewAttachment.messageId))
    )
    .orderBy(asc(previewAttachment.createdAt));
  const attachmentsByMessage = new Map<number, Array<Omit<(typeof attachmentRows)[number], 'messageId'>>>();
  for (const { messageId, ...attachment } of attachmentRows) {
    if (messageId === null) continue;
    const list = attachmentsByMessage.get(messageId) ?? [];
    list.push(attachment);
    attachmentsByMessage.set(messageId, list);
  }
  return Response.json(
    {
      id: row.id,
      projectId: row.projectId,
      status: row.status,
      branch: row.branch,
      previewUrl: previewUrlFor(row.id),
      error: row.error,
      createdAt: row.createdAt,
      lastActivityAt: row.lastActivityAt,
      idleMinutes: previewConfig.idleMinutes,
      messages: messages.map((message) => ({
        ...message,
        attachments: attachmentsByMessage.get(message.id) ?? [],
      })),
    },
    { status: 200, headers }
  );
};

export const POST = async (
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) => {
  const headers = sessionCorsHeaders(request.headers.get('origin'));
  const { id } = await params;
  const result = await loadAuthorized(request, id);
  if ('error' in result) {
    return Response.json({ error: 'Not available' }, { status: result.error, headers });
  }
  const parsed = actionSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: 'Invalid body' }, { status: 400, headers });
  }

  if (parsed.data.action === 'publish') {
    // Never squash mid-edit — the working tree belongs to the in-flight run.
    if (await hasInFlightMessage(id)) {
      return Response.json(
        { error: 'The AI is still working on a request. Wait for it to finish, then publish.' },
        { status: 409, headers }
      );
    }
    const published = await publishSession(result.row, {
      backupRepo: parsed.data.backupRepo,
    });
    if (!published.ok) {
      return Response.json({ error: published.error }, { status: published.status, headers });
    }
    return Response.json(
      { id, sha: published.sha, changed: published.changed },
      { status: 200, headers }
    );
  }

  // The API only writes intent; the supervisor acts on its next reconcile pass.
  if (parsed.data.action === 'reset') {
    // Keep the session live (status unchanged) + reset the idle clock; the
    // supervisor resets the branch to production and clears context/transcript.
    await db
      .update(previewSession)
      .set({
        resetRequestedAt: new Date(),
        lastActivityAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(previewSession.id, id));
    try {
      await client.notify('cp_preview', '');
    } catch {
      // supervisor also polls
    }
    return Response.json({ id, reset: true }, { status: 200, headers });
  }

  if (parsed.data.action === 'restart') {
    // Cancel + reset + dev-server respawn; the supervisor runs them in that
    // order (the respawn waits for the reset to finish).
    const now = new Date();
    await db
      .update(previewSession)
      .set({
        cancelRequestedAt: now,
        resetRequestedAt: now,
        devRestartRequestedAt: now,
        lastActivityAt: now,
        updatedAt: now,
      })
      .where(eq(previewSession.id, id));
    try {
      await client.notify('cp_preview', '');
    } catch {
      // supervisor also polls
    }
    return Response.json({ id, restart: true }, { status: 200, headers });
  }

  if (parsed.data.action === 'cancel') {
    // Signal the supervisor to abort the in-flight run; it clears the flag.
    await db
      .update(previewSession)
      .set({ cancelRequestedAt: new Date(), updatedAt: new Date() })
      .where(eq(previewSession.id, id));
    try {
      await client.notify('cp_preview', '');
    } catch {
      // supervisor also polls
    }
    return Response.json({ id, canceled: true }, { status: 200, headers });
  }

  const status = await closeSession(id, parsed.data.reason);
  return Response.json({ id, status }, { status: 200, headers });
};
