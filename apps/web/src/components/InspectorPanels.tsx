import { useEffect, useState } from 'react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { DRIVER_IDS, type DriverId } from '@goodvibes/contracts';

export type InspectorTab = 'fleet' | 'git' | 'terminal' | 'preview' | 'settings';

interface ModuleEntry {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly kind: string;
  readonly enabled: boolean;
  readonly builtIn: boolean;
}

interface GitStatusView {
  readonly branch: string;
  readonly dirty: boolean;
  readonly totalAdditions: number;
  readonly totalDeletions: number;
  readonly files: ReadonlyArray<{ readonly path: string; readonly additions: number; readonly deletions: number }>;
}

interface WorktreeView {
  readonly path: string;
  readonly branch: string;
  readonly isMain: boolean;
}

export function InspectorPanels(props: {
  readonly client: GoodVibesClient;
  readonly state: ClientRuntimeState;
  readonly activeTab: InspectorTab;
  readonly onSelectTab: (tab: InspectorTab) => void;
  readonly activeCwd: string;
  readonly activeSessionId?: string | undefined;
}) {
  const { client, state, activeTab, onSelectTab, activeCwd, activeSessionId } = props;
  const [showBgServices, setShowBgServices] = useState(false);
  const [gitStatus, setGitStatus] = useState<GitStatusView | null>(null);
  const [gitDiff, setGitDiff] = useState('');
  const [worktrees, setWorktrees] = useState<WorktreeView[]>([]);
  const [newBranch, setNewBranch] = useState('');
  const [ptyId, setPtyId] = useState<string | null>(null);
  const [ptyInput, setPtyInput] = useState('');
  const [modules, setModules] = useState<ModuleEntry[]>([]);
  const [statusMsg, setStatusMsg] = useState('');

  useEffect(() => {
    if (state.connection !== 'connected') return;
    if (activeTab === 'git' && activeCwd) {
      void client.call<GitStatusView>('git.status', { cwd: activeCwd }).then(setGitStatus).catch(() => {});
      void client.call<{ diff: string }>('git.diff', { cwd: activeCwd }).then((r) => setGitDiff(r.diff)).catch(() => {});
      void client.call<{ worktrees: WorktreeView[] }>('git.worktree.list', { cwd: activeCwd }).then((r) => setWorktrees(r.worktrees)).catch(() => {});
    }
    if (activeTab === 'settings') {
      void client.call<{ modules: ModuleEntry[] }>('modules.list', {}).then((r) => setModules(r.modules)).catch(() => {});
    }
  }, [activeTab, activeCwd, state.connection, client]);

  const visibleFleet = showBgServices ? state.fleet : state.fleet.filter((n) => !n.isBackgroundService);
  const checkpoints = activeSessionId ? (state.checkpointsBySession[activeSessionId] ?? []) : [];

  return (
    <aside className="gv-inspector">
      <div className="gv-tabs">
        {(['fleet', 'git', 'terminal', 'preview', 'settings'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            className={`gv-tab ${activeTab === tab ? 'active' : ''}`}
            onClick={() => onSelectTab(tab)}
          >
            {tab === 'fleet' ? 'Fleet' : tab === 'git' ? 'Git / PR' : tab === 'terminal' ? 'Terminal' : tab === 'preview' ? 'Preview' : 'Modules'}
          </button>
        ))}
      </div>

      <div className="gv-inspector-body">
        {statusMsg && <div className="gv-pill">{statusMsg}</div>}

        {activeTab === 'fleet' && (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>Agent &amp; Harness Fleet</strong>
              <label style={{ fontSize: 12, color: 'var(--text-secondary)', display: 'flex', gap: 6, alignItems: 'center' }}>
                <input
                  type="checkbox"
                  checked={showBgServices}
                  onChange={(e) => setShowBgServices(e.target.checked)}
                />
                Background services
              </label>
            </div>
            {visibleFleet.length === 0 ? (
              <div className="gv-card" style={{ color: 'var(--text-secondary)' }}>
                No active subagents or external harnesses running. Background platform services are hidden by default.
              </div>
            ) : (
              visibleFleet.map((node) => (
                <div key={node.id} className="gv-card">
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                    <strong>{node.label}</strong>
                    <span className="gv-pill">{node.status}</span>
                  </div>
                  <div style={{ fontSize: 12, color: 'var(--text-muted)' }}>
                    {node.kind} {node.driverId ? `· ${node.driverId}` : ''}
                  </div>
                  {node.status === 'running' && (
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      onClick={() => void client.call('fleet.stop', { nodeId: node.id })}
                    >
                      Stop
                    </button>
                  )}
                </div>
              ))
            )}
          </>
        )}

        {activeTab === 'git' && (
          <>
            <div className="gv-card">
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                <strong>Branch: {gitStatus?.branch ?? '—'}</strong>
                <span style={{ fontSize: 12, color: 'var(--accent)' }}>
                  +{gitStatus?.totalAdditions ?? 0} / -{gitStatus?.totalDeletions ?? 0}
                </span>
              </div>
              <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  className="gv-btn"
                  onClick={async () => {
                    if (!activeSessionId || !activeCwd) return;
                    await client.call('git.checkpoint.create', {
                      cwd: activeCwd,
                      sessionId: activeSessionId,
                      turnNumber: checkpoints.length + 1,
                    });
                    setStatusMsg('Hidden checkpoint saved');
                  }}
                >
                  Save Checkpoint
                </button>
                <button
                  type="button"
                  className="gv-btn"
                  onClick={async () => {
                    if (!activeCwd) return;
                    const s = await client.call<GitStatusView>('git.status', { cwd: activeCwd });
                    setGitStatus(s);
                    const d = await client.call<{ diff: string }>('git.diff', { cwd: activeCwd });
                    setGitDiff(d.diff);
                  }}
                >
                  Refresh
                </button>
              </div>
            </div>

            <div className="gv-card">
              <strong>Worktrees ({worktrees.length})</strong>
              {worktrees.map((wt) => (
                <div key={wt.path} style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                  {wt.branch} {wt.isMain ? '(main)' : ''} — <code>{wt.path}</code>
                </div>
              ))}
              <div style={{ display: 'flex', gap: 6 }}>
                <input
                  className="gv-input"
                  style={{ flex: 1 }}
                  placeholder="feat/new-branch"
                  value={newBranch}
                  onChange={(e) => setNewBranch(e.target.value)}
                />
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  onClick={async () => {
                    if (!newBranch.trim() || !activeCwd) return;
                    const safe = newBranch.trim().replace(/[^a-zA-Z0-9._/-]/g, '-');
                    await client.call('git.worktree.create', {
                      repoRoot: activeCwd,
                      branchName: safe,
                      worktreePath: `${activeCwd}/../wt-${safe.replace(/\//g, '-')}`,
                    });
                    setNewBranch('');
                    const list = await client.call<{ worktrees: WorktreeView[] }>('git.worktree.list', { cwd: activeCwd });
                    setWorktrees(list.worktrees);
                  }}
                >
                  Add
                </button>
              </div>
            </div>

            {checkpoints.length > 0 && (
              <div className="gv-card">
                <strong>Hidden Checkpoints ({checkpoints.length})</strong>
                {checkpoints.map((cp) => (
                  <div key={cp.id} style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {cp.label} · <code>{cp.commitSha.slice(0, 8)}</code>
                  </div>
                ))}
              </div>
            )}

            <div className="gv-code">{gitDiff || 'Working tree clean.'}</div>
          </>
        )}

        {activeTab === 'terminal' && (
          <>
            <div style={{ display: 'flex', gap: 8 }}>
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                onClick={async () => {
                  const res = await client.call<{ ptyId: string }>('pty.create', { cwd: activeCwd || '.' });
                  setPtyId(res.ptyId);
                }}
              >
                New Terminal
              </button>
              {ptyId && (
                <button
                  type="button"
                  className="gv-btn gv-btn-danger"
                  onClick={async () => {
                    await client.call('pty.kill', { ptyId });
                    setPtyId(null);
                  }}
                >
                  Kill
                </button>
              )}
            </div>
            <div className="gv-code" style={{ minHeight: 260, flex: 1 }}>
              {ptyId ? (state.ptyOutputById[ptyId] ?? 'Shell started...') : 'Click "New Terminal" to open an integrated PTY.'}
            </div>
            {ptyId && (
              <form
                style={{ display: 'flex', gap: 6 }}
                onSubmit={async (e) => {
                  e.preventDefault();
                  if (!ptyInput) return;
                  await client.call('pty.write', { ptyId, data: `${ptyInput}\n` });
                  setPtyInput('');
                }}
              >
                <input
                  className="gv-input"
                  style={{ flex: 1 }}
                  placeholder="Run shell command..."
                  value={ptyInput}
                  onChange={(e) => setPtyInput(e.target.value)}
                />
                <button type="submit" className="gv-btn">Send</button>
              </form>
            )}
          </>
        )}

        {activeTab === 'preview' && (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong>Live Preview</strong>
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                onClick={() => void client.call('preview.scan', {})}
              >
                Scan Dev Ports
              </button>
            </div>
            {state.previews.length === 0 ? (
              <div className="gv-card" style={{ color: 'var(--text-secondary)' }}>
                No local dev servers detected yet. Start Vite/Next/Bun dev server and click Scan.
              </div>
            ) : (
              state.previews.filter((p) => /^https?:\/\//i.test(p.url)).map((p) => (
                <div key={p.id} className="gv-card">
                  <strong>{p.title}</strong>
                  <div style={{ fontSize: 12, color: 'var(--accent)' }}>{p.url}</div>
                  <iframe
                    title={p.title}
                    src={p.url}
                    sandbox="allow-scripts allow-forms"
                    style={{ width: '100%', height: 280, border: '1px solid var(--border)', borderRadius: 8, background: '#fff' }}
                  />
                </div>
              ))
            )}
          </>
        )}

        {activeTab === 'settings' && (
          <>
            <div className="gv-card">
              <strong>Concurrent Per-Provider CLI Harnesses</strong>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Unmapped providers always stay on GoodVibes Native. Run OpenAI, Claude, Meta, and Gemini subscriptions side by side.
              </div>
              {(['openai', 'anthropic', 'meta', 'google'] as const).map((prov) => (
                <div key={prov} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <span style={{ textTransform: 'capitalize' }}>{prov}</span>
                  <select
                    className="gv-select"
                    value={state.providerDrivers[prov] ?? 'native'}
                    onChange={(e) => void client.call('drivers.setProvider', { provider: prov, driverId: e.target.value as DriverId })}
                  >
                    {DRIVER_IDS.map((id) => (
                      <option key={id} value={id}>{id}</option>
                    ))}
                  </select>
                </div>
              ))}
              <div className="gv-banner-warn">
                Antigravity (agy) is implemented behind AgentDriver, but live/E2E testing is paused until Google clarifies its ToS/AUP.
              </div>
            </div>

            <div className="gv-card">
              <strong>Modules ({modules.length})</strong>
              {modules.map((m) => (
                <div key={m.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                  <div>
                    <div style={{ fontWeight: 600, fontSize: 13 }}>{m.name}</div>
                    <div style={{ fontSize: 11, color: 'var(--text-muted)' }}>{m.description}</div>
                  </div>
                  <input
                    type="checkbox"
                    checked={m.enabled}
                    disabled={m.builtIn}
                    onChange={async (e) => {
                      await client.call('modules.setEnabled', { moduleId: m.id, enabled: e.target.checked });
                      const refreshed = await client.call<{ modules: ModuleEntry[] }>('modules.list', {});
                      setModules(refreshed.modules);
                    }}
                  />
                </div>
              ))}
            </div>

            <div className="gv-card">
              <strong>Migrate from GoodVibes v3</strong>
              <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                Read-only one-way import from <code>~/.goodvibes</code> into isolated v4 storage.
              </div>
              <button
                type="button"
                className="gv-btn"
                onClick={async () => {
                  const rep = await client.call<{ sessionsImported: number; projectsImported: number }>('v3.import', {});
                  setStatusMsg(`Imported ${rep.projectsImported} projects, ${rep.sessionsImported} sessions`);
                }}
              >
                Import v3 Data
              </button>
            </div>
          </>
        )}
      </div>
    </aside>
  );
}
