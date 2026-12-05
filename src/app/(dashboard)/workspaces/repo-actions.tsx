'use client';

import { useState, useTransition } from 'react';
import { AI_MODELS, defaultModel, type AiProvider } from '@/lib/ai-models';
import { deleteRepoClone, setModel, setProvider } from './actions';

/**
 * The AI and MODEL cells of a workspace row. Provider and model are separate
 * settings; switching the provider shows that provider's model list with its
 * default selected (the server normalizes a leftover model the same way).
 */
export const AiForms = ({
  projectId,
  provider,
  model,
}: {
  projectId: string;
  provider: AiProvider;
  model: string;
}) => {
  const [pending, startTransition] = useTransition();
  const [currentProvider, setCurrentProvider] = useState<AiProvider>(provider);
  const [currentModel, setCurrentModel] = useState(model);
  const [error, setError] = useState<string | null>(null);
  const save = (action: () => Promise<void>, rollback: () => void) => {
    setError(null);
    startTransition(async () => {
      try {
        await action();
      } catch (err) {
        rollback();
        setError(err instanceof Error ? err.message : 'Could not save.');
      }
    });
  };
  return (
    <>
      <td>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <select
            value={currentProvider}
            disabled={pending}
            onChange={(e) => {
              const next = e.target.value as AiProvider;
              const prev = { provider: currentProvider, model: currentModel };
              setCurrentProvider(next);
              setCurrentModel(defaultModel(next));
              save(
                () => setProvider(projectId, next),
                () => {
                  setCurrentProvider(prev.provider);
                  setCurrentModel(prev.model);
                }
              );
            }}
            style={{ width: 110 }}
          >
            <option value="gemini">Gemini</option>
            <option value="claude">Claude</option>
          </select>
          {pending && <span className="muted" style={{ fontSize: 12 }}>...</span>}
        </div>
      </td>
      <td>
        <div className="row" style={{ gap: 8, alignItems: 'center' }}>
          <select
            value={currentModel}
            disabled={pending}
            onChange={(e) => {
              const next = e.target.value;
              const prev = currentModel;
              setCurrentModel(next);
              save(
                () => setModel(projectId, next),
                () => setCurrentModel(prev)
              );
            }}
            style={{ width: 190 }}
          >
            {AI_MODELS[currentProvider].map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
          {error && (
            <span className="error-text" style={{ fontSize: 12 }}>
              {error}
            </span>
          )}
        </div>
      </td>
    </>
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
