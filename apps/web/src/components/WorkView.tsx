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
  readonly dependsOn?: readonly string[];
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
  const [newTaskDep, setNewTaskDep] = useState('');
  const [compareLeftId, setCompareLeftId] = useState('');
  const [compareRightId, setCompareRightId] = useState('');
  const [bestOfCount, setBestOfCount] = useState<number>(2);
  const [bestOfDrivers, setBestOfDrivers] = useState<string[]>(['native', 'native', 'native', 'native']);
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
    setCompareLeftId('');
    setCompareRightId('');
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
              <div className="gv-row-between">
                <strong>DAG Tasks &amp; Best-of-N Attempts</strong>
                {selectedContractId && (
                  <div className="gv-row-wrap" style={{ gap: 6 }}>
                    <select
                      aria-label="Candidate count"
                      className="gv-select"
                      value={String(bestOfCount)}
                      onChange={(e) => setBestOfCount(Math.max(2, Math.min(4, Number(e.target.value) || 2)))}
                    >
                      <option value="2">2 candidates</option>
                      <option value="3">3 candidates</option>
                      <option value="4">4 candidates</option>
                    </select>
                    {Array.from({ length: bestOfCount }, (_, idx) => (
                      <select
                        key={idx}
                        aria-label={`Candidate ${idx + 1} driver`}
                        className="gv-select"
                        value={bestOfDrivers[idx] ?? state.defaultDriver}
                        onChange={(e) => {
                          const next = [...bestOfDrivers];
                          next[idx] = e.target.value;
                          setBestOfDrivers(next);
                        }}
                      >
                        {(['native', 'claude-code', 'codex', 'opencode', 'muse', 'acp'] as const).map((drv) => (
                          <option key={drv} value={drv}>#{idx + 1}: {drv}</option>
                        ))}
                      </select>
                    ))}
                    <button
                      type="button"
                      className="gv-btn gv-btn-accent"
                      onClick={async () => {
                        if (!client) return;
                        try {
                          const candidates = Array.from({ length: bestOfCount }, (_, idx) => ({
                            label: `Attempt ${idx + 1}`,
                            driverId: bestOfDrivers[idx] || state.defaultDriver,
                          }));
                          await client.call('contracts.run', {
                            contractId: selectedContractId,
                            candidates,
                          });
                          await loadContractDetail(selectedContractId);
                          onNotify(`Launched Best-of-${bestOfCount} contract run`, 'success');
                        } catch (err) {
                          onNotify(errMsg(err), 'error');
                        }
                      }}
                    >
                      Run Best-of-{bestOfCount}
                    </button>
                  </div>
                )}
              </div>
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
                    {tasks.length > 0 && (
                      <select
                        aria-label="Depends on task"
                        className="gv-select"
                        value={newTaskDep}
                        onChange={(e) => setNewTaskDep(e.target.value)}
                      >
                        <option value="">No dependency</option>
                        {tasks.map((t) => <option key={t.id} value={t.id}>After: {t.title}</option>)}
                      </select>
                    )}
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
                            ...(newTaskDep ? { dependsOn: [newTaskDep] } : {}),
                          });
                          setNewTaskTitle('');
                          setNewTaskDep('');
                          await loadContractDetail(selectedContractId);
                        } catch (err) {
                          onNotify(errMsg(err), 'error');
                        }
                      }}
                    >
                      Add Task
                    </button>
                  </div>

                  <div className="gv-section-label">Task Dependency DAG ({tasks.length})</div>
                  {tasks.length > 0 && (
                    <div style={{ overflowX: 'auto', borderRadius: 8, border: '1px solid var(--border)', background: 'rgba(255,255,255,0.02)' }}>
                      <svg
                        width={Math.max(360, tasks.length * 165 + 16)}
                        height={112}
                        viewBox={`0 0 ${Math.max(360, tasks.length * 165 + 16)} 112`}
                        style={{ display: 'block' }}
                        role="img"
                        aria-label="Contract task dependency graph"
                      >
                        {tasks.map((task, idx) => {
                          const x2 = 16 + idx * 160;
                          return (task.dependsOn ?? []).map((depId) => {
                            const depIdx = tasks.findIndex((t) => t.id === depId);
                            if (depIdx < 0 || depIdx === idx) return null;
                            const x1 = 16 + depIdx * 160 + 132;
                            if (idx - depIdx === 1) {
                              return (
                                <line
                                  key={`${depId}->${task.id}`}
                                  x1={x1}
                                  y1={56}
                                  x2={x2}
                                  y2={56}
                                  stroke="var(--accent, #5ea0ff)"
                                  strokeWidth={2}
                                />
                              );
                            }
                            const midX = (x1 + x2) / 2;
                            return (
                              <path
                                key={`${depId}->${task.id}`}
                                d={`M ${x1} 40 Q ${midX} 4 ${x2} 40`}
                                fill="none"
                                stroke="var(--accent, #5ea0ff)"
                                strokeWidth={1.75}
                              />
                            );
                          });
                        })}
                        {tasks.map((task, idx) => {
                          const x = 16 + idx * 160;
                          const fill = task.status === 'completed' ? '#1f4d36' : task.status === 'failed' ? '#522026' : '#1b2333';
                          return (
                            <g key={task.id} transform={`translate(${x}, 30)`}>
                              <rect width={132} height={52} rx={8} fill={fill} stroke="var(--border, #334)" />
                              <text x={10} y={22} fill="#e6edf3" fontSize={11} fontWeight={600}>{task.title.slice(0, 16)}</text>
                              <text x={10} y={40} fill="#9aa7b8" fontSize={10}>{task.status}</text>
                            </g>
                          );
                        })}
                      </svg>
                    </div>
                  )}
                  {tasks.map((task) => (
                    <div key={task.id} className="gv-row-between">
                      <span>
                        <strong>{task.title}</strong>
                        {(task.dependsOn?.length ?? 0) > 0 && (
                          <span className="gv-muted" style={{ fontSize: 11 }}> · depends on {task.dependsOn!.join(', ')}</span>
                        )}
                      </span>
                      <span className="gv-pill">{task.status}</span>
                    </div>
                  ))}

                  <div className="gv-section-label">Best-of-N Attempts ({attempts.length})</div>
                  {attempts.length >= 2 && (() => {
                    const leftAttempt = attempts.find((a) => a.id === compareLeftId) ?? attempts[0]!;
                    const rightAttempt = attempts.find((a) => a.id === compareRightId) ?? attempts[1]!;
                    return (
                      <div className="gv-card" style={{ gap: 8 }}>
                        <div className="gv-row-between">
                          <strong>Side-by-Side Attempt Comparison</strong>
                          <div className="gv-row">
                            <select className="gv-select" value={leftAttempt.id} onChange={(e) => setCompareLeftId(e.target.value)}>
                              {attempts.map((a) => <option key={a.id} value={a.id}>{a.label} ({a.driverId})</option>)}
                            </select>
                            <span className="gv-muted">vs</span>
                            <select className="gv-select" value={rightAttempt.id} onChange={(e) => setCompareRightId(e.target.value)}>
                              {attempts.map((a) => <option key={a.id} value={a.id}>{a.label} ({a.driverId})</option>)}
                            </select>
                          </div>
                        </div>
                        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 10 }}>
                          {[leftAttempt, rightAttempt].map((att, idx) => (
                            <div key={`${att.id}-${idx}`} style={{ border: '1px solid var(--border)', borderRadius: 8, padding: 10, fontSize: 12 }}>
                              <div className="gv-row-between">
                                <strong>{att.label}</strong>
                                <span className="gv-pill">{att.driverId}{att.score !== undefined ? ` · ${att.score}` : ''}</span>
                              </div>
                              <pre className="gv-code" style={{ marginTop: 6, whiteSpace: 'pre-wrap' }}>{att.summary}</pre>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                  })()}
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
