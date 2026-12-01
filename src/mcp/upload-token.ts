import { isLiveExpiry, nowSeconds, openHmacToken, signHmacToken } from '@/lib/hmac-token';

/**
 * A one-time-ish upload link for hosts that cannot pass chat attachments to a
 * tool (Claude): upload_image without an image hands the user
 * `/mcp/upload/<token>`, where they drop the photo. Same HMAC scheme and
 * EDIT_TOKEN_SECRET as every other scoped token; `scope: 'mcp-upload'` keeps
 * it from standing in for an edit or grant token. It authorizes writing one
 * path in one preview session for 30 minutes, nothing else.
 */
export interface McpUploadPayload {
  scope: 'mcp-upload';
  /** Preview session id. */
  sid: string;
  /** Repo path the image goes to (extension matched to the real type on upload). */
  path: string;
  /** Commit / transcript line. */
  summary: string;
  /** "Claude", "ChatGPT", … for "Edited from …". */
  client: string;
  exp: number;
}

export const UPLOAD_TOKEN_TTL_SECONDS = 30 * 60;

export const signUploadToken = (
  input: Omit<McpUploadPayload, 'scope' | 'exp'>,
  secret: string | undefined = process.env.EDIT_TOKEN_SECRET
): string | null =>
  secret
    ? signHmacToken({ ...input, scope: 'mcp-upload', exp: nowSeconds() + UPLOAD_TOKEN_TTL_SECONDS }, secret)
    : null;

const isText = (value: unknown, max: number): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max;

export const verifyUploadToken = (
  value: string | null,
  secret: string | undefined = process.env.EDIT_TOKEN_SECRET
): McpUploadPayload | null => {
  const payload = openHmacToken(value, secret) as Partial<McpUploadPayload> | null;
  if (!payload || typeof payload !== 'object' || payload.scope !== 'mcp-upload') return null;
  if (typeof payload.sid !== 'string' || !/^[a-z0-9]{12}$/.test(payload.sid)) return null;
  if (!isText(payload.path, 500) || !isText(payload.summary, 120) || !isText(payload.client, 80)) return null;
  if (!isLiveExpiry(payload.exp, UPLOAD_TOKEN_TTL_SECONDS)) return null;
  return payload as McpUploadPayload;
};
