'use server';

import { and, eq, inArray } from 'drizzle-orm';
import { existsSync } from 'fs';
import { rm } from 'fs/promises';
import { join, resolve, sep } from 'path';
import { headers } from 'next/headers';
import { revalidatePath } from 'next/cache';
import { db } from '@/db';
import {
  previewSession,
  PREVIEW_SESSION_LIVE_STATUSES,
} from '@/db/schema';
import { auth } from '@/lib/auth';
import { getProvider, modelKey, providerKey, setSetting } from '@/lib/settings';
import { AI_MODELS, normalizeProvider } from '@/lib/settings-rules';
import { config } from '@/worker/config';
import { isProjectId } from '@/lib/project-id';

const requireSession = async () => {
  const session = await auth.api.getSession({ headers: await headers() });
  if (!session) {
    throw new Error('Unauthorized');
  }
};

/**
 * Permanently deletes a project's clone directory from the workspace. Guarded
 * against removing a tree that's in active use (a live preview session), and
 * path-checked so only a direct child of the workspace can ever be removed —
 * never a traversal target.
 */
export const deleteRepoClone = async (projectId: string) => {
  await requireSession();
  if (!isProjectId(projectId)) {
    throw new Error('Invalid project id.');
  }

  const [liveSession] = await db
    .select({ id: previewSession.id })
    .from(previewSession)
    .where(
      and(
        eq(previewSession.projectId, projectId),
        inArray(previewSession.status, [...PREVIEW_SESSION_LIVE_STATUSES])
      )
    )
    .limit(1);
  if (liveSession) {
    throw new Error(
      'A live preview session is using this project. End it first, then delete.'
    );
  }

  // Path safety: resolve and confirm the target is a direct child of the
  // workspace before any recursive delete.
  const base = resolve(config.workspaceDir);
  const target = resolve(join(base, projectId));
  if (target === base || !target.startsWith(base + sep)) {
    throw new Error('Refusing to delete outside the workspace.');
  }

  if (existsSync(target)) {
    await rm(target, { recursive: true, force: true });
  }
  revalidatePath('/workspaces');
};

/**
 * Sets a project's AI provider for future preview chat sessions. New
 * workspaces start on `gemini`; `claude` (Sonnet by default, paid by the
 * plan's API credits) is flipped on here. Only affects sessions created after
 * the change — provider is bound per session. The model setting is left
 * alone: getModel normalizes a value the new provider does not offer to that
 * provider's default.
 */
export const setProvider = async (projectId: string, value: string) => {
  await requireSession();
  if (!isProjectId(projectId)) {
    throw new Error('Invalid project id.');
  }
  if (value !== 'claude' && value !== 'gemini') {
    throw new Error('Provider must be claude or gemini.');
  }
  await setSetting(providerKey(projectId), normalizeProvider(value));
  revalidatePath('/workspaces');
};

/**
 * Sets a project's chat model for its current provider. Read per message, so
 * it applies to the next message of a live session too.
 */
export const setModel = async (projectId: string, value: string) => {
  await requireSession();
  if (!isProjectId(projectId)) {
    throw new Error('Invalid project id.');
  }
  const provider = await getProvider(projectId);
  if (!AI_MODELS[provider].includes(value)) {
    throw new Error(`Model must be one of ${AI_MODELS[provider].join(', ')} for ${provider}.`);
  }
  await setSetting(modelKey(projectId), value);
  revalidatePath('/workspaces');
};
