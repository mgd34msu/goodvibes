import { useEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import {
  DRIVER_IDS,
  PERMISSION_MODES,
  type DriverId,
  type PermissionMode,
  type SessionRecord,
} from '@goodvibes/contracts';
import { InspectorPanels, type InspectorTab } from './components/InspectorPanels.tsx';

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown>;
    };
  }
}

async function resolveConnectionConfig(): Promise<{ wsUrl: string; token?: string | undefined }> {
  const params = new URLSearchParams(window.location.search);
  const queryWs = params.get('ws');
  const queryToken = params.get('token') ?? undefined;
  if (queryWs) return { wsUrl: queryWs, token: queryToken };

  // When running inside the thin Tauri desktop shell, ask Rust for daemon discovery info
  if (window.__TAURI_INTERNALS__?.invoke) {
    try {
      const info = (await window.__TAURI_INTERNALS__.invoke('discover_daemon')) as {
        wsUrl?: string;
        token?: string;
      };
      if (info?.wsUrl) return { wsUrl: info.wsUrl, token: info.token };
    } catch {
      // fall through to browser default
    }
  }
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return { wsUrl: `${proto}//${window.location.host}/ws`, token: queryToken };
}

export function App() {
  const clientRef = useRef<GoodVibesClient | null>(null);
  const [state, setState] = useState<ClientRuntimeState>(createInitialClientState);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(undefined);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('fleet');
  const [composer, setComposer] = useState('');
  const [newProjectPath, setNewProjectPath] = useState('');
  const [filterText, setFilterText] = useState('');
  const [editingQueueId, setEditingQueueId] = useState<string | null>(null);
  const [editingQueueText, setEditingQueueText] = useState('');

  useEffect(() => {
    let active = true;
    void resolveConnectionConfig().then((cfg) => {
      if (!active) return;
      const client = new GoodVibesClient({ wsUrl: cfg.wsUrl, token: cfg.token, reconnect: true });
      clientRef.current = client;
      client.subscribeState((next) => setState(next));
      void client.connect();
    });
    return () => {
      active = false;
      clientRef.current?.disconnect();
    };
  }, []);

  useEffect(() => {
    if (!activeSessionId && state.sessions.length > 0) {
      setActiveSessionId(state.sessions[0]!.id);
    }
  }, [activeSessionId, state.sessions]);

  useEffect(() => {
    if (activeSessionId && state.connection === 'connected' && clientRef.current) {
      void clientRef.current.loadSessionDetail(activeSessionId).catch(() => {});
    }
  }, [activeSessionId, state.connection]);

  const activeSession = useMemo(
    () => state.sessions.find((s) => s.id === activeSessionId),
    [state.sessions, activeSessionId],
  );
  const activeProject = useMemo(
    () => state.projects.find((p) => p.id === activeSession?.projectId) ?? state.projects[0],
    [state.projects, activeSession],
  );
  const messages = activeSessionId ? (state.messagesBySession[activeSessionId] ?? []) : [];
  const queued = activeSessionId ? (state.queuedBySession[activeSessionId] ?? []) : [];
  const filteredSessions = state.sessions.filter((s) =>
    !filterText.trim() || s.title.toLowerCase().includes(filterText.trim().toLowerCase()),
  );
  const isTurnActive = activeSession?.status === 'running' || activeSession?.status === 'waiting_approval';
  const activeFleetCount = state.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length;

  const ensureSession = async (): Promise<string | undefined> => {
    const client = clientRef.current;
    if (!client) return undefined;
    if (activeSessionId) return activeSessionId;
    let projectId = state.projects[0]?.id;
    if (!projectId) {
      const p = await client.call<{ id: string }>('project.upsert', {
        name: 'Workspace',
        path: newProjectPath.trim() || '.',
      });
      projectId = p.id;
    }
    const created = await client.call<SessionRecord>('session.create', {
      projectId,
      title: 'New chat',
      driverId: state.defaultDriver,
    });
    setActiveSessionId(created.id);
    return created.id;
  };

  const handleSend = async (): Promise<void> => {
    const text = composer.trim();
    const client = clientRef.current;
    if (!text || !client) return;
    const sid = await ensureSession();
    if (!sid) return;
    setComposer('');
    await client.call('turn.send', { sessionId: sid, content: text });
  };

  const handleNewChat = async (): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    let projectId = activeProject?.id;
    if (!projectId) {
      const p = await client.call<{ id: string }>('project.upsert', { name: 'Workspace', path: '.' });
      projectId = p.id;
    }
    const created = await client.call<SessionRecord>('session.create', {
      projectId,
      title: 'New chat',
      driverId: state.defaultDriver,
    });
    setActiveSessionId(created.id);
  };

  return (
    <div className="gv-shell">
      <aside className="gv-sidebar">
        <div className="gv-brand">
          <span>
            <span className="gv-brand-dot">◆</span>GoodVibes
          </span>
          <span className="gv-pill">{state.connection}</span>
        </div>

        <button type="button" className="gv-btn gv-btn-accent" onClick={() => void handleNewChat()}>
          + New Chat
        </button>

        <div className="gv-section-label">Workspace</div>
        <div style={{ display: 'flex', gap: 6 }}>
          <input
            className="gv-input"
            style={{ flex: 1, minWidth: 0 }}
            placeholder="/path/to/repo"
            value={newProjectPath}
            onChange={(e) => setNewProjectPath(e.target.value)}
          />
          <button
            type="button"
            className="gv-btn"
            onClick={async () => {
              if (!newProjectPath.trim() || !clientRef.current) return;
              const segs = newProjectPath.trim().split('/').filter(Boolean);
              await clientRef.current.call('project.upsert', {
                name: segs[segs.length - 1] ?? 'Repo',
                path: newProjectPath.trim(),
              });
              setNewProjectPath('');
            }}
          >
            Add
          </button>
        </div>

        <div className="gv-section-label">Cockpit</div>
        {(['fleet', 'git', 'terminal', 'preview', 'settings'] as const).map((tab) => (
          <button
            key={tab}
            type="button"
            className={`gv-nav-item ${inspectorOpen && inspectorTab === tab ? 'active' : ''}`}
            onClick={() => {
              setInspectorTab(tab);
              setInspectorOpen(true);
            }}
          >
            <span>
              {tab === 'fleet'
                ? 'Agent Fleet'
                : tab === 'git'
                  ? 'Worktrees & Diff'
                  : tab === 'terminal'
                    ? 'Integrated Terminal'
                    : tab === 'preview'
                      ? 'Live Preview'
                      : 'Modules & Harnesses'}
            </span>
            {tab === 'fleet' && activeFleetCount > 0 && <span className="gv-pill">{activeFleetCount}</span>}
          </button>
        ))}

        <div className="gv-section-label">Recent Chats ({filteredSessions.length})</div>
        <input
          className="gv-input"
          placeholder="Filter chats..."
          value={filterText}
          onChange={(e) => setFilterText(e.target.value)}
        />
        <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
          {filteredSessions.map((s) => (
            <button
              key={s.id}
              type="button"
              className={`gv-nav-item ${s.id === activeSessionId ? 'active' : ''}`}
              onClick={() => setActiveSessionId(s.id)}
            >
              <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{s.title}</span>
              <span style={{ fontSize: 11, color: s.status === 'running' ? 'var(--accent)' : 'var(--text-muted)' }}>
                {s.status === 'running' ? '●' : s.driverId}
              </span>
            </button>
          ))}
        </div>
      </aside>

      <main className="gv-main">
        <header className="gv-topbar">
          <div className="gv-topbar-group">
            <strong>{activeSession?.title ?? 'GoodVibes'}</strong>
            {activeProject && <span className="gv-pill">{activeProject.name}</span>}
            {activeSession?.branchName && <span className="gv-pill">{activeSession.branchName}</span>}
          </div>
          <div className="gv-topbar-group">
            <select
              aria-label="Permission mode"
              className="gv-select"
              value={state.permissionMode}
              onChange={(e) => void clientRef.current?.call('permissions.setMode', { mode: e.target.value as PermissionMode })}
            >
              {PERMISSION_MODES.map((m) => (
                <option key={m} value={m}>Permissions: {m}</option>
              ))}
            </select>
            <button
              type="button"
              className="gv-btn"
              onClick={() => setInspectorOpen((v) => !v)}
            >
              {inspectorOpen ? 'Hide Inspector' : 'Show Inspector'}
            </button>
          </div>
        </header>

        <section className="gv-chat-scroll">
          {state.approvals.map((app) => (
            <div key={app.id} className="gv-approval-card">
              <div>
                <strong>Approval Required ({app.riskClass})</strong> — {app.summary}
              </div>
              {app.detail && <div className="gv-code">{app.detail}</div>}
              <div style={{ display: 'flex', gap: 8 }}>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  onClick={() => void clientRef.current?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'once' })}
                >
                  Approve Once
                </button>
                <button
                  type="button"
                  className="gv-btn"
                  onClick={() => void clientRef.current?.call('approval.resolve', { approvalId: app.id, approved: true, scope: 'session' })}
                >
                  Approve Session
                </button>
                <button
                  type="button"
                  className="gv-btn gv-btn-danger"
                  onClick={() => void clientRef.current?.call('approval.resolve', { approvalId: app.id, approved: false })}
                >
                  Deny
                </button>
              </div>
            </div>
          ))}

          {messages.length === 0 ? (
            <div className="gv-empty-hero">
              <h2 style={{ margin: 0 }}>How can GoodVibes help?</h2>
              <p style={{ margin: 0, color: 'var(--text-secondary)' }}>
                Stream responses live, switch CLI harnesses mid-thread, isolate tasks in Git worktrees, and supervise active agent fleets.
              </p>
            </div>
          ) : (
            messages.map((m) => (
              <article key={m.id} className={`gv-message ${m.role}`}>
                <div className="gv-message-meta">
                  <span>{m.role === 'user' ? 'You' : `GoodVibes (${m.driverId ?? 'native'})`}</span>
                  <span>{m.deliveryState}</span>
                </div>
                {m.tools && m.tools.length > 0 && (
                  <div>
                    {m.tools.map((t) => (
                      <div key={t.callId} className={`gv-tool-card ${t.status}`}>
                        <span>
                          {t.status === 'done' ? '✓' : t.status === 'error' ? '✕' : '◌'} {t.label}
                        </span>
                        <span style={{ color: 'var(--text-muted)' }}>{t.detail ?? t.status}</span>
                      </div>
                    ))}
                  </div>
                )}
                <div>
                  <ReactMarkdown remarkPlugins={[remarkGfm]}>{m.content}</ReactMarkdown>
                  {m.deliveryState === 'streaming' && <span className="gv-streaming-cursor" />}
                </div>
              </article>
            ))
          )}
        </section>

        <div className="gv-composer-wrap">
          {queued.length > 0 && activeSessionId && (
            <div className="gv-queued-tray">
              <div style={{ fontSize: 12, fontWeight: 600, color: 'var(--accent)' }}>
                Queued Follow-Ups ({queued.length}) — sent automatically when active turn completes
              </div>
              {queued.map((q) => (
                <div key={q.id} className="gv-queued-item">
                  {editingQueueId === q.id ? (
                    <input
                      className="gv-input"
                      style={{ flex: 1 }}
                      value={editingQueueText}
                      onChange={(e) => setEditingQueueText(e.target.value)}
                    />
                  ) : (
                    <span style={{ flex: 1 }}>{q.content}</span>
                  )}
                  <div style={{ display: 'flex', gap: 6 }}>
                    {editingQueueId === q.id ? (
                      <button
                        type="button"
                        className="gv-btn gv-btn-accent"
                        onClick={async () => {
                          await clientRef.current?.call('queue.edit', {
                            sessionId: activeSessionId,
                            itemId: q.id,
                            content: editingQueueText,
                          });
                          setEditingQueueId(null);
                        }}
                      >
                        Save
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="gv-btn"
                        onClick={() => {
                          setEditingQueueId(q.id);
                          setEditingQueueText(q.content);
                        }}
                      >
                        Edit
                      </button>
                    )}
                    <button
                      type="button"
                      className="gv-btn"
                      onClick={async () => {
                        await clientRef.current?.call('turn.steer', { sessionId: activeSessionId, content: q.content });
                        await clientRef.current?.call('queue.delete', { sessionId: activeSessionId, itemId: q.id });
                      }}
                    >
                      Steer
                    </button>
                    <button
                      type="button"
                      className="gv-btn gv-btn-danger"
                      onClick={() => void clientRef.current?.call('queue.delete', { sessionId: activeSessionId, itemId: q.id })}
                    >
                      Remove
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="gv-composer">
            <textarea
              placeholder={isTurnActive ? 'Queue a follow-up prompt (visible immediately)...' : 'Message GoodVibes...'}
              value={composer}
              onChange={(e) => setComposer(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  void handleSend();
                }
              }}
            />
            <div className="gv-composer-bar">
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <select
                  aria-label="Session driver"
                  className="gv-select"
                  value={activeSession?.driverId ?? state.defaultDriver}
                  onChange={(e) => {
                    const nextDriver = e.target.value as DriverId;
                    if (activeSessionId) {
                      void clientRef.current?.call('session.update', { sessionId: activeSessionId, driverId: nextDriver });
                    } else {
                      void clientRef.current?.call('drivers.setDefault', { driverId: nextDriver });
                    }
                  }}
                >
                  {DRIVER_IDS.map((id) => (
                    <option key={id} value={id}>
                      {id === 'native' ? 'GoodVibes Native' : id}
                    </option>
                  ))}
                </select>
                <input
                  aria-label="Model"
                  className="gv-input"
                  style={{ width: 200 }}
                  placeholder="openai/gpt-4.1"
                  value={activeSession?.model ?? ''}
                  onChange={(e) => {
                    if (activeSessionId) {
                      void clientRef.current?.call('session.update', { sessionId: activeSessionId, model: e.target.value });
                    }
                  }}
                />
              </div>
              <div style={{ display: 'flex', gap: 8 }}>
                {isTurnActive && activeSessionId && (
                  <button
                    type="button"
                    className="gv-btn gv-btn-danger"
                    onClick={() => void clientRef.current?.call('turn.cancel', { sessionId: activeSessionId })}
                  >
                    Stop
                  </button>
                )}
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={!composer.trim() || state.connection !== 'connected'}
                  onClick={() => void handleSend()}
                >
                  {isTurnActive ? 'Queue' : 'Send'}
                </button>
              </div>
            </div>
          </div>
        </div>
      </main>

      {inspectorOpen && clientRef.current && (
        <InspectorPanels
          client={clientRef.current}
          state={state}
          activeTab={inspectorTab}
          onSelectTab={setInspectorTab}
          activeCwd={activeProject?.path ?? ''}
          activeSessionId={activeSessionId}
        />
      )}
    </div>
  );
}
