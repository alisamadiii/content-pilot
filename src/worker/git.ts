import { isProjectId } from '@/lib/project-id';
import { execFile } from 'child_process';
import { appendFileSync, existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { promisify } from 'util';
import { config } from './config';
import {
  bustTokenValue,
  githubAppSecrets,
  installationTokenFor,
} from './github-app';
import { isPreviewBranch } from '../preview/branch-name';

const execFileAsync = promisify(execFile);

// Tokens are passed per-invocation via an Authorization header, never embedded
// in the remote URL — git error messages echo URLs and job errors reach clients.
export const gitAuthArgs = (token: string) => {
  if (!token) {
    return []; // fall back to the system credential helper
  }
  return [
    '-c',
    'credential.helper=',
    '-c',
    `http.https://github.com/.extraHeader=Authorization: Basic ${Buffer.from(
      `x-access-token:${token}`
    ).toString('base64')}`,
  ];
};

/** Parse owner/repo from a GitHub remote URL (https or ssh form). */
export const parseRemote = (
  url: string
): { owner: string; repo: string } | null => {
  const match = url.trim().match(/github\.com[:/]([^/]+)\/(.+?)(?:\.git)?\/?$/i);
  if (!match) return null;
  return { owner: match[1], repo: match[2] };
};

/**
 * Removes every credential (every minted installation token and auth headers)
 * from any string before it is stored.
 */
export const sanitize = (text: string) => {
  let out = text;
  for (const secret of githubAppSecrets()) {
    out = out.split(secret).join('[REDACTED]');
  }
  return out.replace(
    /Authorization: Basic [A-Za-z0-9+/=]+/g,
    'Authorization: [REDACTED]'
  );
};

/**
 * Lazily resolves the token for an authed git op: installation token when the
 * GitHub App covers the repo, else empty → the system credential helper
 * (local dev). A provider, not a value, so a mid-session 401 can bust + re-mint.
 */
export type GitAuth = () => Promise<string>;

/** Auth for a repo known by slug (clone — the dir may not exist yet). */
export const authForRepo = (owner: string, repo: string): GitAuth =>
  async () => (await installationTokenFor(owner, repo)) ?? '';

/** Auth for an existing clone — owner/repo come from its origin remote. */
export const authFor = (dir: string): GitAuth => async () => {
  try {
    const remote = parseRemote(await git(dir, ['remote', 'get-url', 'origin']));
    if (remote) {
      const token = await installationTokenFor(remote.owner, remote.repo);
      if (token) return token;
    }
  } catch {
    // Local/odd remotes (tests, dev) — fall through to the credential helper.
  }
  return '';
};

const isAuthFailure = (raw: string) =>
  /authentication failed|401|403|could not read username|permission.*denied|denied to/i.test(
    raw
  );

export const git = async (
  cwd: string,
  args: string[],
  auth?: GitAuth
): Promise<string> => {
  const run = async (token: string) => {
    const { stdout } = await execFileAsync(
      'git',
      [...gitAuthArgs(token), ...args],
      {
        cwd,
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
      }
    );
    return stdout.trim();
  };
  const token = auth ? await auth() : '';
  try {
    return await run(token);
  } catch (error) {
    const e = error as { stderr?: string; message?: string };
    const raw = e.stderr || e.message || 'git failed';
    // An installation token can be revoked/expired between cache write and
    // use — bust it and retry once with a fresh mint. Credential-helper
    // failures (empty token) are real and never retried.
    if (auth && token && isAuthFailure(raw) && bustTokenValue(token)) {
      const fresh = await auth();
      if (fresh && fresh !== token) {
        try {
          return await run(fresh);
        } catch (retryError) {
          const r = retryError as { stderr?: string; message?: string };
          throw new Error(sanitize(r.stderr || r.message || 'git failed'));
        }
      }
    }
    throw new Error(sanitize(raw));
  }
};

/**
 * A project's workspace clone, `<WORKSPACE_DIR>/<projectId>` (one per hub
 * project). Throws on a missing/invalid id (pre-migration session rows) so a
 * caller can never operate on the workspace root itself.
 */
export const repoDir = (projectId: string | null) => {
  if (!isProjectId(projectId)) {
    throw new Error('This session has no project id. Start a new session.');
  }
  return join(config.workspaceDir, projectId);
};

/**
 * Makes `pattern` git-invisible for this clone via `.git/info/exclude` (never
 * the client's committed .gitignore). Excluded paths survive `clean -fd` and
 * never reach `add -A`; used for the preview analyzer wrappers and the chat
 * upload placements manifest.
 */
export const ensureGitExclude = (dir: string, pattern: string) => {
  const excludePath = join(dir, '.git', 'info', 'exclude');
  try {
    const current = existsSync(excludePath)
      ? readFileSync(excludePath, 'utf8')
      : '';
    if (current.split('\n').some((line) => line.trim() === pattern)) return;
    const prefix = !current || current.endsWith('\n') ? '' : '\n';
    appendFileSync(excludePath, `${prefix}${pattern}\n`);
  } catch {
    // Best-effort — the client's committed .gitignore is the primary guard.
  }
};

/**
 * Whether the clone has an `origin` remote. Uploaded (no-GitHub) workspaces
 * are local-only git repos: no origin means every push/fetch is skipped and
 * the local default branch stands in for `origin/<default>`.
 */
export const hasOrigin = async (dir: string) => {
  try {
    return Boolean((await git(dir, ['remote', 'get-url', 'origin'])).trim());
  } catch {
    return false;
  }
};

/**
 * The ref that represents "production" for this clone: `origin/<default>` for
 * GitHub repos, the local default branch for uploaded (origin-less) ones.
 */
export const baseRef = async (dir: string) =>
  (await hasOrigin(dir))
    ? `origin/${await defaultBranch(dir)}`
    : await defaultBranch(dir);

/** The repo's default branch (origin/HEAD), falling back to "main". */
export const defaultBranch = async (dir: string) => {
  try {
    // Best-effort: make sure origin/HEAD points at the remote's default.
    await git(dir, ['remote', 'set-head', 'origin', '-a'], authFor(dir)).catch(
      () => ''
    );
    const ref = await git(dir, [
      'symbolic-ref',
      '--short',
      'refs/remotes/origin/HEAD',
    ]);
    return ref.replace(/^origin\//, '').trim() || 'main';
  } catch {
    return 'main';
  }
};

/**
 * Clones the repo if missing, then puts it on `params.branch`:
 *  - if that branch exists on the remote, reset hard to it;
 *  - if it does not, create it fresh from the repo's default branch.
 * Either way the working tree is clean and on the target branch.
 */
export const syncRepo = async (params: {
  projectId: string | null;
  owner: string;
  repo: string;
  branch: string;
}) => {
  const dir = repoDir(params.projectId);
  const url = `https://github.com/${params.owner}/${params.repo}.git`;
  const auth = authForRepo(params.owner, params.repo);

  if (!existsSync(join(dir, '.git'))) {
    // Clone the default branch (always exists); the target is handled below.
    await git(config.workspaceDir, ['clone', url, dir], auth);
  } else {
    await git(dir, ['remote', 'set-url', 'origin', url]);
  }

  await settlePushes(dir);
  await git(dir, ['fetch', 'origin', '--prune'], auth);
  await checkoutBranchFromOrigin(dir, params.branch, auth);
  return dir;
};

/**
 * After a fetch: puts the clone on `branch`, reset to its pushed state when
 * origin has it, else freshly branched off origin/<default>. Shared by
 * syncRepo and the hosted-upload path of syncLocalRepo.
 */
const checkoutBranchFromOrigin = async (dir: string, branch: string, auth: GitAuth) => {
  const remoteHead = await git(dir, ['ls-remote', '--heads', 'origin', branch], auth);

  if (remoteHead.trim()) {
    // Session edits are pushed after the reply (pushInBackground), possibly
    // by another process. Never reset away local commits origin hasn't got:
    // push them first (fast-forward only; a diverged branch falls through).
    const ahead = await git(dir, [
      'rev-list',
      '--count',
      `origin/${branch}..${branch}`,
    ]).catch(() => '0');
    if (Number(ahead) > 0) {
      try {
        await git(dir, ['push', 'origin', branch], auth);
        await git(dir, ['fetch', 'origin', branch], auth);
      } catch (error) {
        console.warn(`[git] could not push ${ahead} local commit(s) on ${branch}: ${(error as Error).message}`);
      }
    }
    // Branch exists remotely — check it out and reset to it.
    await git(dir, ['checkout', '-B', branch, `origin/${branch}`]);
    await git(dir, ['reset', '--hard', `origin/${branch}`]);
  } else {
    // New branch — base it on the repo's default branch.
    const base = await defaultBranch(dir);
    await git(dir, ['checkout', '-B', base, `origin/${base}`]);
    await git(dir, ['reset', '--hard', `origin/${base}`]);
    await git(dir, ['checkout', '-B', branch]);
  }
  await git(dir, ['clean', '-fd']);
};

/**
 * Brings an ephemeral preview/<id> branch up to date with production before
 * a session serves it. A revived (or joined) session otherwise keeps the
 * main it was branched from, and a hosted upload whose GitHub main moved
 * without the pilot (an owner pushing directly) would preview the old tree:
 * 2026-12-05, Bunny's preview still showed a nav link that was gone live.
 *
 *  - no session commits yet → the branch simply becomes the latest base;
 *  - session commits → rebased onto it; a conflict leaves the branch as it
 *    was (publish reports the conflict later, nothing is lost).
 * Named branches are what the owner asked to see and are left alone. The
 * caller has already fetched (syncRepo / syncLocalRepo). The rewritten
 * branch is force-pushed only where origin already had it, so a never-pushed
 * branch stays unpushed (the hub reads "no remote ref" as "no edits").
 */
export const freshenPreviewBranch = async (params: {
  dir: string;
  branch: string;
}): Promise<'skipped' | 'fresh' | 'reset' | 'rebased' | 'conflict'> => {
  if (!isPreviewBranch(params.branch)) return 'skipped';
  const { dir, branch } = params;
  const remote = await hasOrigin(dir);
  const base = await baseRef(dir);
  const baseSha = await git(dir, ['rev-parse', base]);
  const mergeBase = await git(dir, ['merge-base', branch, base]).catch(() => '');
  if (mergeBase === baseSha) return 'fresh';

  const ahead = Number(await git(dir, ['rev-list', '--count', `${base}..${branch}`]));
  let outcome: 'reset' | 'rebased';
  if (ahead === 0) {
    await git(dir, ['checkout', '-B', branch, base]);
    outcome = 'reset';
  } else {
    await git(dir, ['checkout', branch]);
    try {
      await git(dir, [...botIdentity(), 'rebase', base]);
    } catch {
      await git(dir, ['rebase', '--abort']).catch(() => '');
      await git(dir, ['checkout', branch]).catch(() => '');
      return 'conflict';
    }
    outcome = 'rebased';
  }
  await git(dir, ['clean', '-fd']);
  if (remote) {
    const auth = authFor(dir);
    const pushed = await git(dir, ['ls-remote', '--heads', 'origin', branch], auth);
    if (pushed.trim()) {
      await git(dir, ['push', '--force', 'origin', branch], auth);
    }
  }
  return outcome;
};

/**
 * Upload-sourced counterpart of syncRepo: the workspace was created by the
 * import endpoint (extracted zip + `git init`, local branch `main`, no origin)
 * and can never be re-cloned, so a missing dir is a hard, client-facing error.
 * Puts the clone on `branch` (reviving it if it exists, else branching off
 * main) with a clean tree.
 *
 * Once the hub has hosted the project (attachOrigin: org repo + Vercel), the
 * workspace has an origin that other people push to (the owner's developer,
 * a direct commit on GitHub), so it syncs from origin exactly like a GitHub
 * project. Before that, local commits are authoritative — reset --hard
 * targets the branch's own HEAD, there is no remote to reset to.
 */
export const syncLocalRepo = async (params: {
  projectId: string | null;
  branch: string;
}) => {
  const dir = repoDir(params.projectId);
  if (!existsSync(join(dir, '.git'))) {
    throw new Error(
      "This uploaded project's files are missing from the preview server. Re-import the project to continue."
    );
  }
  if (await hasOrigin(dir)) {
    const auth = authFor(dir);
    await settlePushes(dir);
    await git(dir, ['fetch', 'origin', '--prune'], auth);
    await checkoutBranchFromOrigin(dir, params.branch, auth);
    return dir;
  }
  const branches = await git(dir, [
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/heads',
  ]);
  const exists = branches.split('\n').some((b) => b.trim() === params.branch);
  if (exists) {
    await git(dir, ['checkout', params.branch]);
  } else {
    await git(dir, ['checkout', '-B', params.branch, 'main']);
  }
  await git(dir, ['reset', '--hard']);
  await git(dir, ['clean', '-fd']);
  return dir;
};

/**
 * One `git status --porcelain` line → the changed path. Exported for tests.
 * git() trims stdout, so the FIRST line may have lost its leading status
 * space (' M _site.json' → 'M _site.json') — a fixed slice(3) then eats the
 * path's first character. Strip the 1–2 char status code explicitly.
 */
export const parsePorcelainLine = (line: string) => {
  const path = line
    .replace(/^[ MADRCU?!]{1,2}\s+/, '')
    .trim()
    .replace(/^"|"$/g, '');
  // Renames list as 'old -> new'; the new path is what exists on disk.
  const arrow = path.indexOf(' -> ');
  return arrow === -1 ? path : path.slice(arrow + 4);
};

export const changedFiles = async (dir: string) => {
  const output = await git(dir, ['status', '--porcelain']);
  if (!output) {
    return [];
  }
  return output.split('\n').map(parsePorcelainLine);
};

export const discardChanges = async (dir: string) => {
  await git(dir, ['reset', '--hard']);
  await git(dir, ['clean', '-fd']);
};

/**
 * Discards everything on `branch` (committed history + working tree) and points
 * it back at the latest production default branch, then force-pushes so the
 * remote preview branch matches. Used by "discard session": the running dev
 * server HMRs the reverted files, no restart.
 */
export const resetBranchToDefault = async (params: {
  dir: string;
  branch: string;
}) => {
  await settlePushes(params.dir);
  const remote = await hasOrigin(params.dir);
  if (!remote) {
    // Upload workspace: local main is production — no fetch, no push.
    const base = await defaultBranch(params.dir);
    await git(params.dir, ['checkout', '-B', params.branch, base]);
    await git(params.dir, ['clean', '-fd']);
    return;
  }
  const auth = authFor(params.dir);
  await git(params.dir, ['fetch', 'origin', '--prune'], auth);
  const base = await defaultBranch(params.dir);
  await git(params.dir, ['checkout', '-B', params.branch, `origin/${base}`]);
  await git(params.dir, ['clean', '-fd']);
  await git(params.dir, ['push', '--force', 'origin', params.branch], auth);
};

/**
 * Publishes a session branch: squashes it into the repo's default branch as
 * ONE commit authored by `author` (the project owner — services that license
 * git contributors, like Vercel, then see a known collaborator on the branch
 * they build), and pushes. Replaces the old GitHub PR + API squash-merge,
 * whose squash commit was always authored by the app bot.
 *
 * The clone ends up checked out on the default branch on success (the session
 * is closed right after); on conflict/failure it is restored to the session
 * branch so the live session keeps working.
 */
export const squashIntoDefault = async (params: {
  dir: string;
  branch: string;
  message: string;
  author?: { name: string; email: string } | null;
}): Promise<{ sha: string | null; changed: boolean; conflict: boolean }> => {
  await settlePushes(params.dir);
  const auth = authFor(params.dir);
  // Committer is always the bot identity; --author (which beats the
  // GIT_AUTHOR_* env, unlike -c user.*) carries the owner. GitHub renders
  // "owner authored and bot committed" — transparent about the AI, while
  // git-contributor checks (Vercel) only count authors.
  const identity = [
    '-c',
    `user.name=${config.gitAuthorName}`,
    '-c',
    `user.email=${config.gitAuthorEmail}`,
  ];
  const authorFlag = params.author
    ? [`--author=${params.author.name} <${params.author.email}>`]
    : [];

  // Upload workspaces have no origin: production is the local default branch,
  // so there is nothing to fetch and nothing to push — the squash commit on
  // local main IS the publish.
  const remote = await hasOrigin(params.dir);
  if (remote) {
    await git(params.dir, ['fetch', 'origin', '--prune'], auth);
  }
  const base = await defaultBranch(params.dir);
  const baseTarget = remote ? `origin/${base}` : base;

  // Every applied edit is already committed+pushed, so anything loose in the
  // tree is stray (analyzer wrappers are git-excluded and survive this).
  await git(params.dir, ['reset', '--hard']);

  const restoreSessionBranch = async () => {
    await git(params.dir, ['reset', '--hard']).catch(() => '');
    await git(params.dir, ['checkout', params.branch]).catch(() => '');
  };

  await git(params.dir, ['checkout', '-B', base, baseTarget]);
  try {
    await git(params.dir, ['merge', '--squash', params.branch]);
  } catch {
    // Conflict with newer production commits — nothing is lost: the session
    // branch keeps every edit. Hand the decision back to the caller.
    await git(params.dir, ['reset', '--hard', baseTarget]).catch(() => '');
    await restoreSessionBranch();
    return { sha: null, changed: true, conflict: true };
  }

  const staged = await git(params.dir, ['diff', '--cached', '--name-only']);
  if (!staged.trim()) {
    // Branch adds nothing over production — a clean no-op publish.
    await restoreSessionBranch();
    return { sha: null, changed: false, conflict: false };
  }

  await git(params.dir, [...identity, 'commit', '-m', params.message, ...authorFlag]);
  if (remote) {
    try {
      await git(params.dir, ['push', 'origin', base], auth);
    } catch (error) {
      // Base moved between fetch and push (rare race) — treat like a conflict:
      // drop the local squash commit and keep the session intact.
      await git(params.dir, ['reset', '--hard', baseTarget]).catch(() => '');
      await restoreSessionBranch();
      const message = error instanceof Error ? error.message : 'push failed';
      if (/non-fast-forward|fetch first|rejected/i.test(message)) {
        return { sha: null, changed: true, conflict: true };
      }
      throw error;
    }
  }
  const sha = await git(params.dir, ['rev-parse', 'HEAD']);
  return { sha, changed: true, conflict: false };
};

export const commitAndPush = async (params: {
  dir: string;
  branch: string;
  message: string;
  /**
   * Commit identity override (the session's owner attribution — a real
   * collaborator for git-contributor checks like Vercel's). Falls back to
   * the GIT_AUTHOR_* env (the app bot).
   */
  author?: { name: string; email: string } | null;
  /**
   * Commit now, push after the caller replies (hub chat). Pushes are chained
   * per workspace; every later git step here (commit, sync, reset, squash)
   * settles them first, and a failed one is redone on the next commit.
   */
  pushLater?: boolean;
}) => {
  await settlePushes(params.dir);
  // Committer is always the bot identity; --author (which beats the
  // GIT_AUTHOR_* env, unlike -c user.*) carries the owner — GitHub shows
  // "owner authored and bot committed" on every session commit.
  const authorFlag = params.author
    ? [`--author=${params.author.name} <${params.author.email}>`]
    : [];
  await git(params.dir, ['add', '-A']);
  await git(params.dir, [...botIdentity(), 'commit', '-m', params.message, ...authorFlag]);
  const sha = await git(params.dir, ['rev-parse', 'HEAD']);
  if (!(await hasOrigin(params.dir))) {
    // Upload workspace: the local commit is the whole story.
    return sha;
  }
  if (params.pushLater) {
    pushInBackground(params.dir, params.branch);
    return sha;
  }
  await pushBranch(params.dir, params.branch);
  return git(params.dir, ['rev-parse', 'HEAD']);
};

const botIdentity = () => [
  '-c',
  `user.name=${config.gitAuthorName}`,
  '-c',
  `user.email=${config.gitAuthorEmail}`,
];

/** Pushes `branch`, rebasing once when the remote branch moved under us. */
const pushBranch = async (dir: string, branch: string) => {
  const auth = authFor(dir);
  try {
    await git(dir, ['push', '-u', 'origin', branch], auth);
  } catch (error) {
    // Only a branch that already exists remotely can have moved under us —
    // rebase once and retry. For a brand-new branch, rethrow the real error.
    const remoteHead = await git(dir, ['ls-remote', '--heads', 'origin', branch], auth);
    if (!remoteHead.trim()) throw error;
    await git(dir, [...botIdentity(), 'pull', '--rebase', 'origin', branch], auth);
    await git(dir, ['push', '-u', 'origin', branch], auth);
  }
};

/** In-flight background pushes per workspace dir (this process only). */
const pendingPushes = new Map<string, { branch: string; push: Promise<boolean> }>();

/**
 * Plain push (no rebase: the next agent run may be editing the tree). A
 * failure is remembered and settlePushes redoes it with the full
 * pushBranch once the tree is quiet.
 */
const pushInBackground = (dir: string, branch: string) => {
  const previous = pendingPushes.get(dir)?.push ?? Promise.resolve(true);
  const push = previous.then(() =>
    git(dir, ['push', '-u', 'origin', branch], authFor(dir)).then(
      () => true,
      (error: Error) => {
        console.warn(`[git] background push of ${branch} failed, retrying on the next git step: ${error.message}`);
        return false;
      }
    )
  );
  const entry = { branch, push };
  pendingPushes.set(dir, entry);
  // Failed entries stay so settlePushes redoes them.
  void push.then((ok) => {
    if (ok && pendingPushes.get(dir) === entry) pendingPushes.delete(dir);
  });
};

/** Waits for this workspace's background pushes; redoes a failed one with rebase. */
export const settlePushes = async (dir: string) => {
  const entry = pendingPushes.get(dir);
  if (!entry) return;
  const ok = await entry.push;
  if (pendingPushes.get(dir) === entry) pendingPushes.delete(dir);
  if (!ok) await pushBranch(dir, entry.branch);
};
