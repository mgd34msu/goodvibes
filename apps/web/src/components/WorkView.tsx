import { useEffect, useState } from 'react';
import { Award, Briefcase, Download, Plus, ShieldAlert, TrendingUp } from 'lucide-react';
import type { ClientRuntimeState, GoodVibesClient } from '@goodvibes/client-runtime';
import { errMsg, isRpcNotFound } from '../lib/rpc-helpers.ts';
import { AutomationView } from './AutomationView.tsx';

interface ContractRow {
  readonly id: string;
  readonly projectId: string;
  readonly title: string;
  readonly goal: string;
  readonly status: string;
  readonly createdAt: number;
}

interface ContractTaskRow {
  readonly id: string;
  readonly contractId: string;
  readonly title: string;
  readonly status: string;
}

interface AttemptRow {
  readonly id: string;
  readonly contractId: string;
  readonly label: string;
  readonly driverId: string;
  readonly model?: string;
  readonly summary: string;
  readonly score?: number;
  readonly winner: boolean;
}

interface UsageSummaryView {
  readonly windowHours: number;
  readonly totalInputTokens: number;
  readonly totalOutputTokens: number;
  readonly totalCostUsd: number;
  readonly byModel: ReadonlyArray<{ readonly model: string; readonly turns: number; readonly costUsd: number }>;
}

