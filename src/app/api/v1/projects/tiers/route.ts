import { z } from 'zod';
import { getTiers } from '@/lib/settings';
import { requireApiKey } from '@/lib/tier-route-auth';

export const runtime = 'nodejs';

/** Tiers for many workspaces at once (hub MCP list, MCP Servers page). */
const body = z.object({ projectIds: z.array(z.string().uuid()).max(200) });

export const POST = async (request: Request) => {
  const denied = await requireApiKey(request);
  if (denied) return denied;
  const parsed = body.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: 'projectIds must be up to 200 uuids' }, { status: 400 });
  }
  return Response.json({ tiers: await getTiers([...new Set(parsed.data.projectIds)]) });
};
