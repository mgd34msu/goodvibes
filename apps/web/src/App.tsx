import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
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
  AUTONOMY_LEVELS,
  PERMISSION_MODES,
  type AutonomyLevel,
  type PermissionMode,
  type ReasoningEffort,
  type SessionRecord,
} from '@goodvibes/contracts';
import { AutonomySlider } from './components/AutonomySlider.tsx';
import { ChatView } from './components/ChatView.tsx';
import type { InspectorTab } from './components/InspectorPanels.tsx';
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
import type { SettingsSection, UiDensity, UiTheme } from './components/SettingsModal.tsx';

const ArtifactsPanel = lazy(() =>
  import('./components/ArtifactsPanel.tsx').then((m) => ({ default: m.ArtifactsPanel })),
);
const InspectorPanels = lazy(() =>
  import('./components/InspectorPanels.tsx').then((m) => ({ default: m.InspectorPanels })),
);
const LibraryView = lazy(() =>
  import('./components/LibraryView.tsx').then((m) => ({ default: m.LibraryView })),
);
const PersonalView = lazy(() =>
  import('./components/PersonalView.tsx').then((m) => ({ default: m.PersonalView })),
);
const PlacesView = lazy(() =>
  import('./components/PlacesView.tsx').then((m) => ({ default: m.PlacesView })),
);
const SettingsModal = lazy(() =>
  import('./components/SettingsModal.tsx').then((m) => ({ default: m.SettingsModal })),
);
const WorkView = lazy(() =>
  import('./components/WorkView.tsx').then((m) => ({ default: m.WorkView })),
);
import {
  consumePairingFragment,
  discoverLocalDaemon,
  isTauriDesktop,
  openNewDesktopWindow,
  resolveDaemonConnection,
  sendDesktopNotification,
  takePendingDeepLink,
  validateDaemonWsUrl,
  type ResolvedDaemonConnection,
} from './lib/desktop-bridge.ts';
import { dispatchPermissionModeChange } from './lib/permission-mode-guard.ts';
import { reconcilePushSubscriptionOnOpen, syncPushSubscriptionChange } from './lib/push-client.ts';
import { errMsg } from './lib/rpc-helpers.ts';
import {
  isMobileViewport,
  safeGetLocalStorage,
  safeRemoveSessionStorage,
  safeSetLocalStorage,
  safeSetSessionStorage,
} from './lib/safe-browser.ts';
import { clearPersistedTurnFailures } from './lib/turn-failure.ts';
import {
  normalizeDeepLinkPath,
  parseWorkApprovalParams,
  type PendingApprovalDeepLink,
  type TabDeepLinkRequest,
  type WorkSubTab,
} from './lib/work-deeplink.ts';

type Destination = 'chat' | 'work' | 'library' | 'personal' | 'places';

function readHashDestination(): Destination {
  const rawHash = typeof window !== 'undefined' ? window.location.hash : '';
  const hash = normalizeDeepLinkPath(rawHash).split('?')[0];
  if (hash === 'phone') return 'places';
  if (hash === 'work' || hash === 'library' || hash === 'personal' || hash === 'places') return hash;
  return 'chat';
}

export interface SignedOutGateProps {
  readonly connection: string;
  readonly lastError?: string | undefined;
  readonly initialPairCode?: string | undefined;
  readonly initialDaemonUrl?: string | undefined;
  readonly crossOriginWarning?: boolean | undefined;
  readonly blockedExternalNotice?: ResolvedDaemonConnection['blockedExternalWs'];
  readonly onDismissBlockedExternal: () => void;
  readonly onReconnect: (wsUrl: string, token: string) => void;
}

/**
 * Isolated signed-out surface rendered instead of the workspace shell so no
 * sidebar, chats, approvals, projects, or inspector remain visible behind ConnectionGate.
 */
export function SignedOutGate(props: SignedOutGateProps) {
  return (
    <div className="gv-shell sidebar-collapsed" data-signed-out="true">
      <main className="gv-main">
        <header className="gv-topbar">
          <div className="gv-topbar-group">
            <span><span className="gv-brand-dot">◆</span><strong>GoodVibes</strong></span>
            <span className="gv-pill">signed out</span>
          </div>
        </header>
        <ConnectionGate
          connection={props.connection}
          lastError={props.lastError}
          initialPairCode={props.initialPairCode}
          initialDaemonUrl={props.initialDaemonUrl}
          crossOriginWarning={props.crossOriginWarning}
          blockedExternalNotice={props.blockedExternalNotice}
          onDismissBlockedExternal={props.onDismissBlockedExternal}
          onReconnect={props.onReconnect}
        />
        <div className="gv-empty-hero">
          <div className="gv-hero-gem">◆</div>
          <h2>Signed out of GoodVibes</h2>
          <p className="gv-muted">
            Your browser session has been revoked and local workspace state has been cleared. Reconnect with a bearer token or pairing code above.
          </p>
        </div>
      </main>
    </div>
  );
}

