import { like } from 'drizzle-orm';
import { db } from '@/db';
import { appSetting } from '@/db/schema';
import { repoColor } from '@/lib/repo-color';
import { listWorkspaces } from '@/lib/repos';
import { normalizeModel, normalizeProvider } from '@/lib/settings-rules';
import { AiForms, DeleteCloneButton } from './repo-actions';

export const dynamic = 'force-dynamic';

const ReposPage = async () => {
  const [rows, providerRows, modelRows] = await Promise.all([
    listWorkspaces(),
    db.select().from(appSetting).where(like(appSetting.key, 'ai_provider:%')),
    db.select().from(appSetting).where(like(appSetting.key, 'ai_model:%')),
  ]);
  // New workspaces start on gemini; a project flipped to claude defaults to
  // sonnet. A stored model the current provider does not offer reads as that
  // provider's default.
  const providerRaw = new Map(providerRows.map((r) => [r.key.slice('ai_provider:'.length), r.value]));
  const modelRaw = new Map(modelRows.map((r) => [r.key.slice('ai_model:'.length), r.value]));

  return (
    <>
      <h1>workspaces</h1>
      <p className="subtitle">repo clones on disk in the workspace folder</p>
      {rows.length === 0 ? (
        <div className="card muted">
          No workspaces yet — a folder appears here once a session clones the
          repo into the workspace.
        </div>
      ) : (
        <table>
          <thead>
            <tr>
              <th>project id</th>
              <th>owner</th>
              <th>repository</th>
              <th>branch</th>
              <th>ai</th>
              <th>model</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const provider = normalizeProvider(providerRaw.get(row.projectId));
              const model = normalizeModel(provider, modelRaw.get(row.projectId));
              return (
                <tr key={row.projectId}>
                  <td className="muted">{row.projectId}</td>
                  <td>{row.owner}</td>
                  <td>
                    <span
                      style={{
                        display: 'inline-block',
                        width: 8,
                        height: 8,
                        borderRadius: '50%',
                        background: repoColor(row.owner, row.repo),
                        marginRight: 6,
                        verticalAlign: 'middle',
                      }}
                    />
                    <a
                      href={`https://github.com/${row.owner}/${row.repo}`}
                      target="_blank"
                      rel="noreferrer"
                    >
                      {row.owner}/{row.repo}
                    </a>
                  </td>
                  <td className="muted">{row.branch}</td>
                  <AiForms projectId={row.projectId} provider={provider} model={model} />
                  <td>
                    <DeleteCloneButton
                      projectId={row.projectId}
                      label={`${row.owner}/${row.repo}`}
                    />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </>
  );
};

export default ReposPage;
