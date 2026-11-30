import { listGrantsForSub } from '@/mcp/oauth/store';
import { requireApiKey } from '@/lib/tier-route-auth';

export const runtime = 'nodejs';

/** A hub user's live MCP connections (Claude, ChatGPT, …) for the hub's Connected apps card. */
export const GET = async (request: Request) => {
  const denied = await requireApiKey(request);
  if (denied) return denied;
  const sub = new URL(request.url).searchParams.get('sub');
  if (!sub) return Response.json({ error: 'sub is required' }, { status: 400 });
  return Response.json({ grants: await listGrantsForSub(sub) });
};
