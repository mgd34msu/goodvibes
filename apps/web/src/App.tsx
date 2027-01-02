import { Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { flushSync } from 'react-dom';
import {
  chooseReasoningEffort, deleteChatText, folderOfChat, heldLevelText, isRefused, levelOfChat, modeOfChat, moveChat, newIdempotencyKey, ofThisChat, replyToStop,
  SIGNED_OUT, SignInRefusedError, whenLoaded, type ClientRuntimeState, type GoodVibesClient, type LeftWorktree, type LevelPicked,
} from '@goodvibes/client-runtime';
import { permissionModeToAutonomyLevel, type AutonomyLevel, type PermissionMode, type ReasoningChoice, type SessionRecord } from '@goodvibes/contracts';
import { ASSISTANT_CHAT_ID } from '@goodvibes/contracts/assistant-chat';
import { failedModuleText } from '@goodvibes/contracts/module-start-failures';
import { NOTHING_SHOWN, PLUGIN_QUESTION_IS_OVER } from '@goodvibes/contracts/plugin-screen';
import { foldSearchText, foldedSearchTerms, holdsEveryTerm } from '@goodvibes/contracts/search-text';
import { ErrorBoundary, ToastStack, type ToastItem } from './components/AppChromeOverlays.tsx';
import type { ImportStart } from './components/ImportConversations.tsx';
import type { InspectorTab } from './components/InspectorPanels.tsx';
import type { LeftOfChat } from './components/RemainingWorktrees.tsx';
import type { SettingsSection, UiDensity } from './components/SettingsModal.tsx';
import { ShareLinkPending } from './components/ShareLinkPending.tsx';
import { Tab } from './components/Tab.tsx';
import { aboutToChange, tellOfClicks } from './lib/click-guard.ts';
import {
  ClientStoreContext, useClientStore, useConnectionState, useDriverState, useFleet,
  useHasCursor, useLastError, useListedChats, usePendingApprovals, usePendingSecretPrompts, usePermissionState, useProjectList, useSessionList,
} from './lib/client-store.ts';
import {
  consumePairingFragment, defaultSameOriginWsUrl, HOST_ENV, isDesktopShell, subscribeDesktopMenuEvents,
  type ResolvedDaemonConnection,
} from './lib/desktop-bridge.ts';
import { evaluateAppGlobalShortcut, hasOpenModalInDom, isEditableKeyTarget } from './lib/keyboard-shortcut-guards.ts';
import { lazy, loadPart, whenIdle } from './lib/lazy-part.ts';
import { hasOpenModal } from './lib/modal-stack-state.ts';
import type { Renamed } from './lib/rename-drafts.ts';
import { messageField } from './lib/toast-placement.ts';
import { OpenImport } from './lib/import-dialog-state.ts';
import { chatBefore, forgetPlace, goOnFor, keepChat, pageBefore, placeBefore, usePlaceState } from './lib/page-state.ts';
import { dispatchPermissionModeChange, YOLO_MESSAGE } from './lib/permission-mode-guard.ts';
import { usePersistPluginUiState, usePluginUiPersistence } from './lib/plugin-ui-state.ts';
import { resolvePushHostScope } from './lib/push-scope.ts';
import { MACHINE_PAGE_MODULES } from './lib/page-modules.ts';
import { hasDestination, isSwitchedOff, mayDoEverything } from './lib/rights.ts';
import { errMsg } from './lib/rpc-helpers.ts';
import { isInputMethodKey, isMobileViewport, safeGetLocalStorage, safeSetLocalStorage } from './lib/safe-browser.ts';
import { forgetEndedSecretDrafts } from './lib/secret-drafts.ts';
import {
  forgetShareLink, keepShareLink, keepShareSignIn, keptShareLink, setSharePageState, sharePageState, type ShareLinkToOpen,
} from './lib/share-link-state.ts';
import type { ShareRedeemSuccess } from './lib/share-redeem.ts';
import { sayWhatIsShown } from './lib/visible-chats.ts';
import { isStepUpCancelledError } from './lib/step-up-rpc.ts';
import { chooseTheme, keepTheme, readTheme, type UiTheme } from './lib/themes.ts';
import { typeAhead } from './lib/type-ahead.ts';
import { normalizeDeepLinkPath, type TabDeepLinkRequest, type WayIn, type WorkSubTab } from './lib/work-deeplink.ts';
import { AppTopbar } from './app/AppTopbar.tsx';
import { ArtifactsPanelBridge, ClientStateBridge } from './app/ClientStoreBridge.tsx';
import { performSignOutReset, type SignOutResetHooks } from './app/signout-reset.ts';
import type { AppPaletteContext, AppSlashCommandContext } from './app/commands-and-palette.ts';
import {
  buildClientRoutes, normalizeHttpBaseUrl, readHashDestination, type Destination,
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

export interface SessionDeleteRpcResult {
  readonly ok?: boolean | undefined;
  readonly worktreePreserved?: boolean | undefined;
  readonly worktreeRemoved?: boolean | undefined;
  readonly removedWorktreePaths?: readonly string[] | undefined;
  readonly worktreePath?: string | undefined;
  readonly branchName?: string | undefined;
  readonly preservedWorktrees?: readonly LeftWorktree[] | undefined;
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

/** Takes the link that is opened out of the address. */
function takeShareLink(): ShareLinkToOpen | undefined {
  const extracted = extractShareTokenFromLocation(window.location);
  if (!extracted) return undefined;
  try {
    window.history.replaceState(null, '', extracted.cleanedUrl);
  } catch {
    // Restricted history API
  }
  return keepShareLink(extracted.token);
}

/** Puts the open page into the address, so that it is there again when it is loaded again, and Back leads to the one before. */
function pushHash(hash: string): void {
  if (window.location.hash === hash) return;
  try {
    window.history.pushState(null, '', hash);
  } catch {
    window.location.hash = hash;
  }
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
  readonly preservedWorktrees?: readonly LeftWorktree[] | undefined;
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
  buildClientRoutes, normalizeHttpBaseUrl, performSignOutReset, type AppPaletteContext, type AppSlashCommandContext, type SignOutResetHooks,
};

const PageBanners = lazy(() => import('./components/PageBanners.tsx').then((m) => ({ default: m.PageBanners })));
const AssistantStateSync = lazy(() => import('./components/AssistantStateSync.tsx').then((m) => ({ default: m.AssistantStateSync })));
const AssistantPage = lazy(() => import('./components/AssistantPage.tsx').then((m) => ({ default: m.AssistantPage })));
const DeferredStartup = lazy(() => import('./components/DeferredStartup.tsx').then((m) => ({ default: m.DeferredStartup })));
const AppSidebar = lazy(() => import('./app/AppSidebar.tsx').then((m) => ({ default: m.AppSidebar })));
const LazyCommandPaletteHost = lazy(() => import('./app/LazyCommandPaletteHost.tsx').then((m) => ({ default: m.LazyCommandPaletteHost })));
const ConfirmDialog = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.ConfirmDialog })));
const ConnectionGate = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.ConnectionGate })));
const DesktopHosts = lazy(() => import('./components/DesktopHosts.tsx').then((m) => ({ default: m.DesktopHosts })));
const PluginPromptModal = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.PluginPromptModal })));
const ShareLinkOpening = lazy(() => import('./components/ShareLinkOpening.tsx').then((m) => ({ default: m.ShareLinkOpening })));
const ShortcutsModal = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.ShortcutsModal })));
const StepUpVerificationModal = lazy(() => import('./components/Overlays.tsx').then((m) => ({ default: m.StepUpVerificationModal })));
const LazySignedOutGate = lazy(() => import('./app/SignedOutGate.tsx').then((m) => ({ default: m.SignedOutGate })));
const ToastSpacer = lazy(() => import('./components/ToastSpacer.tsx').then((m) => ({ default: m.ToastSpacer })));
const ChatView = lazy(() => import('./components/ChatWithBrowser.tsx').then((m) => ({ default: m.ChatWithBrowser })));
const InspectorPanels = lazy(() => import('./components/InspectorPanels.tsx').then((m) => ({ default: m.InspectorPanels })));
const ImportConversations = lazy(() => import('./components/ImportConversations.tsx').then((m) => ({ default: m.ImportConversations })));
const RemainingWorktrees = lazy(() => import('./components/RemainingWorktrees.tsx').then((m) => ({ default: m.RemainingWorktrees })));
const LibraryView = lazy(() => import('./components/LibraryView.tsx').then((m) => ({ default: m.LibraryView })));
const OwnerStateSync = lazy(() => import('./components/OwnerStateSync.tsx').then((m) => ({ default: m.OwnerStateSync })));
const PersonalView = lazy(() => import('./components/PersonalView.tsx').then((m) => ({ default: m.PersonalView })));
const PlacesView = lazy(() => import('./components/PlacesView.tsx').then((m) => ({ default: m.PlacesView })));
const PhoneAnswers = lazy(() => import('./components/PhoneAnswers.tsx').then((m) => ({ default: m.PhoneAnswers })));
const PluginPageView = lazy(() => import('./components/PluginPageView.tsx').then((m) => ({ default: m.PluginPageView })));
const ProfilePage = lazy(() => import('./components/ProfilePage.tsx').then((m) => ({ default: m.ProfilePage })));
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
  const [placesInitialTab, setPlacesInitialTab] = useState<TabDeepLinkRequest<'mcp' | 'phone' | WayIn> | undefined>(() => {
    const rawHash = typeof window !== 'undefined' ? window.location.hash : '';
    return normalizeDeepLinkPath(rawHash).split('?')[0] === 'phone' ? { tab: 'phone', seq: 1 } : undefined;
  });
  const [workInitialTab, setWorkInitialTab] = useState<TabDeepLinkRequest<WorkSubTab> | undefined>(undefined);
  const [focusApprovalId, setFocusApprovalId] = useState<string | undefined>(undefined);
  const [pendingApprovalAction, setPendingApprovalAction] = useState<PendingApprovalActionState | null>(null);
  const [confirmDenyApproval, setConfirmDenyApproval] = useState<ConfirmDenyApprovalState | null>(null);
  const [activeSessionId, setActiveSessionId] = usePlaceState<string | undefined>('chat', chatBefore);
  /** The session made here last, until the service was asked for it once. */
  const [freshSessionId, setFreshSessionId] = useState<string | undefined>(undefined);
  const [chatLoadError, setChatLoadError] = useState<string | null>(null);
  const [chatLoadAttempt, setChatLoadAttempt] = useState(0);
  const [sidebarOpen, setSidebarOpen] = usePlaceState<boolean>('sidebar', () => !isMobileViewport(900));
  const [isNarrowViewport, setIsNarrowViewport] = useState<boolean>(() => isMobileViewport(900));
  const [inspectorOpen, setInspectorOpen] = usePlaceState<boolean>('inspector', false);
  const [accountMenuOpen, setAccountMenuOpen] = useState<boolean>(false);
  const [showFilterInput, setShowFilterInput] = usePlaceState<boolean>('chats.search', false);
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
  const [artifactsOpen, setArtifactsOpen] = usePlaceState('chat.files', false);
  const [importStart, setImportStart] = useState<ImportStart | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingPair, setPendingPair] = useState<PendingPairInfo | null>(() => {
    const parsed = consumePairingFragment();
    if (parsed) initialPairPendingRef.current = true;
    return parsed;
  });
  const [shareLink, setShareLink] = useState<ShareLinkToOpen | undefined>(() => {
    if (typeof window === 'undefined') return undefined;
    // The page can have been loaded anew before the link was open.
    const link = takeShareLink() ?? keptShareLink();
    if (link) {
      initialPairPendingRef.current = true;
      setSharePageState('opened');
    } else if (sharePageState() === 'opened') {
      setSharePageState(undefined);
    }
    return link;
  });
  const [shareRedeemError, setShareRedeemError] = useState<string | null>(null);
  const [guestShareBanner, setGuestShareBanner] = useState<ShareRedeemSuccess | null>(null);
  const [blockedExternalNotice, setBlockedExternalNotice] = useState<ResolvedDaemonConnection['blockedExternalWs']>(undefined);
  const [newProjectPath, setNewProjectPath] = useState('');
  const [filterText, setFilterText] = useState('');
  const [showArchived, setShowArchived] = usePlaceState('chats.archived', false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [preservedWorktreeConfirm, setPreservedWorktreeConfirm] = useState<LeftOfChat | null>(null);
  const [confirmYoloPending, setConfirmYoloPending] = useState<null | 'autonomy' | 'permission-mode'>(null);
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
  const [chosenTheme, setChosenTheme] = useState(readTheme);
  const theme: UiTheme = chosenTheme.color ?? chosenTheme.base;
  const [density, setDensity] = useState<UiDensity>(() => (safeGetLocalStorage('gv_density') as UiDensity) || 'comfortable');
  const [reducedMotion, setReducedMotion] = useState<boolean>(() => safeGetLocalStorage('gv_reduced_motion') === '1');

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
    if (tone === 'error' && message.includes(SIGNED_OUT)) return;
    const id = `t_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    aboutToChange();
    const isSame = (toast: ToastItem): boolean => toast.message === message && toast.tone === tone;
    setToasts((prev) => [...prev.filter((toast) => !isSame(toast)).slice(-3), { id, message, tone }]);
    const timer = setTimeout(() => {
      aboutToChange();
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, Math.max(3_500, message.length * 60)); // as long as it takes to read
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
    readonly before: string | undefined;
  }): void => {
    if (opts.before !== undefined) goOnFor(opts.before, opts.envId, true);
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
    // A page that was just loaded again also comes here, when it is connected over a relay or had to sign in first.
    setActiveSessionId(placeBefore('chat') ?? chatBefore());
    setFocusApprovalId(undefined);
    setPendingApprovalAction(null);
    setWorkspaceTrustPrompt(null);
    resetPluginUiState();
  }, [resetPluginUiState]);

  const onSwitchEnvironmentResetUi = useCallback((before: string, next: string): void => {
    goOnFor(before, next);
    setSettingsOpen(false);
    setConfirmDeleteId(null);
    setPreservedWorktreeConfirm(null);
    setConfirmYoloPending(null);
    setConfirmDenyApproval(null);
    // All machines of a group have the same assistant.
    setActiveSessionId((open) => (open === ASSISTANT_CHAT_ID ? open : undefined));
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
    forgetShareLink();
    setShareLink(undefined);
    setShareRedeemError(null);
    pendingGuestSessionIdRef.current = null;
    setConfirmYoloPending(null);
    setConfirmDenyApproval(null);
    setActiveSessionId(undefined);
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
    startAgain,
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

  // Granular slices: App never subscribes to `messagesBySession`, `thinkingByMessage` or the numeric `cursor`
  const connection = useConnectionState(clientStore);
  const rights = useClientStore(clientStore, (state) => state.rights);
  const isEverythingHere = mayDoEverything(rights);
  const modulesOff = useClientStore(clientStore, (state) => state.modulesOff);
  const assistantProject = useClientStore(clientStore, (state) => state.assistantProject);
  const reach = useMemo(() => ({ rights, modulesOff, assistantProject }), [rights, modulesOff, assistantProject]);
  const destination = hasDestination(reach, wantedDestination) ? wantedDestination : 'chat';
  const lastError = useLastError(clientStore);
  const addressRefusal = useClientStore(clientStore, (state) => state.addressRefusal
    ?? (state.signInProblem && state.connection === 'connected' ? `You may have to sign in again when you load this page again: ${state.signInProblem}` : undefined));
  const sessions = useSessionList(clientStore);
  const chats = useListedChats(clientStore);
  const projects = useProjectList(clientStore);
  /** A chat that isn't in the list can be one of an agent of the assistant on another computer. Loading it tells. */
  const mayBeElsewhere = isEverythingHere && assistantProject !== undefined;
  const approvals = usePendingApprovals(clientStore);
  const pendingSecretPrompts = usePendingSecretPrompts(clientStore);
  useEffect(() => forgetEndedSecretDrafts(activeEnvId, pendingSecretPrompts), [activeEnvId, pendingSecretPrompts]);
  const failedModules = useClientStore(clientStore, (state) => state.failedModules);
  const pluginScreen = useClientStore(clientStore, (state) => state.pluginScreen) ?? NOTHING_SHOWN;
  const pluginQuestion = pluginScreen.questions[0];
  const fleet = useFleet(clientStore);
  const { permissionMode, autonomyLevel } = usePermissionState(clientStore);
  const keptEffort = useClientStore(clientStore, (state) => state.reasoningEffort);
  /** What was just picked shows at once, until the service has told it to every window or refused it. */
  const [pickedEffort, setPickedEffort] = useState<{ readonly hostEpoch: number; readonly level: ReasoningChoice; readonly sessionId: string | undefined }>();
  const shownPick = pickedEffort?.hostEpoch === hostEpoch ? pickedEffort : undefined;
  const reasoningEffort = shownPick?.level ?? keptEffort ?? 'auto';
  const { defaultDriver, drivers } = useDriverState(clientStore);
  const hasCursor = useHasCursor(clientStore);
  const deletedAtCursorBySession = useClientStore(clientStore, (s) => s.deletedAtCursorBySession);

  const { pinned: pinnedSet, archived: archivedSet, toggle } = useChatPlaces(chats, callWithStepUp, connection === 'connected' ? activeClientState : null);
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
    let isNarrow = isMobileViewport(900);
    // Whether the sidebar stands beside the page when there is room for it. On a narrow page it would cover the chat.
    let isBesidePage = true;
    const onResize = (): void => {
      if (isMobileViewport(900) === isNarrow) return;
      isNarrow = !isNarrow;
      setIsNarrowViewport(isNarrow);
      if (isNarrow) {
        setSidebarOpen((isOpen) => {
          isBesidePage = isOpen;
          return false;
        });
      } else setSidebarOpen(isBesidePage);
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

  const handleSelectTheme = useCallback((next: UiTheme): void => setChosenTheme((now) => chooseTheme(now, next)), []);

  const toggleNeonTheme = useCallback((): void => {
    setChosenTheme((now) => chooseTheme(now, now.color === 'neon' ? now.base : 'neon'));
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
    keepTheme(chosenTheme);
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
  }, [theme, chosenTheme, density, reducedMotion]);

  /** The page and the chat that are open now, for what asks after a wait. */
  const placeRef = useRef({ destination, activeSessionId });
  placeRef.current = { destination, activeSessionId };
  const chatLeftRef = useRef(activeSessionId);
  useEffect(() => {
    keepChat(activeSessionId);
    const left = chatLeftRef.current;
    chatLeftRef.current = activeSessionId;
    if (left === undefined || left === activeSessionId || !window.location.hash.includes(left)) return;
    try {
      // The link to the chat before would lead there again when the page is loaded again
      window.history.replaceState(null, '', '#/chat');
    } catch {
      // Restricted history API
    }
  }, [activeSessionId]);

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
    // On a phone the side panel covers the page
    if (isMobileViewport(900)) setInspectorOpen(false);
    pushHash(`#/${dest}`);
  }, []);

  const openChat = useCallback((sessionId: string) => {
    setActiveSessionId(sessionId);
    navigate('chat');
  }, [navigate]);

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
    onProblem: (why) => notify(why, 'error'),
  }), [handleSwitchHost, notify, openSettingsTab, signedOut, toggleInspector]);

  const openPhoneNode = useCallback(() => {
    const seq = ++deepLinkSeqRef.current;
    setPlacesInitialTab({ tab: 'phone', seq });
    setDestination('places');
    if (isMobileViewport(960)) setSidebarOpen(false);
    pushHash('#/phone');
  }, []);

  const openPluginPage = useCallback((panelKey?: string) => {
    const clean = panelKey?.trim() ?? '';
    if (clean) setActivePluginPageKey(clean);
    setDestination('plugins');
    if (isMobileViewport(960)) setSidebarOpen(false);
    pushHash(clean ? `#/plugins/${clean}` : '#/plugins');
  }, [setActivePluginPageKey]);

  const handleSelectPluginPage = useCallback((panelKey: string | undefined) => {
    if (panelKey) setActivePluginPageKey(panelKey);
  }, []);

  /** What a link, a notification or Back leads to is not to come up behind the settings, the search, or the side panel of a phone. */
  const showLinked = useCallback((next: Destination, path: string = next): void => {
    setDestination(next);
    // A notification or a link to the desktop app didn't come over the address
    if (readHashDestination() !== next || (path !== next && normalizeDeepLinkPath(window.location.hash).split('?')[0] !== path)) pushHash(`#/${path}`);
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

  /** Nothing is open with the link that this page was opened with. It goes on as any other page. */
  const leaveShareLink = (): void => {
    forgetShareLink();
    setShareLink(undefined);
    initialPairPendingRef.current = false;
    if (sharePageState() !== 'opened') return;
    setSharePageState(undefined);
    startAgain();
  };

  const onShareLinkOpened = (opened: ShareRedeemSuccess): void => {
    forgetShareLink();
    setShareLink(undefined);
    setGuestShareBanner(opened);
    pendingGuestSessionIdRef.current = opened.sessionId;
    if (opened.expiresAt !== undefined) keepShareSignIn(opened.expiresAt);
    handleReconnect(defaultSameOriginWsUrl(), '', true);
    setActiveSessionId(opened.sessionId);
    setDestination('chat');
  };

  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onShareHash = (): void => {
      const link = takeShareLink();
      if (!link) return;
      setShareRedeemError(null);
      setShareLink(link);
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
      void loadPart(() => import('./lib/browser-notifications.ts')).then(({ tellOfApproval }) => tellOfApproval(approval, scope)).catch(() => {});
    }
  }, [approvals]);

  /** How often a chat was left that isn't there. */
  const [timesLeft, setTimesLeft] = useState(0);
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
    if (!activeSessionId && chats.length > 0) {
      setActiveSessionId(chats[0]!.id);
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
    if (isFreshlyCreated || (mayBeElsewhere && !explicitlyDeleted)) return;
    const isAuthoritativeSnapshot =
      explicitlyDeleted
      || sessions.length > 0
      || projects.length > 0
      || drivers.length > 0
      || hasCursor;
    if (isAuthoritativeSnapshot) {
      setActiveSessionId(chats[0]?.id);
      // With a link that leads back to it at the same moment nothing else has changed
      setTimesLeft((times) => times + 1);
    }
  }, [activeSessionId, connection, hasCursor, deletedAtCursorBySession, drivers.length, mayBeElsewhere, projects.length, sessions, chats, timesLeft]);

  // GoodVibes may have been updated while the connection was gone. Then the new page is loaded, by itself or with the button in the top bar.
  useEffect(() => {
    if (connection === 'connected') void checkForPwaUpdate().catch(() => undefined);
  }, [connection]);
  const [isAfterStart, setIsAfterStart] = useState(pageBefore !== undefined);
  useEffect(() => whenIdle(() => setIsAfterStart(true)), []);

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
  // A chat can have levels of its own; the controls of the chat show and change those.
  const chatLevel = levelOfChat({ autonomyLevel }, activeSession);
  const chatMode = modeOfChat({ permissionMode }, activeSession);
  const chatEffort = (shownPick && shownPick.sessionId === activeSession?.id ? undefined : activeSession?.reasoningEffort) ?? reasoningEffort;
  const activeProject = useMemo(
    () => projects.find((p) => p.id === activeSession?.projectId) ?? projects[0],
    [projects, activeSession],
  );
  const activeCwd = folderOfChat(activeSession, { projects, assistantProject }) ?? activeProject?.path ?? '.';
  // The assistant's folder is GoodVibes' own, so nobody is asked whether it is trusted. Its list and the profile have to do with no folder.
  const folderToTrust = destination === 'assistant' || destination === 'profile' || (activeSession && activeSession.projectId === assistantProject?.id) ? undefined : activeProject?.path?.trim();

  const openImport = useCallback((program?: string): void => {
    if (isMobileViewport(960)) setSidebarOpen(false);
    setImportStart(program ? { program } : { projectId: activeProject?.id });
  }, [activeProject?.id]);

  useEffect(() => {
    const activeClient = activeClientState ?? clientRef.current;
    if (connection !== 'connected' || !activeClient || !folderToTrust || !isEverythingHere) {
      setWorkspaceTrustPrompt(null);
      return undefined;
    }
    let cancelled = false;
    const reqEpoch = hostEpochRef.current;
    void activeClient
      .call<{ path?: string; status?: 'trusted' | 'untrusted' | 'unknown'; trusted?: boolean }>(
        'workspace.trust.status',
        { path: folderToTrust },
      )
      .then((res) => {
        if (cancelled || hostEpochRef.current !== reqEpoch) return;
        const resolvedPath = res?.path?.trim() || folderToTrust;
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
  }, [activeClientState, activeEnvId, folderToTrust, connection, dismissedUntrustedPaths, isEverythingHere]);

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
          ? `GoodVibes trusts ${path} now: its AGENTS.md or CLAUDE.md is read, its skills are on, and its Git hooks run when you commit`
          : `GoodVibes doesn't trust ${path}: its AGENTS.md or CLAUDE.md isn't read, its skills stay off, and its Git hooks don't run`,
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
    const reqEpoch = hostEpochRef.current;
    const isGone = (): boolean => hostEpochRef.current !== reqEpoch || clientRef.current !== client;
    // While the chats there aren't known yet, what is written goes to the one that was open before.
    const isUnknown = client.getState().isLoaded === false;
    if (
      activeSessionId
      && (
        isUnknown
        || sessions.some((s) => s.id === activeSessionId)
        || (mayBeElsewhere && deletedAtCursorBySession?.[activeSessionId] === undefined)
        || (
          recentlyCreatedSessionRef.current?.id === activeSessionId
          && recentlyCreatedSessionRef.current.hostEpoch === reqEpoch
          && deletedAtCursorBySession?.[activeSessionId] === undefined
        )
      )
    ) return activeSessionId;
    try {
      let projectId = (await whenLoaded(client)).projects[0]?.id;
      if (isGone()) return undefined;
      if (!projectId) {
        const p = await callWithStepUp<{ id: string }>(
          'project.upsert',
          { name: 'Workspace', path: newProjectPath.trim() || '.' },
          { idempotencyKey: newIdempotencyKey() },
        );
        if (isGone()) return undefined;
        projectId = p.id;
      }
      const created = await callWithStepUp<SessionRecord>('session.create', {
        projectId,
        title: 'New chat',
        driverId: defaultDriver,
      }, { idempotencyKey: newIdempotencyKey() });
      if (isGone()) return undefined;
      recentlyCreatedSessionRef.current = { id: created.id, hostEpoch: reqEpoch };
      setFreshSessionId(created.id);
      // Another chat may have been opened meanwhile, and that one stays open. The first list opens one by itself, though.
      setActiveSessionId((now) => (isUnknown || now === activeSessionId ? created.id : now));
      return created.id;
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
      return undefined;
    }
  }, [activeSessionId, callWithStepUp, newProjectPath, notify, defaultDriver, deletedAtCursorBySession, mayBeElsewhere, sessions]);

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

  /** Puts a text from another page into the message box of the open chat, to write a message with it. */
  const putInChat = async (text: string): Promise<void> => {
    const service = clientRef.current?.getState().serviceId;
    const sentAt = performance.now();
    navigate('chat');
    const { putInBox } = await loadPart(() => import('./lib/drafts.ts'));
    putInBox(activeSessionId, activeEnvId, service, { text, sentAt, isAdded: true });
  };

  /**
   * Opens a chat that the service has made, asked for when the page was at `askedAt`. Who has opened another chat since then
   * stays there. On another page the new one is only chosen. False when it isn't in front of the person.
   */
  const openMadeChat = useCallback((id: string, askedAt: { readonly destination: Destination; readonly activeSessionId: string | undefined }): boolean => {
    const now = placeRef.current;
    if (now.activeSessionId !== askedAt.activeSessionId && now.activeSessionId !== id) return false;
    recentlyCreatedSessionRef.current = { id, hostEpoch: hostEpochRef.current };
    const isShown = now.destination === askedAt.destination;
    flushSync(() => {
      setActiveSessionId(id);
      if (isShown) navigate('chat');
    });
    return isShown;
  }, [navigate]);

  /**
   * @param hasBegunSign see `typeAhead`
   * @param inProjectId the project of the open chat, when there is none
   */
  const handleNewChat = useCallback(async (hasBegunSign = false, inProjectId?: string): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    const reqEpoch = hostEpochRef.current;
    const askedAt = placeRef.current;
    const sentAt = performance.now();
    const service = client.getState().serviceId;
    const endTyping = typeAhead(hasBegunSign);
    let madeId: string | undefined;
    let isShown = false;
    try {
      let projectId = inProjectId ?? activeProject?.id;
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
      madeId = created.id;
      if (hostEpochRef.current !== reqEpoch || clientRef.current !== client) return;
      setFreshSessionId(created.id);
      isShown = openMadeChat(created.id, askedAt);
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    } finally {
      const text = await endTyping(isShown);
      if (text) {
        const { putInBox } = await loadPart(() => import('./lib/drafts.ts'));
        putInBox(madeId ?? askedAt.activeSessionId, activeEnvId, service, { text, failure: undefined, sentAt });
      }
    }
  }, [activeEnvId, activeProject?.id, callWithStepUp, notify, defaultDriver, openMadeChat]);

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
      const picked = await callWithStepUp<LevelPicked>('autonomy.set', { level, sessionId: activeSession?.id });
      if (hostEpochRef.current === reqEpoch && clientRef.current === client) {
        notify(`${ofThisChat('Autonomy', picked)}: ${level === 'yolo' ? 'YOLO!' : level}${heldLevelText(level, picked)}`, 'success');
      }
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [activeSession?.id, callWithStepUp, notify]);

  const requestAutonomyChange = useCallback((level: AutonomyLevel): void => {
    if (level === 'yolo' && chatLevel !== 'yolo') {
      setConfirmYoloPending('autonomy');
      return;
    }
    void handleAutonomyChange(level);
  }, [handleAutonomyChange, chatLevel]);

  const handlePermissionModeChange = useCallback(async (mode: PermissionMode): Promise<void> => {
    const client = clientRef.current;
    if (!client) return;
    const reqEpoch = hostEpochRef.current;
    try {
      const picked = await callWithStepUp<LevelPicked>('permissions.setMode', { mode, sessionId: activeSession?.id });
      if (hostEpochRef.current === reqEpoch && clientRef.current === client) {
        notify(`${ofThisChat('Permission mode', picked)}: ${mode}${heldLevelText(permissionModeToAutonomyLevel(mode), picked)}`, 'success');
      }
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [activeSession?.id, callWithStepUp, notify]);

  const requestPermissionModeChange = useCallback((mode: PermissionMode): void => {
    dispatchPermissionModeChange(mode, {
      currentMode: chatMode,
      onConfirmYolo: () => setConfirmYoloPending('permission-mode'),
      onApply: handlePermissionModeChange,
    });
  }, [handlePermissionModeChange, chatMode]);

  const pickReasoningEffort = useCallback((effort: ReasoningChoice, pickedIn?: SessionRecord): void => {
    const reqEpoch = hostEpochRef.current;
    const picked = { hostEpoch: reqEpoch, level: effort, sessionId: pickedIn?.id };
    setPickedEffort(picked);
    void chooseReasoningEffort(callWithStepUp, effort, pickedIn).catch((err) => {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }).finally(() => setPickedEffort((now) => (now === picked ? undefined : now)));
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
      ...reach,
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
  }, [activeCwd, activeSessionId, callWithStepUp, ensureSession, handleForkSession, handleNewChat, navigate, notify, openInspector, openSettingsTab, requestAutonomyChange, requestPermissionModeChange, reach]);

  /** The key of the last shortcut, for as long as nothing else was pressed. */
  const shortcutKeyRef = useRef<string | undefined>(undefined);

  // Global keyboard shortcuts (Ctrl/Cmd+K/P, Ctrl/Cmd+J, Alt+N, Ctrl/Cmd+B, Ctrl/Cmd+,, Esc, ?)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if (signedOut || e.defaultPrevented) return;
      if (!e.repeat) shortcutKeyRef.current = undefined;
      // Held down, it stays the one press it was, also when a window has opened since: the browser would print on Ctrl+P.
      else if (shortcutKeyRef.current === e.code) { e.preventDefault(); return; }
      if (hasOpenModal()) return;
      const inInput = isEditableKeyTarget(e.target);
      const action = evaluateAppGlobalShortcut({
        key: e.key,
        code: e.code,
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
      if (action !== 'ignore' && action !== 'escape') {
        e.preventDefault();
        shortcutKeyRef.current = e.code;
        if (e.repeat) return;
      }
      if (action === 'palette') {
        setPaletteOpen((v) => !v);
        return;
      }
      if (action === 'inspector') {
        toggleInspector();
        return;
      }
      if (action === 'new_chat') {
        void handleNewChat(e.key === 'Dead');
        return;
      }
      if (action === 'artifacts') {
        setArtifactsOpen((v) => !v);
        return;
      }
      if (action === 'sidebar') {
        toggleSidebar();
        return;
      }
      if (action === 'settings') {
        if (settingsOpen) setSettingsOpen(false);
        else openSettingsTab();
        return;
      }
      if (action === 'shortcuts') {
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
          || shareLink !== undefined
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
        // In the message box, an open list or a suggestion takes the key before it gets here.
        if (inInput && e.target !== messageField()) return;
        if (hasOpenModalInDom(document)) return;
        // A second stop ends the program at once, so a key that is held down stops only once.
        if (e.repeat || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey || isInputMethodKey({ nativeEvent: e })) return;
        // There the list of chats and the side panel lie over the reply.
        if (isNarrowViewport && (sidebarOpen || inspectorOpen)) {
          setSidebarOpen(false);
          setInspectorOpen(false);
          return;
        }
        const isAnswering = activeSession?.status === 'running' || activeSession?.status === 'waiting_approval';
        if (destination === 'chat' && isAnswering && activeSessionId) {
          void callWithStepUp('turn.cancel', replyToStop(activeSessionId, activeSession?.activeTurnId)).catch((err) => {
            if (!isStepUpCancelledError(err)) notify(errMsg(err), 'error');
          });
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [accountMenuOpen, activeSession?.activeTurnId, activeSession?.status, activeSessionId, activeStepUpPrompt, artifactsOpen, callWithStepUp, confirmDeleteId, confirmDenyApproval, confirmYoloPending, destination, handleNewChat, inspectorOpen, isNarrowViewport, notify, openSettingsTab, paletteOpen, pluginQuestion, preservedWorktreeConfirm, settingsOpen, shareLink, shortcutsOpen, sidebarOpen, signedOut, toggleInspector, toggleSidebar]);

  const paletteContext: AppPaletteContext = useMemo(() => ({
    ...reach,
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
  }), [activeSessionId, handleForkSession, handleNewChat, handleSelectTheme, navigate, notify, openInspector, openPhoneNode, openSettingsTab, requestAutonomyChange, requestPermissionModeChange, reach, toggleInspector]);

  const handleAddProject = useCallback(async (): Promise<string | undefined> => {
    if (!newProjectPath.trim() || !clientRef.current) return undefined;
    const reqEpoch = hostEpochRef.current;
    const segs = newProjectPath.trim().split('/').filter(Boolean);
    try {
      const { id } = await callWithStepUp<{ readonly id: string }>('project.upsert', {
        name: segs[segs.length - 1] ?? 'Repo',
        path: newProjectPath.trim(),
      });
      if (hostEpochRef.current !== reqEpoch) return undefined;
      setNewProjectPath((now) => (now === newProjectPath ? '' : now));
      notify('The project was added.', 'success');
      return id;
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) {
        notify(err instanceof Error ? err.message : String(err), 'error');
      }
      return undefined;
    }
  }, [callWithStepUp, newProjectPath, notify]);

  const handleMoveSession = useCallback(async (sessionId: string, projectId: string): Promise<void> => {
    const project = projects.find(({ id }) => id === projectId);
    if (!project) return;
    const reqEpoch = hostEpochRef.current;
    try {
      const said = await moveChat(callWithStepUp, sessionId, project);
      if (hostEpochRef.current === reqEpoch) notify(said, 'success');
    } catch (err) {
      if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
    }
  }, [callWithStepUp, notify, projects]);

  /** The computers this app knows and can ask. */
  const machinesToAsk = () => machines.flatMap(({ machineId, connections, environmentId, label, connected }) => {
    const client = clientOfMachine(environmentId);
    return client
      ? [{ id: machineId, formerIds: connections, name: label ?? environmentId, client, connection: environmentId, isReachable: connected }]
      : [];
  });

  const handleRename = useCallback(async (sessionId: string, title: string): Promise<Renamed> => {
    // Deleted while its name was typed, or on the computer that was shown before.
    if (!clientRef.current?.getState().sessions.some(({ id }) => id === sessionId)) return 'failed';
    const reqEpoch = hostEpochRef.current;
    try {
      await callWithStepUp('session.update', { sessionId, title });
      return 'saved';
    } catch (err) {
      if (isStepUpCancelledError(err)) return 'not confirmed';
      if (hostEpochRef.current === reqEpoch) notify(errMsg(err), 'error');
      return 'failed';
    }
  }, [callWithStepUp, notify]);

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
    return chats
      .filter((s) => (showArchived ? archivedSet.has(s.id) : !archivedSet.has(s.id)))
      .filter((s) => words.length === 0 || holdsEveryTerm(foldSearchText(s.title), words))
      .sort((a, b) => Number(pinnedSet.has(b.id)) - Number(pinnedSet.has(a.id)) || b.updatedAt - a.updatedAt);
  }, [chats, showArchived, archivedSet, filterText, pinnedSet]);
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

      {shareLink && (
        <Suspense fallback={<ShareLinkPending onCancel={leaveShareLink} />}>
          <ShareLinkOpening
            key={shareLink.openingId}
            link={shareLink}
            onOpened={onShareLinkOpened}
            onRefused={(why) => {
              leaveShareLink();
              setShareRedeemError(why);
              notify(why, 'error');
            }}
            onCancel={leaveShareLink}
          />
        </Suspense>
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

        <ToastStack toasts={toasts} onDismiss={dismissToast}><Suspense fallback={null}><ToastSpacer /></Suspense></ToastStack>
      </ErrorBoundary>
    );
  }

  /** One of the pages. It stays with what is typed and open there while another one is shown, but not for another computer. */
  const page = (id: Destination, content: ReactNode): ReactNode => (
    <Tab key={`${id} ${hostMountKey}`} id={id} shown={destination}>
      <Suspense fallback={<div className="gv-lazy-fallback">Loading…</div>}>{content}</Suspense>
    </Tab>
  );
  const withState = (draw: (state: ClientRuntimeState) => ReactNode): ReactNode => (
    <ClientStateBridge store={clientStore}>{draw}</ClientStateBridge>
  );

  return (
    <ErrorBoundary>
      <ClientStoreContext.Provider value={clientStore}>
      <OpenImport.Provider value={isEverythingHere ? openImport : undefined}>
      {isEverythingHere && (
        <Suspense fallback={null}>
          <AssistantStateSync
            key={hostMountKey}
            client={activeClientState}
            isConnected={connection === 'connected'}
            onNavigate={navigate}
            onOpenSession={openChat}
            onOpenSettings={openSettingsTab}
            onNotify={notify}
          />
          <OwnerStateSync key={`owner ${hostMountKey}`} client={activeClientState} isConnected={connection === 'connected'} />
        </Suspense>
      )}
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
            {...reach}
            destination={destination}
            connection={connection}
            approvalsCount={approvals.length}
            projects={projects}
            activeProjectName={activeProject?.name}
            newProjectPath={newProjectPath}
            onChangeNewProjectPath={setNewProjectPath}
            onAddProject={handleAddProject}
            onMoveSession={(id, projectId) => void handleMoveSession(id, projectId)}
            showArchived={showArchived}
            onToggleShowArchived={() => setShowArchived((v) => !v)}
            archivedCount={archivedSet.size}
            showFilterInput={showFilterInput}
            onToggleShowFilterInput={() => setShowFilterInput((v) => !v)}
            filterText={filterText}
            onChangeFilterText={setFilterText}
            sessions={chats}
            filteredSessions={filteredSessions}
            secretPrompts={pendingSecretPrompts}
            activeSessionId={activeSessionId}
            isAssistantsChat={activeSession?.assistant === true}
            onRename={handleRename}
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
            onNewChat={(projectId) => void handleNewChat(false, projectId)}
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
            destination={destination}
            isReached={connection === 'connected' || lastError instanceof SignInRefusedError}
            activeSession={activeSession}
            activePlace={(destination === 'chat' && (activeSession?.machine ?? (activeSession?.projectId === assistantProject?.id && assistantProject))) || activeProject}
            activeFleetCount={activeFleetCount}
            inspectorOpen={inspectorOpen}
            pluginLines={pluginScreen.lines}
            onToggleSidebar={toggleSidebar}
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
              <PageBanners
                connectionId={hostMountKey}
                shownChatId={destination === 'chat' ? activeSessionId : undefined}
                onOpenChat={openChat}
                client={activeClientState}
                store={clientStore}
                isConnected={connection === 'connected'}
                onNotify={notify}
              />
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
                Until you do, its AGENTS.md or CLAUDE.md isn't read, its skills stay off and its Git hooks don't run.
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

          {addressRefusal && <div className="gv-banner-warn" role="alert" style={{ margin: '8px 16px' }}>{addressRefusal}</div>}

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

          {page('chat', (
            <ChatView
              client={clientRef.current}
              clientStore={clientStore}
              hostId={activeEnvId}
              activeSession={activeSession}
              isFresh={activeSessionId !== undefined && activeSessionId === freshSessionId}
              isOpening={activeSessionId !== undefined && !activeSession}
              loadError={chatLoadError ?? undefined}
              onLoadAgain={() => setChatLoadAttempt((n) => n + 1)}
              activeProjectName={activeProject?.name}
              activeCwd={activeCwd}
              reasoningEffort={chatEffort}
              onChangeReasoningEffort={isEverythingHere ? (effort) => pickReasoningEffort(effort, activeSession) : undefined}
              onChangeAutonomy={isEverythingHere ? handleAutonomyChange : undefined}
              onSlashCommand={handleSlashCommand}
              onNotify={notify}
              onSelectSession={(id, opts) => { selectSession(id, opts); navigate('chat'); }}
              onEnsureSession={ensureSession}
              onOpenSettings={(section, row) => openSettingsTab(section ?? 'harnesses', row)}
              onOpenInspectorTab={openInspector}
            />
          ))}

          {page('assistant', (
            <AssistantPage
              client={clientRef.current}
              isConnected={connection === 'connected'}
              hostId={activeEnvId}
              activeProjectId={activeProject?.id}
              activeCwd={activeCwd}
              onNotify={notify}
              onStarted={openChat}
            />
          ))}

          {page('work', withState((state) => (
            <WorkView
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
          )))}

          {page('library', withState((state) => (
            <LibraryView
              client={clientRef.current}
              state={state}
              activeCwd={activeCwd}
              onNotify={notify}
              onSendToChat={(text) => void sendToChat(text)}
              onPutInChat={(text) => void putInChat(text)}
            />
          )))}

          {page('personal', withState((state) => (
            <PersonalView client={clientRef.current} state={state} hostId={activeEnvId} onNotify={notify} />
          )))}

          {page('profile', <ProfilePage client={clientRef.current} machines={machinesToAsk()} onNotify={notify} />)}

          {page('places', withState((state) => (
            <PlacesView
              client={clientRef.current}
              state={state}
              activeProjectId={activeProject?.id}
              activeCwd={activeCwd}
              initialTab={placesInitialTab}
              phoneExecutor={activePhoneExecutor}
              connections={{
                machines,
                activeEnvironmentId: activeEnvId,
                others: machinesToAsk().filter(({ connection, isReachable }) => isReachable && connection !== activeEnvId),
                onSelectEnvironment: handleSwitchPoolEnvironment,
                onDisconnectEnvironment: handleDisconnectPoolEnvironment,
              }}
              onNotify={notify}
            />
          )))}

          {page('plugins', withState((state) => (
            <PluginPageView
              client={clientRef.current}
              state={state}
              activeSessionId={activeSessionId}
              activePluginPageKey={activePluginPageKey}
              onSelectPluginPageKey={openPluginPage}
              onOpenPluginSettings={() => openSettingsTab('plugins')}
              onNotify={notify}
            />
          )))}
        </main>

        <Tab key={`panel ${hostMountKey}`} id="panel" shown={inspectorOpen && clientRef.current ? 'panel' : undefined}>
          <Suspense fallback={<aside className="gv-inspector"><div className="gv-lazy-fallback">Loading the Side Panel…</div></aside>}>
            {withState((state) => (
              <InspectorPanels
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
                onOpenWayIn={(tab) => {
                  setInspectorOpen(false);
                  if (isSwitchedOff(reach, MACHINE_PAGE_MODULES[tab])) { openSettingsTab('modules'); return; }
                  navigate('places');
                  setPlacesInitialTab({ tab, seq: ++deepLinkSeqRef.current });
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
            ))}
          </Suspense>
        </Tab>
      </div>

      {settingsOpen && (
        <Suspense fallback={null}>
          {withState((state) => (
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
              onChangeReasoningEffort={pickReasoningEffort}
              hostId={activeEnvId}
              onNotify={notify}
              onOpenPhoneNode={openPhoneNode}
              onSignOut={handleSignOut}
            />
          ))}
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
            message={deleteChatText(sessions.find(({ id }) => id === confirmDeleteId)?.title ?? 'This chat')}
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
                setActiveSessionId((now) => (now === targetId ? undefined : now));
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
          <RemainingWorktrees
            left={preservedWorktreeConfirm}
            call={callWithStepUp}
            hostEpochRef={hostEpochRef}
            onClose={() => setPreservedWorktreeConfirm(null)}
            onNotify={notify}
          />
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
            <DeferredStartup client={activeClientState} computer={activeEnvId} store={clientStore} isConnected={connection === 'connected'} onNotify={notify} />
          </Suspense>
        )}
      </ToastStack>
      </OpenImport.Provider>
      </ClientStoreContext.Provider>
    </ErrorBoundary>
  );
}
