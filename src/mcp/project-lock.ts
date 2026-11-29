/**
 * One MCP write at a time per project. Hosts happily issue several tool calls
 * in parallel; two `git add -A && git commit` runs on the same clone would
 * interleave. Same promise-chain pattern as `queueBackup` in worker/backup.ts.
 * Process-local, which is enough: there is one Next process per container.
 */
const chains = new Map<string, Promise<unknown>>();

export const withProjectLock = async <T>(projectId: string, fn: () => Promise<T>): Promise<T> => {
  const previous = chains.get(projectId) ?? Promise.resolve();
  const next = previous.then(fn, fn);
  chains.set(projectId, next);
  try {
    return await next;
  } finally {
    if (chains.get(projectId) === next) chains.delete(projectId);
  }
};
