import { useEffect, useRef, type Dispatch, type RefObject, type SetStateAction } from 'react';
import type {
  ClientRuntimeState,
  GoodVibesClient,
  MultiEnvironmentConnectionPool,
} from '@goodvibes/client-runtime';
import type { InspectorTab } from '../components/InspectorPanels.tsx';
import type { SettingsSection } from '../components/SettingsModal.tsx';
import { askFor } from '../lib/navigation-target.ts';
import {
  matchesCurrentSwScope,
  takePendingDeepLink,
} from '../lib/desktop-bridge.ts';
import { loadPart } from '../lib/lazy-part.ts';
import {
  getPushOwnerScope,
  isAssistantHereToo,
  PUSH_NEEDS_PASSKEY,
  resolvePushHostScope,
} from '../lib/push-scope.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import { isMobileViewport } from '../lib/safe-browser.ts';
import { isStepUpCancelledError, isStepUpRequiredError } from '../lib/step-up-rpc.ts';
import {
  normalizeDeepLinkPath,
  parsePluginPageDeepLink,
  parseWorkApprovalParams,
  type PendingApprovalDeepLink,
  type TabDeepLinkRequest,
  type WayIn,
  type WorkSubTab,
} from '../lib/work-deeplink.ts';
import type { Destination } from './routes-and-cluster.ts';

const NOT_OF_THIS_COMPUTER = 'Nothing was done, as this was asked on another computer. Switch to it first.';

export interface PendingApprovalActionState extends PendingApprovalDeepLink {
  readonly targetHostScope?: string | null | undefined;
  readonly targetEnvId?: string | undefined;
  readonly originatingPush?: boolean | undefined;
}

export interface ConfirmDenyApprovalState {
  readonly approvalId: string;
  readonly targetHostScope: string | null;
  readonly targetEnvId?: string | undefined;
  readonly hostEpoch: number;
  readonly preConnect?: boolean | undefined;
}

export interface UseDeepLinksParams {
  readonly rawClientRef: RefObject<GoodVibesClient | null>;
  readonly clientRef: RefObject<GoodVibesClient | null>;
  readonly poolRef: RefObject<MultiEnvironmentConnectionPool | null>;
  readonly activeEnvIdRef: RefObject<string>;
  readonly hostEpochRef: RefObject<number>;
  readonly deepLinkSeqRef: RefObject<number>;
  readonly connection: ClientRuntimeState['connection'];
  readonly pendingApprovalAction: PendingApprovalActionState | null;
  readonly setPendingApprovalAction: Dispatch<SetStateAction<PendingApprovalActionState | null>>;
  readonly setConfirmDenyApproval: Dispatch<SetStateAction<ConfirmDenyApprovalState | null>>;
  /** `path` is the place in the address, where it says more than the page. */
  readonly setDestination: (next: Destination, path?: string) => void;
  readonly setActiveSessionId: Dispatch<SetStateAction<string | undefined>>;
  readonly setSidebarOpen: Dispatch<SetStateAction<boolean>>;
  readonly setPlacesInitialTab: Dispatch<SetStateAction<TabDeepLinkRequest<'mcp' | 'phone' | WayIn> | undefined>>;
  readonly setWorkInitialTab: Dispatch<SetStateAction<TabDeepLinkRequest<WorkSubTab> | undefined>>;
  readonly setFocusApprovalId: Dispatch<SetStateAction<string | undefined>>;
  /** Answers whether the window is on that host now. */
  readonly onSwitchHost: (hostId: string) => Promise<boolean>;
  readonly onSelectPluginPage?: ((panelKey: string | undefined) => void) | undefined;
  readonly openInspector: (tab?: InspectorTab) => void;
  readonly openSettingsTab: (tab?: SettingsSection) => void;
  readonly callWithStepUp: <TResult = unknown>(
    method: string,
    params?: Record<string, unknown>,
  ) => Promise<TResult>;
  readonly notify: (message: string, tone?: 'info' | 'success' | 'error') => void;
}