export function WorkView(props: {
  readonly client: GoodVibesClient | null;
  readonly state: ClientRuntimeState;
  readonly activeProjectId?: string | undefined;
  readonly activeCwd?: string | undefined;
  readonly onSelectSession: (id: string) => void;
  readonly onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}) {
  const { client, state, activeProjectId, activeCwd, onSelectSession, onNotify } = props;
  const [subTab, setSubTab] = useState<'contracts' | 'automation' | 'approvals' | 'fleet' | 'usage'>('contracts');
  const [contractsEnabled, setContractsEnabled] = useState(true);
  const [observeEnabled, setObserveEnabled] = useState(true);
  const [contracts, setContracts] = useState<ContractRow[]>([]);
  const [selectedContractId, setSelectedContractId] = useState<string | null>(null);
  const [tasks, setTasks] = useState<ContractTaskRow[]>([]);
  const [attempts, setAttempts] = useState<AttemptRow[]>([]);
  const [newTitle, setNewTitle] = useState('');
  const [newGoal, setNewGoal] = useState('');
  const [newTaskTitle, setNewTaskTitle] = useState('');
  const [usage, setUsage] = useState<UsageSummaryView | null>(null);

  const loadContracts = async (): Promise<void> => {
    if (!client) return;
    try {
      const res = await client.call<{ contracts: ContractRow[] }>('contracts.list', {});
      setContractsEnabled(true);
      setContracts(res.contracts);
      if (!selectedContractId && res.contracts[0]) setSelectedContractId(res.contracts[0].id);
    } catch (err) {
      if (isRpcNotFound(err)) setContractsEnabled(false);
      else onNotify(errMsg(err), 'error');
    }
  };

  const loadContractDetail = async (contractId: string): Promise<void> => {
    if (!client) return;
    try {
      const res = await client.call<{ contract: ContractRow; tasks: ContractTaskRow[]; attempts: AttemptRow[] }>(
        'contracts.detail',
        { contractId },
      );
      setTasks(res.tasks ?? []);
      setAttempts(res.attempts ?? []);
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  const loadUsage = async (): Promise<void> => {
    if (!client) return;
    try {
      const res = await client.call<UsageSummaryView>('observe.summary', { windowHours: 168 });
      setObserveEnabled(true);
      setUsage(res);
    } catch (err) {
      if (isRpcNotFound(err)) setObserveEnabled(false);
      else onNotify(errMsg(err), 'error');
    }
  };

  useEffect(() => {
    if (state.connection !== 'connected') return;
    if (subTab === 'contracts') void loadContracts();
    if (subTab === 'usage') void loadUsage();
  }, [subTab, state.connection]);

  useEffect(() => {
    if (selectedContractId && contractsEnabled) void loadContractDetail(selectedContractId);
  }, [selectedContractId, contractsEnabled]);

  const enableMod = async (moduleId: string): Promise<void> => {
    if (!client) return;
    try {
      await client.call('modules.setEnabled', { moduleId, enabled: true });
      onNotify(`Enabled ${moduleId}`, 'success');
      if (moduleId === 'mod-contracts') await loadContracts();
      if (moduleId === 'mod-observe') await loadUsage();
    } catch (err) {
      onNotify(errMsg(err), 'error');
    }
  };

  const projectId = activeProjectId ?? state.projects[0]?.id ?? 'default';

  return (
    <div className="gv-dest-root">
      <div className="gv-dest-header">
        <div>
          <h2><Briefcase size={18} /> Work &amp; Autonomy</h2>
          <div className="gv-muted">Work contracts, DAG tasks, best-of-N attempts, approvals, fleet, and token spend.</div>
        </div>
        <div className="gv-row-wrap">
          {(['contracts', 'automation', 'approvals', 'fleet', 'usage'] as const).map((t) => (
            <button
              key={t}
              type="button"
              className={`gv-btn ${subTab === t ? 'gv-btn-accent' : ''}`}
              onClick={() => setSubTab(t)}
            >
              {t === 'contracts'
                ? 'Contracts & Tasks'
                : t === 'automation'
                  ? 'Automation & Forges'
                  : t === 'approvals'
                    ? `Approvals (${state.approvals.length})`
                    : t === 'fleet'
                      ? 'Fleet & Sessions'
                      : 'Usage & Support'}
            </button>
          ))}
        </div>
      </div>

      {subTab === 'contracts' && (
        !contractsEnabled ? (
          <div className="gv-card">
            <strong>Work Contracts module (`mod-contracts`) is currently disabled.</strong>
            <p className="gv-muted">Enable it live to orchestrate multi-task DAG contracts and best-of-N attempts.</p>
            <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod('mod-contracts')}>
              Enable Work Contracts
            </button>
          </div>
        ) : (
          <div className="gv-dest-grid">
            <div className="gv-card">
              <strong>Create Work Contract</strong>
              <input className="gv-input" placeholder="Contract title" value={newTitle} onChange={(e) => setNewTitle(e.target.value)} />
              <textarea className="gv-input" rows={2} placeholder="Goal & acceptance criteria..." value={newGoal} onChange={(e) => setNewGoal(e.target.value)} />
              <button
                type="button"
                className="gv-btn gv-btn-accent"
                disabled={!newTitle.trim() || !newGoal.trim()}
                onClick={async () => {
                  if (!client) return;
                  try {
                    const created = await client.call<ContractRow>('contracts.create', {
                      projectId,
                      title: newTitle.trim(),
                      goal: newGoal.trim(),
                    });
                    setNewTitle('');
                    setNewGoal('');
                    setSelectedContractId(created.id);
                    await loadContracts();
                    onNotify('Created work contract', 'success');
                  } catch (err) {
                    onNotify(errMsg(err), 'error');
                  }
                }}
              >
                <Plus size={13} /> Create Contract
              </button>

              <div className="gv-section-label">Contracts ({contracts.length})</div>
              {contracts.map((c) => (
                <button
                  key={c.id}
                  type="button"
                  className={`gv-nav-item ${selectedContractId === c.id ? 'active' : ''}`}
                  onClick={() => setSelectedContractId(c.id)}
                >
                  <span>{c.title}</span>
                  <span className="gv-pill">{c.status}</span>
                </button>
              ))}
            </div>

            <div className="gv-card">
              <strong>DAG Tasks &amp; Best-of-N Attempts</strong>
              {selectedContractId ? (
                <>
                  <div className="gv-row">
                    <input
                      className="gv-input"
                      style={{ flex: 1 }}
                      placeholder="Add task to contract..."
                      value={newTaskTitle}
                      onChange={(e) => setNewTaskTitle(e.target.value)}
                    />
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      disabled={!newTaskTitle.trim()}
                      onClick={async () => {
                        if (!client) return;
                        try {
                          await client.call('contracts.tasks.add', {
                            contractId: selectedContractId,
                            title: newTaskTitle.trim(),
                          });
                          setNewTaskTitle('');
                          await loadContractDetail(selectedContractId);
                        } catch (err) {
                          onNotify(errMsg(err), 'error');
                        }
                      }}
                    >
                      Add Task
                    </button>
                  </div>

                  <div className="gv-section-label">Tasks ({tasks.length})</div>
                  {tasks.map((task) => (
                    <div key={task.id} className="gv-row-between">
                      <strong>{task.title}</strong>
                      <span className="gv-pill">{task.status}</span>
                    </div>
                  ))}

                  <div className="gv-section-label">Best-of-N Attempts ({attempts.length})</div>
                  {attempts.length === 0 ? (
                    <div className="gv-muted" style={{ fontSize: 12 }}>No candidate attempts recorded yet.</div>
                  ) : (
                    attempts.map((att) => (
                      <div key={att.id} className="gv-card">
                        <div className="gv-row-between" style={{ fontSize: 12 }}>
                          <span>
                            <strong>{att.label}</strong> · {att.driverId}
                            {att.score !== undefined ? ` (score ${att.score})` : ''}
                          </span>
                          {att.winner ? (
                            <span className="gv-pill gv-pill-ok"><Award size={12} /> Winner</span>
                          ) : (
                            <button
                              type="button"
                              className="gv-btn"
                              onClick={async () => {
                                if (!client) return;
                                try {
                                  await client.call('contracts.attempts.pickWinner', {
                                    contractId: selectedContractId,
                                    attemptId: att.id,
                                  });
                                  await loadContractDetail(selectedContractId);
                                  onNotify('Selected winning attempt', 'success');
                                } catch (err) {
                                  onNotify(errMsg(err), 'error');
                                }
                              }}
                            >
                              Select Winner
                            </button>
                          )}
                        </div>
                        <div className="gv-muted" style={{ fontSize: 12 }}>{att.summary}</div>
                      </div>
                    ))
                  )}
                </>
              ) : (
                <div className="gv-muted">Select or create a work contract to manage tasks and attempts.</div>
              )}
            </div>
          </div>
        )
      )}

      {subTab === 'automation' && (
        <AutomationView client={client} state={state} activeCwd={activeCwd ?? '.'} onNotify={onNotify} />
      )}

      {subTab === 'approvals' && (
        <div className="gv-dest-stack">
          {state.approvals.length === 0 ? (
            <div className="gv-card gv-muted"><ShieldAlert size={15} /> No pending approvals.</div>
          ) : (
            state.approvals.map((app) => (
              <div key={app.id} className="gv-approval-card">
                <div className="gv-row-between">
                  <strong>{app.toolName} ({app.riskClass})</strong>
                  <span className="gv-pill">{app.sessionId}</span>
                </div>
                <div>{app.summary}</div>
                {app.detail && <pre className="gv-code">{app.detail}</pre>}
                <div className="gv-row-wrap">
                  <button type="button" className="gv-btn gv-btn-accent" onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'once' }).catch((e) => onNotify(errMsg(e), 'error'))}>Approve Once</button>
                  <button type="button" className="gv-btn" onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'session' }).catch((e) => onNotify(errMsg(e), 'error'))}>Approve Session</button>
                  <button type="button" className="gv-btn gv-btn-danger" onClick={() => void client?.call('approval.resolve', { approvalId: app.id, approved: false }).catch((e) => onNotify(errMsg(e), 'error'))}>Deny</button>
                </div>
              </div>
            ))
          )}
        </div>
      )}

      {subTab === 'fleet' && (
        <div className="gv-dest-grid">
          <div className="gv-card">
            <strong>Active Sessions ({state.sessions.length})</strong>
            {state.sessions.map((s) => (
              <button key={s.id} type="button" className="gv-nav-item" onClick={() => onSelectSession(s.id)}>
                <span>{s.title}</span>
                <span className="gv-pill">{s.driverId} · {s.status}</span>
              </button>
            ))}
          </div>
          <div className="gv-card">
            <strong>Active Fleet Nodes ({state.fleet.filter((n) => !n.isBackgroundService).length})</strong>
            {state.fleet.filter((n) => !n.isBackgroundService).map((n) => (
              <div key={n.id} className="gv-row-between">
                <span>{n.label} ({n.kind})</span>
                <span className="gv-pill">{n.status}</span>
              </div>
            ))}
          </div>
        </div>
      )}

      {subTab === 'usage' && (
        !observeEnabled ? (
          <div className="gv-card">
            <strong>Observability &amp; Usage (`mod-observe`) is disabled.</strong>
            <button type="button" className="gv-btn gv-btn-accent" onClick={() => void enableMod('mod-observe')}>
              Enable Observability
            </button>
          </div>
        ) : (
          <div className="gv-dest-stack">
            <div className="gv-card">
              <div className="gv-row-between">
                <strong><TrendingUp size={15} /> 7-Day Token &amp; Spend Summary</strong>
                <button
                  type="button"
                  className="gv-btn"
                  onClick={async () => {
                    if (!client) return;
                    try {
                      const res = await client.call<{ bundle: Record<string, unknown> }>('support.bundle', { note: 'Exported from WebUI' });
                      const blob = new Blob([JSON.stringify(res.bundle, null, 2)], { type: 'application/json' });
                      const url = URL.createObjectURL(blob);
                      const a = document.createElement('a');
                      a.href = url;
                      a.download = 'goodvibes-support-bundle.json';
                      a.click();
                      setTimeout(() => URL.revokeObjectURL(url), 1000);
                      onNotify('Downloaded redacted support bundle', 'success');
                    } catch (err) {
                      onNotify(errMsg(err), 'error');
                    }
                  }}
                >
                  <Download size={13} /> Export Redacted Support Bundle
                </button>
              </div>
              {usage && (
                <div className="gv-kpi-grid">
                  <div className="gv-kpi"><span>Input Tokens</span><strong>{usage.totalInputTokens.toLocaleString()}</strong></div>
                  <div className="gv-kpi"><span>Output Tokens</span><strong>{usage.totalOutputTokens.toLocaleString()}</strong></div>
                  <div className="gv-kpi"><span>Estimated Spend</span><strong>${usage.totalCostUsd.toFixed(4)}</strong></div>
                </div>
              )}
              {(usage?.byModel ?? []).map((m) => (
                <div key={m.model} className="gv-row-between" style={{ fontSize: 12 }}>
                  <code>{m.model}</code>
                  <span>{m.turns} turns · ${m.costUsd.toFixed(4)}</span>
                </div>
              ))}
            </div>
          </div>
        )
      )}
    </div>
  );
}
