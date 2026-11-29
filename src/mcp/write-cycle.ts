import { verifyChanges as defaultVerifyChanges } from '../preview/chat-checks';
import { findSessionForbiddenPaths } from '../worker/guardrails';
import {
  changedFiles as defaultChangedFiles,
  commitAndPush as defaultCommitAndPush,
  discardChanges as defaultDiscardChanges,
} from '../worker/git';

/**
 * The write → verify → commit-or-discard pipeline every MCP write tool runs,
 * mirroring what chat.ts does after an agent turn (minus the self-repair
 * runs — the host model is the repairer, so it gets the dev-server error text
 * back and tries again):
 *   1. apply the caller's edits to the working tree
 *   2. `git status` → nothing changed? done, no commit
 *   3. forbidden path touched (indirectly, e.g. a generated lockfile)? discard
 *   4. JSON validity + dev-server 5xx probe on the touched routes (and `/`)
 *      → problem? discard and report it
 *   5. one commit on the session branch (+ push for GitHub projects)
 * Invariant preserved: between tool calls the working tree equals HEAD, which
 * publish (`reset --hard`), reset and failed chat turns all rely on.
 */
export interface WriteCycleDeps {
  changedFiles: typeof defaultChangedFiles;
  discardChanges: typeof defaultDiscardChanges;
  commitAndPush: typeof defaultCommitAndPush;
  verifyChanges: typeof defaultVerifyChanges;
}

const defaultDeps: WriteCycleDeps = {
  changedFiles: defaultChangedFiles,
  discardChanges: defaultDiscardChanges,
  commitAndPush: defaultCommitAndPush,
  verifyChanges: defaultVerifyChanges,
};

export interface WriteCycleInput {
  dir: string;
  branch: string;
  author: { name: string; email: string } | null;
  /** Dev-server port for the 5xx probe; null skips the probe (session not serving). */
  port: number | null;
  /** Page path → source file, from buildRepoContext; used to pick which pages to probe. */
  routes: Map<string, string> | null;
  commitMessage: string;
  apply: () => Promise<void> | void;
}

export type WriteOutcome =
  | { ok: true; sha: string | null; changedFiles: string[] }
  | { ok: false; error: string; changedFiles: string[] };

export const MAX_PROBED_ROUTES = 3;

/** Pages whose source file changed (capped), always ending with `/`. */
export const probePathsFor = (routes: Map<string, string> | null, changed: string[]): string[] => {
  const pages: string[] = [];
  if (routes) {
    const changedSet = new Set(changed);
    for (const [route, file] of routes) {
      if (pages.length >= MAX_PROBED_ROUTES) break;
      if (changedSet.has(file) && route !== '/' && !route.includes('[')) pages.push(route);
    }
  }
  pages.push('/');
  return pages;
};

export const runWriteCycle = async (
  input: WriteCycleInput,
  deps: WriteCycleDeps = defaultDeps
): Promise<WriteOutcome> => {
  try {
    await input.apply();
  } catch (error) {
    await deps.discardChanges(input.dir).catch(() => undefined);
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'The edit could not be applied.',
      changedFiles: [],
    };
  }
  const changed = await deps.changedFiles(input.dir);
  if (!changed.length) return { ok: true, sha: null, changedFiles: [] };

  const forbidden = findSessionForbiddenPaths(changed);
  if (forbidden.length) {
    await deps.discardChanges(input.dir);
    return {
      ok: false,
      error: `The change touched protected files (${forbidden.join(', ')}) and was discarded.`,
      changedFiles: changed,
    };
  }

  if (input.port) {
    for (const page of probePathsFor(input.routes, changed)) {
      const problem = await deps.verifyChanges(input.dir, input.port, changed, page);
      if (problem) {
        await deps.discardChanges(input.dir);
        return {
          ok: false,
          error: `The change broke the preview and was discarded. ${problem}`,
          changedFiles: changed,
        };
      }
    }
  }

  const sha = await deps.commitAndPush({
    dir: input.dir,
    branch: input.branch,
    message: input.commitMessage,
    author: input.author,
  });
  return { ok: true, sha, changedFiles: changed };
};
