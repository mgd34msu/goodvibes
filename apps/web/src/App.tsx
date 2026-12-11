import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  BookOpen,
  Briefcase,
  FileCode2,
  GitBranch,
  Globe,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  SquarePlus,
  Trash2,
  User,
} from 'lucide-react';
import {
  GoodVibesClient,
  createInitialClientState,
  type ClientRuntimeState,
} from '@goodvibes/client-runtime';
import {
  PERMISSION_MODES,
  type PermissionMode,
  type ReasoningEffort,
  type SessionRecord,
} from '@goodvibes/contracts';
import { ArtifactsPanel } from './components/ArtifactsPanel.tsx';
import { ChatView } from './components/ChatView.tsx';
import { InspectorPanels, type InspectorTab } from './components/InspectorPanels.tsx';
import { LibraryView } from './components/LibraryView.tsx';
import {
  CommandPalette,
  ConfirmDialog,
  ConnectionGate,
  ErrorBoundary,
  ShortcutsModal,
  ToastStack,
  type PaletteAction,
  type ToastItem,
} from './components/Overlays.tsx';
import { PersonalView } from './components/PersonalView.tsx';
import { PlacesView } from './components/PlacesView.tsx';
import { SettingsModal, type SettingsSection, type UiDensity, type UiTheme } from './components/SettingsModal.tsx';
import { WorkView } from './components/WorkView.tsx';
import {
  consumePairingFragment,
  isTauriDesktop,
  openNewDesktopWindow,
  resolveDaemonConnection,
  sendDesktopNotification,
  takePendingDeepLink,
} from './lib/desktop-bridge.ts';
import { errMsg } from './lib/rpc-helpers.ts';

type Destination = 'chat' | 'work' | 'library' | 'personal' | 'places';

