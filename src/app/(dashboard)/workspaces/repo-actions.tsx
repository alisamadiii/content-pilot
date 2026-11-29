'use client';

import { useState, useTransition } from 'react';
import type { Tier } from '@/lib/settings-rules';
import { deleteRepoClone, setProvider, setTierAction } from './actions';

export const ProviderForm = ({
  projectId,
  value,
}: {
  projectId: string;
  value: 'claude' | 'gemini';
}) => {
  const [pending, startTransition] = useTransition();
  const [current, setCurrent] = useState<'claude' | 'gemini'>(value);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="row" style={{ gap: 8, alignItems: 'center' }}>
      <select
        value={current}
        disabled={pending}
        onChange={(e) => {
          const next = e.target.value as 'claude' | 'gemini';
          const prev = current;
          setCurrent(next);
          setError(null);
          startTransition(async () => {
            try {
              await setProvider(projectId, next);
            } catch (err) {
              setCurrent(prev);
              setError(err instanceof Error ? err.message : 'Could not save.');
            }
          });
        }}
        style={{ width: 110 }}
      >
        <option value="gemini">Gemini</option>
        <option value="claude">Claude</option>
      </select>
      {pending && <span className="muted" style={{ fontSize: 12 }}>...</span>}
      {error && (
        <span className="error-text" style={{ fontSize: 12 }}>
          {error}
        </span>
      )}
    </div>
  );
};

// Free = no AI chat or MCP; Basic = today's limits; Pro = no limits.
export const TierForm = ({ projectId, value }: { projectId: string; value: Tier }) => {
  const [pending, startTransition] = useTransition();
  const [current, setCurrent] = useState<Tier>(value);
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="row" style={{ gap: 8, alignItems: 'center' }}>
      <select
        value={current}
        disabled={pending}
        onChange={(e) => {
          const next = e.target.value as Tier;
          const prev = current;
          setCurrent(next);
          setError(null);
          startTransition(async () => {
            try {
              await setTierAction(projectId, next);
            } catch (err) {
              setCurrent(prev);
              setError(err instanceof Error ? err.message : 'Could not save.');
            }
          });
        }}
        style={{ width: 90 }}
      >
        <option value="free">Free</option>
        <option value="basic">Basic</option>
        <option value="pro">Pro</option>
      </select>
      {pending && <span className="muted" style={{ fontSize: 12 }}>...</span>}
      {error && (
        <span className="error-text" style={{ fontSize: 12 }}>
          {error}
        </span>
      )}
    </div>
  );
};

export const DeleteCloneButton = ({
  projectId,
  label,
}: {
  projectId: string;
  label: string;
}) => {
  const [pending, startTransition] = useTransition();
  const [error, setError] = useState<string | null>(null);
  return (
    <div className="row" style={{ gap: 8 }}>
      <button
        className="danger"
        type="button"
        disabled={pending}
        onClick={() => {
          if (
            !confirm(
              `Permanently delete the clone of ${label}?\n\nThis removes the entire project folder from this server's workspace. It will be re-cloned fresh the next time a job or session runs. This cannot be undone.`
            )
          ) {
            return;
          }
          setError(null);
          startTransition(async () => {
            try {
              await deleteRepoClone(projectId);
            } catch (e) {
              setError(e instanceof Error ? e.message : 'Could not delete.');
            }
          });
        }}
      >
        {pending ? '...' : 'delete'}
      </button>
      {error && (
        <span className="error-text" style={{ fontSize: 12 }}>
          {error}
        </span>
      )}
    </div>
  );
};
