import { sanitize } from '../worker/git';

// Pure helpers for chat.ts, kept DB-free so they can be unit-tested without
// a DATABASE_URL (importing @/db throws when it is unset).

export const RECAP_MAX_MESSAGES = 12;
const RECAP_MSG_CHARS = 400;
const RECAP_TOTAL_CHARS = 4000;
// Gemini runs every message fresh (no --resume, see chat.ts), so this
// transcript IS its memory: keep far more of it than the crash-recovery recap.
const HISTORY_MSG_CHARS = 1200;
const HISTORY_TOTAL_CHARS = 12000;

export type RecapRow = {
  role: 'user' | 'assistant';
  content: string;
  status: string;
  error: string | null;
  /** Files the turn's commit changed (user rows of applied edits). */
  files?: string[];
};

/**
 * - recovery: the CLI conversation was lost (stale --resume) — say so.
 * - history: the normal per-message memory for providers that never resume.
 */
export type RecapMode = 'recovery' | 'history';

const truncate = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

/**
 * Compact transcript recap for a fresh Claude run after the CLI-side
 * conversation was lost (stale --resume target). The DB transcript is the
 * durable history; this replays it into the prompt so the model doesn't
 * greet the client as a stranger mid-conversation.
 */
export const renderRecap = (
  rows: RecapRow[],
  mode: RecapMode = 'recovery'
): string | null => {
  const msgChars = mode === 'history' ? HISTORY_MSG_CHARS : RECAP_MSG_CHARS;
  const totalChars = mode === 'history' ? HISTORY_TOTAL_CHARS : RECAP_TOTAL_CHARS;
  const lines = rows.map((row) => {
    const who = row.role === 'user' ? 'Client' : 'You';
    let line = `${who}: ${truncate(row.content.replace(/\s+/g, ' ').trim(), msgChars)}`;
    if (
      row.role === 'user' &&
      (row.status === 'failed' || row.status === 'rejected')
    ) {
      const why = row.error ? `: ${truncate(row.error.replace(/\s+/g, ' ').trim(), msgChars)}` : '';
      line += `\n[that request was not applied${why}]`;
    }
    if (row.files?.length) {
      const shown = row.files.slice(0, 8).join(', ');
      line += `\n[changed: ${shown}${row.files.length > 8 ? `, +${row.files.length - 8} more` : ''}]`;
    }
    return line;
  });
  // Oldest exchanges drop first when over budget.
  while (lines.length && lines.join('\n').length > totalChars) {
    lines.shift();
  }
  if (!lines.length) return null;
  if (mode === 'history') {
    return `Conversation so far in this editing session (oldest first). Requests without a "not applied" note are already live in the preview: do not redo them. Use the "changed" file lists to go straight to the right files when the client follows up ("same on the about page", "a bit bigger", "undo that").

${lines.join('\n')}

End of conversation so far. The client's new message is below.`;
  }
  return `Context recovery: our previous chat history in this editing session was lost due to a technical restart. Below is a recap of the conversation so far. These exchanges already happened — do not redo changes that already succeeded.

${lines.join('\n')}

End of recap. Continue the conversation naturally with the client's next message below.`;
};

/**
 * Client-safe error text: the substantive error stays verbatim (the site
 * owner asked to see the real message), but infra internals — worktree
 * paths, loopback host:port, credentials — are stripped first.
 */
export const sanitizeForClient = (text: string, dir: string) =>
  sanitize(text)
    .split(dir)
    .join('')
    .replace(/https?:\/\/(?:127\.0\.0\.1|localhost):\d+/g, 'the preview server')
    .replace(/\s+/g, ' ')
    .trim();
