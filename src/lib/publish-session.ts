import { existsSync } from 'fs';
import { join } from 'path';
import type { previewSession } from '@/db/schema';
import { queueBackup } from '@/worker/backup';
import { repoDir, squashIntoDefault, syncRepo } from '@/worker/git';

type SessionRow = typeof previewSession.$inferSelect;

export type PublishResult =
  | { ok: true; sha: string | null; changed: boolean }
  | { ok: false; status: 409 | 422 | 500; error: string };

export const MERGE_CONFLICT = 'merge_conflict';

/**
 * Squashes the session branch into the default branch as ONE commit authored
 * by the project owner and pushes (GitHub projects); the site's own host
 * deploys from there. Upload projects: the squash on local main is the
 * publish, mirrored to `backupRepo` when given. The caller must have checked
 * that no chat message is in flight. Runs in the API process (not the
 * supervisor), against the same clone the dev server serves.
 */
export const publishSession = async (
  row: SessionRow,
  options: { backupRepo?: string } = {}
): Promise<PublishResult> => {
  try {
    let dir: string;
    if (row.source === 'upload') {
      // Upload workspaces have no remote and can never be re-cloned — the
      // local clone IS the project. A missing dir is a hard error.
      dir = repoDir(row.projectId);
      if (!existsSync(join(dir, '.git'))) {
        return {
          ok: false,
          status: 422,
          error:
            "This uploaded project's files are missing from the preview server. Re-import the project to continue.",
        };
      }
    } else {
      // syncRepo re-clones if the workspace was cleaned and resets the branch
      // to its pushed state (every applied edit is already committed+pushed).
      dir = await syncRepo({
        projectId: row.projectId,
        owner: row.owner,
        repo: row.repo,
        branch: row.branch,
      });
    }
    const squash = await squashIntoDefault({
      dir,
      branch: row.branch,
      message: `Publish site edits (session ${row.id})`,
      author:
        row.commitAuthorName && row.commitAuthorEmail
          ? { name: row.commitAuthorName, email: row.commitAuthorEmail }
          : null,
    });
    if (squash.conflict) {
      return { ok: false, status: 409, error: MERGE_CONFLICT };
    }
    if (row.source === 'upload' && squash.changed && options.backupRepo) {
      // Mirror the new main to the hub-linked backup repo (fire-and-forget).
      void queueBackup(row.projectId ?? '', options.backupRepo);
    }
    return { ok: true, sha: squash.sha, changed: squash.changed };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'publish failed';
    return { ok: false, status: 500, error: message };
  }
};
