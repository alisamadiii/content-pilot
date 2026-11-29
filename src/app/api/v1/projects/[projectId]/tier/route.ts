import { z } from 'zod';
import { isProjectId } from '@/lib/project-id';
import { getTier, setTier } from '@/lib/settings';
import { TIERS } from '@/lib/settings-rules';
import { requireApiKey } from '@/lib/tier-route-auth';

export const runtime = 'nodejs';

/**
 * A workspace's tier (Free / Basic / Pro). The hub admin switches it today;
 * later the hub's Stripe webhook calls the same PUT. Unset reads as free.
 */

type Params = { params: Promise<{ projectId: string }> };

const body = z.object({ tier: z.enum(TIERS) });

export const GET = async (request: Request, { params }: Params) => {
  const denied = await requireApiKey(request);
  if (denied) return denied;
  const { projectId } = await params;
  if (!isProjectId(projectId)) {
    return Response.json({ error: 'Invalid project id' }, { status: 400 });
  }
  return Response.json({ projectId, tier: await getTier(projectId) });
};

export const PUT = async (request: Request, { params }: Params) => {
  const denied = await requireApiKey(request);
  if (denied) return denied;
  const { projectId } = await params;
  if (!isProjectId(projectId)) {
    return Response.json({ error: 'Invalid project id' }, { status: 400 });
  }
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json(
      { error: `tier must be one of: ${TIERS.join(', ')}` },
      { status: 400 }
    );
  }
  await setTier(projectId, parsed.data.tier);
  return Response.json({ projectId, tier: parsed.data.tier });
};
