import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { isRefused, newIdempotencyKey, type GoodVibesClient } from '@goodvibes/client-runtime';
import type { AutonomyLevel, PermissionMode, ReasoningEffort, SessionRecord } from '@goodvibes/contracts';
import { failedModuleText } from '@goodvibes/contracts/failed-modules';
import { NOTHING_SHOWN, PLUGIN_QUESTION_IS_OVER } from '@goodvibes/contracts/plugin-screen';
import { foldSearchText, foldedSearchTerms, holdsEveryTerm } from '@goodvibes/contracts/search-text';
import { ErrorBoundary, ToastStack, type ToastItem } from './components/AppChromeOverlays.tsx';
import { OpenImport } from './components/ImportButton.tsx';
import type { ImportStart } from './components/ImportConversations.tsx';
import type { InspectorTab } from './components/InspectorPanels.tsx';
import type { SettingsSection, UiDensity, UiTheme } from './components/SettingsModal.tsx';
import { aboutToChange, tellOfClicks } from './lib/click-place.ts';
import {
  ClientStoreContext, useClientStore, useConnectionState, useDriverState, useFleet,
  useHasCursor, useLastError, usePendingApprovals, usePendingSecretPrompts, usePermissionState, useProjectList, useSessionList,
} from './lib/client-store.ts';
import {
  consumePairingFragment, defaultSameOriginWsUrl, getAppBasePath, HOST_ENV, isDesktopShell, subscribeDesktopMenuEvents,
  type ResolvedDaemonConnection,
} from './lib/desktop-bridge.ts';
import { evaluateAppGlobalShortcut, isEditableKeyTarget } from './lib/keyboard-shortcut-guards.ts';
import { lazy, loadPart, whenIdle } from './lib/lazy-part.ts';
import { hasOpenModal } from './lib/modal-stack-state.ts';
import { forgetPlace, pageBefore, placeBefore, usePlaceState } from './lib/page-place.ts';
import { dispatchPermissionModeChange, YOLO_MESSAGE } from './lib/permission-mode-guard.ts';
import { usePersistPluginUiState, usePluginUiPersistence } from './lib/plugin-ui-state.ts';
import { resolvePushHostScope } from './lib/push-scope.ts';
import { hasDestination, mayDoEverything } from './lib/rights.ts';
import { errMsg } from './lib/rpc-helpers.ts';
import { isMobileViewport, safeGetLocalStorage, safeSetLocalStorage } from './lib/safe-browser.ts';
import { forgetEndedSecretDrafts } from './lib/secret-drafts.ts';
import { keepShareSignIn, setSharePageState, sharePageState } from './lib/share-page.ts';
import { sayWhatIsShown } from './lib/shown-here.ts';
import { isStepUpCancelledError } from './lib/step-up-rpc.ts';
import { normalizeDeepLinkPath, type TabDeepLinkRequest, type WorkSubTab } from './lib/work-deeplink.ts';
import { AppTopbar } from './app/AppTopbar.tsx';
import { ArtifactsPanelBridge, ClientStateBridge } from './app/ClientStoreBridge.tsx';
import { performSignOutReset, type SignOutResetHooks } from './app/signout-reset.ts';
import type { AppPaletteContext, AppSlashCommandContext } from './app/commands-and-palette.ts';
import {
  buildClientRoutes, buildClusterMembershipNodes, normalizeHttpBaseUrl,
  readHashDestination, resolveClusterPeerEnvironmentId, type Destination,
} from './app/routes-and-cluster.ts';
import { useChatPlaces } from './app/use-chat-places.ts';
import { useClientPool, type PendingPairInfo } from './app/useClientPool.ts';
import { useDeepLinks, type ConfirmDenyApprovalState, type PendingApprovalActionState } from './app/useDeepLinks.ts';
import { useStepUpQueue } from './app/useStepUpQueue.ts';
import { checkForPwaUpdate } from './lib/pwa.ts';

export interface ExtractedShareLocation {
  readonly token: string;
  readonly cleanedUrl: string;
}

export interface ShareRedeemSuccess {
  readonly ok: true;
  readonly shareId: string;
  readonly role: string;
  readonly sessionId: string;
  readonly roomId?: string | undefined;
  readonly expiresAt?: number | undefined;
}

export type ShareRedeemOutcome =
  | ShareRedeemSuccess
  | { readonly ok: false; readonly needsPasscode: true; readonly message: string }
  | { readonly ok: false; readonly needsPasscode?: false | undefined; readonly message: string; readonly code?: string | undefined };

export interface PreservedWorktreeSummary {
  readonly worktreePath: string;
  readonly branchName?: string | undefined;
  readonly reason?: string | undefined;
  /** What would be lost with it. A daemon up to 4.4.0 gives only the reason. */
  readonly lost?: readonly string[] | undefined;
}

export interface SessionDeleteRpcResult {
  readonly ok?: boolean | undefined;
  readonly worktreePreserved?: boolean | undefined;
  readonly worktreeRemoved?: boolean | undefined;
  readonly removedWorktreePaths?: readonly string[] | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly preservedWorktrees?: readonly PreservedWorktreeSummary[] | undefined;
  readonly warning?: string | undefined;
}

/**
 * Extract a guest share token from `#/share/<token>`, `#share/<token>`, or `?share=<token>` and compute a scrubbed URL
 * free of the share secret. The service sends a browser that asks for `/share/<token>` to the first of them.
 */
