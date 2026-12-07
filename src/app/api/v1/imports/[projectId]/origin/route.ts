import { existsSync } from 'fs';
import { join } from 'path';
import { z } from 'zod';
import { verifyApiKey } from '@/lib/api-key';
import { isProjectId } from '@/lib/project-id';
import { extractCredentials } from '@/lib/request-credentials';
import { repoDir } from '@/worker/git';
import { attachOrigin, OriginDivergedError } from '@/worker/origin';
import { acquireReplaceLock } from '@/worker/replace';

export const runtime = 'nodejs';

/**
 * Server-to-server (x-api-key only): link an uploaded project's workspace to
 * its GitHub repo in the agency org and reconcile `main` with it (hub
 * ensureHosted, and before every session start/Restart). Never force-pushes:
 * GitHub ahead → pulled, workspace ahead → pushed, both moved → 409 diverged.
 */

const name = z.string().regex(/^[A-Za-z0-9._-]{1,100}$/).refine((v) => v !== '.' && v !== '..');
const bodySchema = z.object({ owner: name, repo: name });

export const POST = async (
  request: Request,
  { params }: { params: Promise<{ projectId: string }> }
) => {
  const { apiKeyCandidate } = extractCredentials(request);
  if (!(await verifyApiKey(apiKeyCandidate))) {
    return Response.json({ error: 'Unauthorized' }, { status: 401 });
  }
  const projectId = (await params).projectId;
  if (!isProjectId(projectId)) {
    return Response.json({ error: 'Invalid projectId' }, { status: 400 });
  }
  const parsed = bodySchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: 'Invalid body' }, { status: 400 });
  }
  if (!existsSync(join(repoDir(projectId), '.git'))) {
    return Response.json({ error: 'Workspace missing.' }, { status: 404 });
  }
  // Same lock as a source replace: never push while the tree is swapped.
  const release = await acquireReplaceLock(projectId);
  if (!release) {
    return Response.json({ error: 'Another import is running for this project.' }, { status: 409 });
  }
  try {
    const { sha, sync } = await attachOrigin({ projectId, ...parsed.data });
    return Response.json({ sha, sync });
  } catch (error) {
    if (error instanceof OriginDivergedError) {
      return Response.json({ error: error.message, code: error.code }, { status: 409 });
    }
    const message = error instanceof Error ? error.message : 'Could not push to GitHub.';
    console.error('[imports] attach origin failed', message);
    return Response.json({ error: message }, { status: 502 });
  } finally {
    await release();
  }
};