export function useDeepLinks(params: UseDeepLinksParams): void {
  const {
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
    setDestination,
    setActiveSessionId,
    setSidebarOpen,
    setPlacesInitialTab,
    setWorkInitialTab,
    setFocusApprovalId,
    onSwitchHost,
    onSelectPluginPage,
    openInspector,
    openSettingsTab,
    callWithStepUp,
    notify,
  } = params;

  const initialDeepLinkAppliedRef = useRef(false);

  // Apply cold-start / runtime `goodvibes://` deep links, Back/Forward history, and SW notification routing
  useEffect(() => {
    let cancelled = false;
    const applyDeepLinkHash = (
      rawHash: string,
      opts?: {
        readonly targetHostScope?: string | null | undefined;
        readonly targetEnvId?: string | undefined;
        readonly originatingPush?: boolean | undefined;
        readonly originatingPushAction?: string | undefined;
      },
    ): void => {
      const stripped = normalizeDeepLinkPath(rawHash);
      if (!stripped) return;
      const [cleanPath, queryStr] = stripped.split('?');
      const clean = (cleanPath ?? '').trim();
      const params = new URLSearchParams(queryStr ?? '');
      if (clean.startsWith('host/')) {
        const tail = clean.slice('host/'.length);
        const slashIdx = tail.indexOf('/');
        const hostId = (slashIdx >= 0 ? tail.slice(0, slashIdx) : tail).trim();
        const subroute = (slashIdx >= 0 ? tail.slice(slashIdx + 1) : '').replace(/^\/+/, '').trim();
        if (!hostId) return;
        const setHash = (from: string, to: string): void => {
          if (normalizeDeepLinkPath(window.location.hash) !== from) return;
          try {
            window.history.replaceState(null, '', to);
          } catch {
            // Restricted history API
          }
        };
        const isInAddress = normalizeDeepLinkPath(window.location.hash) === stripped;
        // Loaded again later, the page stays on the host it is on by then
        setHash(stripped, '#/chat');
        // What the link shows is on that host and nowhere else
        void onSwitchHost(hostId).then((isThere) => {
          if (!isThere || !subroute || subroute.startsWith('host/')) return;
          const nextHash = queryStr ? `#/${subroute}?${queryStr}` : `#/${subroute}`;
          if (isInAddress && !subroute.startsWith('session/')) setHash('chat', `#/${subroute}`);
          applyDeepLinkHash(nextHash, opts);
        });
        return;
      }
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
          // The page that the agent of the chat, or one it has started, has open
          const browser = params.get('browser')?.trim();
          if (browser) void loadPart(() => import('../lib/browser-panel-state.ts')).then(({ showBrowser }) => showBrowser(browser));
          const message = params.get('message')?.trim();
          if (message) askFor({ page: 'chat', tab: sid, id: message });
          if (message || browser) {
            try {
              // Loaded again later, the page opens the chat where it is then
              if (normalizeDeepLinkPath(window.location.hash) === stripped) window.history.replaceState(null, '', `#/${clean}`);
            } catch {
              // Restricted history API
            }
          }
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
            const fromSwPush = opts?.originatingPush === true && opts?.originatingPushAction === 'deny';
            const pushOwnerScope = getPushOwnerScope();
            const rawParamHostScope = params.get('hostScope')?.trim();
            const paramHostScope = rawParamHostScope ? resolvePushHostScope(rawParamHostScope) : null;
            // NEVER let untrusted `?hostScope=` URL parameters override `gv_push_owner_scope`.
            if (pushOwnerScope && paramHostScope && paramHostScope !== pushOwnerScope) {
              notify(NOT_OF_THIS_COMPUTER, 'info');
            } else if (fromSwPush) {
              // Verified Service Worker notificationclick `postMessage` flow: enforce push owner scope strictly.
              if (pushOwnerScope && opts?.targetHostScope && opts.targetHostScope !== pushOwnerScope) {
                notify(NOT_OF_THIS_COMPUTER, 'info');
              } else {
                const resolvedTargetScope =
                  pushOwnerScope
                  ?? opts?.targetHostScope
                  ?? resolvePushHostScope(clientRef.current);
                setPendingApprovalAction({
                  ...parsed.pendingApproval,
                  targetHostScope: resolvedTargetScope,
                  ...(opts?.targetEnvId
                    ? { targetEnvId: opts.targetEnvId }
                    : clientRef.current
                      ? { targetEnvId: activeEnvIdRef.current }
                      : {}),
                  originatingPush: true,
                });
              }
            } else {
              // Untrusted URL hash / `goodvibes://` deep-link: NEVER auto-execute `approval.resolve(approved: false)`
              // silently. Focus the approval and require explicit user confirmation via ConfirmDialog.
              const activeScope = resolvePushHostScope(clientRef.current);
              const isColdPush = params.get('originatingPush') === '1';
              const authoritativeScope = isColdPush
                ? (pushOwnerScope ?? activeScope)
                : activeScope;
              const isHostMismatch = Boolean(
                isColdPush && pushOwnerScope && activeScope && pushOwnerScope !== activeScope,
              );
              if (isHostMismatch) {
                notify(NOT_OF_THIS_COMPUTER, 'info');
              } else {
                setConfirmDenyApproval({
                  approvalId: parsed.pendingApproval.approvalId,
                  targetHostScope: authoritativeScope,
                  ...(clientRef.current ? { targetEnvId: activeEnvIdRef.current } : {}),
                  hostEpoch: hostEpochRef.current,
                  preConnect: rawClientRef.current === null,
                });
              }
            }
          }
        }
        if (params.has('approvalId') || params.has('approvalAction') || params.has('hostScope') || params.has('originatingPush')) {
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
        setDestination('chat');
        if (isMobileViewport(960)) setSidebarOpen(false);
        // After the page, which closes the panel of a phone
        if (params.get('fleetNode') || params.get('inspector') === 'fleet') {
          openInspector('fleet');
        }
        return;
      }
      if (clean === 'plugins' || clean.startsWith('plugins/')) {
        const panelKey = parsePluginPageDeepLink(clean);
        onSelectPluginPage?.(panelKey);
        setDestination('plugins', panelKey && clean);
        if (isMobileViewport(960)) setSidebarOpen(false);
        return;
      }
      if (clean === 'library' || clean === 'personal' || clean === 'places' || clean === 'assistant' || clean === 'profile') {
        if (clean === 'places') setPlacesInitialTab(undefined);
        setDestination(clean);
        if (isMobileViewport(960)) setSidebarOpen(false);
      }
    };
    if (!initialDeepLinkAppliedRef.current) {
      initialDeepLinkAppliedRef.current = true;
      if (window.location.hash) {
        applyDeepLinkHash(window.location.hash);
      }
      void takePendingDeepLink().then((route) => {
        if (!cancelled && route) applyDeepLinkHash(route);
      });
    }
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
        action?: string;
        hostScope?: string;
        swScope?: string;
        originatingPush?: boolean;
        subscription?: { endpoint?: string; keys?: { p256dh?: string; auth?: string } } | null;
      } | null;
      if (!matchesCurrentSwScope(data?.swScope)) {
        return;
      }
      if (data?.type === 'goodvibes-navigate' && typeof data.route === 'string') {
        const msgScope = typeof data.hostScope === 'string' && data.hostScope.trim()
          ? resolvePushHostScope(data.hostScope)
          : null;
        const pushOwnerScope = getPushOwnerScope();
        const activeScope = resolvePushHostScope(clientRef.current);
        const effectiveTargetScope = data.originatingPush
          ? (pushOwnerScope ?? msgScope)
          : (msgScope ?? pushOwnerScope);
        const isHostMismatch = Boolean(
          (data.originatingPush && pushOwnerScope && msgScope && msgScope !== pushOwnerScope)
          || (effectiveTargetScope && activeScope && effectiveTargetScope !== activeScope)
          || (data.originatingPush && !effectiveTargetScope && activeEnvIdRef.current !== 'default'),
        );
        if (isHostMismatch && !isAssistantHereToo(data.route)) {
          notify(NOT_OF_THIS_COMPUTER, 'info');
          return;
        }
        applyDeepLinkHash(data.route, {
          targetHostScope: effectiveTargetScope ?? activeScope,
          targetEnvId: activeEnvIdRef.current,
          originatingPush: Boolean(data.originatingPush),
          originatingPushAction: typeof data.action === 'string' ? data.action : undefined,
        });
        return;
      }
      if (data?.type === 'goodvibes-push-subscription-changed' && data.subscription?.endpoint) {
        const ownerScope = getPushOwnerScope();
        let ownerClient: GoodVibesClient | null = null;
        let ownerEnvId: string = 'default';
        if (ownerScope) {
          if (clientRef.current && resolvePushHostScope(clientRef.current) === ownerScope) {
            ownerClient = clientRef.current;
            ownerEnvId = activeEnvIdRef.current;
          } else if (poolRef.current && !poolRef.current.isDisposed) {
            for (const env of poolRef.current.listEnvironments()) {
              const candidate = poolRef.current.getClient(env.environmentId);
              if (candidate && resolvePushHostScope(candidate) === ownerScope) {
                ownerClient = candidate;
                ownerEnvId = env.environmentId;
                break;
              }
            }
          }
        } else {
          ownerClient = activeEnvIdRef.current === 'default'
            ? clientRef.current
            : (poolRef.current?.getClient('default') ?? null);
          ownerEnvId = 'default';
        }
        if (ownerClient) {
          const targetClient = ownerClient;
          const targetEnvId = ownerEnvId;
          const sub = data.subscription;
          void loadPart(() => import('../lib/push-client.ts'))
            .then(({ syncPushSubscriptionChange }) =>
              syncPushSubscriptionChange(targetClient, sub, { envId: targetEnvId }),
            )
            .catch((err: unknown) => {
              if (isStepUpRequiredError(err)) notify(PUSH_NEEDS_PASSKEY, 'error');
            });
        }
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
  }, [
    activeEnvIdRef,
    clientRef,
    deepLinkSeqRef,
    hostEpochRef,
    notify,
    onSelectPluginPage,
    onSwitchHost,
    openInspector,
    openSettingsTab,
    poolRef,
    rawClientRef,
    setActiveSessionId,
    setConfirmDenyApproval,
    setDestination,
    setFocusApprovalId,
    setPendingApprovalAction,
    setPlacesInitialTab,
    setSidebarOpen,
    setWorkInitialTab,
  ]);

  // Execute queued verified Service Worker notification approval 'deny' action once daemon connection is established
  useEffect(() => {
    if (!pendingApprovalAction || connection !== 'connected' || !clientRef.current) return;
    const queued = pendingApprovalAction;
    setPendingApprovalAction(null);
    // Only verified Service Worker notificationclick actions may auto-resolve without an extra confirm dialog.
    if (queued.originatingPush !== true) return;
    const activeScope = resolvePushHostScope(clientRef.current);
    const pushOwnerScope = getPushOwnerScope();
    const effectiveTargetScope = pushOwnerScope ?? queued.targetHostScope ?? null;
    const isHostMismatch = Boolean(
      (queued.targetEnvId && activeEnvIdRef.current !== queued.targetEnvId)
      || (pushOwnerScope && queued.targetHostScope && queued.targetHostScope !== pushOwnerScope)
      || (effectiveTargetScope && activeScope && activeScope !== effectiveTargetScope)
      || (effectiveTargetScope && !activeScope)
      || (!effectiveTargetScope && activeEnvIdRef.current !== 'default'),
    );
    if (isHostMismatch) {
      notify(NOT_OF_THIS_COMPUTER, 'info');
      return;
    }
    const reqEpoch = hostEpochRef.current;
    if (queued.action === 'deny') {
      void callWithStepUp('approval.resolve', { approvalId: queued.approvalId, approved: false })
        .then(() => {
          if (hostEpochRef.current === reqEpoch) {
            notify('Denied.', 'info');
          }
        })
        .catch((err) => {
          if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
        });
    }
  }, [
    activeEnvIdRef,
    callWithStepUp,
    clientRef,
    connection,
    hostEpochRef,
    notify,
    pendingApprovalAction,
    setPendingApprovalAction,
  ]);
}
