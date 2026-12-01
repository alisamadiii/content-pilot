import { verifyApiKey } from '@/lib/api-key';
import { extractCredentials } from '@/lib/request-credentials';

/**
 * Hub-only routes are server-to-server (the hub's x-api-key). Edit tokens
 * never work here: a client must not reach another user's data.
 */
export const requireApiKey = async (request: Request) => {
  const { apiKeyCandidate } = extractCredentials(request);
  if (await verifyApiKey(apiKeyCandidate)) return null;
  return Response.json({ error: 'Unauthorized' }, { status: 401 });
};
