import { authForRepo, git, repoDir, type GitAuth } from './git';
import { installationTokenFor, isGithubAppConfigured } from './github-app';

/** GitHub and the workspace both have commits the other lacks. Nothing was changed. */
export class OriginDivergedError extends Error {
  readonly code = 'diverged';
  constructor() {
    super(
      "GitHub and the preview server both have changes the other doesn't. Nothing was overwritten."
    );
  }
}

export type MainSync = 'pushed' | 'pulled' | 'in-sync';

const isAncestor = async (dir: string, a: string, b: string) => {
  try {
    await git(dir, ['merge-base', '--is-ancestor', a, b]);
    return true;
  } catch {
    return false;
  }
};

/**
 * Reconciles local `main` with `origin/main` without ever force-pushing:
 *  - origin has no main (a new repo)          → push local main
 *  - origin ahead (commits pushed to GitHub)  → move local main up to it
 *  - local ahead (published from the preview) → plain push
 *  - diverged                                  → OriginDivergedError, refs untouched
 * `origin` must already point at the repo.
 */
export const syncMainWithOrigin = async (
  dir: string,
  auth?: GitAuth
): Promise<MainSync> => {
  await git(dir, ['fetch', 'origin', '--prune'], auth);
  const remote = await git(dir, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/main']).catch(
    () => ''
  );
  if (!remote) {
    await git(dir, ['push', 'origin', 'refs/heads/main:refs/heads/main'], auth);
    await git(dir, ['fetch', 'origin', 'main'], auth);
    return 'pushed';
  }
  const local = await git(dir, ['rev-parse', 'refs/heads/main']);
  if (local === remote) return 'in-sync';

  if (await isAncestor(dir, local, remote)) {
    // GitHub is ahead. The workspace sits on a preview branch (or nothing is
    // checked out on main), so the ref moves without touching the tree.
    const head = await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD']).catch(() => '');
    if (head === 'main') {
      await git(dir, ['merge', '--ff-only', 'origin/main']);
    } else {
      await git(dir, ['branch', '-f', 'main', 'origin/main']);
    }
    return 'pulled';
  }
  if (await isAncestor(dir, remote, local)) {
    await git(dir, ['push', 'origin', 'refs/heads/main:refs/heads/main'], auth);
    await git(dir, ['fetch', 'origin', 'main'], auth);
    return 'pushed';
  }
  throw new OriginDivergedError();
};

/**
 * Links an uploaded (origin-less) workspace to its repo in the agency org, so
 * sessions, commits and publish take the same push path as every GitHub
 * project and the linked Vercel project deploys from GitHub.
 *
 * Nothing is ever force-pushed (2026-12-07): when GitHub is ahead (commits
 * pushed outside the editor), the workspace takes them; when the workspace is
 * ahead it pushes; when both moved it refuses. Idempotent and cheap once
 * linked: the hub calls it before every session start and Restart.
 */
export const attachOrigin = async (params: {
  projectId: string;
  owner: string;
  repo: string;
}): Promise<{ sha: string; sync: MainSync }> => {
  const dir = repoDir(params.projectId);
  const url = `https://github.com/${params.owner}/${params.repo}.git`;
  const auth = authForRepo(params.owner, params.repo);
  if (isGithubAppConfigured() && !(await installationTokenFor(params.owner, params.repo))) {
    throw new Error(
      `The GitHub App isn't installed on ${params.owner}. Install it there with access to all repositories, then try again.`
    );
  }

  // The hub owns which repo: an origin left by a rolled-back attempt (its
  // repo deleted) is simply re-pointed.
  const current = await git(dir, ['remote', 'get-url', 'origin']).catch(() => '');
  if (!current) {
    await git(dir, ['remote', 'add', 'origin', url]);
  } else if (current !== url) {
    await git(dir, ['remote', 'set-url', 'origin', url]);
  }

  const sync = await syncMainWithOrigin(dir, auth);
  await git(dir, ['remote', 'set-head', 'origin', 'main']);
  await git(dir, ['branch', '--set-upstream-to=origin/main', 'main']).catch(() => '');
  return { sha: await git(dir, ['rev-parse', 'refs/heads/main']), sync };
};
