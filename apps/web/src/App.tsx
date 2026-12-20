import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  FileCode2,
  PanelLeft,
  PanelRight,
  Search,
  SquarePlus,
} from 'lucide-react';
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import type {
  AutonomyLevel,
  PermissionMode,
  ReasoningEffort,
  SessionRecord,
} from '@goodvibes/contracts';
import { AutonomySlider } from './components/AutonomySlider.tsx';
import { ChatView } from './components/ChatView.tsx';
import type { InspectorTab } from './components/InspectorPanels.tsx';
import {
  CommandPalette,
  ConfirmDialog,
  ConnectionGate,
  ErrorBoundary,
  PluginPromptModal,
  ShortcutsModal,
  StepUpVerificationModal,
  ToastStack,
  type PaletteAction,
  type PluginPromptItem,
  type ToastItem,
} from './components/Overlays.tsx';
import type { SettingsSection, UiDensity, UiTheme } from './components/SettingsModal.tsx';
import {
  consumePairingFragment,
  isTauriDesktop,
  openNewDesktopWindow,
  sendDesktopNotification,
  type ResolvedDaemonConnection,
} from './lib/desktop-bridge.ts';
import { evaluateAppGlobalShortcut, isEditableKeyTarget } from './lib/keyboard-shortcut-guards.ts';
import { hasOpenModal } from './lib/modal-portal.ts';
import { dispatchPermissionModeChange } from './lib/permission-mode-guard.ts';
import { resolvePushHostScope } from './lib/push-client.ts';
import { errMsg } from './lib/rpc-helpers.ts';
import {
  isMobileViewport,
  safeGetLocalStorage,
  safeSetLocalStorage,
} from './lib/safe-browser.ts';
import {
  isStepUpCancelledError,
  submitConnectionStepUpAssertion,
} from './lib/step-up-rpc.ts';
import {
  normalizeDeepLinkPath,
  type TabDeepLinkRequest,
  type WorkSubTab,
} from './lib/work-deeplink.ts';
import { AppSidebar } from './app/AppSidebar.tsx';
import {
  SignedOutGate,
  performSignOutReset,
  type SignOutResetHooks,
  type SignedOutGateProps,
} from './app/SignedOutGate.tsx';
import {
  buildAppPaletteActions,
  executeAppSlashCommand,
  type AppPaletteContext,
  type AppSlashCommandContext,
} from './app/commands-and-palette.ts';
import {
  buildClientRoutes,
  buildClusterMembershipNodes,
  normalizeHttpBaseUrl,
  readHashDestination,
  resolveClusterPeerEnvironmentId,
  resolvePreviewTunnelUrl,
  type Destination,
} from './app/routes-and-cluster.ts';
import {
  useClientPool,
  type PendingPairInfo,
} from './app/useClientPool.ts';
import {
  useDeepLinks,
  type ConfirmDenyApprovalState,
  type PendingApprovalActionState,
} from './app/useDeepLinks.ts';
import {
  performWebAuthnStepUpAssertion,
  useStepUpQueue,
  type WebAuthnStepUpRequest,
} from './app/useStepUpQueue.ts';

export {
  SignedOutGate,
  buildAppPaletteActions,
  buildClientRoutes,
  buildClusterMembershipNodes,
  executeAppSlashCommand,
  normalizeHttpBaseUrl,
  performSignOutReset,
  performWebAuthnStepUpAssertion,
  resolveClusterPeerEnvironmentId,
  resolvePreviewTunnelUrl,
  type AppPaletteContext,
  type AppSlashCommandContext,
  type SignOutResetHooks,
  type SignedOutGateProps,
  type WebAuthnStepUpRequest,
};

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

