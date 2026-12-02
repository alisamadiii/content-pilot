import { authForRepo, git, parseRemote, repoDir } from './git';
import { installationTokenFor, isGithubAppConfigured } from './github-app';

/**
 * Turns an uploaded (origin-less) workspace into a normal GitHub clone: adds
 * `origin` (the project's repo in the agency org, created by the hub) and
 * pushes local `main` there. From then on hasOrigin is true, so sessions,
 * commits and publish take the same push path as every GitHub project and
 * the linked Vercel project deploys from GitHub.
 *
 * The local `main` is the source of truth at attach time (the org repo is
 * new, or an old backup mirror of this same main), so the push is forced.
 * Idempotent: an origin that already points at owner/repo is re-pushed.
 */
export const attachOrigin = async (params: {
  projectId: string;
  owner: string;
  repo: string;
}): Promise<{ sha: string }> => {
  const dir = repoDir(params.projectId);
  const url = `https://github.com/${params.owner}/${params.repo}.git`;
  const auth = authForRepo(params.owner, params.repo);
  if (isGithubAppConfigured() && !(await installationTokenFor(params.owner, params.repo))) {
    throw new Error(
      `The GitHub App isn't installed on ${params.owner}. Install it there with access to all repositories, then try again.`
    );
  }

  const current = await git(dir, ['remote', 'get-url', 'origin']).catch(() => '');
  if (current) {
    const parsed = parseRemote(current);
    const same =
      parsed?.owner.toLowerCase() === params.owner.toLowerCase() &&
      parsed?.repo.toLowerCase() === params.repo.toLowerCase();
    if (!same) {
      throw new Error('This project is already linked to a different repository.');
    }
  } else {
    await git(dir, ['remote', 'add', 'origin', url]);
  }

  await git(dir, ['push', '--force', 'origin', 'refs/heads/main:refs/heads/main'], auth);
  await git(dir, ['fetch', 'origin', 'main'], auth);
  await git(dir, ['remote', 'set-head', 'origin', 'main']);
  await git(dir, ['branch', '--set-upstream-to=origin/main', 'main']).catch(() => '');
  return { sha: await git(dir, ['rev-parse', 'refs/heads/main']) };
};
