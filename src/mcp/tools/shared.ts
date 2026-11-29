import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';

/** Every tool answers with text for the model AND structuredContent for the app. */
export const ok = (text: string, structured?: Record<string, unknown>): CallToolResult => ({
  content: [{ type: 'text', text }],
  ...(structured ? { structuredContent: structured } : {}),
});

export const fail = (text: string, structured?: Record<string, unknown>): CallToolResult => ({
  isError: true,
  content: [{ type: 'text', text }],
  ...(structured ? { structuredContent: { ok: false, error: text, ...structured } } : {}),
});

export const sessionIdSchema = z
  .string()
  .regex(/^[a-z0-9]{12}$/, 'sessionId is the 12-character id returned by open_preview');

export const short = (sha: string | null) => (sha ? sha.slice(0, 7) : null);

export const listText = (items: string[], max = 20) =>
  items.length > max ? `${items.slice(0, max).join(', ')} … (+${items.length - max} more)` : items.join(', ');
