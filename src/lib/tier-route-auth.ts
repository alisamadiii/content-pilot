import { verifyApiKey } from '@/lib/api-key';
import { extractCredentials } from '@/lib/request-credentials';

/**
 * Tier routes are server-to-server only (the hub's x-api-key). Edit tokens
 * never work here: a client must not be able to raise its own tier.
 */
export const requireApiKey = async (request: Request) => {
  const { apiKeyCandidate } = extractCredentials(request);
  if (await verifyApiKey(apiKeyCandidate)) return null;
  return Response.json({ error: 'Unauthorized' }, { status: 401 });
};
