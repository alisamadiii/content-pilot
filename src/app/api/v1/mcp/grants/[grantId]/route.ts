import { z } from 'zod';
import { getGrant, revokeGrant, setGrantAllowlist } from '@/mcp/oauth/store';
import { requireApiKey } from '@/lib/tier-route-auth';

export const runtime = 'nodejs';

/**
 * Change or revoke one MCP connection from the hub. `sub` is the signed-in hub
 * user; a grant that isn't theirs (or is already revoked) reads as not found.
 */

type Params = { params: Promise<{ grantId: string }> };

const patchBody = z.object({
  sub: z.string().min(1),
  allowedProjectIds: z.array(z.string().uuid()).min(1).max(200).nullable(),
});

const loadOwnGrant = async (grantId: string, sub: string | null) => {
  const id = Number(grantId);
  if (!sub || !Number.isInteger(id) || id <= 0) return null;
  const grant = await getGrant(id);
  return grant && grant.sub === sub && !grant.revokedAt ? grant : null;
};

export const PATCH = async (request: Request, { params }: Params) => {
  const denied = await requireApiKey(request);
  if (denied) return denied;
  const parsed = patchBody.safeParse(await request.json().catch(() => null));
  if (!parsed.success) {
    return Response.json({ error: 'sub and allowedProjectIds (uuids or null) are required' }, { status: 400 });
  }
  const grant = await loadOwnGrant((await params).grantId, parsed.data.sub);
  if (!grant) return Response.json({ error: 'Connection not found' }, { status: 404 });
  const ids = parsed.data.allowedProjectIds ? [...new Set(parsed.data.allowedProjectIds)] : null;
  await setGrantAllowlist(grant.id, ids);
  return Response.json({ id: grant.id, allowedProjectIds: ids });
};

export const DELETE = async (request: Request, { params }: Params) => {
  const denied = await requireApiKey(request);
  if (denied) return denied;
  const sub = new URL(request.url).searchParams.get('sub');
  const grant = await loadOwnGrant((await params).grantId, sub);
  if (!grant) return Response.json({ error: 'Connection not found' }, { status: 404 });
  await revokeGrant(grant.id);
  return Response.json({ id: grant.id, revoked: true });
};
