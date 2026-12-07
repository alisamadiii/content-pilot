import { verifyApiKey } from '@/lib/api-key';
import { nextUtcDayStart, nextUtcMonthStart } from '@/lib/edit-limits';
import { projectEditUsage } from '@/lib/edit-usage';
import { isProjectId } from '@/lib/project-id';
import { extractCredentials } from '@/lib/request-credentials';

export const runtime = 'nodejs';

/**
 * Server-to-server (x-api-key only): how many AI edits the project made today
 * and this month (UTC), for the hub's usage meter. The pilot owns the
 * transcripts, so the count lives here; the caps live in the hub's plan
 * registry and ride in the edit token.
 */
export const GET = async (
  request: Request,
  { params }: { params: Promise<{ projectId: string }> }
) => {
  const { apiKeyCandidate } = extractCredentials(request);
  if (!(await verifyApiKey(apiKeyCandidate))) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const { projectId } = await params;
  if (!isProjectId(projectId)) {
    return Response.json({ error: 'Invalid projectId' }, { status: 400 });
  }
  const now = new Date();
  const usage = await projectEditUsage(projectId, now);
  return Response.json({
    editsToday: usage.day,
    editsThisMonth: usage.month,
    resetsAt: {
      day: nextUtcDayStart(now).toISOString(),
      month: nextUtcMonthStart(now).toISOString(),
    },
  });
};