export interface SignOutResetHooks {
  readonly detachClient: () => GoodVibesClient | null;
  readonly resetUiState: () => void;
  readonly onLogoutDone?: (() => void) | undefined;
}

/**
 * Shared sign-out wipe routine used by `App.tsx`: detaches the active client
 * subscription before `logout()` (preventing `disconnect()` from re-hydrating
 * stale state), resets projected UI state, and removes auth/failure storage.
 */
export function performSignOutReset(hooks: SignOutResetHooks): void {
  const prevClient = hooks.detachClient();
  hooks.resetUiState();
  safeRemoveSessionStorage('gv_ws_token');
  clearPersistedTurnFailures();
  void prevClient?.logout().then(() => {
    hooks.onLogoutDone?.();
  });
}

export interface AppSlashCommandContext {
  readonly client: Pick<GoodVibesClient, 'call'> | null;
  readonly activeSessionId?: string | undefined;
  readonly ensureSession: () => Promise<string | undefined>;
  readonly setActiveSessionId: (id: string) => void;
  readonly handleNewChat: () => Promise<void>;
  readonly navigate: (dest: Destination) => void;
  readonly openInspector: (tab: InspectorTab) => void;
  readonly openSettingsTab: (tab?: SettingsSection) => void;
  readonly requestAutonomyChange: (level: AutonomyLevel) => void;
  readonly requestPermissionModeChange: (mode: PermissionMode) => void;
  readonly notify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export async function executeAppSlashCommand(raw: string, ctx: AppSlashCommandContext): Promise<boolean> {
  const [cmd, ...rest] = raw.trim().split(/\s+/);
  const arg = rest.join(' ').trim();
  const { client } = ctx;
  if (cmd === '/new') { await ctx.handleNewChat(); return true; }
  if (cmd === '/work') { ctx.navigate('work'); return true; }
  if (cmd === '/library') { ctx.navigate('library'); return true; }
  if (cmd === '/personal') { ctx.navigate('personal'); return true; }
  if (cmd === '/places') { ctx.navigate('places'); return true; }
  if (cmd === '/settings') { ctx.openSettingsTab(); return true; }
  if (cmd === '/diff' || cmd === '/git') { ctx.openInspector('git'); return true; }
  if (cmd === '/terminal') { ctx.openInspector('terminal'); return true; }
  if (cmd === '/preview') { ctx.openInspector('preview'); return true; }
  if (cmd === '/fleet') { ctx.openInspector('fleet'); return true; }
  if (cmd === '/autonomy') {
    if (!arg) {
      ctx.openSettingsTab('permissions');
      ctx.notify(`Autonomy levels: ${AUTONOMY_LEVELS.join(', ')}`, 'info');
      return true;
    }
    if (!AUTONOMY_LEVELS.includes(arg as AutonomyLevel)) {
      ctx.notify(`Invalid autonomy level "${arg}". Expected one of: ${AUTONOMY_LEVELS.join(', ')}`, 'error');
      return true;
    }
    ctx.requestAutonomyChange(arg as AutonomyLevel);
    return true;
  }
  if (cmd === '/mode') {
    if (!arg) {
      ctx.openSettingsTab('permissions');
      ctx.notify(`Permission modes: ${PERMISSION_MODES.join(', ')}`, 'info');
      return true;
    }
    if (!PERMISSION_MODES.includes(arg as PermissionMode)) {
      ctx.notify(`Invalid mode "${arg}". Expected one of: ${PERMISSION_MODES.join(', ')}`, 'error');
      return true;
    }
    ctx.requestPermissionModeChange(arg as PermissionMode);
    return true;
  }
  if (cmd === '/model' && arg && client) {
    const sid = ctx.activeSessionId ?? await ctx.ensureSession();
    if (sid) {
      await client.call('session.update', { sessionId: sid, model: arg });
      ctx.notify(`Session model set to ${arg}`, 'success');
    }
    return true;
  }
  if (cmd === '/fork' && client && ctx.activeSessionId) {
    const forked = await client.call<SessionRecord>('session.fork', { sessionId: ctx.activeSessionId });
    ctx.setActiveSessionId(forked.id);
    ctx.notify('Forked active session', 'success');
    return true;
  }
  return false;
}

export interface AppPaletteContext {
  readonly activeSessionId?: string | undefined;
  readonly forkCurrentSession: () => void;
  readonly handleNewChat: () => void;
  readonly toggleInspector: () => void;
  readonly openArtifacts: () => void;
  readonly requestAutonomyChange: (level: AutonomyLevel) => void;
  readonly requestPermissionModeChange: (mode: PermissionMode) => void;
  readonly setTheme: (t: UiTheme) => void;
  readonly navigate: (dest: Destination) => void;
  readonly openPhoneNode: () => void;
  readonly openInspector: (tab: InspectorTab) => void;
  readonly openSettingsTab: (tab?: SettingsSection) => void;
  readonly openShortcuts: () => void;
  readonly notify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export function buildAppPaletteActions(ctx: AppPaletteContext): PaletteAction[] {
  return [
    { id: 'new-chat', label: 'New Chat', group: 'Chat', shortcut: 'Alt+N', run: ctx.handleNewChat },
    { id: 'toggle-cockpit', label: 'Toggle Developer Cockpit', group: 'Cockpit', shortcut: 'Ctrl+J', run: ctx.toggleInspector },
    { id: 'open-artifacts', label: 'Open Session Artifacts Panel', group: 'Chat', shortcut: 'Ctrl+Shift+A', run: ctx.openArtifacts },
    { id: 'fork-session', label: 'Fork Current Session', group: 'Chat', run: ctx.forkCurrentSession },
    ...AUTONOMY_LEVELS.map((lvl) => ({
      id: `autonomy-${lvl}`,
      label: `Set Autonomy → ${lvl === 'yolo' ? 'YOLO!' : lvl}`,
      group: 'Autonomy',
      run: () => ctx.requestAutonomyChange(lvl),
    })),
    ...PERMISSION_MODES.map((m) => ({
      id: `mode-${m}`,
      label: `Switch Permission Mode → ${m}`,
      group: 'Permissions',
      run: () => ctx.requestPermissionModeChange(m),
    })),
    ...(['dark', 'light', 'neon', 'auto'] as const).map((t) => ({
      id: `theme-${t}`,
      label: `Switch Theme → ${t}`,
      group: 'Appearance',
      run: () => { ctx.setTheme(t); ctx.notify(`Theme set to ${t}`, 'info'); },
    })),
    { id: 'go-chat', label: 'Go to Chat', group: 'Navigate', run: () => ctx.navigate('chat') },
    { id: 'go-work', label: 'Go to Work & Contracts', group: 'Navigate', run: () => ctx.navigate('work') },
    { id: 'go-library', label: 'Go to Library (Memory, Knowledge, Skills)', group: 'Navigate', run: () => ctx.navigate('library') },
    { id: 'go-personal', label: 'Go to Personal Ops (Email, Calendar, Payments)', group: 'Navigate', run: () => ctx.navigate('personal') },
    { id: 'go-places', label: 'Go to Places & Infrastructure (MCP, Channels, Secrets)', group: 'Navigate', run: () => ctx.navigate('places') },
    { id: 'go-phone', label: 'Go to Mobile / Phone Node (Web Push & Capabilities)', group: 'Navigate', run: ctx.openPhoneNode },
    { id: 'open-diff', label: 'Open Diff & Git Multibuffer', group: 'Cockpit', run: () => ctx.openInspector('git') },
    { id: 'open-term', label: 'Open Integrated Terminal (PTY)', group: 'Cockpit', run: () => ctx.openInspector('terminal') },
    { id: 'open-preview', label: 'Open Live Preview', group: 'Cockpit', run: () => ctx.openInspector('preview') },
    { id: 'open-fleet', label: 'Open Agent Fleet', group: 'Cockpit', run: () => ctx.openInspector('fleet') },
    { id: 'set-harnesses', label: 'Settings: Harnesses & Routing', group: 'Modals', shortcut: 'Ctrl+,', run: () => ctx.openSettingsTab('harnesses') },
    { id: 'set-providers', label: 'Settings: Providers & API Keys', group: 'Modals', run: () => ctx.openSettingsTab('providers') },
    { id: 'set-permissions', label: 'Settings: Permissions, Jev & Fallbacks', group: 'Modals', run: () => ctx.openSettingsTab('permissions') },
    { id: 'set-voice', label: 'Settings: Voice (TTS / STT)', group: 'Modals', run: () => ctx.openSettingsTab('voice') },
    { id: 'set-remote', label: 'Settings: Remote Pairing & QR Code', group: 'Modals', run: () => ctx.openSettingsTab('remote') },
    { id: 'set-modules', label: 'Settings: Enable / Disable Modules', group: 'Modals', run: () => ctx.openSettingsTab('modules') },
    { id: 'set-appearance', label: 'Settings: Theme & Density', group: 'Modals', run: () => ctx.openSettingsTab('appearance') },
    { id: 'set-migration', label: 'Settings: Import from GoodVibes v3', group: 'Modals', run: () => ctx.openSettingsTab('migration') },
    { id: 'open-shortcuts', label: 'Show Keyboard Shortcuts', group: 'App', shortcut: '?', run: ctx.openShortcuts },
  ];
}

export function App() {
  const clientRef = useRef<GoodVibesClient | null>(null);
  const clientUnsubRef = useRef<(() => void) | null>(null);
  const prevApprovalsRef = useRef<number>(0);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const manualRemoteOverrideRef = useRef<boolean>(false);
  const reconciledPushRef = useRef<boolean>(false);
  const deepLinkSeqRef = useRef<number>(1);

  const [state, setState] = useState<ClientRuntimeState>(createInitialClientState);
  const [destination, setDestination] = useState<Destination>(readHashDestination);
  const [placesInitialTab, setPlacesInitialTab] = useState<TabDeepLinkRequest<'mcp' | 'phone'> | undefined>(() => {
    const rawHash = typeof window !== 'undefined' ? window.location.hash : '';
    return normalizeDeepLinkPath(rawHash).split('?')[0] === 'phone' ? { tab: 'phone', seq: 1 } : undefined;
  });
  const [workInitialTab, setWorkInitialTab] = useState<TabDeepLinkRequest<WorkSubTab> | undefined>(undefined);
  const [focusApprovalId, setFocusApprovalId] = useState<string | undefined>(undefined);
  const [pendingApprovalAction, setPendingApprovalAction] = useState<PendingApprovalDeepLink | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(undefined);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => !isMobileViewport(960));
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(() => !isMobileViewport(960));
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('fleet');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('harnesses');
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingPair, setPendingPair] = useState<{ readonly code: string; readonly daemonUrl?: string; readonly crossOriginWarning?: boolean } | null>(() => consumePairingFragment());
  const [blockedExternalNotice, setBlockedExternalNotice] = useState<ResolvedDaemonConnection['blockedExternalWs']>(undefined);
  const [discoveryPending, setDiscoveryPending] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [newProjectPath, setNewProjectPath] = useState('');
  const [selectedProjectId, setSelectedProjectId] = useState<string>('all');
  const [filterText, setFilterText] = useState('');
  const [showArchived, setShowArchived] = useState(false);
  const [pinnedIds, setPinnedIds] = useState<string[]>(() => {
    try { return JSON.parse(safeGetLocalStorage('gv_pinned_sessions') ?? '[]') as string[]; } catch { return []; }
  });
  const [archivedIds, setArchivedIds] = useState<string[]>(() => {
    try { return JSON.parse(safeGetLocalStorage('gv_archived_sessions') ?? '[]') as string[]; } catch { return []; }
  });
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [confirmYoloPending, setConfirmYoloPending] = useState<null | 'autonomy' | 'permission-mode'>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  // Persisted UI preferences
  const [theme, setTheme] = useState<UiTheme>(() => (safeGetLocalStorage('gv_theme') as UiTheme) || 'dark');
  const [density, setDensity] = useState<UiDensity>(() => (safeGetLocalStorage('gv_density') as UiDensity) || 'comfortable');
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => safeGetLocalStorage('gv_reduced_motion') === '1');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');

  const togglePin = (id: string): void => {
    setPinnedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [id, ...prev];
      safeSetLocalStorage('gv_pinned_sessions', JSON.stringify(next));
      return next;
    });
  };

  const toggleArchive = (id: string): void => {
    setArchivedIds((prev) => {
      const next = prev.includes(id) ? prev.filter((x) => x !== id) : [id, ...prev];
      safeSetLocalStorage('gv_archived_sessions', JSON.stringify(next));
      return next;
    });
  };

  const dismissToast = useCallback((id: string) => {
    const t = toastTimersRef.current.get(id);
    if (t !== undefined) {
      clearTimeout(t);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const notify = useCallback((message: string, tone: 'info' | 'success' | 'error' = 'info') => {
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, message, tone }]);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3500);
    toastTimersRef.current.set(id, timer);
  }, []);

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  // Apply theme, density, and reduced-motion attributes on document root (and track OS changes for 'auto')
  useEffect(() => {
    const applyTheme = (): void => {
      const resolvedTheme =
        theme === 'auto'
          ? (window.matchMedia?.('(prefers-color-scheme: light)').matches ? 'light' : 'dark')
          : theme;
      document.documentElement.setAttribute('data-theme', resolvedTheme);
    };
    applyTheme();
    document.documentElement.setAttribute('data-density', density);
    document.documentElement.setAttribute('data-reduced-motion', reducedMotion ? 'true' : 'false');
    safeSetLocalStorage('gv_theme', theme);
    safeSetLocalStorage('gv_density', density);
    safeSetLocalStorage('gv_reduced_motion', reducedMotion ? '1' : '0');

    if (theme === 'auto' && typeof window.matchMedia === 'function') {
      const mql = window.matchMedia('(prefers-color-scheme: light)');
      const onChange = (): void => applyTheme();
      if (typeof mql.addEventListener === 'function') {
        mql.addEventListener('change', onChange);
        return () => mql.removeEventListener('change', onChange);
      }
    }
    return undefined;
  }, [theme, density, reducedMotion]);

  // Sync destination with URL hash using pushState so browser Back/Forward works
  const navigate = useCallback((dest: Destination) => {
    setDestination(dest);
    if (dest === 'work') {
      setWorkInitialTab(undefined);
      setFocusApprovalId(undefined);
    } else if (dest === 'places') {
      setPlacesInitialTab(undefined);
    }
    if (isMobileViewport(960)) {
      setSidebarOpen(false);
    }
    const targetHash = `#/${dest}`;
    if (window.location.hash !== targetHash) {
      try {
        window.history.pushState(null, '', targetHash);
      } catch {
        window.location.hash = targetHash;
      }
    }
  }, []);

  const toggleSidebar = useCallback(() => {
    setSidebarOpen((v) => {
      const next = !v;
      if (next && isMobileViewport(960)) setInspectorOpen(false);
      return next;
    });
  }, []);

  const toggleInspector = useCallback(() => {
    setInspectorOpen((v) => {
      const next = !v;
      if (next && isMobileViewport(960)) setSidebarOpen(false);
      return next;
    });
  }, []);

  const openInspector = useCallback((tab?: InspectorTab) => {
    if (tab) setInspectorTab(tab);
    if (isMobileViewport(960)) setSidebarOpen(false);
    setInspectorOpen(true);
  }, []);

  const openSettingsTab = useCallback((tab?: SettingsSection) => {
    if (tab) setSettingsSection(tab);
    if (isMobileViewport(960)) setSidebarOpen(false);
    setSettingsOpen(true);
  }, []);

  const openPhoneNode = useCallback(() => {
    const seq = ++deepLinkSeqRef.current;
    setPlacesInitialTab({ tab: 'phone', seq });
    setDestination('places');
    if (isMobileViewport(960)) setSidebarOpen(false);
    if (window.location.hash !== '#/phone') {
      try {
        window.history.pushState(null, '', '#/phone');
      } catch {
        window.location.hash = '#/phone';
      }
    }
  }, []);

  // Apply cold-start / runtime `goodvibes://` deep links, Back/Forward history, and SW notification routing
  useEffect(() => {
    let cancelled = false;
    const applyDeepLinkHash = (rawHash: string): void => {
      const stripped = normalizeDeepLinkPath(rawHash);
      if (!stripped) return;
      const [cleanPath, queryStr] = stripped.split('?');
      const clean = (cleanPath ?? '').trim();
      const params = new URLSearchParams(queryStr ?? '');
      if (clean === 'settings') {
        openSettingsTab('harnesses');
        return;
      }
      if (clean.startsWith('session/')) {
        const sid = clean.slice('session/'.length);
        if (sid) {
          setActiveSessionId(sid);
          setDestination('chat');
          if (isMobileViewport(960)) setSidebarOpen(false);
        }
        return;
      }
      if (clean === 'phone') {
        const seq = ++deepLinkSeqRef.current;
        setPlacesInitialTab({ tab: 'phone', seq });
        setDestination('places');
        if (isMobileViewport(960)) setSidebarOpen(false);
        return;
      }
      if (clean === 'work') {
        setDestination('work');
        if (isMobileViewport(960)) setSidebarOpen(false);
        const parsed = parseWorkApprovalParams(params);
        if (parsed.initialTab) {
          const seq = ++deepLinkSeqRef.current;
          setWorkInitialTab({ tab: parsed.initialTab, seq });
        }
        if (parsed.pendingApproval) {
          setFocusApprovalId(parsed.pendingApproval.approvalId);
          if (parsed.pendingApproval.action === 'deny') {
            setPendingApprovalAction(parsed.pendingApproval);
          }
        }
        if (params.has('approvalId') || params.has('approvalAction')) {
          try {
            window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}#/work`);
          } catch {
            // Restricted history API
          }
        }
        return;
      }
      if (clean === 'chat') {
        const sid = params.get('sessionId');
        if (sid) setActiveSessionId(sid);
        if (params.get('fleetNode') || params.get('inspector') === 'fleet') {
          openInspector('fleet');
        }
        setDestination('chat');
        if (isMobileViewport(960)) setSidebarOpen(false);
        return;
      }
      if (clean === 'library' || clean === 'personal' || clean === 'places') {
        if (clean === 'places') setPlacesInitialTab(undefined);
        setDestination(clean);
        if (isMobileViewport(960)) setSidebarOpen(false);
      }
    };
    if (window.location.hash) {
      applyDeepLinkHash(window.location.hash);
    }
    void takePendingDeepLink().then((route) => {
      if (!cancelled && route) applyDeepLinkHash(route);
    });
    const onHashOrPop = (): void => applyDeepLinkHash(window.location.hash || '#/chat');
    const onDesktopDeepLink = (ev: Event): void => {
      const detail = (ev as CustomEvent<unknown>).detail;
      if (typeof detail === 'string' && detail) {
        applyDeepLinkHash(detail);
      }
    };
    window.addEventListener('hashchange', onHashOrPop);
    window.addEventListener('popstate', onHashOrPop);
    window.addEventListener('goodvibes:deep-link', onDesktopDeepLink);
    // Reconcile SW push subscription rotations & notification click deep-links globally across all routes
    const onSwMessage = (ev: MessageEvent): void => {
      const data = ev.data as {
        type?: string;
        route?: string;
        subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } } | null;
      } | null;
      if (data?.type === 'goodvibes-navigate' && typeof data.route === 'string') {
        applyDeepLinkHash(data.route);
        return;
      }
      if (data?.type === 'goodvibes-push-subscription-changed' && data.subscription?.endpoint && clientRef.current) {
        void syncPushSubscriptionChange(clientRef.current, data.subscription).catch(() => {});
      }
    };
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.addEventListener('message', onSwMessage);
    }
    return () => {
      cancelled = true;
      window.removeEventListener('hashchange', onHashOrPop);
      window.removeEventListener('popstate', onHashOrPop);
      window.removeEventListener('goodvibes:deep-link', onDesktopDeepLink);
      if ('serviceWorker' in navigator) {
        navigator.serviceWorker.removeEventListener('message', onSwMessage);
      }
    };
  }, [notify, openInspector, openSettingsTab]);

  // Execute queued notification approval 'deny' action once daemon connection is established
  useEffect(() => {
    if (!pendingApprovalAction || state.connection !== 'connected' || !clientRef.current) return;
    const queued = pendingApprovalAction;
    setPendingApprovalAction(null);
    if (queued.action === 'deny') {
      void clientRef.current
        .call('approval.resolve', { approvalId: queued.approvalId, approved: false })
        .then(() => notify('Denied approval from notification action', 'info'))
        .catch((err) => notify(errMsg(err), 'error'));
    }
  }, [pendingApprovalAction, state.connection, notify]);

  const connectClient = useCallback((wsUrl: string, token?: string) => {
    reconciledPushRef.current = false;
    clientUnsubRef.current?.();
    clientUnsubRef.current = null;
    clientRef.current?.disconnect();
    const client = new GoodVibesClient({ wsUrl, token, reconnect: true, transport: 'auto' });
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
      if (cfg.blockedExternalWs) {
        setBlockedExternalNotice(cfg.blockedExternalWs);
      }
      setDiscoveryPending(Boolean(cfg.discoveryPending));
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

  // Cold-boot / reconnect desktop daemon re-discovery: if local daemon boots slowly (>4s)
  // or rotates token on restart, keep polling discover_daemon until connected.
  useEffect(() => {
    if (!isTauriDesktop() || state.connection === 'connected' || manualRemoteOverrideRef.current || signedOut) {
      return undefined;
    }
    let cancelled = false;
    const poll = async (): Promise<void> => {
      const info = await discoverLocalDaemon();
      if (cancelled || !info?.wsUrl) return;
      setDiscoveryPending(false);
      connectClient(info.wsUrl, info.token);
    };
    const interval = setInterval(() => {
      void poll();
    }, discoveryPending ? 1000 : 2500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [connectClient, discoveryPending, signedOut, state.connection]);

  // Reconcile Web Push subscription on app startup / reconnect to heal offline endpoint rotations
  useEffect(() => {
    if (state.connection !== 'connected') {
      reconciledPushRef.current = false;
      return;
    }
    if (!clientRef.current || reconciledPushRef.current) return;
    reconciledPushRef.current = true;
    void reconcilePushSubscriptionOnOpen(clientRef.current).catch(() => {});
  }, [state.connection]);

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
    if (state.connection !== 'connected' || !clientRef.current) return undefined;
    let cancelled = false;
    void clientRef.current
      .call<{ value: unknown }>('settings.get', { key: 'model.reasoningEffort' })
      .then((res) => {
        if (cancelled) return;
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
    return () => {
      cancelled = true;
    };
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

  const handleAutonomyChange = useCallback(async (level: AutonomyLevel): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    try {
      await client.call('autonomy.set', { level });
      notify(`Autonomy level set to ${level === 'yolo' ? 'YOLO!' : level}`, 'success');
    } catch (err) {
      notify(errMsg(err), 'error');
    }
  }, [notify]);

  const requestAutonomyChange = useCallback((level: AutonomyLevel): void => {
    if (level === 'yolo' && state.autonomyLevel !== 'yolo') {
      setConfirmYoloPending('autonomy');
      return;
    }
    void handleAutonomyChange(level);
  }, [handleAutonomyChange, state.autonomyLevel]);

  const handlePermissionModeChange = useCallback(async (mode: PermissionMode): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    try {
      await client.call('permissions.setMode', { mode });
      notify(`Permission mode set to ${mode}`, 'success');
    } catch (err) {
      notify(errMsg(err), 'error');
    }
  }, [notify]);

  const requestPermissionModeChange = useCallback((mode: PermissionMode): void => {
    dispatchPermissionModeChange(mode, {
      currentMode: state.permissionMode,
      onConfirmYolo: () => setConfirmYoloPending('permission-mode'),
      onApply: handlePermissionModeChange,
    });
  }, [handlePermissionModeChange, state.permissionMode]);

  const handleSlashCommand = useCallback(async (raw: string): Promise<boolean> => {
    return executeAppSlashCommand(raw, {
      client: clientRef.current,
      activeSessionId,
      ensureSession,
      setActiveSessionId,
      handleNewChat,
      navigate,
      openInspector,
      openSettingsTab,
      requestAutonomyChange,
      requestPermissionModeChange,
      notify,
    });
  }, [activeSessionId, ensureSession, handleNewChat, navigate, notify, openInspector, openSettingsTab, requestAutonomyChange, requestPermissionModeChange]);

  // Global keyboard shortcuts (Ctrl/Cmd+K/P, Ctrl/Cmd+J, Alt+N, Ctrl/Cmd+B, Ctrl/Cmd+,, Esc, ?)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (signedOut) return;
      const target = e.target as HTMLElement | null;
      const inInput = target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.tagName === 'SELECT');
      if ((e.ctrlKey || e.metaKey) && (e.key.toLowerCase() === 'k' || e.key.toLowerCase() === 'p')) {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'j') {
        e.preventDefault();
        toggleInspector();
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
        toggleSidebar();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        setSettingsOpen((v) => {
          const next = !v;
          if (next && isMobileViewport(960)) setSidebarOpen(false);
          return next;
        });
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
  }, [activeSession?.status, activeSessionId, artifactsOpen, confirmDeleteId, handleNewChat, notify, paletteOpen, renamingSessionId, settingsOpen, shortcutsOpen, signedOut, toggleInspector, toggleSidebar]);

  const paletteActions: PaletteAction[] = useMemo(() => buildAppPaletteActions({
    activeSessionId,
    forkCurrentSession: () => {
      if (!activeSessionId) return;
      void clientRef.current?.call<SessionRecord>('session.fork', { sessionId: activeSessionId })
        .then((f) => { setActiveSessionId(f.id); notify('Forked active session', 'success'); })
        .catch((err) => notify(errMsg(err), 'error'));
    },
    handleNewChat: () => void handleNewChat(),
    toggleInspector,
    openArtifacts: () => setArtifactsOpen(true),
    requestAutonomyChange,
    requestPermissionModeChange,
    setTheme,
    navigate,
    openPhoneNode,
    openInspector,
    openSettingsTab,
    openShortcuts: () => setShortcutsOpen(true),
    notify,
  }), [activeSessionId, handleNewChat, navigate, notify, openInspector, openPhoneNode, openSettingsTab, requestAutonomyChange, requestPermissionModeChange, toggleInspector]);

  const handleReconnect = useCallback((wsUrl: string, token: string) => {
    const validated = validateDaemonWsUrl(wsUrl);
    if (!validated.ok) {
      notify(validated.error, 'error');
      return;
    }
    setSignedOut(false);
    setPendingPair(null);
    setBlockedExternalNotice(undefined);
    setActiveSessionId(undefined);
    setSelectedProjectId('all');
    setFocusApprovalId(undefined);
    setState(createInitialClientState());
    clearPersistedTurnFailures();
    manualRemoteOverrideRef.current = !validated.isLoopback;
    safeSetSessionStorage('gv_ws_url', validated.wsUrl);
    if (token) safeSetSessionStorage('gv_ws_token', token);
    else safeRemoveSessionStorage('gv_ws_token');
    connectClient(validated.wsUrl, token || undefined);
  }, [connectClient, notify]);

  const handleSignOut = useCallback(() => {
    performSignOutReset({
      detachClient: () => {
        clientUnsubRef.current?.();
        clientUnsubRef.current = null;
        const prevClient = clientRef.current;
        clientRef.current = null;
        prevApprovalsRef.current = 0;
        reconciledPushRef.current = false;
        return prevClient;
      },
      resetUiState: () => {
        setSignedOut(true);
        setSettingsOpen(false);
        setInspectorOpen(false);
        setArtifactsOpen(false);
        setPaletteOpen(false);
        setShortcutsOpen(false);
        setConfirmDeleteId(null);
        setConfirmYoloPending(null);
        setRenamingSessionId(null);
        setActiveSessionId(undefined);
        setSelectedProjectId('all');
        setFilterText('');
        setPlacesInitialTab(undefined);
        setWorkInitialTab(undefined);
        setFocusApprovalId(undefined);
        setPendingApprovalAction(null);
        setState(createInitialClientState());
      },
      onLogoutDone: () => {
        notify('Signed out and revoked browser session', 'info');
      },
    });
  }, [notify]);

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

  if (signedOut) {
    return (
      <ErrorBoundary>
        <SignedOutGate
          connection={state.connection}
          lastError={state.lastError}
          initialPairCode={pendingPair?.code}
          initialDaemonUrl={pendingPair?.daemonUrl}
          crossOriginWarning={pendingPair?.crossOriginWarning}
          blockedExternalNotice={blockedExternalNotice}
          onDismissBlockedExternal={() => setBlockedExternalNotice(undefined)}
          onReconnect={handleReconnect}
        />
        <ToastStack toasts={toasts} onDismiss={dismissToast} />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <div className={`gv-shell ${sidebarOpen ? '' : 'sidebar-collapsed'}`}>
        {(sidebarOpen || inspectorOpen) && (
          <button
            type="button"
            className="gv-mobile-backdrop"
            aria-label="Close navigation drawer"
            onClick={() => {
              setSidebarOpen(false);
              setInspectorOpen(false);
            }}
          />
        )}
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
              <button type="button" className="gv-nav-item" onClick={() => openSettingsTab()}>
                <span className="gv-row"><Settings size={15} /> Settings &amp; Harnesses</span>
                <kbd className="gv-kbd">Ctrl+,</kbd>
              </button>
            </div>
          </aside>
        )}

        <main className="gv-main">
          <header className="gv-topbar">
            <div className="gv-topbar-group">
              <button type="button" className="gv-icon-btn" title="Toggle sidebar (Ctrl+B)" onClick={toggleSidebar}>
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
              <AutonomySlider
                value={state.autonomyLevel}
                variant="compact"
                disabled={state.connection !== 'connected'}
                onChange={handleAutonomyChange}
              />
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
                onClick={() => openInspector('fleet')}
              >
                Fleet {activeFleetCount > 0 ? `· ${activeFleetCount}` : ''}
              </button>
              {isTauriDesktop() && (
                <button type="button" className="gv-icon-btn" title="Open new window" onClick={() => void openNewDesktopWindow(`#/${destination}`)}>
                  <SquarePlus size={15} />
                </button>
              )}
              <button type="button" className="gv-icon-btn" title="Toggle Developer Cockpit" onClick={toggleInspector}>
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
            blockedExternalNotice={blockedExternalNotice}
            onDismissBlockedExternal={() => setBlockedExternalNotice(undefined)}
            onReconnect={handleReconnect}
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
              onOpenSettings={(section) => openSettingsTab(section ?? 'harnesses')}
              onOpenInspectorTab={(tab) => openInspector(tab)}
            />
          )}

          {destination === 'work' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Work…</div>}>
              <WorkView
                client={clientRef.current}
                state={state}
                activeProjectId={activeProject?.id}
                activeCwd={activeCwd}
                initialTab={workInitialTab}
                focusApprovalId={focusApprovalId}
                onSelectSession={(id) => { setActiveSessionId(id); navigate('chat'); }}
                onNotify={notify}
              />
            </Suspense>
          )}

          {destination === 'library' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Library…</div>}>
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
            </Suspense>
          )}

          {destination === 'personal' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Personal…</div>}>
              <PersonalView client={clientRef.current} state={state} onNotify={notify} />
            </Suspense>
          )}

          {destination === 'places' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Places…</div>}>
              <PlacesView client={clientRef.current} state={state} activeCwd={activeCwd} initialTab={placesInitialTab} onNotify={notify} />
            </Suspense>
          )}
        </main>

        {inspectorOpen && clientRef.current && (
          <Suspense fallback={<aside className="gv-inspector"><div className="gv-lazy-fallback">Loading Cockpit…</div></aside>}>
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
          </Suspense>
        )}
      </div>

      {settingsOpen && (
        <Suspense fallback={null}>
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
            onOpenPhoneNode={openPhoneNode}
            onSignOut={handleSignOut}
          />
        </Suspense>
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        client={clientRef.current}
        actions={paletteActions}
        recentSessions={recentSessions}
        onSelectSession={(id) => { setActiveSessionId(id); navigate('chat'); }}
      />

      {artifactsOpen && (
        <Suspense fallback={null}>
          <ArtifactsPanel
            open={artifactsOpen}
            messages={activeSessionId ? (state.messagesBySession[activeSessionId] ?? []) : []}
            onClose={() => setArtifactsOpen(false)}
            onNotify={notify}
          />
        </Suspense>
      )}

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

      <ConfirmDialog
        open={confirmYoloPending !== null}
        title={confirmYoloPending === 'permission-mode' ? 'Enable YOLO! Permission Mode?' : 'Enable YOLO! Autonomy Mode?'}
        message="YOLO! auto-approves tool execution without asking, keeping only your hard Never-Run rails, OS sandboxing, and payment-card containment active. Continue?"
        confirmLabel="Enable YOLO!"
        danger
        onCancel={() => setConfirmYoloPending(null)}
        onConfirm={() => {
          const target = confirmYoloPending;
          setConfirmYoloPending(null);
          if (target === 'permission-mode') {
            void handlePermissionModeChange('yolo');
          } else {
            void handleAutonomyChange('yolo');
          }
        }}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </ErrorBoundary>
  );
}