export function App() {
  const rawClientRef = useRef<GoodVibesClient | null>(null);
  const clientRef = useRef<GoodVibesClient | null>(null);
  const activeEnvIdRef = useRef<string>('default');
  const hostEpochRef = useRef<number>(1);
  const prevApprovalsRef = useRef<number>(0);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const deepLinkSeqRef = useRef<number>(1);
  const initialPairPendingRef = useRef<boolean>(false);
  const recentlyCreatedSessionRef = useRef<{ readonly id: string; readonly hostEpoch: number } | null>(null);
  const accountFooterRef = useRef<HTMLDivElement | null>(null);

  const [activeEnvId, setActiveEnvId] = useState<string>('default');
  const [hostEpoch, setHostEpoch] = useState<number>(1);
  const [activeClientState, setActiveClientState] = useState<GoodVibesClient | null>(null);
  const [destination, setDestination] = useState<Destination>(readHashDestination);
  const [placesInitialTab, setPlacesInitialTab] = useState<TabDeepLinkRequest<'mcp' | 'phone'> | undefined>(() => {
    const rawHash = typeof window !== 'undefined' ? window.location.hash : '';
    return normalizeDeepLinkPath(rawHash).split('?')[0] === 'phone' ? { tab: 'phone', seq: 1 } : undefined;
  });
  const [workInitialTab, setWorkInitialTab] = useState<TabDeepLinkRequest<WorkSubTab> | undefined>(undefined);
  const [focusApprovalId, setFocusApprovalId] = useState<string | undefined>(undefined);
  const [pendingApprovalAction, setPendingApprovalAction] = useState<PendingApprovalActionState | null>(null);
  const [confirmDenyApproval, setConfirmDenyApproval] = useState<ConfirmDenyApprovalState | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<string | undefined>(undefined);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => !isMobileViewport(900));
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() => isMobileViewport(900));
  const [inspectorOpen, setInspectorOpen] = useState<boolean>(false);
  const [accountMenuOpen, setAccountMenuOpen] = useState<boolean>(false);
  const [showFilterInput, setShowFilterInput] = useState<boolean>(false);
  const [lastBaseTheme, setLastBaseTheme] = useState<'dark' | 'light' | 'auto'>(() => {
    const saved = safeGetLocalStorage('gv_theme') as UiTheme | null;
    return saved === 'light' || saved === 'auto' ? saved : 'dark';
  });
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('fleet');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('harnesses');
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingPair, setPendingPair] = useState<PendingPairInfo | null>(() => {
    const parsed = consumePairingFragment();
    initialPairPendingRef.current = Boolean(parsed);
    return parsed;
  });
  const [blockedExternalNotice, setBlockedExternalNotice] = useState<ResolvedDaemonConnection['blockedExternalWs']>(undefined);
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
  const [pluginPromptQueue, setPluginPromptQueue] = useState<readonly PluginPromptItem[]>([]);

  // Persisted UI preferences
  const [theme, setTheme] = useState<UiTheme>(() => (safeGetLocalStorage('gv_theme') as UiTheme) || 'dark');
  const [density, setDensity] = useState<UiDensity>(() => (safeGetLocalStorage('gv_density') as UiDensity) || 'comfortable');
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => safeGetLocalStorage('gv_reduced_motion') === '1');
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>('medium');

  const hostMountKey = `${activeEnvId}:${hostEpoch}`;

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

  const {
    callWithStepUp,
    requestGlobalStepUpAssertion,
    cancelAllGlobalStepUps,
    activeGlobalStepUp,
    activeGlobalStepUpMatchesHost,
    activeStepUpPrompt,
    handleActiveStepUpVerified,
    handleActiveStepUpCancel,
  } = useStepUpQueue({
    activeClientState,
    rawClientRef,
    activeEnvIdRef,
    hostEpochRef,
    activeEnvId,
    hostEpoch,
  });

  const onConnectResetUi = useCallback((opts: {
    readonly isInitialBootstrapConnect: boolean;
    readonly nextEpoch: number;
  }): void => {
    setConfirmDeleteId(null);
    setConfirmYoloPending(null);
    setConfirmDenyApproval((prev) => {
      if (opts.isInitialBootstrapConnect && prev?.preConnect) {
        return {
          ...prev,
          hostEpoch: opts.nextEpoch,
          preConnect: false,
        };
      }
      return null;
    });
    setReasoningEffort('medium');
    setRenamingSessionId(null);
    setRenameText('');
  }, []);

  const onReconnectResetUi = useCallback((): void => {
    setConfirmDeleteId(null);
    setConfirmYoloPending(null);
    setRenamingSessionId(null);
    setRenameText('');
    setActiveSessionId(undefined);
    setSelectedProjectId('all');
    setFocusApprovalId(undefined);
    setPendingApprovalAction(null);
  }, []);

  const onSwitchEnvironmentResetUi = useCallback((): void => {
    setConfirmDeleteId(null);
    setConfirmYoloPending(null);
    setConfirmDenyApproval(null);
    setReasoningEffort('medium');
    setRenamingSessionId(null);
    setRenameText('');
    setActiveSessionId(undefined);
    setSelectedProjectId('all');
    setFocusApprovalId(undefined);
    setPendingApprovalAction(null);
  }, []);

  const onSignOutResetUi = useCallback((): void => {
    setSettingsOpen(false);
    setInspectorOpen(false);
    setArtifactsOpen(false);
    setPaletteOpen(false);
    setShortcutsOpen(false);
    setConfirmDeleteId(null);
    setConfirmYoloPending(null);
    setConfirmDenyApproval(null);
    setReasoningEffort('medium');
    setRenamingSessionId(null);
    setActiveSessionId(undefined);
    setSelectedProjectId('all');
    setFilterText('');
    setPlacesInitialTab(undefined);
    setWorkInitialTab(undefined);
    setFocusApprovalId(undefined);
    setPendingApprovalAction(null);
  }, []);

  const {
    state,
    poolEnvironments,
    poolRef,
    signedOut,
    activePhoneExecutor,
    syncClusterRoutesToPool,
    handleReconnect,
    handleReconnectRelay,
    handleSwitchPoolEnvironment,
    handleConnectClusterRoute,
    handleDisconnectPoolEnvironment,
    handleSignOut,
  } = useClientPool({
    rawClientRef,
    clientRef,
    activeEnvIdRef,
    hostEpochRef,
    activeClientState,
    setActiveClientState,
    activeEnvId,
    setActiveEnvId,
    setHostEpoch,
    recentlyCreatedSessionRef,
    prevApprovalsRef,
    initialPairPendingRef,
    pendingPair,
    setPendingPair,
    setBlockedExternalNotice,
    setPluginPromptQueue,
    requestGlobalStepUpAssertion,
    cancelAllGlobalStepUps,
    notify,
    onConnectResetUi,
    onReconnectResetUi,
    onSwitchEnvironmentResetUi,
    onSignOutResetUi,
  });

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

  useEffect(() => {
    const timers = toastTimersRef.current;
    return () => {
      for (const timer of timers.values()) clearTimeout(timer);
      timers.clear();
    };
  }, []);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onResize = (): void => {
      setIsNarrowViewport(isMobileViewport(900));
    };
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  useEffect(() => {
    if (!accountMenuOpen) return undefined;
    const onPointerDown = (ev: MouseEvent): void => {
      if (accountFooterRef.current && !accountFooterRef.current.contains(ev.target as Node)) {
        setAccountMenuOpen(false);
      }
    };
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') {
        if (ev.defaultPrevented || hasOpenModal()) return;
        ev.preventDefault();
        ev.stopImmediatePropagation();
        setAccountMenuOpen(false);
      }
    };
    document.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [accountMenuOpen]);

  const handleSelectTheme = useCallback((next: UiTheme): void => {
    if (next !== 'neon') {
      setLastBaseTheme(next);
    }
    setTheme(next);
  }, []);

  const toggleNeonTheme = useCallback((): void => {
    setTheme((prev) => (prev === 'neon' ? lastBaseTheme : 'neon'));
  }, [lastBaseTheme]);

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

  useDeepLinks({
    rawClientRef,
    clientRef,
    poolRef,
    activeEnvIdRef,
    hostEpochRef,
    deepLinkSeqRef,
    connection: state.connection,
    pendingApprovalAction,
    setPendingApprovalAction,
    setConfirmDenyApproval,
    setDestination,
    setActiveSessionId,
    setSidebarOpen,
    setPlacesInitialTab,
    setWorkInitialTab,
    setFocusApprovalId,
    openInspector,
    openSettingsTab,
    callWithStepUp,
    notify,
  });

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
    const pendingCreated = recentlyCreatedSessionRef.current;
    if (
      pendingCreated
      && (
        pendingCreated.hostEpoch !== hostEpochRef.current
        || state.sessions.some((s) => s.id === pendingCreated.id)
        || state.deletedAtCursorBySession?.[pendingCreated.id] !== undefined
      )
    ) {
      recentlyCreatedSessionRef.current = null;
    }
    if (!activeSessionId && state.sessions.length > 0) {
      setActiveSessionId(state.sessions[0]!.id);
      return;
    }
    if (!activeSessionId || state.connection !== 'connected') return;
    const existsInSessions = state.sessions.some((s) => s.id === activeSessionId);
    if (existsInSessions) return;
    const explicitlyDeleted = state.deletedAtCursorBySession?.[activeSessionId] !== undefined;
    const isFreshlyCreated =
      !explicitlyDeleted
      && recentlyCreatedSessionRef.current?.id === activeSessionId
      && recentlyCreatedSessionRef.current.hostEpoch === hostEpochRef.current;
    if (isFreshlyCreated) return;
    const isAuthoritativeSnapshot =
      explicitlyDeleted
      || state.sessions.length > 0
      || state.projects.length > 0
      || state.drivers.length > 0
      || state.cursor > 0;
    if (isAuthoritativeSnapshot) {
      setActiveSessionId(state.sessions[0]?.id);
    }
  }, [activeSessionId, state.connection, state.cursor, state.deletedAtCursorBySession, state.drivers.length, state.projects.length, state.sessions]);

  useEffect(() => {
    const activeClient = activeClientState ?? clientRef.current;
    setReasoningEffort('medium');
    if (state.connection !== 'connected' || !activeClient) return undefined;
    let cancelled = false;
    const reqEpoch = hostEpochRef.current;
    void activeClient
      .call<{ value: unknown }>('settings.get', { key: 'model.reasoningEffort' })
      .then((res) => {
        if (cancelled || hostEpochRef.current !== reqEpoch) return;
        if (
          res?.value === 'none'
          || res?.value === 'low'
          || res?.value === 'medium'
          || res?.value === 'high'
          || res?.value === 'max'
        ) {
          setReasoningEffort(res.value);
        } else {
          setReasoningEffort('medium');
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeClientState, activeEnvId, state.connection]);

  useEffect(() => {
    const activeClient = activeClientState ?? clientRef.current;
    if (activeSessionId && state.connection === 'connected' && activeClient) {
      const reqEpoch = hostEpochRef.current;
      const targetSid = activeSessionId;
      void activeClient.loadSessionDetail(targetSid).catch((err) => {
        if (
          hostEpochRef.current === reqEpoch
          && /not found|unknown session|does not exist/i.test(errMsg(err))
        ) {
          setActiveSessionId((prev) => (prev === targetSid ? undefined : prev));
        }
      });
    }
  }, [activeClientState, activeEnvId, activeSessionId, state.connection]);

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
    const hasLiveActiveSession = Boolean(
      activeSessionId
      && (
        state.sessions.some((s) => s.id === activeSessionId)
        || (
          recentlyCreatedSessionRef.current?.id === activeSessionId
          && recentlyCreatedSessionRef.current.hostEpoch === hostEpochRef.current
          && state.deletedAtCursorBySession?.[activeSessionId] === undefined
        )
      ),
    );
    if (activeSessionId && hasLiveActiveSession) return activeSessionId;
    const reqEpoch = hostEpochRef.current;
    try {
      let projectId = state.projects[0]?.id;
      if (!projectId) {
        const p = await callWithStepUp<{ id: string }>('project.upsert', { name: 'Workspace', path: newProjectPath.trim() || '.' });
        if (hostEpochRef.current !== reqEpoch || clientRef.current !== client) return undefined;
        projectId = p.id;
      }
      const created = await callWithStepUp<SessionRecord>('session.create', {
        projectId,
        title: 'New chat',
        driverId: state.defaultDriver,
      });
      if (hostEpochRef.current !== reqEpoch || clientRef.current !== client) return undefined;
      recentlyCreatedSessionRef.current = { id: created.id, hostEpoch: reqEpoch };
      setActiveSessionId(created.id);
      return created.id;
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
      return undefined;
    }
  }, [activeSessionId, callWithStepUp, newProjectPath, notify, state.defaultDriver, state.deletedAtCursorBySession, state.projects, state.sessions]);

  const handleNewChat = useCallback(async (): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    const reqEpoch = hostEpochRef.current;
    try {
      let projectId = activeProject?.id;
      if (!projectId) {
        const p = await callWithStepUp<{ id: string }>('project.upsert', { name: 'Workspace', path: '.' });
        if (hostEpochRef.current !== reqEpoch || clientRef.current !== client) return;
        projectId = p.id;
      }
      const created = await callWithStepUp<SessionRecord>('session.create', {
        projectId,
        title: 'New chat',
        driverId: state.defaultDriver,
      });
      if (hostEpochRef.current !== reqEpoch || clientRef.current !== client) return;
      recentlyCreatedSessionRef.current = { id: created.id, hostEpoch: reqEpoch };
      setActiveSessionId(created.id);
      navigate('chat');
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [activeProject?.id, callWithStepUp, navigate, notify, state.defaultDriver]);

  const handleAutonomyChange = useCallback(async (level: AutonomyLevel): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    const reqEpoch = hostEpochRef.current;
    try {
      await callWithStepUp('autonomy.set', { level });
      if (hostEpochRef.current === reqEpoch && clientRef.current === client) {
        notify(`Autonomy level set to ${level === 'yolo' ? 'YOLO!' : level}`, 'success');
      }
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [callWithStepUp, notify]);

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
    const reqEpoch = hostEpochRef.current;
    try {
      await callWithStepUp('permissions.setMode', { mode });
      if (hostEpochRef.current === reqEpoch && clientRef.current === client) {
        notify(`Permission mode set to ${mode}`, 'success');
      }
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [callWithStepUp, notify]);

  const requestPermissionModeChange = useCallback((mode: PermissionMode): void => {
    dispatchPermissionModeChange(mode, {
      currentMode: state.permissionMode,
      onConfirmYolo: () => setConfirmYoloPending('permission-mode'),
      onApply: handlePermissionModeChange,
    });
  }, [handlePermissionModeChange, state.permissionMode]);

  const selectSession = useCallback((id: string, opts?: { readonly freshlyCreated?: boolean | undefined }) => {
    if (opts?.freshlyCreated) {
      recentlyCreatedSessionRef.current = { id, hostEpoch: hostEpochRef.current };
    }
    setActiveSessionId(id);
  }, []);

  const handleSlashCommand = useCallback(async (raw: string): Promise<boolean> => {
    return executeAppSlashCommand(raw, {
      client: clientRef.current,
      callRpc: callWithStepUp,
      activeSessionId,
      activeCwd,
      ensureSession,
      setActiveSessionId: selectSession,
      handleNewChat,
      navigate,
      openInspector,
      openSettingsTab,
      requestAutonomyChange,
      requestPermissionModeChange,
      notify,
    });
  }, [activeCwd, activeSessionId, callWithStepUp, ensureSession, handleNewChat, navigate, notify, openInspector, openSettingsTab, requestAutonomyChange, requestPermissionModeChange, selectSession]);

  // Global keyboard shortcuts (Ctrl/Cmd+K/P, Ctrl/Cmd+J, Alt+N, Ctrl/Cmd+B, Ctrl/Cmd+,, Esc, ?)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (signedOut || e.defaultPrevented) return;
      if (hasOpenModal()) return;
      const inInput = isEditableKeyTarget(e.target);
      const action = evaluateAppGlobalShortcut({
        key: e.key,
        ctrlKey: e.ctrlKey,
        metaKey: e.metaKey,
        altKey: e.altKey,
        shiftKey: e.shiftKey,
        defaultPrevented: e.defaultPrevented,
        signedOut,
        modalOpen: hasOpenModal(),
        target: e.target,
        doc: typeof document !== 'undefined' ? document : null,
      });
      if (action === 'palette') {
        e.preventDefault();
        setPaletteOpen((v) => !v);
        return;
      }
      if (action === 'inspector') {
        e.preventDefault();
        toggleInspector();
        return;
      }
      if (action === 'new_chat') {
        e.preventDefault();
        void handleNewChat();
        return;
      }
      if (action === 'artifacts') {
        e.preventDefault();
        setArtifactsOpen((v) => !v);
        return;
      }
      if (action === 'sidebar') {
        e.preventDefault();
        toggleSidebar();
        return;
      }
      if (action === 'settings') {
        e.preventDefault();
        setSettingsOpen((v) => {
          const next = !v;
          if (next && isMobileViewport(960)) setSidebarOpen(false);
          return next;
        });
        return;
      }
      if (action === 'shortcuts') {
        e.preventDefault();
        setShortcutsOpen((v) => !v);
        return;
      }
      if (action === 'escape') {
        if (e.defaultPrevented) return;
        if (hasOpenModal()) return;
        if (accountMenuOpen) { setAccountMenuOpen(false); return; }
        // All modals handle Escape in capture phase via `isTopmostModal(dialogRef.current)`
        // against the live modal stack; never dismiss background modals in a static order here.
        if (
          confirmDeleteId !== null
          || confirmYoloPending !== null
          || confirmDenyApproval !== null
          || paletteOpen
          || artifactsOpen
          || settingsOpen
          || shortcutsOpen
          || pluginPromptQueue.length > 0
          || activeStepUpPrompt !== null
        ) {
          return;
        }
        if (renamingSessionId !== null || inInput) return;
        if (document.querySelector('[role="dialog"], [role="alertdialog"], [aria-modal="true"], .gv-modal-backdrop')) return;
        if (destination === 'chat' && activeSession?.status === 'running' && activeSessionId) {
          void callWithStepUp('turn.cancel', { sessionId: activeSessionId }).catch((err) => {
            if (!isStepUpCancelledError(err)) notify(errMsg(err), 'error');
          });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [accountMenuOpen, activeSession?.status, activeSessionId, activeStepUpPrompt, artifactsOpen, callWithStepUp, confirmDeleteId, confirmDenyApproval, confirmYoloPending, destination, handleNewChat, notify, paletteOpen, pluginPromptQueue.length, renamingSessionId, settingsOpen, shortcutsOpen, signedOut, toggleInspector, toggleSidebar]);

  const paletteActions: PaletteAction[] = useMemo(() => buildAppPaletteActions({
    activeSessionId,
    forkCurrentSession: () => {
      if (!activeSessionId) return;
      const reqEpoch = hostEpochRef.current;
      void callWithStepUp<SessionRecord>('session.fork', { sessionId: activeSessionId })
        .then((f) => {
          if (hostEpochRef.current !== reqEpoch) return;
          recentlyCreatedSessionRef.current = { id: f.id, hostEpoch: reqEpoch };
          setActiveSessionId(f.id);
          notify('Forked active session', 'success');
        })
        .catch((err) => {
          if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
        });
    },
    handleNewChat: () => void handleNewChat(),
    toggleInspector,
    openArtifacts: () => setArtifactsOpen(true),
    requestAutonomyChange,
    requestPermissionModeChange,
    setTheme: handleSelectTheme,
    navigate,
    openPhoneNode,
    openInspector,
    openSettingsTab,
    openShortcuts: () => setShortcutsOpen(true),
    notify,
  }), [activeSessionId, callWithStepUp, handleNewChat, handleSelectTheme, navigate, notify, openInspector, openPhoneNode, openSettingsTab, requestAutonomyChange, requestPermissionModeChange, toggleInspector]);

  const handleAddProject = useCallback(async (): Promise<void> => {
    if (!newProjectPath.trim() || !clientRef.current) return;
    const reqEpoch = hostEpochRef.current;
    const segs = newProjectPath.trim().split('/').filter(Boolean);
    try {
      await callWithStepUp('project.upsert', {
        name: segs[segs.length - 1] ?? 'Repo',
        path: newProjectPath.trim(),
      });
      if (hostEpochRef.current !== reqEpoch) return;
      setNewProjectPath('');
      notify('Added workspace project', 'success');
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) {
        notify(err instanceof Error ? err.message : String(err), 'error');
      }
    }
  }, [callWithStepUp, newProjectPath, notify]);

  const handleCommitRename = useCallback(async (sessionId: string): Promise<void> => {
    const reqEpoch = hostEpochRef.current;
    const nextTitle = renameText.trim();
    try {
      await callWithStepUp('session.update', { sessionId, title: nextTitle });
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) {
        notify(errMsg(err), 'error');
      }
    }
    if (hostEpochRef.current === reqEpoch) {
      setRenamingSessionId((prev) => (prev === sessionId ? null : prev));
    }
  }, [callWithStepUp, notify, renameText]);

  const handleForkSession = useCallback(async (sessionId: string): Promise<void> => {
    const reqEpoch = hostEpochRef.current;
    try {
      const forked = await callWithStepUp<SessionRecord>('session.fork', { sessionId });
      if (hostEpochRef.current !== reqEpoch) return;
      if (forked) {
        recentlyCreatedSessionRef.current = { id: forked.id, hostEpoch: reqEpoch };
        setActiveSessionId(forked.id);
        navigate('chat');
      }
      notify('Forked chat', 'success');
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) {
        notify(errMsg(err), 'error');
      }
    }
  }, [callWithStepUp, navigate, notify]);

  const handleRespondPluginPrompt = useCallback(async (resp: {
    readonly promptId: string;
    readonly value?: string | boolean | undefined;
    readonly cancelled: boolean;
  }): Promise<void> => {
    setPluginPromptQueue((prev) => prev.filter((p) => p.promptId !== resp.promptId));
    if (!clientRef.current) return;
    const reqEpoch = hostEpochRef.current;
    try {
      await callWithStepUp('plugins.respondPrompt', {
        promptId: resp.promptId,
        ...(resp.cancelled ? { cancelled: true } : { value: resp.value, cancelled: false }),
      });
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [callWithStepUp, notify]);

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
          onDismissPair={() => {
            initialPairPendingRef.current = false;
            setPendingPair(null);
          }}
          onDismissBlockedExternal={() => setBlockedExternalNotice(undefined)}
          onReconnect={handleReconnect}
          onReconnectRelay={handleReconnectRelay}
        />
        <PluginPromptModal
          prompt={pluginPromptQueue[0] ?? null}
          onRespond={handleRespondPluginPrompt}
        />

        <StepUpVerificationModal
          key={hostMountKey}
          open={activeStepUpPrompt !== null && state.connection === 'connected'}
          prompt={activeStepUpPrompt}
          client={activeGlobalStepUpMatchesHost && activeGlobalStepUp ? activeGlobalStepUp.client : (rawClientRef.current ?? clientRef.current)}
          onCancel={handleActiveStepUpCancel}
          onVerified={handleActiveStepUpVerified}
        />

        <ToastStack toasts={toasts} onDismiss={dismissToast} />
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <div className={`gv-shell ${sidebarOpen ? '' : 'sidebar-collapsed'}`}>
        {((isNarrowViewport && sidebarOpen) || inspectorOpen) && (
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
        <AppSidebar
          sidebarOpen={sidebarOpen}
          isNarrowViewport={isNarrowViewport}
          destination={destination}
          connection={state.connection}
          approvalsCount={state.approvals.length}
          projects={state.projects}
          activeProjectName={activeProject?.name}
          selectedProjectId={selectedProjectId}
          onSelectProjectId={setSelectedProjectId}
          newProjectPath={newProjectPath}
          onChangeNewProjectPath={setNewProjectPath}
          onAddProject={handleAddProject}
          showArchived={showArchived}
          onToggleShowArchived={() => setShowArchived((v) => !v)}
          archivedCount={archivedIds.length}
          showFilterInput={showFilterInput}
          onToggleShowFilterInput={() => setShowFilterInput((v) => !v)}
          filterText={filterText}
          onChangeFilterText={setFilterText}
          filteredSessions={filteredSessions}
          activeSessionId={activeSessionId}
          renamingSessionId={renamingSessionId}
          renameText={renameText}
          onChangeRenameText={setRenameText}
          onStartRename={(id, title) => {
            setRenamingSessionId(id);
            setRenameText(title);
          }}
          onCommitRename={handleCommitRename}
          onCancelRename={() => setRenamingSessionId(null)}
          onSelectSession={(id) => {
            setActiveSessionId(id);
            navigate('chat');
          }}
          pinnedSet={pinnedSet}
          archivedSet={archivedSet}
          onTogglePin={togglePin}
          onForkSession={handleForkSession}
          onToggleArchive={toggleArchive}
          onRequestDeleteSession={setConfirmDeleteId}
          onToggleSidebar={toggleSidebar}
          onNewChat={() => void handleNewChat()}
          onOpenPalette={() => setPaletteOpen(true)}
          onNavigate={navigate}
          accountMenuOpen={accountMenuOpen}
          onToggleAccountMenu={() => setAccountMenuOpen((v) => !v)}
          onCloseAccountMenu={() => setAccountMenuOpen(false)}
          accountFooterRef={accountFooterRef}
          theme={theme}
          onSelectTheme={handleSelectTheme}
          onToggleNeonTheme={toggleNeonTheme}
          poolEnvironments={poolEnvironments}
          activeEnvId={activeEnvId}
          onSwitchPoolEnvironment={handleSwitchPoolEnvironment}
          onOpenSettingsTab={openSettingsTab}
          onOpenShortcuts={() => setShortcutsOpen(true)}
          onSignOut={handleSignOut}
        />

        <main className="gv-main">
          <header className="gv-topbar">
            <div className="gv-topbar-group">
              <button
                type="button"
                className="gv-icon-btn"
                title="Toggle sidebar (Ctrl+B)"
                aria-label="Toggle sidebar"
                onClick={toggleSidebar}
              >
                <PanelLeft size={16} />
              </button>
              <span className="gv-topbar-title gv-truncate">
                {destination === 'chat'
                  ? (activeSession?.title ?? 'GoodVibes')
                  : destination[0]!.toUpperCase() + destination.slice(1)}
              </span>
              {activeProject && <span className="gv-pill gv-topbar-secondary">{activeProject.name}</span>}
              {activeSession?.branchName && <span className="gv-pill gv-topbar-secondary">{activeSession.branchName}</span>}
            </div>

            <div className="gv-topbar-group">
              <AutonomySlider
                key={hostMountKey}
                hostEpoch={hostMountKey}
                value={state.autonomyLevel}
                variant="compact"
                disabled={state.connection !== 'connected'}
                onChange={handleAutonomyChange}
              />
              <button
                type="button"
                className="gv-icon-btn gv-topbar-secondary"
                title="Command Palette (Ctrl+K)"
                aria-label="Search commands"
                onClick={() => setPaletteOpen(true)}
              >
                <Search size={15} />
              </button>
              <button
                type="button"
                className="gv-icon-btn gv-topbar-secondary"
                title="Session Artifacts (Ctrl+Shift+A)"
                aria-label="Session Artifacts"
                onClick={() => setArtifactsOpen(true)}
              >
                <FileCode2 size={15} />
              </button>
              <button
                type="button"
                className="gv-btn gv-btn-ghost gv-topbar-secondary"
                style={{ padding: '4px 8px', fontSize: 12 }}
                onClick={() => openInspector('fleet')}
              >
                Fleet{activeFleetCount > 0 ? ` · ${activeFleetCount}` : ''}
              </button>
              {isTauriDesktop() && (
                <button
                  type="button"
                  className="gv-icon-btn"
                  title="Open new window"
                  aria-label="Open new window"
                  onClick={() => void openNewDesktopWindow(`#/${destination}`)}
                >
                  <SquarePlus size={15} />
                </button>
              )}
              <button
                type="button"
                className={`gv-icon-btn ${inspectorOpen ? 'active' : ''}`}
                title="Toggle Developer Cockpit (Ctrl+J)"
                aria-label="Toggle Developer Cockpit"
                onClick={toggleInspector}
              >
                <PanelRight size={16} />
              </button>
            </div>
          </header>

          <ConnectionGate
            key={hostMountKey}
            connection={state.connection}
            lastError={state.lastError}
            initialPairCode={pendingPair?.code}
            initialDaemonUrl={pendingPair?.daemonUrl ?? (activeEnvId !== 'default' ? (clientRef.current?.getActiveRoute()?.httpBaseUrl ?? clientRef.current?.getActiveRoute()?.url) : undefined)}
            crossOriginWarning={pendingPair?.crossOriginWarning}
            blockedExternalNotice={blockedExternalNotice}
            stepUpPrompt={state.connection === 'connected' ? null : activeStepUpPrompt}
            client={rawClientRef.current ?? clientRef.current}
            onStepUpVerified={async (assertion, prompt) => {
              if (activeStepUpPrompt) {
                await handleActiveStepUpVerified(assertion, prompt?.promptId);
                return;
              }
              const targetClient = rawClientRef.current ?? clientRef.current;
              if (!targetClient || !prompt) {
                throw new Error('Cannot verify passkey step-up without an active daemon target and challenge binding.');
              }
              const reqEpoch = hostEpochRef.current;
              await submitConnectionStepUpAssertion(targetClient, prompt, assertion);
              if (hostEpochRef.current !== reqEpoch || (rawClientRef.current ?? clientRef.current) !== targetClient) {
                return;
              }
              await targetClient.resume();
              notify('Passkey step-up verified — connection resumed', 'success');
            }}
            onDismissStepUp={
              state.connection !== 'connected' && activeStepUpPrompt
                ? () => handleActiveStepUpCancel(activeStepUpPrompt.promptId)
                : undefined
            }
            onDismissPair={() => {
              initialPairPendingRef.current = false;
              setPendingPair(null);
            }}
            onDismissBlockedExternal={() => setBlockedExternalNotice(undefined)}
            onReconnect={handleReconnect}
            onReconnectRelay={handleReconnectRelay}
          />

          {destination === 'chat' && (
            <ChatView
              key={hostMountKey}
              client={clientRef.current}
              state={state}
              activeSession={activeSession}
              activeProjectName={activeProject?.name}
              activeCwd={activeCwd}
              reasoningEffort={reasoningEffort}
              onChangeReasoningEffort={(eff) => {
                setReasoningEffort(eff);
                const reqEpoch = hostEpochRef.current;
                void callWithStepUp('settings.set', { key: 'model.reasoningEffort', value: eff }).catch((err) => {
                  if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
                });
              }}
              onSlashCommand={handleSlashCommand}
              onNotify={notify}
              onSelectSession={(id, opts) => { selectSession(id, opts); navigate('chat'); }}
              onEnsureSession={ensureSession}
              onOpenSettings={(section) => openSettingsTab(section ?? 'harnesses')}
              onOpenInspectorTab={(tab) => openInspector(tab)}
            />
          )}

          {destination === 'work' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Work…</div>}>
              <WorkView
                key={hostMountKey}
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
                key={hostMountKey}
                client={clientRef.current}
                state={state}
                activeCwd={activeCwd}
                onNotify={notify}
                onInsertPrompt={(text) => {
                  const reqEpoch = hostEpochRef.current;
                  navigate('chat');
                  void ensureSession().then((sid) => {
                    if (sid && hostEpochRef.current === reqEpoch) {
                      void callWithStepUp('turn.send', { sessionId: sid, content: text }).catch((err) => {
                        if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
                      });
                    }
                  });
                }}
              />
            </Suspense>
          )}

          {destination === 'personal' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Personal…</div>}>
              <PersonalView key={hostMountKey} client={clientRef.current} state={state} onNotify={notify} />
            </Suspense>
          )}

          {destination === 'places' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Places…</div>}>
              <PlacesView
                key={hostMountKey}
                client={clientRef.current}
                state={state}
                activeCwd={activeCwd}
                initialTab={placesInitialTab}
                phoneExecutor={activePhoneExecutor}
                activeRouteUrl={clientRef.current?.getActiveRoute()?.httpBaseUrl ?? clientRef.current?.getActiveRoute()?.url}
                poolEnvironments={poolEnvironments}
                activeEnvironmentId={activeEnvId}
                onConnectClusterRoute={handleConnectClusterRoute}
                onClusterRoutesLoaded={syncClusterRoutesToPool}
                onSelectEnvironment={handleSwitchPoolEnvironment}
                onDisconnectEnvironment={handleDisconnectPoolEnvironment}
                onNotify={notify}
              />
            </Suspense>
          )}
        </main>

        {inspectorOpen && clientRef.current && (
          <Suspense fallback={<aside className="gv-inspector"><div className="gv-lazy-fallback">Loading Cockpit…</div></aside>}>
            <InspectorPanels
              key={hostMountKey}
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
                const reqEpoch = hostEpochRef.current;
                navigate('chat');
                void ensureSession().then((sid) => {
                  if (sid && hostEpochRef.current === reqEpoch) {
                    void callWithStepUp('turn.send', { sessionId: sid, content: text }).catch((err) => {
                      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
                    });
                  }
                });
              }}
            />
          </Suspense>
        )}
      </div>

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsModal
            key={hostMountKey}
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
            onChangeTheme={handleSelectTheme}
            onChangeDensity={setDensity}
            onChangeReducedMotion={setReducedMotion}
            onChangeReasoningEffort={(eff) => {
              setReasoningEffort(eff);
              const reqEpoch = hostEpochRef.current;
              void callWithStepUp('settings.set', { key: 'model.reasoningEffort', value: eff }).catch((err) => {
                if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
              });
            }}
            onNotify={notify}
            onOpenPhoneNode={openPhoneNode}
            onSignOut={handleSignOut}
          />
        </Suspense>
      )}

      <CommandPalette
        key={hostMountKey}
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
          const reqEpoch = hostEpochRef.current;
          try {
            await callWithStepUp('session.delete', { sessionId: targetId });
            if (hostEpochRef.current !== reqEpoch) return;
            if (activeSessionId === targetId) setActiveSessionId(undefined);
            notify('Deleted chat session', 'info');
          } catch (err) {
            if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
          }
        }}
      />

      <ConfirmDialog
        open={confirmDenyApproval !== null}
        title="Deny Pending Approval?"
        message={(() => {
          if (!confirmDenyApproval) return '';
          const matched = state.approvals.find((a) => a.id === confirmDenyApproval.approvalId);
          return matched
            ? `Deny approval "${matched.summary}" (${confirmDenyApproval.approvalId}) requested via deep link?`
            : `Deny approval "${confirmDenyApproval.approvalId}" requested via deep link?`;
        })()}
        confirmLabel={state.connection === 'connected' ? 'Deny Approval' : 'Connecting…'}
        confirmDisabled={state.connection !== 'connected' || !clientRef.current}
        danger
        onCancel={() => setConfirmDenyApproval(null)}
        onConfirm={async () => {
          const pending = confirmDenyApproval;
          if (!pending || !clientRef.current || state.connection !== 'connected') return;
          setConfirmDenyApproval(null);
          if (hostEpochRef.current !== pending.hostEpoch) return;
          const activeScope = resolvePushHostScope(clientRef.current);
          const isHostMismatch = Boolean(
            (pending.targetEnvId && activeEnvIdRef.current !== pending.targetEnvId)
            || (pending.targetHostScope && activeScope && activeScope !== pending.targetHostScope)
            || (pending.targetHostScope && !activeScope),
          );
          if (isHostMismatch) {
            notify('Ignored approval deny action for a different host — switch back to the originating daemon first.', 'info');
            return;
          }
          const reqEpoch = hostEpochRef.current;
          try {
            await callWithStepUp('approval.resolve', { approvalId: pending.approvalId, approved: false });
            if (hostEpochRef.current === reqEpoch) {
              notify('Denied approval', 'info');
            }
          } catch (err) {
            if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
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

      <PluginPromptModal
        prompt={pluginPromptQueue[0] ?? null}
        onRespond={handleRespondPluginPrompt}
      />

      <StepUpVerificationModal
        key={hostMountKey}
        open={activeStepUpPrompt !== null && state.connection === 'connected'}
        prompt={activeStepUpPrompt}
        client={activeGlobalStepUpMatchesHost && activeGlobalStepUp ? activeGlobalStepUp.client : (rawClientRef.current ?? clientRef.current)}
        onCancel={handleActiveStepUpCancel}
        onVerified={handleActiveStepUpVerified}
      />

      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </ErrorBoundary>
  );
}