function readHashDestination(): Destination {
  const hash = window.location.hash.replace(/^#\/?/, '').split('?')[0];
  if (hash === 'work' || hash === 'library' || hash === 'personal' || hash === 'places') return hash;
  return 'chat';
}

export function App() {
  const clientRef = useRef<GoodVibesClient | null>(null);
  const clientUnsubRef = useRef<(() => void) | null>(null);
  const prevApprovalsRef = useRef<number>(0);

  const [state, setState] = useState<ClientRuntimeState>(createInitialClientState);
  const [destination, setDestination] = useState<Destination>(readHashDestination);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(undefined);
  const [sidebarOpen, setSidebarOpen] = useState(true);
  const [inspectorOpen, setInspectorOpen] = useState(true);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('fleet');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('harnesses');
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingPair, setPendingPair] = useState<{ readonly code: string; readonly daemonUrl?: string; readonly crossOriginWarning?: boolean } | null>(() => consumePairingFragment());
  const [newProjectPath, setNewProjectPath] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState<string>('all');
  const [filterText, setFilterText] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => {
    try { return JSON.parse(window.localStorage.getItem('gv_pinned_sessions') ?? '[]') as string[]; } catch { return []; }
  });
  const [archivedIds, setArchivedIds] = useState<string[]>(() => {
    try { return JSON.parse(window.localStorage.getItem('gv_archived_sessions') ?? '[]') as string[]; } catch { return []; }
  });
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // Persisted UI preferences
  const [theme, setTheme] = useState<UiTheme>(() => (window.localStorage.getItem('gv_theme') as UiTheme) || 'dark');
  const [density, setDensity] = useState<UiDensity>(() => (window.localStorage.getItem('gv_density') as UiDensity) || 'comfortable');
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => window.localStorage.getItem('gv_reduced_motion') === '1');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');

  const togglePin = (id: string): void => {
    setPinnedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [id, ...prev];
      window.localStorage.setItem('gv_pinned_sessions', JSON.stringify(next));
      return next;
    });
  };

  const toggleArchive = (id: string): void => {
    setArchivedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [id, ...prev];
      window.localStorage.setItem('gv_archived_sessions', JSON.stringify(next));
      return next;
    });
  };

  const notify = useCallback((message: string, tone: 'info' | 'success' | 'error' = 'info') => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    setTimeout(() => {
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3500);
  }, []);

  // Apply theme, density, and reduced-motion attributes on document root
  useEffect(() => {
    const resolvedTheme =
      theme === 'auto'
        ? (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
        : theme;
    document.documentElement.setAttribute('data-theme', resolvedTheme);
    document.documentElement.setAttribute('data-density', density);
    document.documentElement.setAttribute('data-reduced-motion', reducedMotion ? 'true' : 'false');
    window.localStorage.setItem('gv_theme', theme);
    window.localStorage.setItem('gv_density', density);
    window.localStorage.setItem('gv_reduced_motion', reducedMotion ? '1' : '0');
  }, [theme, density, reducedMotion]);

  // Sync destination with URL hash
  const navigate = useCallback((dest: Destination) => {
    setDestination(dest);
    const targetHash = `#/${dest}`;
    if (window.location.hash !== targetHash) {
      window.history.replaceState(null, '', targetHash);
    }
  }, []);

  const openSettingsTab = useCallback((tab: SettingsSection) => {
    setSettingsSection(tab);
    setSettingsOpen(true);
  }, []);

  // Apply cold-start / runtime `goodvibes://` deep links in Tauri desktop
  useEffect(() => {
    const applyDeepLinkHash = (rawHash: string): void => {
      const clean = rawHash.replace(/^#\/?/, '').trim();
      if (!clean) return;
      if (clean === 'settings') {
        openSettingsTab('harnesses');
        return;
      }
      if (clean.startsWith('session/')) {
        const sid = clean.slice('session/'.length);
        if (sid) {
          setActiveSessionId(sid);
          navigate('chat');
        }
        return;
      }
      if (clean === 'work' || clean === 'library' || clean === 'personal' || clean === 'places' || clean === 'chat') {
        navigate(clean);
      }
    };
    if (window.location.hash) {
      applyDeepLinkHash(window.location.hash);
    }
    void takePendingDeepLink().then((route) => {
      if (route) applyDeepLinkHash(route);
    });
    const onHash = (): void => applyDeepLinkHash(window.location.hash);
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, [navigate, openSettingsTab]);

  const connectClient = useCallback((wsUrl: string, token?: string) => {
    clientUnsubRef.current?.();
    clientUnsubRef.current = null;
    clientRef.current?.disconnect();
    const client = new GoodVibesClient({ wsUrl, token, reconnect: true });
    clientRef.current = client;
    clientUnsubRef.current = client.subscribeState((next) => {
      if (clientRef.current === client) setState(next);
    });
    void client.connect().catch(() => {});
  }, []);

  useEffect(() => {
    let active = true;
    void resolveDaemonConnection().then((cfg) => {
      if (!active) return;
      connectClient(cfg.wsUrl, cfg.token);
    });
    return () => {
      active = false;
      clientUnsubRef.current?.();
      clientUnsubRef.current = null;
      clientRef.current?.disconnect();
      clientRef.current = null;
    };
  }, [connectClient]);

  // Trigger desktop notification when a new approval arrives
  useEffect(() => {
    if (state.approvals.length > prevApprovalsRef.current) {
      const latest = state.approvals[0];
      if (latest) {
        void sendDesktopNotification('GoodVibes Approval Required', latest.summary);
      }
    }
    prevApprovalsRef.current = state.approvals.length;
  }, [state.approvals]);

  useEffect(() => {
    if (!activeSessionId && state.sessions.length > 0) {
      setActiveSessionId(state.sessions[0]!.id);
    }
  }, [activeSessionId, state.sessions]);

  useEffect(() => {
    if (state.connection !== 'connected' || !clientRef.current) return;
    void clientRef.current
      .call<{ value: unknown }>('settings.get', { key: 'model.reasoningEffort' })
      .then((res) => {
        if (
          res.value === 'none'
          || res.value === 'low'
          || res.value === 'medium'
          || res.value === 'high'
          || res.value === 'max'
        ) {
          setReasoningEffort(res.value);
        }
      })
      .catch(() => {});
  }, [state.connection]);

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
  const activeCwd = activeSession?.worktreePath ?? activeProject?.path ?? '.';

  const ensureSession = useCallback(async (): Promise<string | undefined> => {
    const client = clientRef.current;
    if (!client) return undefined;
    if (activeSessionId) return activeSessionId;
    try {
      let projectId = state.projects[0]?.id;
      if (!projectId) {
        const p = await client.call<{ id: string }>('project.upsert', { name: 'Workspace', path: newProjectPath.trim() || '.' });
        projectId = p.id;
      }
      const created = await client.call<SessionRecord>('session.create', {
        projectId,
        title: 'New chat',
        driverId: state.defaultDriver,
      });
      setActiveSessionId(created.id);
      return created.id;
    } catch (err) {
      notify(errMsg(err), 'error');
      return undefined;
    }
  }, [activeSessionId, newProjectPath, notify, state.defaultDriver, state.projects]);

  const handleNewChat = useCallback(async (): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    try {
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
      navigate('chat');
    } catch (err) {
      notify(errMsg(err), 'error');
    }
  }, [activeProject?.id, navigate, notify, state.defaultDriver]);

  const handleSlashCommand = useCallback(async (raw: string): Promise<boolean> => {
    const [cmd, ...rest] = raw.trim().split(/\s+/);
    const arg = rest.join(' ').trim();
    const client = clientRef.current;
    if (cmd === '/new') { await handleNewChat(); return true; }
    if (cmd === '/work') { navigate('work'); return true; }
    if (cmd === '/library') { navigate('library'); return true; }
    if (cmd === '/personal') { navigate('personal'); return true; }
    if (cmd === '/places') { navigate('places'); return true; }
    if (cmd === '/settings') { setSettingsOpen(true); return true; }
    if (cmd === '/diff' || cmd === '/git') { setInspectorTab('git'); setInspectorOpen(true); return true; }
    if (cmd === '/terminal') { setInspectorTab('terminal'); setInspectorOpen(true); return true; }
    if (cmd === '/preview') { setInspectorTab('preview'); setInspectorOpen(true); return true; }
    if (cmd === '/fleet') { setInspectorTab('fleet'); setInspectorOpen(true); return true; }
    if (cmd === '/mode') {
      if (!arg) {
        openSettingsTab('permissions');
        notify(`Permission modes: ${PERMISSION_MODES.join(', ')}`, 'info');
        return true;
      }
      if (!PERMISSION_MODES.includes(arg as PermissionMode)) {
        notify(`Invalid mode "${arg}". Expected one of: ${PERMISSION_MODES.join(', ')}`, 'error');
        return true;
      }
      if (client) {
        await client.call('permissions.setMode', { mode: arg as PermissionMode });
        notify(`Permission mode set to ${arg}`, 'success');
      }
      return true;
    }
    if (cmd === '/model' && arg && client) {
      const sid = activeSessionId ?? await ensureSession();
      if (sid) {
        await client.call('session.update', { sessionId: sid, model: arg });
        notify(`Session model set to ${arg}`, 'success');
      }
      return true;
    }
    if (cmd === '/fork' && client && activeSessionId) {
      const forked = await client.call<SessionRecord>('session.fork', { sessionId: activeSessionId });
      setActiveSessionId(forked.id);
      notify('Forked active session', 'success');
      return true;
    }
    return false;
  }, [activeSessionId, ensureSession, handleNewChat, navigate, notify, openSettingsTab]);

  // Global keyboard shortcuts (Ctrl/Cmd+K/P, Ctrl/Cmd+J, Alt+N, Ctrl/Cmd+B, Ctrl/Cmd+,, Esc, ?)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      const target = e.target as HTMLElement | null;
      const inInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
      if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'p')) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        setInspectorOpen((v) => !v);
        return;
      }
      if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        void handleNewChat();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === 'a') {
        e.preventDefault();
        setArtifactsOpen((v) => !v);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
        e.preventDefault();
        setSidebarOpen((v) => !v);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        setSettingsOpen((v) => !v);
        return;
      }
      if (e.key === '?' && !inInput) {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (e.key === 'Escape') {
        if (confirmDeleteId !== null) { setConfirmDeleteId(null); return; }
        if (paletteOpen) { setPaletteOpen(false); return; }
        if (artifactsOpen) { setArtifactsOpen(false); return; }
        if (settingsOpen) { setSettingsOpen(false); return; }
        if (shortcutsOpen) { setShortcutsOpen(false); return; }
        if (renamingSessionId !== null || inInput) return;
        if (activeSession?.status === 'running' && activeSessionId) {
          void clientRef.current?.call('turn.cancel', { sessionId: activeSessionId }).catch((err) => notify(errMsg(err), 'error'));
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeSession?.status, activeSessionId, artifactsOpen, confirmDeleteId, handleNewChat, notify, paletteOpen, renamingSessionId, settingsOpen, shortcutsOpen]);

  const paletteActions: PaletteAction[] = useMemo(() => [
    { id: 'new-chat', label: 'New Chat', group: 'Chat', shortcut: 'Alt+N', run: () => void handleNewChat() },
    { id: 'toggle-cockpit', label: 'Toggle Developer Cockpit', group: 'Cockpit', shortcut: 'Ctrl+J', run: () => setInspectorOpen((v) => !v) },
    { id: 'open-artifacts', label: 'Open Session Artifacts Panel', group: 'Chat', shortcut: 'Ctrl+Shift+A', run: () => setArtifactsOpen(true) },
    {
      id: 'fork-session',
      label: 'Fork Current Session',
      group: 'Chat',
      run: () => {
        if (!activeSessionId) return;
        void clientRef.current?.call<SessionRecord>('session.fork', { sessionId: activeSessionId })
          .then((f) => { setActiveSessionId(f.id); notify('Forked active session', 'success'); })
          .catch((err) => notify(errMsg(err), 'error'));
      },
    },
    ...PERMISSION_MODES.map((m) => ({
      id: `mode-${m}`,
      label: `Switch Permission Mode → ${m}`,
      group: 'Permissions',
      run: () => {
        void clientRef.current?.call('permissions.setMode', { mode: m })
          .then(() => notify(`Permission mode set to ${m}`, 'success'))
          .catch((err) => notify(errMsg(err), 'error'));
      },
    })),
    ...(['dark', 'light', 'neon', 'auto'] as const).map((t) => ({
      id: `theme-${t}`,
      label: `Switch Theme → ${t}`,
      group: 'Appearance',
      run: () => { setTheme(t); notify(`Theme set to ${t}`, 'info'); },
    })),
    { id: 'go-chat', label: 'Go to Chat', group: 'Navigate', run: () => navigate('chat') },
    { id: 'go-work', label: 'Go to Work & Contracts', group: 'Navigate', run: () => navigate('work') },
    { id: 'go-library', label: 'Go to Library (Memory, Knowledge, Skills)', group: 'Navigate', run: () => navigate('library') },
    { id: 'go-personal', label: 'Go to Personal Ops (Email, Calendar, Payments)', group: 'Navigate', run: () => navigate('personal') },
    { id: 'go-places', label: 'Go to Places & Infrastructure (MCP, Channels, Secrets)', group: 'Navigate', run: () => navigate('places') },
    { id: 'open-diff', label: 'Open Diff & Git Multibuffer', group: 'Cockpit', run: () => { setInspectorTab('git'); setInspectorOpen(true); } },
    { id: 'open-term', label: 'Open Integrated Terminal (PTY)', group: 'Cockpit', run: () => { setInspectorTab('terminal'); setInspectorOpen(true); } },
    { id: 'open-preview', label: 'Open Live Preview', group: 'Cockpit', run: () => { setInspectorTab('preview'); setInspectorOpen(true); } },
    { id: 'open-fleet', label: 'Open Agent Fleet', group: 'Cockpit', run: () => { setInspectorTab('fleet'); setInspectorOpen(true); } },
    { id: 'set-harnesses', label: 'Settings: Harnesses & Routing', group: 'Modals', shortcut: 'Ctrl+,', run: () => openSettingsTab('harnesses') },
    { id: 'set-providers', label: 'Settings: Providers & API Keys', group: 'Modals', run: () => openSettingsTab('providers') },
    { id: 'set-permissions', label: 'Settings: Permissions, Jev & Fallbacks', group: 'Modals', run: () => openSettingsTab('permissions') },
    { id: 'set-voice', label: 'Settings: Voice (TTS / STT)', group: 'Modals', run: () => openSettingsTab('voice') },
    { id: 'set-remote', label: 'Settings: Remote Pairing & QR Code', group: 'Modals', run: () => openSettingsTab('remote') },
    { id: 'set-modules', label: 'Settings: Enable / Disable Modules', group: 'Modals', run: () => openSettingsTab('modules') },
    { id: 'set-appearance', label: 'Settings: Theme & Density', group: 'Modals', run: () => openSettingsTab('appearance') },
    { id: 'set-migration', label: 'Settings: Import from GoodVibes v3', group: 'Modals', run: () => openSettingsTab('migration') },
    { id: 'open-shortcuts', label: 'Show Keyboard Shortcuts', group: 'App', shortcut: '?', run: () => setShortcutsOpen(true) },
  ], [activeSessionId, handleNewChat, navigate, notify, openSettingsTab]);

  const pinnedSet = useMemo(() => new Set(pinnedIds), [pinnedIds]);
  const archivedSet = useMemo(() => new Set(archivedIds), [archivedIds]);
  const filteredSessions = useMemo(() => {
    return state.sessions
      .filter((s) => selectedProjectId === 'all' || s.projectId === selectedProjectId)
      .filter((s) => (showArchived ? archivedSet.has(s.id) : !archivedSet.has(s.id)))
      .filter((s) => !filterText.trim() || s.title.toLowerCase().includes(filterText.trim().toLowerCase()))
      .sort((a, b) => Number(pinnedSet.has(b.id)) - Number(pinnedSet.has(a.id)) || b.updatedAt - a.updatedAt);
  }, [state.sessions, selectedProjectId, showArchived, archivedSet, filterText, pinnedSet]);
  const recentSessions = useMemo(() => filteredSessions.slice(0, 5), [filteredSessions]);
  const activeFleetCount = state.fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length;

  return (
    <ErrorBoundary>
      <div className={`gv-shell ${sidebarOpen ? '' : 'sidebar-collapsed'}`}>
        {sidebarOpen && (
          <aside className="gv-sidebar" aria-label="Primary Navigation">
            <div className="gv-brand">
              <span><span className="gv-brand-dot">◆</span>GoodVibes</span>
              <span className={`gv-pill ${state.connection === 'connected' ? 'gv-pill-ok' : ''}`}>{state.connection}</span>
            </div>

            <div className="gv-row">
              <button type="button" className="gv-btn gv-btn-accent" style={{ flex: 1 }} onClick={() => void handleNewChat()}>
                <Plus size={14} /> New Chat
              </button>
              <button type="button" className="gv-icon-btn" title="Search / Command Palette (Ctrl+K)" onClick={() => setPaletteOpen(true)}>
                <Search size={15} />
              </button>
            </div>

            <nav className="gv-dest-nav">
              {([
                ['chat', 'Chat', MessageSquare],
                ['work', 'Work', Briefcase],
                ['library', 'Library', BookOpen],
                ['personal', 'Personal', User],
                ['places', 'Places', Globe],
              ] as const).map(([id, label, Icon]) => (
                <button
                  key={id}
                  type="button"
                  className={`gv-nav-item ${destination === id ? 'active' : ''}`}
                  onClick={() => navigate(id)}
                >
                  <span className="gv-row"><Icon size={15} /> {label}</span>
                  {id === 'work' && state.approvals.length > 0 && <span className="gv-pill gv-pill-warn">{state.approvals.length}</span>}
                </button>
              ))}
            </nav>

            <div className="gv-section-label">Workspace ({state.projects.length})</div>
            {state.projects.length > 0 && (
              <select
                aria-label="Filter by project"
                className="gv-select"
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
              >
                <option value="all">All Projects ({state.projects.length})</option>
                {state.projects.map((p) => (
                  <option key={p.id} value={p.id}>{p.name}</option>
                ))}
              </select>
            )}
            <div className="gv-row">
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
                  try {
                    await clientRef.current.call('project.upsert', {
                      name: segs[segs.length - 1] ?? 'Repo',
                      path: newProjectPath.trim(),
                    });
                    setNewProjectPath('');
                    notify('Added workspace project', 'success');
                  } catch (err) {
                    notify(err instanceof Error ? err.message : String(err), 'error');
                  }
                }}
              >
                Add
              </button>
            </div>

            <div className="gv-row-between">
              <div className="gv-section-label">Recent Chats ({filteredSessions.length})</div>
              <button
                type="button"
                className="gv-icon-btn"
                title={showArchived ? 'Show active chats' : 'Show archived chats'}
                onClick={() => setShowArchived((v) => !v)}
              >
                <Archive size={12} /> {showArchived ? 'Active' : `Arch (${archivedIds.length})`}
              </button>
            </div>
            <input
              className="gv-input"
              placeholder="Filter chats..."
              value={filterText}
              onChange={(e) => setFilterText(e.target.value)}
            />
            <div className="gv-session-list">
              {filteredSessions.map((s) => (
                <div key={s.id} className={`gv-session-row ${s.id === activeSessionId && destination === 'chat' ? 'active' : ''}`}>
                  {renamingSessionId === s.id ? (
                    <input
                      autoFocus
                      className="gv-input"
                      style={{ flex: 1, padding: '3px 6px' }}
                      value={renameText}
                      onChange={(e) => setRenameText(e.target.value)}
                      onKeyDown={async (e) => {
                        if (e.key === 'Enter' && renameText.trim()) {
                          e.stopPropagation();
                          try {
                            await clientRef.current?.call('session.update', { sessionId: s.id, title: renameText.trim() });
                          } catch (err) {
                            notify(errMsg(err), 'error');
                          }
                          setRenamingSessionId(null);
                        } else if (e.key === 'Escape') {
                          e.stopPropagation();
                          setRenamingSessionId(null);
                        }
                      }}
                      onBlur={() => setRenamingSessionId(null)}
                    />
                  ) : (
                    <>
                      <button
                        type="button"
                        className="gv-session-select"
                        onClick={() => {
                          setActiveSessionId(s.id);
                          navigate('chat');
                        }}
                      >
                        <span className="gv-truncate">{s.title}</span>
                        <span className="gv-session-meta">{s.status === 'running' ? '●' : s.driverId}</span>
                      </button>
                      <div className="gv-session-hover-actions">
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title={pinnedSet.has(s.id) ? 'Unpin chat' : 'Pin chat'}
                          onClick={() => togglePin(s.id)}
                        >
                          <Pin size={11} />
                        </button>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title="Fork chat"
                          onClick={async () => {
                            try {
                              const forked = await clientRef.current?.call<SessionRecord>('session.fork', { sessionId: s.id });
                              if (forked) { setActiveSessionId(forked.id); navigate('chat'); }
                              notify('Forked chat', 'success');
                            } catch (err) { notify(errMsg(err), 'error'); }
                          }}
                        >
                          <GitBranch size={11} />
                        </button>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title={archivedSet.has(s.id) ? 'Unarchive chat' : 'Archive chat'}
                          onClick={() => toggleArchive(s.id)}
                        >
                          <Archive size={11} />
                        </button>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title="Rename chat"
                          onClick={() => {
                            setRenamingSessionId(s.id);
                            setRenameText(s.title);
                          }}
                        >
                          <Pencil size={11} />
                        </button>
                        <button
                          type="button"
                          className="gv-icon-btn"
                          title="Delete chat"
                          onClick={() => setConfirmDeleteId(s.id)}
                        >
                          <Trash2 size={11} />
                        </button>
                      </div>
                    </>
                  )}
                </div>
              ))}
            </div>

            <div className="gv-sidebar-footer">
              <button type="button" className="gv-nav-item" onClick={() => setSettingsOpen(true)}>
                <span className="gv-row"><Settings size={15} /> Settings &amp; Harnesses</span>
                <kbd className="gv-kbd">Ctrl+,</kbd>
              </button>
            </div>
          </aside>
        )}

        <main className="gv-main">
          <header className="gv-topbar">
            <div className="gv-topbar-group">
              <button type="button" className="gv-icon-btn" title="Toggle sidebar (Ctrl+B)" onClick={() => setSidebarOpen((v) => !v)}>
                <PanelLeft size={16} />
              </button>
              <strong className="gv-truncate">{destination === 'chat' ? (activeSession?.title ?? 'GoodVibes') : destination[0]!.toUpperCase() + destination.slice(1)}</strong>
              {activeProject && <span className="gv-pill">{activeProject.name}</span>}
              {activeSession?.branchName && <span className="gv-pill">{activeSession.branchName}</span>}
            </div>

            <div className="gv-topbar-group">
              <button type="button" className="gv-btn" onClick={() => setPaletteOpen(true)} title="Command Palette (Ctrl+K)">
                <Search size={13} /> Search <kbd className="gv-kbd">Ctrl+K</kbd>
              </button>
              <select
                aria-label="Permission mode"
                className="gv-select"
                value={state.permissionMode}
                onChange={(e) => void clientRef.current?.call('permissions.setMode', { mode: e.target.value as PermissionMode }).catch((err) => notify(errMsg(err), 'error'))}
              >
                {PERMISSION_MODES.map((m) => (
                  <option key={m} value={m}>Permissions: {m}</option>
                ))}
              </select>
              <button
                type="button"
                className="gv-btn"
                title="Session Artifacts (Ctrl+Shift+A)"
                onClick={() => setArtifactsOpen(true)}
              >
                <FileCode2 size={13} /> Artifacts
              </button>
              <button
                type="button"
                className="gv-btn"
                onClick={() => {
                  setInspectorTab('fleet');
                  setInspectorOpen(true);
                }}
              >
                Fleet {activeFleetCount > 0 ? `· ${activeFleetCount}` : ''}
              </button>
              {isTauriDesktop() && (
                <button type="button" className="gv-icon-btn" title="Open new window" onClick={() => void openNewDesktopWindow(`#/${destination}`)}>
                  <SquarePlus size={15} />
                </button>
              )}
              <button type="button" className="gv-icon-btn" title="Toggle Developer Cockpit" onClick={() => setInspectorOpen((v) => !v)}>
                <PanelRight size={16} />
              </button>
            </div>
          </header>

          <ConnectionGate
            connection={state.connection}
            lastError={state.lastError}
            initialPairCode={pendingPair?.code}
            initialDaemonUrl={pendingPair?.daemonUrl}
            crossOriginWarning={pendingPair?.crossOriginWarning}
            onReconnect={(wsUrl, token) => {
              setPendingPair(null);
              window.sessionStorage.setItem('gv_ws_url', wsUrl);
              if (token) window.sessionStorage.setItem('gv_ws_token', token);
              else window.sessionStorage.removeItem('gv_ws_token');
              connectClient(wsUrl, token || undefined);
            }}
          />

          {destination === 'chat' && (
            <ChatView
              client={clientRef.current}
              state={state}
              activeSession={activeSession}
              activeProjectName={activeProject?.name}
              activeCwd={activeCwd}
              reasoningEffort={reasoningEffort}
              onChangeReasoningEffort={(eff) => {
                setReasoningEffort(eff);
                void clientRef.current?.call('settings.set', { key: 'model.reasoningEffort', value: eff }).catch((err) => notify(errMsg(err), 'error'));
              }}
              onSlashCommand={handleSlashCommand}
              onNotify={notify}
              onSelectSession={(id) => { setActiveSessionId(id); navigate('chat'); }}
              onEnsureSession={ensureSession}
              onOpenSettings={() => setSettingsOpen(true)}
              onOpenInspectorTab={(tab) => { setInspectorTab(tab); setInspectorOpen(true); }}
            />
          )}

          {destination === 'work' && (
            <WorkView
              client={clientRef.current}
              state={state}
              activeProjectId={activeProject?.id}
              activeCwd={activeCwd}
              onSelectSession={(id) => { setActiveSessionId(id); navigate('chat'); }}
              onNotify={notify}
            />
          )}

          {destination === 'library' && (
            <LibraryView
              client={clientRef.current}
              state={state}
              activeCwd={activeCwd}
              onNotify={notify}
              onInsertPrompt={(text) => {
                navigate('chat');
                void ensureSession().then((sid) => {
                  if (sid) void clientRef.current?.call('turn.send', { sessionId: sid, content: text }).catch((err) => notify(errMsg(err), 'error'));
                });
              }}
            />
          )}

          {destination === 'personal' && (
            <PersonalView client={clientRef.current} state={state} onNotify={notify} />
          )}

          {destination === 'places' && (
            <PlacesView client={clientRef.current} state={state} activeCwd={activeCwd} onNotify={notify} />
          )}
        </main>

        {inspectorOpen && clientRef.current && (
          <InspectorPanels
            client={clientRef.current}
            state={state}
            activeTab={inspectorTab}
            onSelectTab={setInspectorTab}
            activeCwd={activeCwd}
            activeProjectId={activeProject?.id}
            activeSessionId={activeSessionId}
            onClose={() => setInspectorOpen(false)}
            onNotify={notify}
            onSelectSession={(id) => { setActiveSessionId(id); navigate('chat'); }}
            onSendToChat={(text) => {
              navigate('chat');
              void ensureSession().then((sid) => {
                if (sid) void clientRef.current?.call('turn.send', { sessionId: sid, content: text }).catch((err) => notify(errMsg(err), 'error'));
              });
            }}
          />
        )}
      </div>

      <SettingsModal
        open={settingsOpen}
        initialSection={settingsSection}
        onClose={() => setSettingsOpen(false)}
        client={clientRef.current}
        state={state}
        activeCwd={activeCwd}
        activeSessionId={activeSessionId}
        theme={theme}
        density={density}
        reducedMotion={reducedMotion}
        reasoningEffort={reasoningEffort}
        onChangeTheme={setTheme}
        onChangeDensity={setDensity}
        onChangeReducedMotion={setReducedMotion}
        onChangeReasoningEffort={(eff) => {
          setReasoningEffort(eff);
          void clientRef.current?.call('settings.set', { key: 'model.reasoningEffort', value: eff }).catch((err) => notify(errMsg(err), 'error'));
        }}
        onNotify={notify}
      />

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        client={clientRef.current}
        actions={paletteActions}
        recentSessions={recentSessions}
        onSelectSession={(id) => { setActiveSessionId(id); navigate('chat'); }}
      />

      <ArtifactsPanel
        open={artifactsOpen}
        messages={activeSessionId ? (state.messagesBySession[activeSessionId] ?? []) : []}
        onClose={() => setArtifactsOpen(false)}
        onNotify={notify}
      />

      <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />

      <ConfirmDialog
        open={confirmDeleteId !== null}
        title="Delete Chat Session"
        message="This permanently removes the conversation transcript and checkpoints from local SQLite storage."
        confirmLabel="Delete"
        danger
        onCancel={() => setConfirmDeleteId(null)}
        onConfirm={async () => {
          const targetId = confirmDeleteId;
          setConfirmDeleteId(null);
          if (!targetId) return;
          try {
            await clientRef.current?.call('session.delete', { sessionId: targetId });
            if (activeSessionId === targetId) setActiveSessionId(undefined);
            notify('Deleted chat session', 'info');
          } catch (err) {
            notify(errMsg(err), 'error');
          }
        }}
      />

      <ToastStack toasts={toasts} onDismiss={(id) => setToasts((prev) => prev.filter((t) => t.id !== id))} />
    </ErrorBoundary>
  );
}