export function extractShareTokenFromLocation(loc: {
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
}): ExtractedShareLocation | null {
  const safeDecode = (raw: string): string => {
    try {
      return decodeURIComponent(raw).trim();
    } catch {
      return raw.trim();
    }
  };
  let token = '';
  const searchParams = new URLSearchParams(loc.search || '');
  let nextHash = loc.hash || '';

  const hashClean = (loc.hash || '').replace(/^#\/?/, '');
  const hashPath = hashClean.split('?')[0] ?? '';
  if (hashPath.startsWith('share/')) {
    token = safeDecode(hashPath.slice('share/'.length).split('/')[0] ?? '');
    nextHash = '#/chat';
  }
  if (!token && searchParams.has('share')) {
    token = (searchParams.get('share') ?? '').trim();
  }
  if (searchParams.has('share')) {
    searchParams.delete('share');
  }
  if (!token) return null;
  const qs = searchParams.toString();
  const cleanedUrl = `${loc.pathname || '/'}${qs ? `?${qs}` : ''}${nextHash || '#/chat'}`;
  return { token, cleanedUrl };
}

/**
 * Redeem a guest share link token against same-origin `POST /api/share/redeem` (JSON body only,
 * `credentials: 'include'` so the scoped `HttpOnly` `gv_session` guest cookie is persisted).
 */
export async function redeemShareToken(
  token: string,
  opts?: {
    readonly passcode?: string | undefined;
    readonly apiBaseUrl?: string | undefined;
    readonly fetchImpl?: ((input: string | URL | Request, init?: RequestInit) => Promise<Response>) | undefined;
  },
): Promise<ShareRedeemOutcome> {
  const fetcher = opts?.fetchImpl ?? fetch;
  const base = opts?.apiBaseUrl ? opts.apiBaseUrl.replace(/\/+$/, '') : getAppBasePath();
  const url = `${base}/api/share/redeem`;
  let resp: Response;
  try {
    resp = await fetcher(url, {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        token,
        ...(opts?.passcode !== undefined ? { passcode: opts.passcode } : {}),
        includeTicket: true,
      }),
    });
  } catch (err) {
    return {
      ok: false,
      message: `The link could not be opened: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await resp.json();
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      body = parsed as Record<string, unknown>;
    }
  } catch {
    // Non-JSON response
  }
  if (resp.ok && body['ok'] === true && typeof body['sessionId'] === 'string' && body['sessionId'].trim()) {
    return {
      ok: true,
      shareId: typeof body['shareId'] === 'string' ? body['shareId'] : '',
      role: typeof body['role'] === 'string' ? body['role'] : 'view',
      sessionId: body['sessionId'].trim(),
      ...(typeof body['roomId'] === 'string' && body['roomId'].trim() ? { roomId: body['roomId'].trim() } : {}),
      ...(typeof body['expiresAt'] === 'number' && Number.isFinite(body['expiresAt']) ? { expiresAt: body['expiresAt'] } : {}),
    };
  }
  const code = typeof body['code'] === 'string' ? body['code'] : undefined;
  const reason = typeof body['reason'] === 'string' ? body['reason'] : undefined;
  if (
    resp.status === 403
    && (code === 'SHARE_PASSCODE_REQUIRED' || code === 'SHARE_INVALID_PASSCODE' || reason === 'passcode_required' || reason === 'invalid_passcode')
  ) {
    return {
      ok: false,
      needsPasscode: true,
      message: code === 'SHARE_INVALID_PASSCODE' || reason === 'invalid_passcode'
        ? 'That passcode is wrong. Try again.'
        : 'This chat was shared with a passcode.',
    };
  }
  const serverMessage = typeof body['message'] === 'string' && body['message'].trim()
    ? body['message'].trim()
    : `The link could not be opened (HTTP ${resp.status}).`;
  return {
    ok: false,
    message: serverMessage,
    ...(code ? { code } : {}),
  };
}

const CHAT_DELETED = 'The chat was deleted.';

/**
 * Format user-facing status for `session.delete`, surfacing any preserved managed worktree warning.
 */
export function formatSessionDeleteOutcome(
  res: SessionDeleteRpcResult | null | undefined,
): {
  readonly preserved: boolean;
  readonly message: string;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly preservedWorktrees?: readonly PreservedWorktreeSummary[] | undefined;
} {
  if (res?.worktreePreserved) {
    const fallback = res.worktreePath
      ? `The chat is deleted. Its worktree at ${res.worktreePath} stays, because it has uncommitted files or unmerged commits.`
      : 'The chat is deleted. Its worktree stays, because it has uncommitted files or unmerged commits.';
    return {
      preserved: true,
      message: res.warning?.trim() || fallback,
      ...(res.worktreePath ? { worktreePath: res.worktreePath } : {}),
      ...(res.branchName ? { branchName: res.branchName } : {}),
      ...(res.preservedWorktrees && res.preservedWorktrees.length > 0
        ? { preservedWorktrees: res.preservedWorktrees }
        : {}),
    };
  }
  return { preserved: false, message: CHAT_DELETED };
}

export {
  buildClientRoutes, buildClusterMembershipNodes, normalizeHttpBaseUrl, performSignOutReset,
  resolveClusterPeerEnvironmentId, type AppPaletteContext, type AppSlashCommandContext, type SignOutResetHooks,
};

const AfterStart = lazy(() => import('./components/AfterStart.tsx').then((m) => ({ default: m.AfterStart })));
const AppSidebar = lazy(() => import('./app/AppSidebar.tsx').then((m) => ({ default: m.AppSidebar })));
const LazyCommandPaletteHost = lazy(() => import('./app/LazyCommandPaletteHost.tsx').then((m) => ({ default: m.LazyCommandPaletteHost })));
const ConfirmDialog = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.ConfirmDialog })));
const ConnectionGate = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.ConnectionGate })));
const DateReminders = lazy(() => import('./components/DateReminders.tsx').then((m) => ({ default: m.DateReminders })));
const DesktopHosts = lazy(() => import('./components/DesktopHosts.tsx').then((m) => ({ default: m.DesktopHosts })));
const PluginPromptModal = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.PluginPromptModal })));
const ShortcutsModal = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.ShortcutsModal })));
const StepUpVerificationModal = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.StepUpVerificationModal })));
const LazySignedOutGate = lazy(() => import('./app/SignedOutGate.tsx').then((m) => ({ default: m.SignedOutGate })));
const NoticeRoom = lazy(() => import('./components/NoticeRoom.tsx').then((m) => ({ default: m.NoticeRoom })));
const ChatView = lazy(() => import('./components/ChatView.tsx').then((m) => ({ default: m.ChatView })));
const InspectorPanels = lazy(() => import('./components/InspectorPanels.tsx').then((m) => ({ default: m.InspectorPanels })));
const ImportConversations = lazy(() => import('./components/ImportConversations.tsx').then((m) => ({ default: m.ImportConversations })));
const LibraryView = lazy(() => import('./components/LibraryView.tsx').then((m) => ({ default: m.LibraryView })));
const PersonalView = lazy(() => import('./components/PersonalView.tsx').then((m) => ({ default: m.PersonalView })));
const PlacesView = lazy(() => import('./components/PlacesView.tsx').then((m) => ({ default: m.PlacesView })));
const PhoneAnswers = lazy(() => import('./components/PhoneAnswers.tsx').then((m) => ({ default: m.PhoneAnswers })));
const PluginPageView = lazy(() => import('./components/PluginPageView.tsx').then((m) => ({ default: m.PluginPageView })));
const SettingsModal = lazy(() => import('./components/SettingsModal.tsx').then((m) => ({ default: m.SettingsModal })));
const WorkView = lazy(() => import('./components/WorkView.tsx').then((m) => ({ default: m.WorkView })));

export function App() {
  const rawClientRef = useRef<GoodVibesClient | null>(null);
  const clientRef = useRef<GoodVibesClient | null>(null);
  const activeEnvIdRef = useRef<string>('default');
  const hostEpochRef = useRef<number>(1);
  const toldApprovalsRef = useRef(new Set<string>());
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const deepLinkSeqRef = useRef<number>(1);
  const initialPairPendingRef = useRef<boolean>(false);
  const pendingGuestSessionIdRef = useRef<string | null>(null);
  const recentlyCreatedSessionRef = useRef<{ readonly id: string; readonly hostEpoch: number } | null>(null);
  const accountFooterRef = useRef<HTMLDivElement | null>(null);

  const [activeEnvId, setActiveEnvId] = useState<string>('default');
  const [hostEpoch, setHostEpoch] = useState<number>(1);
  const [activeClientState, setActiveClientState] = useState<GoodVibesClient | null>(null);
  const [wantedDestination, setDestination] = useState<Destination>(readHashDestination);
  const [placesInitialTab, setPlacesInitialTab] = useState<TabDeepLinkRequest<'mcp' | 'phone'> | undefined>(() => {
    const rawHash = typeof window !== 'undefined' ? window.location.hash : '';
    return normalizeDeepLinkPath(rawHash).split('?')[0] === 'phone' ? { tab: 'phone', seq: 1 } : undefined;
  });
  const [workInitialTab, setWorkInitialTab] = useState<TabDeepLinkRequest<WorkSubTab> | undefined>(undefined);
  const [focusApprovalId, setFocusApprovalId] = useState<string | undefined>(undefined);
  const [pendingApprovalAction, setPendingApprovalAction] = useState<PendingApprovalActionState | null>(null);
  const [confirmDenyApproval, setConfirmDenyApproval] = useState<ConfirmDenyApprovalState | null>(null);
  const [activeSessionId, setActiveSessionId] = usePlaceState<string | undefined>('chat', undefined);
  /** The session made here last, until the service was asked for it once. */
  const [freshSessionId, setFreshSessionId] = useState<string | undefined>(undefined);
  const [chatLoadError, setChatLoadError] = useState<string | null>(null);
  const [chatLoadAttempt, setChatLoadAttempt] = useState(0);
  const [sidebarOpen, setSidebarOpen] = usePlaceState<boolean>('sidebar', () => !isMobileViewport(900));
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() => isMobileViewport(900));
  const [inspectorOpen, setInspectorOpen] = usePlaceState<boolean>('inspector', false);
  const [accountMenuOpen, setAccountMenuOpen] = useState<boolean>(false);
  const [showFilterInput, setShowFilterInput] = usePlaceState<boolean>('chats.search', false);
  const [lastBaseTheme, setLastBaseTheme] = useState<'dark' | 'light' | 'auto'>(() => {
    const saved = safeGetLocalStorage('gv_theme') as UiTheme | null;
    return saved === 'light' || saved === 'auto' ? saved : 'dark';
  });
  const {
    inspectorTab,
    setInspectorTab,
    selectedPluginPanelKey,
    setSelectedPluginPanelKey,
    activePluginPageKey,
    setActivePluginPageKey,
    resetPluginUiState,
    restorePluginUiState,
  } = usePluginUiPersistence();
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('harnesses');
  const [settingsRow, setSettingsRow] = useState<string>();
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [importStart, setImportStart] = useState<ImportStart | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingPair, setPendingPair] = useState<PendingPairInfo | null>(() => {
    const parsed = consumePairingFragment();
    if (parsed) initialPairPendingRef.current = true;
    return parsed;
  });
  const [pendingShareToken, setPendingShareToken] = useState<string | null>(() => {
    if (typeof window === 'undefined') return null;
    const extracted = extractShareTokenFromLocation(window.location);
    if (!extracted) {
      // Loaded anew before the link was checked, which is no longer in the address.
      if (sharePageState() === 'opened') setSharePageState(undefined);
      return null;
    }
    try {
      window.history.replaceState(null, '', extracted.cleanedUrl);
    } catch {
      // Restricted history API
    }
    initialPairPendingRef.current = true;
    setSharePageState('opened');
    return extracted.token;
  });
  const [sharePasscodePrompt, setSharePasscodePrompt] = useState<{
    readonly token: string;
    readonly message: string;
  } | null>(null);
  const [sharePasscodeInput, setSharePasscodeInput] = useState('');
  const [shareRedeemBusy, setShareRedeemBusy] = useState(false);
  const [shareRedeemError, setShareRedeemError] = useState<string | null>(null);
  const [guestShareBanner, setGuestShareBanner] = useState<ShareRedeemSuccess | null>(null);
  const [blockedExternalNotice, setBlockedExternalNotice] = useState<ResolvedDaemonConnection['blockedExternalWs']>(undefined);
  const [newProjectPath, setNewProjectPath] = useState('');
  const [selectedProjectId, setSelectedProjectId] = usePlaceState<string>('chats.project', 'all');
  const [filterText, setFilterText] = useState('');
  const [showArchived, setShowArchived] = usePlaceState('chats.archived', false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [preservedWorktreeConfirm, setPreservedWorktreeConfirm] = useState<{
    readonly sessionId: string;
    readonly warning: string;
    readonly worktreePath?: string | undefined;
    readonly branchName?: string | undefined;
    readonly preservedWorktrees?: readonly PreservedWorktreeSummary[] | undefined;
  } | null>(null);
  const [confirmYoloPending, setConfirmYoloPending] = useState<null | 'autonomy' | 'permission-mode'>(null);
  const [renamingSessionId, setRenamingSessionId] = useState<string | null>(null);
  const [renameText, setRenameText] = useState('');
  const renameTextRef = useRef(renameText);
  renameTextRef.current = renameText;
  const [toasts, setToasts] = useState<ToastItem[]>([]);
  const [workspaceTrustPrompt, setWorkspaceTrustPrompt] = useState<{
    readonly path: string;
    readonly status: 'unknown' | 'untrusted';
  } | null>(null);
  const [workspaceTrustBusy, setWorkspaceTrustBusy] = useState(false);
  const [workspaceTrustChanges, setWorkspaceTrustChanges] = useState(0);
  const [dismissedUntrustedPaths, setDismissedUntrustedPaths] = useState<readonly string[]>(() => {
    try {
      const raw = JSON.parse(safeGetLocalStorage('gv_dismissed_untrusted_workspaces') ?? '[]') as unknown;
      return Array.isArray(raw) ? raw.filter((p): p is string => typeof p === 'string' && p.length > 0) : [];
    } catch {
      return [];
    }
  });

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
    aboutToChange();
    const isSame = (toast: ToastItem): boolean => toast.message === message && toast.tone === tone;
    setToasts((prev) => [...prev.filter((toast) => !isSame(toast)).slice(-3), { id, message, tone }]);
    const timer = setTimeout(() => {
      aboutToChange();
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 3500);
    toastTimersRef.current.set(id, timer);
  }, []);
  useEffect(() => tellOfClicks(notify), [notify]);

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
  });

  const onConnectResetUi = useCallback((opts: {
    readonly isInitialBootstrapConnect: boolean;
    readonly nextEpoch: number;
    readonly envId: string;
  }): void => {
    setConfirmDeleteId(null);
    setPreservedWorktreeConfirm(null);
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
    if (opts.isInitialBootstrapConnect) {
      restorePluginUiState(opts.envId);
    } else {
      resetPluginUiState();
    }
  }, [resetPluginUiState, restorePluginUiState]);

  const onReconnectResetUi = useCallback((): void => {
    setConfirmDeleteId(null);
    setPreservedWorktreeConfirm(null);
    setConfirmYoloPending(null);
    setRenamingSessionId(null);
    setRenameText('');
    // A page that was just loaded again also comes here, when it is connected over a relay.
    setActiveSessionId(placeBefore('chat'));
    setSelectedProjectId(placeBefore('chats.project') ?? 'all');
    setFocusApprovalId(undefined);
    setPendingApprovalAction(null);
    setWorkspaceTrustPrompt(null);
    resetPluginUiState();
  }, [resetPluginUiState]);

  const onSwitchEnvironmentResetUi = useCallback((): void => {
    forgetPlace();
    setSettingsOpen(false);
    setConfirmDeleteId(null);
    setPreservedWorktreeConfirm(null);
    setConfirmYoloPending(null);
    setConfirmDenyApproval(null);
    setReasoningEffort('medium');
    setRenamingSessionId(null);
    setRenameText('');
    setActiveSessionId(undefined);
    setSelectedProjectId('all');
    setFocusApprovalId(undefined);
    setPendingApprovalAction(null);
    setWorkspaceTrustPrompt(null);
    resetPluginUiState();
  }, [resetPluginUiState]);

  const onSignOutResetUi = useCallback((): void => {
    forgetPlace();
    setSettingsOpen(false);
    setInspectorOpen(false);
    setArtifactsOpen(false);
    setImportStart(null);
    setPaletteOpen(false);
    setShortcutsOpen(false);
    setConfirmDeleteId(null);
    setPreservedWorktreeConfirm(null);
    setGuestShareBanner(null);
    setSharePasscodePrompt(null);
    setShareRedeemError(null);
    pendingGuestSessionIdRef.current = null;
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
    setWorkspaceTrustPrompt(null);
    resetPluginUiState();
  }, [resetPluginUiState]);

  const {
    clientStore,
    machines,
    poolEnvironments,
    poolRef,
    clientOfMachine,
    signedOut,
    activePhoneExecutor,
    handleReconnect,
    handleReconnectRelay,
    handleSwitchPoolEnvironment,
    ensurePool,
    handleSwitchHost,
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
    initialPairPendingRef,
    pendingPair,
    setPendingPair,
    setBlockedExternalNotice,
    requestGlobalStepUpAssertion,
    cancelAllGlobalStepUps,
    notify,
    onConnectResetUi,
    onReconnectResetUi,
    onSwitchEnvironmentResetUi,
    onSignOutResetUi,
  });

  usePersistPluginUiState(activeEnvId, signedOut, {
    inspectorTab,
    selectedPluginPanelKey,
    activePluginPageKey,
  });

  // Granular slices: App never subscribes to `messagesBySession`, `thinkingByMessage`, `ptyOutputById`, or numeric `cursor`
  const connection = useConnectionState(clientStore);
  const rights = useClientStore(clientStore, (state) => state.rights);
  const isEverythingHere = mayDoEverything(rights);
  const destination = hasDestination(rights, wantedDestination) ? wantedDestination : 'chat';
  const lastError = useLastError(clientStore);
  const sessions = useSessionList(clientStore);
  const projects = useProjectList(clientStore);
  const approvals = usePendingApprovals(clientStore);
  const pendingSecretPrompts = usePendingSecretPrompts(clientStore);
  useEffect(() => forgetEndedSecretDrafts(activeEnvId, pendingSecretPrompts), [activeEnvId, pendingSecretPrompts]);
  const failedModules = useClientStore(clientStore, (state) => state.failedModules);
  const pluginScreen = useClientStore(clientStore, (state) => state.pluginScreen) ?? NOTHING_SHOWN;
  const pluginQuestion = pluginScreen.questions[0];
  const fleet = useFleet(clientStore);
  const { permissionMode, autonomyLevel } = usePermissionState(clientStore);
  const { defaultDriver, drivers } = useDriverState(clientStore);
  const hasCursor = useHasCursor(clientStore);
  const deletedAtCursorBySession = useClientStore(clientStore, (s) => s.deletedAtCursorBySession);

  const { pinned: pinnedSet, archived: archivedSet, toggle } = useChatPlaces(sessions, callWithStepUp, connection === 'connected' ? activeClientState : null);
  const togglePlace = (place: 'pinned' | 'archived', id: string): void => {
    const reqEpoch = hostEpochRef.current;
    void toggle(place, id).catch((err: unknown) => {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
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

  /** The page and the chat that are open now, for what asks after a wait. */
  const placeRef = useRef({ destination, activeSessionId });
  placeRef.current = { destination, activeSessionId };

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

  // A link or the page before led to something that isn't there on this connection
  useEffect(() => {
    if (destination === wantedDestination) return;
    setDestination(destination);
    try {
      window.history.replaceState(null, '', `#/${destination}`);
    } catch {
      // Restricted history API
    }
  }, [destination, wantedDestination]);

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

  const openSettingsTab = useCallback((tab?: SettingsSection, row?: string) => {
    if (tab) setSettingsSection(tab);
    setSettingsRow(row);
    if (isMobileViewport(960)) setSidebarOpen(false);
    setSettingsOpen(true);
  }, []);

  useEffect(() => subscribeDesktopMenuEvents({
    ...(signedOut ? {} : { onOpenSettings: () => openSettingsTab(), onToggleInspector: toggleInspector }),
    onSwitchHost: (hostId) => void handleSwitchHost(hostId),
  }), [handleSwitchHost, openSettingsTab, signedOut, toggleInspector]);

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

  const openPluginPage = useCallback((panelKey?: string) => {
    const clean = panelKey?.trim() ?? '';
    if (clean) setActivePluginPageKey(clean);
    setDestination('plugins');
    if (isMobileViewport(960)) setSidebarOpen(false);
    const targetHash = clean ? `#/plugins/${clean}` : '#/plugins';
    if (window.location.hash !== targetHash) {
      try {
        window.history.pushState(null, '', targetHash);
      } catch {
        window.location.hash = targetHash;
      }
    }
  }, [setActivePluginPageKey]);

  const handleSelectPluginPage = useCallback((panelKey: string | undefined) => {
    if (panelKey) setActivePluginPageKey(panelKey);
  }, []);

  /** What a link, a notification or Back leads to is not to come up behind the settings, the search, or the side panel of a phone. */
  const showLinked = useCallback((next: Destination): void => {
    setDestination(next);
    if (isMobileViewport(900)) setInspectorOpen(false);
    setSettingsOpen(false);
    setPaletteOpen(false);
    setShortcutsOpen(false);
  }, []);

  useDeepLinks({
    rawClientRef,
    clientRef,
    poolRef,
    activeEnvIdRef,
    hostEpochRef,
    deepLinkSeqRef,
    connection,
    pendingApprovalAction,
    setPendingApprovalAction,
    setConfirmDenyApproval,
    setDestination: showLinked,
    setActiveSessionId,
    setSidebarOpen,
    setPlacesInitialTab,
    setWorkInitialTab,
    setFocusApprovalId,
    onSwitchHost: handleSwitchHost,
    onSelectPluginPage: handleSelectPluginPage,
    openInspector,
    openSettingsTab,
    callWithStepUp,
    notify,
  });

  /** The link this page was opened with doesn't let it in. It goes on as any other page. */
  const leaveShareLink = useCallback((): void => {
    initialPairPendingRef.current = false;
    if (sharePageState() === 'opened') setSharePageState(undefined);
    setSharePasscodePrompt(null);
  }, []);

  // Redeem guest share links (`#/share/<token>`, `?share=<token>`) via JSON POST
  const submitShareRedeem = useCallback(async (token: string, passcode?: string): Promise<void> => {
    setShareRedeemBusy(true);
    setShareRedeemError(null);
    try {
      const outcome = await redeemShareToken(token, { passcode });
      if (outcome.ok) {
        setSharePasscodePrompt(null);
        setSharePasscodeInput('');
        setGuestShareBanner(outcome);
        pendingGuestSessionIdRef.current = outcome.sessionId;
        if (outcome.expiresAt !== undefined) keepShareSignIn(outcome.expiresAt);
        handleReconnect(defaultSameOriginWsUrl(), '', true);
        setActiveSessionId(outcome.sessionId);
        setDestination('chat');
      } else if (outcome.needsPasscode) {
        setSharePasscodePrompt({ token, message: outcome.message });
      } else {
        leaveShareLink();
        setShareRedeemError(outcome.message);
        notify(outcome.message, 'error');
      }
    } finally {
      setShareRedeemBusy(false);
    }
  }, [handleReconnect, leaveShareLink, notify]);

  useEffect(() => {
    if (!pendingShareToken) return;
    const token = pendingShareToken;
    setPendingShareToken(null);
    void submitShareRedeem(token);
  }, [pendingShareToken, submitShareRedeem]);

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onShareHash = (): void => {
      const extracted = extractShareTokenFromLocation(window.location);
      if (!extracted) return;
      try {
        window.history.replaceState(null, '', extracted.cleanedUrl);
      } catch {
        // Restricted history API
      }
      setPendingShareToken(extracted.token);
    };
    window.addEventListener('hashchange', onShareHash);
    return () => window.removeEventListener('hashchange', onShareHash);
  }, []);

  useEffect(() => {
    const targetGuestSid = pendingGuestSessionIdRef.current;
    if (!targetGuestSid || connection !== 'connected') return;
    if (activeSessionId !== targetGuestSid) {
      setActiveSessionId(targetGuestSid);
      setDestination('chat');
    }
    if (sessions.some((s) => s.id === targetGuestSid)) {
      pendingGuestSessionIdRef.current = null;
    }
  }, [activeSessionId, connection, sessions]);

  useEffect(() => {
    const say = (): void => sayWhatIsShown({
      scope: resolvePushHostScope(clientRef.current),
      sessionId: destination === 'chat' ? activeSessionId : undefined,
      hasFocus: document.hasFocus(),
    });
    say();
    window.addEventListener('focus', say);
    window.addEventListener('blur', say);
    return () => {
      window.removeEventListener('focus', say);
      window.removeEventListener('blur', say);
    };
  }, [activeClientState, activeSessionId, connection, destination]);

  useEffect(() => {
    for (const approval of approvals) {
      if (toldApprovalsRef.current.has(approval.id)) continue;
      toldApprovalsRef.current.add(approval.id);
      if (document.hasFocus()) continue;
      const scope = resolvePushHostScope(clientRef.current);
      void loadPart(() => import('./lib/notes.ts')).then(({ tellOfApproval }) => tellOfApproval(approval, scope)).catch(() => {});
    }
  }, [approvals]);

  useEffect(() => {
    const pendingCreated = recentlyCreatedSessionRef.current;
    if (
      pendingCreated
      && (
        pendingCreated.hostEpoch !== hostEpochRef.current
        || sessions.some((s) => s.id === pendingCreated.id)
        || deletedAtCursorBySession?.[pendingCreated.id] !== undefined
      )
    ) {
      recentlyCreatedSessionRef.current = null;
    }
    if (!activeSessionId && sessions.length > 0) {
      setActiveSessionId(sessions[0]!.id);
      return;
    }
    if (!activeSessionId || connection !== 'connected') return;
    const existsInSessions = sessions.some((s) => s.id === activeSessionId);
    if (existsInSessions) return;
    const explicitlyDeleted = deletedAtCursorBySession?.[activeSessionId] !== undefined;
    const isFreshlyCreated =
      !explicitlyDeleted
      && recentlyCreatedSessionRef.current?.id === activeSessionId
      && recentlyCreatedSessionRef.current.hostEpoch === hostEpochRef.current;
    if (isFreshlyCreated) return;
    const isAuthoritativeSnapshot =
      explicitlyDeleted
      || sessions.length > 0
      || projects.length > 0
      || drivers.length > 0
      || hasCursor;
    if (isAuthoritativeSnapshot) {
      setActiveSessionId(sessions[0]?.id);
    }
  }, [activeSessionId, connection, hasCursor, deletedAtCursorBySession, drivers.length, projects.length, sessions]);

  // GoodVibes may have been updated while the connection was gone. Then the new page is loaded, by itself or with the button in the top bar.
  useEffect(() => {
    if (connection === 'connected') void checkForPwaUpdate().catch(() => undefined);
  }, [connection]);
  const [isAfterStart, setIsAfterStart] = useState(pageBefore !== undefined);
  useEffect(() => whenIdle(() => setIsAfterStart(true)), []);

  useEffect(() => {
    const activeClient = activeClientState ?? clientRef.current;
    setReasoningEffort('medium');
    if (connection !== 'connected' || !activeClient) return undefined;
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
  }, [activeClientState, activeEnvId, connection]);

  useEffect(() => {
    const activeClient = activeClientState ?? clientRef.current;
    setChatLoadError(null);
    if (activeSessionId && connection === 'connected' && activeClient) {
      const reqEpoch = hostEpochRef.current;
      const targetSid = activeSessionId;
      let cancelled = false;
      void activeClient.loadSessionDetail(targetSid).then(() => {
        setFreshSessionId((prev) => (prev === targetSid ? undefined : prev));
      }).catch((err) => {
        if (hostEpochRef.current !== reqEpoch) return;
        if (isRefused(err, 'SESSION_NOT_FOUND')) {
          setActiveSessionId((prev) => (prev === targetSid ? undefined : prev));
        } else if (!cancelled) {
          setChatLoadError(errMsg(err));
        }
      });
      return () => { cancelled = true; };
    }
    return undefined;
  }, [activeClientState, activeEnvId, activeSessionId, chatLoadAttempt, connection]);

  const activeSession = useMemo(
    () => sessions.find((s) => s.id === activeSessionId),
    [sessions, activeSessionId],
  );
  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeSession?.projectId) ?? projects[0],
    [projects, activeSession],
  );
  const activeCwd = activeSession?.worktreePath ?? activeProject?.path ?? '.';

  const openImport = useCallback((program?: string): void => {
    if (isMobileViewport(960)) setSidebarOpen(false);
    setImportStart(program ? { program } : { projectId: selectedProjectId === 'all' ? activeProject?.id : selectedProjectId });
  }, [activeProject?.id, selectedProjectId]);

  useEffect(() => {
    const activeClient = activeClientState ?? clientRef.current;
    const projectPath = activeProject?.path?.trim();
    if (connection !== 'connected' || !activeClient || !projectPath || !isEverythingHere) {
      setWorkspaceTrustPrompt(null);
      return undefined;
    }
    let cancelled = false;
    const reqEpoch = hostEpochRef.current;
    void activeClient
      .call<{ path?: string; status?: 'trusted' | 'untrusted' | 'unknown'; trusted?: boolean }>(
        'workspace.trust.status',
        { path: projectPath },
      )
      .then((res) => {
        if (cancelled || hostEpochRef.current !== reqEpoch) return;
        const resolvedPath = res?.path?.trim() || projectPath;
        if (res?.status === 'unknown') {
          setWorkspaceTrustPrompt({ path: resolvedPath, status: 'unknown' });
        } else if (res?.status === 'untrusted' && !dismissedUntrustedPaths.includes(resolvedPath)) {
          setWorkspaceTrustPrompt({ path: resolvedPath, status: 'untrusted' });
        } else {
          setWorkspaceTrustPrompt(null);
        }
      })
      .catch(() => {
        if (!cancelled && hostEpochRef.current === reqEpoch) {
          setWorkspaceTrustPrompt(null);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeClientState, activeEnvId, activeProject?.path, connection, dismissedUntrustedPaths, isEverythingHere]);

  const decideWorkspaceTrust = useCallback(async (path: string, trusted: boolean): Promise<void> => {
    if (!clientRef.current) return;
    const reqEpoch = hostEpochRef.current;
    setWorkspaceTrustBusy(true);
    try {
      await callWithStepUp('workspace.trust.set', { path, trusted });
      if (hostEpochRef.current !== reqEpoch) return;
      if (!trusted) {
        setDismissedUntrustedPaths((prev) => {
          const next = prev.includes(path) ? prev : [...prev.slice(-63), path];
          safeSetLocalStorage('gv_dismissed_untrusted_workspaces', JSON.stringify(next));
          return next;
        });
      }
      setWorkspaceTrustPrompt((prompt) => (prompt?.path === path ? null : prompt));
      setWorkspaceTrustChanges((count) => count + 1);
      notify(
        trusted
          ? `GoodVibes trusts ${path} now: its skills are on, and its Git hooks run when you commit`
          : `GoodVibes doesn't trust ${path}: its skills stay off, and its Git hooks don't run`,
        trusted ? 'success' : 'info',
      );
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) {
        notify(errMsg(err), 'error');
      }
    } finally {
      if (hostEpochRef.current === reqEpoch) {
        setWorkspaceTrustBusy(false);
      }
    }
  }, [callWithStepUp, notify]);
  const trustFolder = useCallback((folder: string): Promise<void> => decideWorkspaceTrust(folder, true), [decideWorkspaceTrust]);

  const ensureSession = useCallback(async (): Promise<string | undefined> => {
    const client = clientRef.current;
    if (!client) return undefined;
    const hasLiveActiveSession = Boolean(
      activeSessionId
      && (
        sessions.some((s) => s.id === activeSessionId)
        || (
          recentlyCreatedSessionRef.current?.id === activeSessionId
          && recentlyCreatedSessionRef.current.hostEpoch === hostEpochRef.current
          && deletedAtCursorBySession?.[activeSessionId] === undefined
        )
      ),
    );
    if (activeSessionId && hasLiveActiveSession) return activeSessionId;
    const reqEpoch = hostEpochRef.current;
    try {
      let projectId = projects[0]?.id;
      if (!projectId) {
        const p = await callWithStepUp<{ id: string }>(
          'project.upsert',
          { name: 'Workspace', path: newProjectPath.trim() || '.' },
          { idempotencyKey: newIdempotencyKey() },
        );
        if (hostEpochRef.current !== reqEpoch || clientRef.current !== client) return undefined;
        projectId = p.id;
      }
      const created = await callWithStepUp<SessionRecord>('session.create', {
        projectId,
        title: 'New chat',
        driverId: defaultDriver,
      }, { idempotencyKey: newIdempotencyKey() });
      if (hostEpochRef.current !== reqEpoch || clientRef.current !== client) return undefined;
      recentlyCreatedSessionRef.current = { id: created.id, hostEpoch: reqEpoch };
      setFreshSessionId(created.id);
      // Another chat may have been opened meanwhile, and that one stays open.
      setActiveSessionId((now) => (now === activeSessionId ? created.id : now));
      return created.id;
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
      return undefined;
    }
  }, [activeSessionId, callWithStepUp, newProjectPath, notify, defaultDriver, deletedAtCursorBySession, projects, sessions]);

  /** Sends to the chat what was written on another page. When that fails, it stands in the message box of the computer it was for. */
  const sendToChat = async (text: string): Promise<void> => {
    const service = clientRef.current?.getState().serviceId;
    const reqEpoch = hostEpochRef.current;
    const sentAt = performance.now();
    navigate('chat');
    const sid = await ensureSession();
    let failure: string | undefined;
    try {
      if (hostEpochRef.current !== reqEpoch) failure = 'This was not sent, because you went to another computer first.';
      else if (sid) {
        await callWithStepUp('turn.send', { sessionId: sid, content: text }, { idempotencyKey: newIdempotencyKey() });
        return;
      }
    } catch (err) {
      if (!isStepUpCancelledError(err)) failure = errMsg(err);
    }
    const { putInBox } = await loadPart(() => import('./lib/drafts.ts'));
    putInBox(sid, activeEnvId, service, { text, failure, sentAt });
  };

  /**
   * Opens a chat that the service has made, asked for when the page was at `askedAt`. Who has opened another chat since then
   * stays there. On another page the new one is only chosen. False when it isn't in front of the person.
   */
  const openMadeChat = useCallback((id: string, askedAt: { readonly destination: Destination; readonly activeSessionId: string | undefined }): boolean => {
    const now = placeRef.current;
    if (now.activeSessionId !== askedAt.activeSessionId && now.activeSessionId !== id) return false;
    recentlyCreatedSessionRef.current = { id, hostEpoch: hostEpochRef.current };
    setActiveSessionId(id);
    if (now.destination !== askedAt.destination) return false;
    navigate('chat');
    return true;
  }, [navigate]);

  const handleNewChat = useCallback(async (): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    const reqEpoch = hostEpochRef.current;
    const askedAt = placeRef.current;
    try {
      let projectId = activeProject?.id;
      if (!projectId) {
        const p = await callWithStepUp<{ id: string }>('project.upsert', { name: 'Workspace', path: '.' }, { idempotencyKey: newIdempotencyKey() });
        if (hostEpochRef.current !== reqEpoch || clientRef.current !== client) return;
        projectId = p.id;
      }
      const created = await callWithStepUp<SessionRecord>('session.create', {
        projectId,
        title: 'New chat',
        driverId: defaultDriver,
      }, { idempotencyKey: newIdempotencyKey() });
      if (hostEpochRef.current !== reqEpoch || clientRef.current !== client) return;
      setFreshSessionId(created.id);
      openMadeChat(created.id, askedAt);
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [activeProject?.id, callWithStepUp, notify, defaultDriver, openMadeChat]);

  const handleForkSession = useCallback(async (sessionId: string): Promise<void> => {
    const reqEpoch = hostEpochRef.current;
    const askedAt = placeRef.current;
    try {
      const forked = await callWithStepUp<SessionRecord>('session.fork', { sessionId }, { idempotencyKey: newIdempotencyKey() });
      if (hostEpochRef.current !== reqEpoch) return;
      notify(openMadeChat(forked.id, askedAt) ? 'Forked. You are in the new chat.' : 'Forked. The new chat is in the list.', 'success');
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [callWithStepUp, notify, openMadeChat]);

  const handleAutonomyChange = useCallback(async (level: AutonomyLevel): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    const reqEpoch = hostEpochRef.current;
    try {
      await callWithStepUp('autonomy.set', { level });
      if (hostEpochRef.current === reqEpoch && clientRef.current === client) {
        notify(`Autonomy: ${level === 'yolo' ? 'YOLO!' : level}`, 'success');
      }
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [callWithStepUp, notify]);

  const requestAutonomyChange = useCallback((level: AutonomyLevel): void => {
    if (level === 'yolo' && autonomyLevel !== 'yolo') {
      setConfirmYoloPending('autonomy');
      return;
    }
    void handleAutonomyChange(level);
  }, [handleAutonomyChange, autonomyLevel]);

  const handlePermissionModeChange = useCallback(async (mode: PermissionMode): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    const reqEpoch = hostEpochRef.current;
    try {
      await callWithStepUp('permissions.setMode', { mode });
      if (hostEpochRef.current === reqEpoch && clientRef.current === client) {
        notify(`Permission mode: ${mode}`, 'success');
      }
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [callWithStepUp, notify]);

  const requestPermissionModeChange = useCallback((mode: PermissionMode): void => {
    dispatchPermissionModeChange(mode, {
      currentMode: permissionMode,
      onConfirmYolo: () => setConfirmYoloPending('permission-mode'),
      onApply: handlePermissionModeChange,
    });
  }, [handlePermissionModeChange, permissionMode]);

  const handleReasoningEffortChange = useCallback((effort: ReasoningEffort): void => {
    setReasoningEffort(effort);
    const reqEpoch = hostEpochRef.current;
    void callWithStepUp('settings.set', { key: 'model.reasoningEffort', value: effort }).catch((err) => {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    });
  }, [callWithStepUp, notify]);

  const selectSession = useCallback((id: string, opts?: { readonly freshlyCreated?: boolean | undefined }) => {
    if (opts?.freshlyCreated) {
      recentlyCreatedSessionRef.current = { id, hostEpoch: hostEpochRef.current };
    }
    setActiveSessionId(id);
  }, []);

  const handleSlashCommand = useCallback(async (raw: string): Promise<boolean> => {
    const { executeAppSlashCommand } = await loadPart(() => import('./app/commands-and-palette.ts'));
    return executeAppSlashCommand(raw, {
      client: clientRef.current,
      rights,
      callRpc: callWithStepUp,
      activeSessionId,
      activeCwd,
      ensureSession,
      handleNewChat,
      forkSession: handleForkSession,
      navigate,
      openInspector,
      openSettingsTab,
      requestAutonomyChange,
      requestPermissionModeChange,
      notify,
    });
  }, [activeCwd, activeSessionId, callWithStepUp, ensureSession, handleForkSession, handleNewChat, navigate, notify, openInspector, openSettingsTab, requestAutonomyChange, requestPermissionModeChange, rights]);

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
        activeElement: typeof document !== 'undefined' ? document.activeElement : null,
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
        if (settingsOpen) setSettingsOpen(false);
        else openSettingsTab();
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
          || preservedWorktreeConfirm !== null
          || sharePasscodePrompt !== null
          || confirmYoloPending !== null
          || confirmDenyApproval !== null
          || paletteOpen
          || artifactsOpen
          || settingsOpen
          || shortcutsOpen
          || pluginQuestion !== undefined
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
  }, [accountMenuOpen, activeSession?.status, activeSessionId, activeStepUpPrompt, artifactsOpen, callWithStepUp, confirmDeleteId, confirmDenyApproval, confirmYoloPending, destination, handleNewChat, notify, openSettingsTab, paletteOpen, pluginQuestion, preservedWorktreeConfirm, renamingSessionId, settingsOpen, sharePasscodePrompt, shortcutsOpen, signedOut, toggleInspector, toggleSidebar]);

  const paletteContext: AppPaletteContext = useMemo(() => ({
    rights,
    activeSessionId,
    forkCurrentSession: () => { if (activeSessionId) void handleForkSession(activeSessionId); },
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
  }), [activeSessionId, handleForkSession, handleNewChat, handleSelectTheme, navigate, notify, openInspector, openPhoneNode, openSettingsTab, requestAutonomyChange, requestPermissionModeChange, rights, toggleInspector]);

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
      setNewProjectPath((now) => (now === newProjectPath ? '' : now));
      notify('The project was added.', 'success');
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) {
        notify(err instanceof Error ? err.message : String(err), 'error');
      }
    }
  }, [callWithStepUp, newProjectPath, notify]);

  /** The computers this app knows and can ask. */
  const machinesToAsk = () => machines.flatMap(({ machineId, connections, environmentId, label, connected }) => {
    const client = clientOfMachine(environmentId);
    return client
      ? [{ id: machineId, formerIds: connections, name: label ?? environmentId, client, connection: environmentId, isReachable: connected }]
      : [];
  });

  const handleCommitRename = useCallback(async (sessionId: string): Promise<void> => {
    const reqEpoch = hostEpochRef.current;
    const nextTitle = renameText.trim();
    try {
      await callWithStepUp('session.update', { sessionId, title: nextTitle });
    } catch (err) {
      if (hostEpochRef.current !== reqEpoch) return;
      if (!isStepUpCancelledError(err)) notify(errMsg(err), 'error');
      // The new title is still typed there. The field takes the focus, so it stays closed while something else is being written.
      if (!isEditableKeyTarget(document.activeElement)) setRenamingSessionId((now) => now ?? sessionId);
      return;
    }
    if (hostEpochRef.current === reqEpoch && renameTextRef.current === renameText) {
      setRenamingSessionId((prev) => (prev === sessionId ? null : prev));
    }
  }, [callWithStepUp, notify, renameText]);

  const handleRespondPluginPrompt = useCallback(async (resp: {
    readonly promptId: string;
    readonly value?: string | boolean | undefined;
    readonly cancelled: boolean;
  }): Promise<void> => {
    if (!clientRef.current) return;
    const reqEpoch = hostEpochRef.current;
    try {
      const { resolved } = await callWithStepUp<{ readonly resolved: boolean }>('plugins.respondPrompt', {
        promptId: resp.promptId,
        ...(resp.cancelled ? { cancelled: true } : { value: resp.value, cancelled: false }),
      });
      if (!resolved && !resp.cancelled && hostEpochRef.current === reqEpoch) notify(PLUGIN_QUESTION_IS_OVER, 'info');
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [callWithStepUp, notify]);

  const filteredSessions = useMemo(() => {
    const words = foldedSearchTerms(filterText);
    return sessions
      .filter((s) => selectedProjectId === 'all' || s.projectId === selectedProjectId)
      .filter((s) => (showArchived ? archivedSet.has(s.id) : !archivedSet.has(s.id)))
      .filter((s) => words.length === 0 || holdsEveryTerm(foldSearchText(s.title), words))
      .sort((a, b) => Number(pinnedSet.has(b.id)) - Number(pinnedSet.has(a.id)) || b.updatedAt - a.updatedAt);
  }, [sessions, selectedProjectId, showArchived, archivedSet, filterText, pinnedSet]);
  const recentSessions = useMemo(() => filteredSessions.slice(0, 5), [filteredSessions]);
  const activeFleetCount = fleet.filter((n) => !n.isBackgroundService && n.status === 'running').length;

  const banners = (
    <>
      {isDesktopShell() && (
        <Suspense fallback={null}>
          <DesktopHosts
            openPool={ensurePool}
            environments={poolEnvironments}
            activeEnvId={activeEnvId}
            connection={connection}
            lastError={lastError}
            shows={destination === 'chat' && activeSessionId ? `session/${activeSessionId}`
              : destination === 'plugins' && activePluginPageKey ? `plugins/${activePluginPageKey}` : destination}
            onSwitchEnvironment={handleSwitchPoolEnvironment}
            onSwitchHost={handleSwitchHost}
          />
        </Suspense>
      )}
      {guestShareBanner && (
        <div className="gv-banner" role="status" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 12px', fontSize: 12 }}>
          <span>
            {`You opened this chat with a link, and can ${guestShareBanner.role === 'participate' ? 'read and write' : 'only read'} in it`}
            {guestShareBanner.expiresAt ? ` until ${new Date(guestShareBanner.expiresAt).toLocaleString()}.` : '.'}
          </span>
          <button type="button" className="gv-btn" onClick={() => setGuestShareBanner(null)}>Dismiss</button>
        </div>
      )}

      {shareRedeemError && (
        <div className="gv-banner gv-banner-error" role="alert" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '6px 12px', fontSize: 12 }}>
          <span>{shareRedeemError}</span>
          <button type="button" className="gv-btn" onClick={() => setShareRedeemError(null)}>Dismiss</button>
        </div>
      )}

      {sharePasscodePrompt && (
        <div className="gv-banner" role="dialog" aria-label="Passcode of the shared chat" style={{ display: 'flex', alignItems: 'center', gap: 8, padding: '8px 12px', flexWrap: 'wrap' }}>
          <span style={{ fontSize: 12 }}>{sharePasscodePrompt.message}</span>
          <input
            type="password"
            className="gv-input"
            aria-label="Share link passcode"
            placeholder="Enter passcode"
            value={sharePasscodeInput}
            disabled={shareRedeemBusy}
            onChange={(e) => setSharePasscodeInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && sharePasscodeInput.trim()) {
                void submitShareRedeem(sharePasscodePrompt.token, sharePasscodeInput);
              }
            }}
          />
          <button
            type="button"
            className="gv-btn gv-btn-accent"
            disabled={shareRedeemBusy || !sharePasscodeInput.trim()}
            onClick={() => void submitShareRedeem(sharePasscodePrompt.token, sharePasscodeInput)}
          >
            {shareRedeemBusy ? 'Opening…' : 'Open Chat'}
          </button>
          <button
            type="button"
            className="gv-btn"
            disabled={shareRedeemBusy}
            onClick={() => {
              leaveShareLink();
              setSharePasscodeInput('');
            }}
          >
            Cancel
          </button>
        </div>
      )}
    </>
  );

  if (signedOut) {
    return (
      <ErrorBoundary>
        {banners}
        <Suspense fallback={null}>
          <LazySignedOutGate
            connection={connection}
            lastError={lastError}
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
          {activeStepUpPrompt !== null && connection === 'connected' && (
            <StepUpVerificationModal
              key={hostMountKey}
              open
              prompt={activeStepUpPrompt}
              client={activeGlobalStepUpMatchesHost && activeGlobalStepUp ? activeGlobalStepUp.client : (rawClientRef.current ?? clientRef.current)}
              onCancel={handleActiveStepUpCancel}
              onVerified={handleActiveStepUpVerified}
            />
          )}
        </Suspense>

        <ToastStack toasts={toasts} onDismiss={dismissToast}><Suspense fallback={null}><NoticeRoom /></Suspense></ToastStack>
      </ErrorBoundary>
    );
  }

  return (
    <ErrorBoundary>
      <ClientStoreContext.Provider value={clientStore}>
      <OpenImport.Provider value={isEverythingHere ? openImport : undefined}>
      <div className={`gv-shell ${sidebarOpen ? '' : 'sidebar-collapsed'}`}>
        {((isNarrowViewport && sidebarOpen) || inspectorOpen) && (
          <button
            type="button"
            className="gv-mobile-backdrop"
            aria-label="Close the menu"
            onClick={() => {
              setSidebarOpen(false);
              setInspectorOpen(false);
            }}
          />
        )}
        <Suspense fallback={<aside className={`gv-sidebar ${sidebarOpen ? '' : 'rail'}`} aria-label="Primary Navigation" />}>
          <AppSidebar
            sidebarOpen={sidebarOpen}
            isNarrowViewport={isNarrowViewport}
            rights={rights}
            destination={destination}
            connection={connection}
            approvalsCount={approvals.length}
            projects={projects}
            activeProjectName={activeProject?.name}
            selectedProjectId={selectedProjectId}
            onSelectProjectId={setSelectedProjectId}
            newProjectPath={newProjectPath}
            onChangeNewProjectPath={setNewProjectPath}
            onAddProject={handleAddProject}
            showArchived={showArchived}
            onToggleShowArchived={() => setShowArchived((v) => !v)}
            archivedCount={archivedSet.size}
            showFilterInput={showFilterInput}
            onToggleShowFilterInput={() => setShowFilterInput((v) => !v)}
            filterText={filterText}
            onChangeFilterText={setFilterText}
            filteredSessions={filteredSessions}
            secretPrompts={pendingSecretPrompts}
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
            onTogglePin={(id) => togglePlace('pinned', id)}
            onForkSession={handleForkSession}
            onToggleArchive={(id) => togglePlace('archived', id)}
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
            poolEnvironments={machines}
            activeEnvId={activeEnvId}
            onSwitchPoolEnvironment={handleSwitchPoolEnvironment}
            onOpenSettingsTab={openSettingsTab}
            onOpenShortcuts={() => setShortcutsOpen(true)}
            onSignOut={handleSignOut}
            pluginLines={pluginScreen.lines}
            pluginWidgets={pluginScreen.widgets}
          />
        </Suspense>

        <main className="gv-main">
          <AppTopbar
            hostMountKey={hostMountKey}
            rights={rights}
            destination={destination}
            activeSession={activeSession}
            activeProject={activeProject}
            connection={connection}
            autonomyLevel={autonomyLevel}
            activeFleetCount={activeFleetCount}
            inspectorOpen={inspectorOpen}
            pluginLines={pluginScreen.lines}
            onToggleSidebar={toggleSidebar}
            onChangeAutonomy={handleAutonomyChange}
            onOpenPalette={() => setPaletteOpen(true)}
            onOpenArtifacts={() => setArtifactsOpen(true)}
            onOpenInspector={openInspector}
            onToggleInspector={toggleInspector}
            onNotify={notify}
          />

          {banners}

          {connection === 'connected' && failedModules !== undefined && failedModules.length > 0 && (
            <div className="gv-banner-warn gv-row-between" role="alert" style={{ fontSize: 12 }}>
              <div>{failedModules.map((failed) => <div key={failed.id}>{failedModuleText(failed)}</div>)}</div>
              <button type="button" className="gv-btn" onClick={() => openSettingsTab('modules')}>Open Modules</button>
            </div>
          )}
          {isAfterStart && (
            <Suspense fallback={null}>
              <DateReminders client={activeClientState} store={clientStore} isConnected={connection === 'connected'} onNotify={notify} />
            </Suspense>
          )}

          {workspaceTrustPrompt && connection === 'connected' && (
            <div
              className="gv-banner"
              role="region"
              aria-label="Do you trust this folder?"
              style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, padding: '8px 12px', fontSize: 12, flexWrap: 'wrap' }}
            >
              <span>
                <strong>Do you trust the folder {workspaceTrustPrompt.path}?</strong>{' '}
                Until you do, its skills stay off and its Git hooks don't run.
              </span>
              <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
                <button
                  type="button"
                  className="gv-btn gv-btn-accent"
                  disabled={workspaceTrustBusy}
                  onClick={() => void decideWorkspaceTrust(workspaceTrustPrompt.path, true)}
                >
                  {workspaceTrustBusy ? 'Saving…' : 'Trust Folder'}
                </button>
                <button
                  type="button"
                  className="gv-btn"
                  disabled={workspaceTrustBusy}
                  onClick={() => void decideWorkspaceTrust(workspaceTrustPrompt.path, false)}
                >
                  Not This Folder
                </button>
              </span>
            </div>
          )}

          {/* For a host of the desktop app its own line says why it is away */}
          {((connection !== 'connected' && !activeEnvId.startsWith(HOST_ENV)) || pendingPair !== null || blockedExternalNotice !== undefined || activeStepUpPrompt !== null) && (
            <Suspense fallback={null}>
              <ConnectionGate
                key={hostMountKey}
                connection={connection}
                lastError={lastError}
                initialPairCode={pendingPair?.code}
                initialDaemonUrl={pendingPair?.daemonUrl ?? (activeEnvId !== 'default' ? (clientRef.current?.getActiveRoute()?.httpBaseUrl ?? clientRef.current?.getActiveRoute()?.url) : undefined)}
                crossOriginWarning={pendingPair?.crossOriginWarning}
                blockedExternalNotice={blockedExternalNotice}
                stepUpPrompt={connection === 'connected' ? null : activeStepUpPrompt}
                client={rawClientRef.current ?? clientRef.current}
                onStepUpVerified={async (assertion, prompt) => {
                  if (activeStepUpPrompt) {
                    await handleActiveStepUpVerified(assertion, prompt?.promptId);
                    return;
                  }
                  const targetClient = rawClientRef.current ?? clientRef.current;
                  if (!targetClient || !prompt) {
                    throw new Error('The connection is gone. Connect again, then use the passkey.');
                  }
                  const reqEpoch = hostEpochRef.current;
                  const { submitConnectionStepUpAssertion } = await loadPart(() => import('./lib/step-up-answer.ts'));
                  await submitConnectionStepUpAssertion(targetClient, prompt, assertion);
                  if (hostEpochRef.current !== reqEpoch || (rawClientRef.current ?? clientRef.current) !== targetClient) {
                    return;
                  }
                  await targetClient.resume();
                  notify('Your passkey was right. You are connected again.', 'success');
                }}
                onDismissStepUp={
                  connection !== 'connected' && activeStepUpPrompt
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
            </Suspense>
          )}

          {destination === 'chat' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Chat…</div>}>
              <ChatView
                key={hostMountKey}
                client={clientRef.current}
                clientStore={clientStore}
                hostId={activeEnvId}
                activeSession={activeSession}
                isFresh={activeSessionId !== undefined && activeSessionId === freshSessionId}
                loadError={chatLoadError ?? undefined}
                onLoadAgain={() => setChatLoadAttempt((n) => n + 1)}
                activeProjectName={activeProject?.name}
                activeCwd={activeCwd}
                reasoningEffort={reasoningEffort}
                onChangeReasoningEffort={isEverythingHere ? handleReasoningEffortChange : undefined}
                onSlashCommand={handleSlashCommand}
                onNotify={notify}
                onSelectSession={(id, opts) => { selectSession(id, opts); navigate('chat'); }}
                onEnsureSession={ensureSession}
                onOpenSettings={(section, row) => openSettingsTab(section ?? 'harnesses', row)}
                onOpenInspectorTab={(tab) => openInspector(tab)}
              />
            </Suspense>
          )}

          {destination === 'work' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Work…</div>}>
              <ClientStateBridge store={clientStore}>
                {(state) => (
                  <WorkView
                    key={hostMountKey}
                    client={clientRef.current}
                    hostId={activeEnvId}
                    state={state}
                    activeProjectId={activeProject?.id}
                    activeCwd={activeCwd}
                    initialTab={workInitialTab}
                    focusApprovalId={focusApprovalId}
                    onSelectSession={(id) => { setActiveSessionId(id); navigate('chat'); }}
                    usageMachines={machinesToAsk()}
                    onOpenConversation={(id, chosen) => {
                      const environmentId = machines.find(({ machineId }) => machineId === chosen)?.environmentId ?? chosen;
                      if (environmentId !== activeEnvId && !handleSwitchPoolEnvironment(environmentId)) return;
                      setActiveSessionId(id);
                      navigate('chat');
                    }}
                    onNotify={notify}
                  />
                )}
              </ClientStateBridge>
            </Suspense>
          )}

          {destination === 'library' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Library…</div>}>
              <ClientStateBridge store={clientStore}>
                {(state) => (
                  <LibraryView
                    key={hostMountKey}
                    client={clientRef.current}
                    state={state}
                    activeCwd={activeCwd}
                    onNotify={notify}
                    onInsertPrompt={(text) => void sendToChat(text)}
                  />
                )}
              </ClientStateBridge>
            </Suspense>
          )}

          {destination === 'personal' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Personal…</div>}>
              <ClientStateBridge store={clientStore}>
                {(state) => (
                  <PersonalView key={hostMountKey} client={clientRef.current} state={state} hostId={activeEnvId} onNotify={notify} />
                )}
              </ClientStateBridge>
            </Suspense>
          )}

          {destination === 'places' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Places…</div>}>
              <ClientStateBridge store={clientStore}>
                {(state) => (
                  <PlacesView
                    key={hostMountKey}
                    client={clientRef.current}
                    state={state}
                    activeProjectId={activeProject?.id}
                    activeCwd={activeCwd}
                    initialTab={placesInitialTab}
                    phoneExecutor={activePhoneExecutor}
                    connections={{
                      poolEnvironments: machines,
                      activeEnvironmentId: activeEnvId,
                      others: machinesToAsk().filter(({ connection, isReachable }) => isReachable && connection !== activeEnvId),
                      onSelectEnvironment: handleSwitchPoolEnvironment,
                      onDisconnectEnvironment: handleDisconnectPoolEnvironment,
                    }}
                    onNotify={notify}
                  />
                )}
              </ClientStateBridge>
            </Suspense>
          )}
          {destination === 'plugins' && (
            <Suspense fallback={<div className="gv-lazy-fallback">Loading Plugins…</div>}>
              <ClientStateBridge store={clientStore}>
                {(state) => (
                  <PluginPageView
                    key={hostMountKey}
                    client={clientRef.current}
                    state={state}
                    activePluginPageKey={activePluginPageKey}
                    onSelectPluginPageKey={(nextKey) => openPluginPage(nextKey)}
                    onOpenPluginSettings={() => openSettingsTab('plugins')}
                    onNotify={notify}
                  />
                )}
              </ClientStateBridge>
            </Suspense>
          )}
        </main>

        {inspectorOpen && clientRef.current && (
          <Suspense fallback={<aside className="gv-inspector"><div className="gv-lazy-fallback">Loading the Side Panel…</div></aside>}>
            <ClientStateBridge store={clientStore}>
              {(state) => (
                <InspectorPanels
                  key={hostMountKey}
                  client={clientRef.current!}
                  hostId={activeEnvId}
                  state={state}
                  activeTab={inspectorTab}
                  onSelectTab={setInspectorTab}
                  initialPluginPanelKey={selectedPluginPanelKey}
                  onSelectPluginPanelKey={setSelectedPluginPanelKey}
                  onOpenPluginPage={(key) => {
                    setInspectorOpen(false);
                    openPluginPage(key);
                  }}
                  activeCwd={activeCwd}
                  activeProjectId={activeProject?.id}
                  activeSessionId={activeSessionId}
                  onClose={() => setInspectorOpen(false)}
                  onNotify={notify}
                  trustChanges={workspaceTrustChanges}
                  onTrustFolder={trustFolder}
                  onSelectSession={(id) => { setActiveSessionId(id); navigate('chat'); }}
                  onSendToChat={(text) => void sendToChat(text)}
                />
              )}
            </ClientStateBridge>
          </Suspense>
        )}
      </div>

      {settingsOpen && (
        <Suspense fallback={null}>
          <ClientStateBridge store={clientStore}>
            {(state) => (
              <SettingsModal
                key={hostMountKey}
                open={settingsOpen}
                initialSection={settingsSection}
                initialRow={settingsRow}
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
                onChangeReasoningEffort={handleReasoningEffortChange}
                onNotify={notify}
                onOpenPhoneNode={openPhoneNode}
                onSignOut={handleSignOut}
              />
            )}
          </ClientStateBridge>
        </Suspense>
      )}

      {paletteOpen && (
        <Suspense fallback={null}>
          <LazyCommandPaletteHost
            key={hostMountKey}
            open={paletteOpen}
            onClose={() => setPaletteOpen(false)}
            client={clientRef.current}
            paletteContext={paletteContext}
            recentSessions={recentSessions}
            onSelectSession={(id) => { setActiveSessionId(id); navigate('chat'); }}
          />
        </Suspense>
      )}

      {artifactsOpen && (
        <ArtifactsPanelBridge
          store={clientStore}
          sessionId={activeSessionId}
          activeCwd={activeCwd}
          onClose={() => setArtifactsOpen(false)}
          onNotify={notify}
        />
      )}

      {shortcutsOpen && (
        <Suspense fallback={null}>
          <ShortcutsModal open={shortcutsOpen} onClose={() => setShortcutsOpen(false)} />
        </Suspense>
      )}

      {confirmDeleteId !== null && (
        <Suspense fallback={null}>
          <ConfirmDialog
            open
            title="Delete This Chat?"
            message="The chat and its checkpoints are deleted for good. Its worktree stays when it has uncommitted files or commits that aren't merged."
            confirmLabel="Delete"
            danger
            onCancel={() => setConfirmDeleteId(null)}
            onConfirm={async () => {
              const targetId = confirmDeleteId;
              setConfirmDeleteId(null);
              if (!targetId) return;
              const reqEpoch = hostEpochRef.current;
              try {
                const res = await callWithStepUp<SessionDeleteRpcResult>('session.delete', { sessionId: targetId });
                if (hostEpochRef.current !== reqEpoch) return;
                if (activeSessionId === targetId) setActiveSessionId(undefined);
                const outcome = formatSessionDeleteOutcome(res);
                const isAskable = outcome.preserved && isEverythingHere;
                notify(outcome.preserved && !isAskable ? outcome.message : CHAT_DELETED, 'info');
                if (isAskable) {
                  setPreservedWorktreeConfirm({
                    sessionId: targetId,
                    warning: outcome.message,
                    ...(outcome.worktreePath ? { worktreePath: outcome.worktreePath } : {}),
                    ...(outcome.branchName ? { branchName: outcome.branchName } : {}),
                    ...(outcome.preservedWorktrees ? { preservedWorktrees: outcome.preservedWorktrees } : {}),
                  });
                }
              } catch (err) {
                if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
              }
            }}
          />
        </Suspense>
      )}

      {preservedWorktreeConfirm !== null && (
        <Suspense fallback={null}>
          <ConfirmDialog
            open
            title="Remove the Chat's Worktree Too?"
            message={preservedWorktreeConfirm.preservedWorktrees
              ? 'The chat is deleted, and its worktree is still there. You can remove it together with its branch.'
              : preservedWorktreeConfirm.warning}
            confirmLabel="Remove Anyway"
            danger
            onCancel={() => setPreservedWorktreeConfirm(null)}
            onConfirm={async () => {
              const target = preservedWorktreeConfirm;
              setPreservedWorktreeConfirm(null);
              if (!target) return;
              const reqEpoch = hostEpochRef.current;
              const worktreesToDiscard: readonly PreservedWorktreeSummary[] =
                target.preservedWorktrees && target.preservedWorktrees.length > 0
                  ? target.preservedWorktrees
                  : target.worktreePath
                    ? [{ worktreePath: target.worktreePath, ...(target.branchName ? { branchName: target.branchName } : {}) }]
                    : [];
              try {
                if (worktreesToDiscard.length === 0) {
                  const res = await callWithStepUp<SessionDeleteRpcResult>('session.delete', {
                    sessionId: target.sessionId,
                    forceDeleteWorktree: true,
                  });
                  if (hostEpochRef.current !== reqEpoch) return;
                  if (res?.worktreeRemoved === true) {
                    notify('Removed the worktree', 'info');
                  } else {
                    notify('The worktree was not removed.', 'error');
                  }
                  return;
                }
                for (const wt of worktreesToDiscard) {
                  const res = await callWithStepUp<SessionDeleteRpcResult>('session.delete', {
                    sessionId: target.sessionId,
                    forceDeleteWorktree: true,
                    worktreePath: wt.worktreePath,
                    ...(wt.branchName ? { branchName: wt.branchName } : {}),
                  });
                  if (hostEpochRef.current !== reqEpoch) return;
                  if (res?.worktreeRemoved !== true) {
                    notify(`The worktree at ${wt.worktreePath} was not removed.`, 'error');
                    return;
                  }
                }
                notify('Removed the worktree', 'info');
              } catch (err) {
                if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
              }
            }}
          >
            {preservedWorktreeConfirm.preservedWorktrees?.map((wt) => (
              <div key={wt.worktreePath} style={{ margin: '0 0 12px', fontSize: 13, overflowWrap: 'anywhere' }}>
                {wt.lost?.length === 0
                  ? `The worktree${wt.branchName ? ` on the branch "${wt.branchName}"` : ''} at ${wt.worktreePath} has ${wt.reason ?? 'unmerged commits'}, which are on another branch or a remote as well.`
                  : `This is only in the worktree${wt.branchName ? ` on the branch "${wt.branchName}"` : ''} at ${wt.worktreePath}, and is lost for good:`}
                <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
                  {(wt.lost ?? (wt.reason ? [wt.reason] : [])).map((line) => <li key={line}>{line}</li>)}
                </ul>
              </div>
            ))}
          </ConfirmDialog>
        </Suspense>
      )}

      {confirmDenyApproval !== null && (
        <Suspense fallback={null}>
          <ConfirmDialog
            open
            title="Deny This?"
            message={(() => {
              const matched = approvals.find((a) => a.id === confirmDenyApproval.approvalId);
              return matched
                ? `The link you opened denies what the agent is asking you: "${matched.summary}".`
                : 'The link you opened denies something the agent is asking you.';
            })()}
            confirmLabel={connection === 'connected' ? 'Deny' : 'Connecting…'}
            confirmDisabled={connection !== 'connected' || !clientRef.current}
            danger
            onCancel={() => setConfirmDenyApproval(null)}
            onConfirm={async () => {
              const pending = confirmDenyApproval;
              if (!pending || !clientRef.current || connection !== 'connected') return;
              setConfirmDenyApproval(null);
              if (hostEpochRef.current !== pending.hostEpoch) return;
              const activeScope = resolvePushHostScope(clientRef.current);
              const isHostMismatch = Boolean(
                (pending.targetEnvId && activeEnvIdRef.current !== pending.targetEnvId)
                || (pending.targetHostScope && activeScope && activeScope !== pending.targetHostScope)
                || (pending.targetHostScope && !activeScope),
              );
              if (isHostMismatch) {
                notify('Nothing was denied, as this was asked on another computer. Switch to it first.', 'info');
                return;
              }
              const reqEpoch = hostEpochRef.current;
              try {
                await callWithStepUp('approval.resolve', { approvalId: pending.approvalId, approved: false });
                if (hostEpochRef.current === reqEpoch) {
                  notify('Denied.', 'info');
                }
              } catch (err) {
                if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
              }
            }}
          />
        </Suspense>
      )}

      {confirmYoloPending !== null && (
        <Suspense fallback={null}>
          <ConfirmDialog
            open
            title={confirmYoloPending === 'permission-mode' ? 'Enable YOLO! Permission Mode?' : 'Enable YOLO! Autonomy Mode?'}
            message={YOLO_MESSAGE}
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
        </Suspense>
      )}

      {pluginQuestion && (
        <Suspense fallback={null}>
          <PluginPromptModal
            prompt={pluginQuestion}
            onRespond={handleRespondPluginPrompt}
          />
        </Suspense>
      )}
      {activeStepUpPrompt !== null && connection === 'connected' && (
        <Suspense fallback={null}>
          <StepUpVerificationModal
            key={hostMountKey}
            open
            prompt={activeStepUpPrompt}
            client={activeGlobalStepUpMatchesHost && activeGlobalStepUp ? activeGlobalStepUp.client : (rawClientRef.current ?? clientRef.current)}
            onCancel={handleActiveStepUpCancel}
            onVerified={handleActiveStepUpVerified}
          />
        </Suspense>
      )}

      {importStart && clientRef.current && (
        <Suspense fallback={null}>
          <ImportConversations
            key={hostMountKey}
            client={clientRef.current}
            projects={projects}
            start={importStart}
            onClose={() => setImportStart(null)}
            onOpenSession={(id) => {
              setImportStart(null);
              setSettingsOpen(false);
              selectSession(id, { freshlyCreated: true });
              navigate('chat');
            }}
            onNotify={notify}
          />
        </Suspense>
      )}

      <ToastStack toasts={toasts} onDismiss={dismissToast}>
        {activePhoneExecutor && clientRef.current && (
          <Suspense fallback={null}>
            <PhoneAnswers client={clientRef.current} executor={activePhoneExecutor} onNotify={notify} />
          </Suspense>
        )}
        {isAfterStart && (
          <Suspense fallback={null}>
            <AfterStart client={activeClientState} computer={activeEnvId} store={clientStore} isConnected={connection === 'connected'} onNotify={notify} />
          </Suspense>
        )}
      </ToastStack>
      </OpenImport.Provider>
      </ClientStoreContext.Provider>
    </ErrorBoundary>
  );
}
