import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type RefObject,
  type SetStateAction,
} from 'react';
import {
  GoodVibesClient,
  MultiEnvironmentConnectionPool,
  createInitialClientState,
  isWithCookie,
  parseRelayPairingPayload,
  relayBase64UrlDecode,
  type ClientAccess,
  type ClientRelayOptions,
  type ClientRoute,
  type EnvironmentMembershipNode,
  type EnvironmentPoolRecord,
  type ParsedRelayPairingPayload,
} from '@goodvibes/client-runtime';
import {
  ClientStore,
  useConnectionState,
  useLastError,
} from '../lib/client-store.ts';
import type { ClusterNodeRouteEntry } from '../lib/cluster-routes.ts';
import type { PluginPromptItem } from '../components/Overlays.tsx';
import {
  bootstrapLocalLoopbackSessionDetailed,
  defaultSameOriginWsUrl,
  discoverLocalDaemon,
  HOST_ENV,
  isLoopbackBrowserOrigin,
  isTauriDesktop,
  parseSafeDaemonUrl,
  resolveDaemonConnection,
  validateDaemonWsUrl,
  type ResolvedDaemonConnection,
} from '../lib/desktop-bridge.ts';
import { aboutToChange } from '../lib/click-place.ts';
import { forgetDeletedDraft } from '../lib/kept-drafts.ts';
import { loadPart, noteServiceAway } from '../lib/lazy-part.ts';
import type { PhoneNodeExecutor } from '../lib/phone-node.ts';
import {
  applyPluginStatusUpdate,
  applyPluginWidgetUpdate,
  clearPluginUiState,
  parsePluginNotifyEvent,
  type PluginStatusEntry,
  type PluginWidgetEntry,
} from '../lib/plugin-ui-state.ts';
import {
  getPushOwnerScope,
  isPushOwnedByClient,
  PUSH_NEEDS_PASSKEY,
  resolvePushHostScope,
} from '../lib/push-scope.ts';
import { checkForPwaUpdate } from '../lib/pwa.ts';
import {
  forgetRelayPairing,
  keepRelayPairing,
  onSignOutInOtherTab,
  pairingToOpen,
  readRelayPairings,
  rememberConnection,
  type RelayPairing,
} from '../lib/relay-pairings.ts';
import { errMsg } from '../lib/rpc-helpers.ts';
import {
  safeGetSessionStorage,
  safeRemoveSessionStorage,
  safeSetSessionStorage,
} from '../lib/safe-browser.ts';
import { forgetShareSignIn, hasShareSignIn, isSharePage, setSharePageState, sharePageState } from '../lib/share-page.ts';
import { cookieIsFree, freeCookie, goOnSigningOut } from '../lib/sign-out.ts';
import {
  clearCachedStepUpWsTickets,
  createStepUpAwareClientProxy,
  createStepUpAwareFetch,
  isStepUpRequiredError,
  unwrapStepUpRawClient,
} from '../lib/step-up-rpc.ts';
import {
  TURN_FAILURES_STORAGE_KEY,
  performSignOutReset,
} from './signout-reset.ts';
import {
  buildClientRoutes,
  buildClusterMembershipNodes,
  isDefaultLocalDaemonTarget,
  normalizeHttpBaseUrl,
  resolveClusterPeerEnvironmentId,
} from './routes-and-cluster.ts';
import type { AskForPasskey } from './useStepUpQueue.ts';

const THIS_COMPUTER = 'This computer';
const ANOTHER_COMPUTER = 'Another computer';

function hasAnyStoredPhoneNodeIdentity(): boolean {
  if (typeof window === 'undefined' || !window.localStorage) return false;
  try {
    for (let i = 0; i < window.localStorage.length; i += 1) {
      const k = window.localStorage.key(i);
      if (k && k.startsWith('gv_phone_node_identity')) {
        return true;
      }
    }
  } catch {
    return false;
  }
  return false;
}

export interface PendingPairInfo {
  readonly code: string;
  readonly daemonUrl?: string;
  readonly crossOriginWarning?: boolean;
}

export interface UseClientPoolParams {
  readonly rawClientRef: RefObject<GoodVibesClient | null>;
  readonly clientRef: RefObject<GoodVibesClient | null>;
  readonly activeEnvIdRef: RefObject<string>;
  readonly hostEpochRef: RefObject<number>;
  readonly activeClientState: GoodVibesClient | null;
  readonly setActiveClientState: Dispatch<SetStateAction<GoodVibesClient | null>>;
  readonly activeEnvId: string;
  readonly setActiveEnvId: Dispatch<SetStateAction<string>>;
  readonly setHostEpoch: Dispatch<SetStateAction<number>>;
  readonly recentlyCreatedSessionRef: RefObject<{ readonly id: string; readonly hostEpoch: number } | null>;
  readonly prevApprovalsRef: RefObject<number>;
  readonly initialPairPendingRef: RefObject<boolean>;
  readonly pendingPair: PendingPairInfo | null;
  readonly setPendingPair: Dispatch<SetStateAction<PendingPairInfo | null>>;
  readonly setBlockedExternalNotice: Dispatch<SetStateAction<ResolvedDaemonConnection['blockedExternalWs']>>;
  readonly setPluginPromptQueue: Dispatch<SetStateAction<readonly PluginPromptItem[]>>;
  readonly requestGlobalStepUpAssertion: AskForPasskey;
  readonly cancelAllGlobalStepUps: () => void;
  readonly notify: (message: string, tone?: 'info' | 'success' | 'error') => void;
  readonly onConnectResetUi: (opts: {
    readonly isInitialBootstrapConnect: boolean;
    readonly nextEpoch: number;
    readonly envId: string;
  }) => void;
  readonly onReconnectResetUi: () => void;
  readonly onSwitchEnvironmentResetUi: () => void;
  readonly onSignOutResetUi: () => void;
}

export interface UseClientPoolResult {
  readonly clientStore: ClientStore;
  readonly poolEnvironments: readonly EnvironmentPoolRecord[];
  readonly poolRef: RefObject<MultiEnvironmentConnectionPool | null>;
  /** For what a person does on any of their machines: also on one that isn't open it asks for the passkey where that is needed. */
  readonly clientOfMachine: (envId: string) => GoodVibesClient | null;
  readonly signedOut: boolean;
  readonly activePhoneExecutor: PhoneNodeExecutor | undefined;
  readonly pluginStatuses: readonly PluginStatusEntry[];
  readonly pluginWidgets: readonly PluginWidgetEntry[];
  readonly syncClusterRoutesToPool: (routes: readonly ClusterNodeRouteEntry[]) => void;
  /** `shareLink`: a share link has let the page in. */
  readonly handleReconnect: (wsUrl: string, token: string, shareLink?: boolean) => void;
  readonly handleReconnectRelay: (
    relay: ParsedRelayPairingPayload,
    token: string,
    opts?: {
      readonly environmentId?: string | undefined;
      readonly routeId?: string | undefined;
      readonly label?: string | undefined;
    },
  ) => void;
  readonly handleSwitchPoolEnvironment: (envId: string) => void;
  readonly ensurePool: () => MultiEnvironmentConnectionPool;
  /** Goes to a host by its id or name. False when the window stays where it is, which is said on the screen then. */
  readonly handleSwitchHost: (hostId: string) => Promise<boolean>;
  readonly handleConnectClusterRoute: (route: ClusterNodeRouteEntry) => void;
  readonly handleDisconnectPoolEnvironment: (envId: string) => void;
  readonly handleSignOut: () => void;
}

/** What a machine is called among the others, with its id where two have the same name. */
function machineName(machines: readonly EnvironmentPoolRecord[], envId: string): string {
  const label = machines.find(({ environmentId }) => environmentId === envId)?.label;
  if (!label) return envId;
  return machines.some((one) => one.environmentId !== envId && one.label === label) ? `${label} · ${envId}` : label;
}

/** How the connection pool reaches the computer of a pairing. */
function relayEnvironment({ environmentId, routeId, label, relay }: RelayPairing) {
  return {
    environmentId,
    label,
    routes: [{ id: routeId, kind: 'relay', url: relay.relayUrl, primary: true }] satisfies ClientRoute[],
    relay: {
      relayUrl: relay.relayUrl,
      rendezvousId: relay.rendezvousId,
      daemonStaticPub: relay.daemonStaticPub,
      relayCode: relay.relayCode,
    } satisfies ClientRelayOptions,
  };
}

/** Connects in the background. At the page's own address a sign-out that is still due comes first: it would end the new sign-in. */
function dial(pool: MultiEnvironmentConnectionPool, envId: string, routes: readonly ClientRoute[]): void {
  void cookieIsFree(routes.map(({ url }) => normalizeHttpBaseUrl(url)))
    .then(() => pool.connectEnvironment(envId))
    .catch(() => {});
}

export function useClientPool(params: UseClientPoolParams): UseClientPoolResult {
  const {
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
  } = params;

  const activeConnectionTargetRef = useRef<{
    readonly envId: string;
    readonly wsUrl: string;
    readonly token: string | undefined;
  } | null>(null);
  const poolRef = useRef<MultiEnvironmentConnectionPool | null>(null);
  const poolUnsubRef = useRef<(() => void) | null>(null);
  const phoneDispatchDetachRef = useRef<(() => void) | null>(null);
  const clientStoreRef = useRef<ClientStore | null>(null);
  if (!clientStoreRef.current) {
    clientStoreRef.current = new ClientStore(createInitialClientState());
  }
  const clientStore = clientStoreRef.current;
  const manualRemoteOverrideRef = useRef<boolean>(false);
  // Track explicit manual bearer-token logins per environment ID so multi-host reconnects
  // never clobber 'default' loopback auth isolation (M6).
  const manualExplicitTokenRef = useRef<Set<string>>(new Set());
  const setManualExplicitTokenForEnv = (envId: string, hasExplicitToken: boolean): void => {
    if (hasExplicitToken) manualExplicitTokenRef.current.add(envId);
    else manualExplicitTokenRef.current.delete(envId);
  };
  const reconciledPushRef = useRef<boolean>(false);
  const toldOfPushRef = useRef<GoodVibesClient | null>(null);
  const lastLocalReauthAttemptRef = useRef<number>(0);
  const signedOutRef = useRef<boolean>(false);
  const initialBootstrapAbortRef = useRef<AbortController | null>(null);

  const connection = useConnectionState(clientStore);
  const lastError = useLastError(clientStore);
  const [poolEnvironments, setPoolEnvironments] = useState<readonly EnvironmentPoolRecord[]>([]);
  const [discoveryPending, setDiscoveryPending] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [pluginStatuses, setPluginStatuses] = useState<readonly PluginStatusEntry[]>([]);
  const [pluginWidgets, setPluginWidgets] = useState<readonly PluginWidgetEntry[]>([]);
  const [phoneNodeVersion, setPhoneNodeVersion] = useState(0);
  const [activePhoneExecutor, setActivePhoneExecutor] = useState<PhoneNodeExecutor | undefined>(undefined);

  const disposePool = useCallback((): void => {
    clearCachedStepUpWsTickets();
    poolUnsubRef.current?.();
    poolUnsubRef.current = null;
    poolRef.current?.dispose();
    poolRef.current = null;
    setPoolEnvironments([]);
  }, []);

  const ensurePool = useCallback((): MultiEnvironmentConnectionPool => {
    if (!poolRef.current || poolRef.current.isDisposed) {
      poolUnsubRef.current?.();
      const pool = new MultiEnvironmentConnectionPool({
        defaultClientOptions: {
          reconnect: true,
          transport: 'auto',
          compact: true,
          sessionPartChars: 150_000,
          showsFiles: true,
          textsOnce: true,
          fetchImpl: createStepUpAwareFetch(),
          isSharePage: () => sharePageState() !== undefined,
          onBeforeNews: aboutToChange,
        },
      });
      poolRef.current = pool;
      poolUnsubRef.current = pool.subscribe((records) => {
        if (poolRef.current === pool) {
          setPoolEnvironments(records);
        }
      });
      setPoolEnvironments(pool.listEnvironments());
    }
    return poolRef.current;
  }, []);

  /** One for each connection, since what is known of a machine is kept with its client. */
  const askingClientsRef = useRef(new WeakMap<GoodVibesClient, GoodVibesClient>());
  const clientOfMachine = useCallback((envId: string): GoodVibesClient | null => {
    if (envId === activeEnvIdRef.current) return clientRef.current;
    const raw = poolRef.current?.getClient(envId);
    if (!raw) return null;
    const asking = askingClientsRef.current.get(raw) ?? createStepUpAwareClientProxy(raw, (ctx) => requestGlobalStepUpAssertion(ctx, {
      name: machineName(poolRef.current?.listEnvironments() ?? [], envId),
      isCurrent: () => poolRef.current?.getClient(envId) === raw,
    }));
    askingClientsRef.current.set(raw, asking);
    return asking;
  }, [activeEnvIdRef, clientRef, requestGlobalStepUpAssertion]);

  const syncClusterRoutesToPool = useCallback((routes: readonly ClusterNodeRouteEntry[]): void => {
    const pool = poolRef.current;
    if (!pool || pool.isDisposed || routes.length === 0) return;
    const rawNodes = buildClusterMembershipNodes(routes);
    if (rawNodes.length === 0) return;
    // Preserve already-bound active/existing routes for registered environments in the pool
    // so background cluster membership refreshes never trigger spurious token wipes or
    // disconnect/orphan active or authenticated standby host connections.
    const existingByEnv = new Map(pool.listEnvironments().map((env) => [env.environmentId, env]));
    const nodes: EnvironmentMembershipNode[] = rawNodes.map((node) => {
      const existing = existingByEnv.get(node.environmentId);
      if (!existing) return node;
      const mergedRoutes: ClientRoute[] = [...node.routes];
      const existingRoutesToKeep: readonly ClientRoute[] = existing.activeRoute
        ? [existing.activeRoute, ...existing.routes]
        : existing.routes;
      for (const prevRoute of existingRoutesToKeep) {
        if (
          !mergedRoutes.some(
            (r) =>
              r.url === prevRoute.url
              && r.kind === prevRoute.kind
              && r.relay?.rendezvousId === prevRoute.relay?.rendezvousId,
          )
        ) {
          mergedRoutes.push(prevRoute);
        }
      }
      return {
        ...node,
        routes: mergedRoutes,
      };
    });
    void pool.updateClusterMembership(nodes, { pruneMissing: false, autoConnect: false })
      .then(() => {
        if (poolRef.current === pool && !pool.isDisposed) {
          setPoolEnvironments(pool.listEnvironments());
        }
      })
      .catch(() => {});
  }, []);

  const connectClient = useCallback((
    wsUrl: string,
    token?: string,
    extraOpts?: {
      readonly environmentId?: string | undefined;
      readonly label?: string | undefined;
      readonly routes?: readonly ClientRoute[] | undefined;
      readonly relay?: ClientRelayOptions | undefined;
      readonly clearToken?: boolean | undefined;
      readonly clearRelay?: boolean | undefined;
      readonly forceReset?: boolean | undefined;
      readonly preserveColdStartConfirmDeny?: boolean | undefined;
    },
  ) => {
    const isInitialBootstrapConnect =
      rawClientRef.current === null && extraOpts?.preserveColdStartConfirmDeny === true;
    if (!isInitialBootstrapConnect) {
      initialBootstrapAbortRef.current?.abort();
    }
    signedOutRef.current = false;
    recentlyCreatedSessionRef.current = null;
    reconciledPushRef.current = false;
    clearCachedStepUpWsTickets();
    cancelAllGlobalStepUps();
    phoneDispatchDetachRef.current?.();
    phoneDispatchDetachRef.current = null;
    clientStore.setClient(null);
    const routes = buildClientRoutes(wsUrl, extraOpts?.routes);
    const envId = extraOpts?.environmentId?.trim() || 'default';
    const pool = ensurePool();
    // Keep other registered environments alive in the pool when switching between cluster peers.
    // Only evict/reset the SAME environment when explicitly requested (e.g. changing URL/token on reconnect or reauth).
    if (extraOpts?.forceReset && pool.getClient(envId)) {
      pool.removeEnvironment(envId);
    }
    const rawClient = pool.registerEnvironment({
      environmentId: envId,
      ...(extraOpts?.label ? { label: extraOpts.label } : {}),
      routes,
      powerState: 'online',
      ...(token !== undefined
        ? { token }
        : (extraOpts?.forceReset || extraOpts?.clearToken)
          ? { clearToken: true }
          : {}),
      ...(extraOpts?.relay !== undefined
        ? { relay: extraOpts.relay }
        : (extraOpts?.forceReset || extraOpts?.clearRelay)
          ? { clearRelay: true }
          : {}),
    });
    const client = createStepUpAwareClientProxy(rawClient, requestGlobalStepUpAssertion);
    activeEnvIdRef.current = envId;
    setActiveEnvId(envId);
    hostEpochRef.current += 1;
    const nextEpoch = hostEpochRef.current;
    setHostEpoch(nextEpoch);
    onConnectResetUi({ isInitialBootstrapConnect, nextEpoch, envId });
    if (!isInitialBootstrapConnect) {
      setPluginStatuses([]);
      setPluginWidgets([]);
    }
    rawClientRef.current = rawClient;
    clientRef.current = client;
    activeConnectionTargetRef.current = {
      envId,
      wsUrl: wsUrl.trim(),
      token: rawClient.getAuthToken?.()?.trim() || (token?.trim() || undefined),
    };
    setActiveClientState(client);
    clientStore.setClient(rawClient);
    setPoolEnvironments(pool.listEnvironments());
    if (rawClient.getState().connection === 'disconnected') dial(pool, envId, routes);
  }, [
    activeEnvIdRef,
    cancelAllGlobalStepUps,
    clientRef,
    ensurePool,
    hostEpochRef,
    onConnectResetUi,
    rawClientRef,
    recentlyCreatedSessionRef,
    requestGlobalStepUpAssertion,
    setActiveClientState,
    setActiveEnvId,
    setHostEpoch,
  ]);

  /** Lists the kept pairings among the connections. One is dialed only when it is chosen. */
  const listPairings = useCallback((pairings: readonly RelayPairing[]): void => {
    const pool = poolRef.current;
    if (!pool || pool.isDisposed) return;
    for (const pairing of pairings) {
      if (pool.getClient(pairing.environmentId)) continue;
      pool.registerEnvironment({ ...relayEnvironment(pairing), token: pairing.token, powerState: 'online' });
    }
  }, []);

  // Initial daemon bootstrap on mount
  useEffect(() => {
    let active = true;
    const abortCtrl = new AbortController();
    initialBootstrapAbortRef.current = abortCtrl;
    const startEpoch = hostEpochRef.current;
    const isStaleBootstrap = (): boolean =>
      !active
      || abortCtrl.signal.aborted
      || hostEpochRef.current !== startEpoch
      || rawClientRef.current !== null
      || clientRef.current !== null
      || manualRemoteOverrideRef.current
      || signedOutRef.current;

    const openPairing = async (environmentId: string): Promise<boolean> => {
      const pairings = await readRelayPairings();
      if (isStaleBootstrap()) return true;
      const pairing = pairings.find((kept) => kept.environmentId === environmentId);
      if (!pairing) {
        rememberConnection(undefined);
        return false;
      }
      manualRemoteOverrideRef.current = true;
      setManualExplicitTokenForEnv(environmentId, true);
      connectClient('', pairing.token, {
        ...relayEnvironment(pairing),
        forceReset: true,
        preserveColdStartConfirmDeny: true,
      });
      // The direct connection of this page stays in the list, to change back to it
      const direct = validateDaemonWsUrl(defaultSameOriginWsUrl());
      if (direct.ok) {
        ensurePool().registerEnvironment({
          environmentId: 'default',
          label: isDefaultLocalDaemonTarget(direct) || isTauriDesktop() ? THIS_COMPUTER : window.location.host,
          routes: buildClientRoutes(direct.wsUrl),
          powerState: 'online',
        });
      }
      listPairings(pairings);
      return true;
    };

    void (async () => {
      await goOnSigningOut();
      if (isStaleBootstrap()) return;
      const lastPairing = initialPairPendingRef.current ? undefined : pairingToOpen();
      if (lastPairing && await openPairing(lastPairing)) return;
      const cfg = await resolveDaemonConnection({ signal: abortCtrl.signal });
      if (isStaleBootstrap()) return;
      if (cfg.blockedExternalWs) {
        setBlockedExternalNotice(cfg.blockedExternalWs);
      }
      setDiscoveryPending(Boolean(cfg.discoveryPending));
      const initialValidated = validateDaemonWsUrl(cfg.wsUrl);
      const isDefaultLocalTarget = initialValidated.ok && isDefaultLocalDaemonTarget(initialValidated);
      const isPrimaryDefaultOrigin =
        isDefaultLocalTarget
        || (!isTauriDesktop() && initialValidated.ok && initialValidated.isSameOrigin)
        || Boolean(cfg.discoveryPending);
      if (!isTauriDesktop() && !cfg.token && !cfg.blockedExternalWs && !initialPairPendingRef.current && !sharePageState() && isLoopbackBrowserOrigin() && isDefaultLocalTarget) {
        if (await freeCookie()) await bootstrapLocalLoopbackSessionDetailed({ signal: abortCtrl.signal });
        if (isStaleBootstrap()) return;
      }
      manualRemoteOverrideRef.current = !cfg.discoveryPending && !isDefaultLocalTarget;
      const savedEnvId = safeGetSessionStorage('gv_env_id')?.trim();
      const savedEnvLabel = safeGetSessionStorage('gv_env_label')?.trim();
      const initialEnvId = isPrimaryDefaultOrigin
        ? 'default'
        : (savedEnvId && savedEnvId.toLowerCase() !== 'default'
          ? savedEnvId
          : (initialValidated.ok ? `direct:${initialValidated.httpBaseUrl.toLowerCase()}` : 'remote:custom'));
      setManualExplicitTokenForEnv(initialEnvId, Boolean(cfg.token?.trim()));
      const initialLabel = isPrimaryDefaultOrigin
        ? (isDefaultLocalTarget || isTauriDesktop() ? THIS_COMPUTER : window.location.host)
        : (savedEnvLabel || (initialValidated.ok ? initialValidated.httpBaseUrl : ANOTHER_COMPUTER));
      connectClient(cfg.wsUrl, cfg.token, {
        environmentId: initialEnvId,
        label: initialLabel,
        forceReset: true,
        preserveColdStartConfirmDeny: true,
      });
      const pool = poolRef.current;
      const pairings = await readRelayPairings();
      if (poolRef.current === pool) listPairings(pairings);
    })();
    return () => {
      active = false;
      abortCtrl.abort();
      if (initialBootstrapAbortRef.current === abortCtrl) {
        initialBootstrapAbortRef.current = null;
      }
      cancelAllGlobalStepUps();
      phoneDispatchDetachRef.current?.();
      phoneDispatchDetachRef.current = null;
      clientStore.dispose();
      rawClientRef.current = null;
      clientRef.current = null;
      activeConnectionTargetRef.current = null;
      disposePool();
    };
  }, [
    cancelAllGlobalStepUps,
    clientRef,
    connectClient,
    disposePool,
    ensurePool,
    hostEpochRef,
    initialPairPendingRef,
    listPairings,
    rawClientRef,
    setBlockedExternalNotice,
  ]);

  // Listen for local phone-node bind/unbind changes so daemon command dispatch attaches immediately
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onPhoneNodeChanged = (): void => setPhoneNodeVersion((v) => v + 1);
    window.addEventListener('goodvibes:phone-node-changed', onPhoneNodeChanged);
    return () => window.removeEventListener('goodvibes:phone-node-changed', onPhoneNodeChanged);
  }, []);

  // Attach PhoneNodeExecutor daemon dispatch strictly for hosts explicitly bound as a Phone Node
  // (never inheriting Host A's identity/grants or Web Push ownership on Host B).
  // Lazily loads `phone-node.ts` only when a bound Phone Node identity exists in storage.
  useEffect(() => {
    phoneDispatchDetachRef.current?.();
    phoneDispatchDetachRef.current = null;
    const activeClient = activeClientState ?? clientRef.current;
    if (connection !== 'connected' || signedOut || !activeClient || !hasAnyStoredPhoneNodeIdentity()) {
      setActivePhoneExecutor(undefined);
      return undefined;
    }
    let cancelled = false;
    let detach: (() => void) | null = null;
    void loadPart(() => import('../lib/phone-node.ts')).then((mod) => {
      if (cancelled) return;
      const hostScope = mod.resolvePhoneNodeHostScope(activeClient);
      const identity = mod.loadPhoneNodeIdentity(activeClient, {
        allowLegacyDefault: activeEnvId === 'default',
      });
      if (!identity) {
        setActivePhoneExecutor(undefined);
        return;
      }
      const executor = mod.getSharedPhoneNodeExecutor(hostScope ?? activeClient);
      setActivePhoneExecutor(executor);
      const pushOwnerScope = getPushOwnerScope();
      const isPushOwnerHost = pushOwnerScope
        ? (hostScope !== null && pushOwnerScope === hostScope)
        : (activeEnvId === 'default' && isPushOwnedByClient(activeClient));
      detach = mod.attachDaemonDispatch(activeClient, {
        deviceId: identity.nodeId,
        ...(hostScope ? { hostScope } : {}),
        isPushOwnerHost,
        executor,
        confirmAsk: async (cap) => {
          if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
            return window.confirm(`${mod.askedOfPhone(cap)} Allow it?`);
          }
          return false;
        },
        onOutcome: (outcome) => {
          if (outcome.status === 'failed' && outcome.error) {
            notify(`What the agent asked of this device didn't work: ${outcome.error}`, 'error');
          }
        },
      });
      phoneDispatchDetachRef.current = detach;
    }).catch(() => {});
    return () => {
      cancelled = true;
      detach?.();
      if (detach && phoneDispatchDetachRef.current === detach) {
        phoneDispatchDetachRef.current = null;
      }
    };
  }, [activeClientState, activeEnvId, clientRef, connection, notify, phoneNodeVersion, signedOut]);

  // Sync multi-host cluster membership into MultiEnvironmentConnectionPool on connect and cluster events
  useEffect(() => {
    const activeClient = activeClientState ?? clientRef.current;
    if (connection !== 'connected' || signedOut || !activeClient) return undefined;
    let cancelled = false;
    /** Known once the service has told its cluster. */
    let isAlone = false;
    const knowsOtherServices = (): boolean => !isAlone || (poolRef.current?.listEnvironments().length ?? 0) > 1;
    const refreshClusterMembership = (): Promise<void> =>
      loadPart(() => import('../lib/cluster-routes.ts'))
        .then(({ fetchClusterNodeRoutes }) => fetchClusterNodeRoutes(unwrapStepUpRawClient(activeClient)))
        .then((res) => {
          isAlone = new Set(res.routes.map(({ nodeId }) => nodeId)).size <= 1;
          if (!cancelled && res.available && res.routes.length > 0) {
            syncClusterRoutesToPool(res.routes);
          }
        })
        .catch(() => {});
    void refreshClusterMembership()
      .then(() => loadPart(() => import('../lib/drafts.ts')))
      .then(({ forgetDeletedDrafts }) => (cancelled ? undefined : forgetDeletedDrafts(activeClient, knowsOtherServices())));
    const unsubEvents = activeClient.subscribeEvents((env) => {
      const rawEv = (env as { event?: Record<string, unknown> })?.event;
      const evType = typeof rawEv?.['type'] === 'string' ? rawEv['type'] : '';
      if (evType.startsWith('cluster.')) {
        void refreshClusterMembership();
      } else if (evType === 'session.deleted' && typeof rawEv?.['sessionId'] === 'string') {
        forgetDeletedDraft(activeClient, rawEv['sessionId'], knowsOtherServices());
      } else if (evType === 'plugin.changed' && rawEv?.['reason'] === 'ended') {
        const isOthers = ({ pluginId }: { readonly pluginId: string }): boolean => pluginId !== rawEv['pluginId'];
        setPluginStatuses((prev) => prev.filter(isOthers));
        setPluginWidgets((prev) => prev.filter(isOthers));
      } else if (evType === 'plugin.notify' && rawEv) {
        const parsed = parsePluginNotifyEvent(rawEv);
        if (parsed?.kind === 'status') {
          setPluginStatuses((prev) => applyPluginStatusUpdate(prev, parsed));
        } else if (parsed?.kind === 'widget') {
          setPluginWidgets((prev) => applyPluginWidgetUpdate(prev, parsed));
        } else if (parsed?.kind === 'notify') {
          notify(`[${parsed.pluginId}] ${parsed.message}`, parsed.tone);
        }
      } else if (evType === 'plugin.prompt' && rawEv) {
        const promptId = typeof rawEv['promptId'] === 'string' ? rawEv['promptId'].trim() : '';
        const promptText = typeof rawEv['prompt'] === 'string' ? rawEv['prompt'] : '';
        const rawKind = rawEv['kind'];
        if (promptId && promptText.trim() && (rawKind === 'select' || rawKind === 'confirm' || rawKind === 'input')) {
          const pluginId = typeof rawEv['pluginId'] === 'string' && rawEv['pluginId'].trim()
            ? rawEv['pluginId'].trim()
            : 'plugin';
          const choices = rawKind === 'select' && Array.isArray(rawEv['choices'])
            ? rawEv['choices'].filter((c): c is string => typeof c === 'string')
            : undefined;
          const nextItem: PluginPromptItem = {
            promptId,
            pluginId,
            kind: rawKind,
            prompt: promptText,
            ...(choices ? { choices } : {}),
          };
          setPluginPromptQueue((prev) =>
            prev.some((p) => p.promptId === promptId) ? prev : [...prev, nextItem],
          );
        }
      }
    });
    return () => {
      cancelled = true;
      unsubEvents();
    };
  }, [activeClientState, activeEnvId, clientRef, connection, notify, setPluginPromptQueue, signedOut, syncClusterRoutesToPool]);

  // Resume previously activated environments in the pool when the browser tab wakes or regains
  // network connectivity (never dialing unsolicited sockets to idle background cluster nodes).
  useEffect(() => {
    if (typeof window === 'undefined' || signedOut) return undefined;
    const triggerResume = (): void => {
      if (signedOut) return;
      const pool = poolRef.current;
      if (pool && !pool.isDisposed) {
        void pool.resumeActive().catch(() => {});
        return;
      }
      const client = clientRef.current;
      if (client && client.getState().connection !== 'disconnected') {
        void client.resume().catch(() => {});
      }
    };
    const onVisibility = (): void => {
      if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
        triggerResume();
      }
    };
    window.addEventListener('online', triggerResume);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('online', triggerResume);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [clientRef, signedOut]);

  // The service can have been updated while it was away. The page then offers to load its new version.
  const wasConnectedRef = useRef(false);
  useEffect(() => {
    noteServiceAway(!signedOut && wasConnectedRef.current && connection !== 'connected');
    if (connection !== 'connected') return;
    if (wasConnectedRef.current) void checkForPwaUpdate().catch(() => {});
    wasConnectedRef.current = true;
  }, [connection, signedOut]);

  /** The service on screen has another key or address now. Connects with them and leaves every screen as it is. */
  const goOnWith = useCallback((access: ClientAccess): void => {
    const envId = activeEnvIdRef.current;
    activeConnectionTargetRef.current = { envId, wsUrl: access.wsUrl, token: access.token || undefined };
    void poolRef.current?.goOnWith(envId, access).catch(() => {});
  }, [activeEnvIdRef]);

  // If the local daemon restarts while a loopback browser tab is open, its in-memory session
  // cookie expires with 401; transparently re-establish a local same-origin session and reconnect.
  // Never override an explicit manual bearer-token login on loopback (M1).
  // The client tries again by itself right after a refusal, so the connection is mostly `reconnecting` here.
  const isSessionRefused = (connection === 'disconnected' || connection === 'reconnecting')
    && /\b401\b|unauthorized|authentication failed/i.test(lastError ?? '');
  useEffect(() => {
    if (
      !isSessionRefused
      || isTauriDesktop()
      || signedOut
      || pendingPair !== null
      || manualExplicitTokenRef.current.has('default')
      || activeEnvId !== 'default'
      || activeEnvIdRef.current !== 'default'
    ) {
      return undefined;
    }
    if (isSharePage()) {
      forgetShareSignIn();
      return undefined;
    }
    /** A tab opened later in a browser that a share link let in. */
    const joinByLink = (): void => {
      if (wasConnectedRef.current || sharePageState() || !hasShareSignIn()) return;
      setSharePageState('joined');
      goOnWith({ wsUrl: defaultSameOriginWsUrl(), token: '' });
    };
    if (!isLoopbackBrowserOrigin() || manualRemoteOverrideRef.current) {
      joinByLink();
      return undefined;
    }
    const reqEpoch = hostEpochRef.current;
    let cancelled = false;
    let isBusy = false;
    const signInAgain = async (): Promise<void> => {
      if (isBusy || sharePageState() || Date.now() - lastLocalReauthAttemptRef.current < 5_000) return;
      lastLocalReauthAttemptRef.current = Date.now();
      isBusy = true;
      const res = await bootstrapLocalLoopbackSessionDetailed({ preferFreshNonce: true });
      isBusy = false;
      if (
        cancelled
        || hostEpochRef.current !== reqEpoch
        || signedOutRef.current
        || sharePageState()
        || manualRemoteOverrideRef.current
        || manualExplicitTokenRef.current.has('default')
        || activeEnvIdRef.current !== 'default'
      ) {
        return;
      }
      if (res.ok) {
        safeRemoveSessionStorage('gv_ws_token');
        goOnWith({ wsUrl: defaultSameOriginWsUrl(), token: '' });
      } else if (res.status === 'refused') {
        joinByLink();
      }
    };
    void signInAgain();
    const timer = setInterval(() => void signInAgain(), 1_000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [activeEnvId, activeEnvIdRef, goOnWith, hostEpochRef, isSessionRefused, pendingPair, signedOut]);

  // A pairing over the relay that is refused stays refused, as after its device was removed in GoodVibes.
  // For a host of the desktop app its own line says so, and asks for a new code.
  useEffect(() => {
    const client = rawClientRef.current;
    if (
      !isSessionRefused
      || signedOut
      || activeEnvId.startsWith(HOST_ENV)
      || client?.getActiveRoute()?.kind !== 'relay'
      || !/\b401\b/.test(client.getState().lastError ?? '')
    ) {
      return;
    }
    client.disconnect();
    forgetRelayPairing(activeEnvId);
    rememberConnection(undefined);
    notify('GoodVibes does not accept the pairing of this browser any more. Pair it again to connect.', 'error');
  }, [activeEnvId, isSessionRefused, notify, rawClientRef, signedOut]);

  // Cold-boot / reconnect desktop daemon re-discovery: if local daemon boots slowly (>4s)
  // or rotates token on restart, keep polling discover_daemon until connected.
  useEffect(() => {
    if (
      !isTauriDesktop()
      || connection === 'connected'
      || manualRemoteOverrideRef.current
      || activeEnvId !== 'default'
      || activeEnvIdRef.current !== 'default'
      || signedOut
    ) {
      return undefined;
    }
    const reqEpoch = hostEpochRef.current;
    let cancelled = false;
    let polling = false;
    const poll = async (): Promise<void> => {
      if (polling) return;
      polling = true;
      try {
        const info = await discoverLocalDaemon();
        if (cancelled || hostEpochRef.current !== reqEpoch || signedOutRef.current || manualRemoteOverrideRef.current || activeEnvIdRef.current !== 'default' || !info?.wsUrl) return;
        setDiscoveryPending(false);
        const currentRawClient = rawClientRef.current;
        const trackedTarget = activeConnectionTargetRef.current?.envId === 'default'
          ? activeConnectionTargetRef.current
          : null;
        const currentRouteUrl = trackedTarget?.wsUrl ?? currentRawClient?.getActiveRoute()?.url?.trim() ?? '';
        const currentNorm = validateDaemonWsUrl(currentRouteUrl);
        const nextNorm = validateDaemonWsUrl(info.wsUrl);
        const sameUrl = currentNorm.ok && nextNorm.ok
          ? currentNorm.wsUrl.toLowerCase() === nextNorm.wsUrl.toLowerCase()
          : currentRouteUrl.toLowerCase() === info.wsUrl.trim().toLowerCase();
        const currentToken = currentRawClient?.getAuthToken?.()?.trim() || trackedTarget?.token || undefined;
        const nextToken = info.token?.trim() || undefined;
        const sameToken = currentToken === nextToken;
        if (currentRawClient && sameUrl && sameToken) {
          return;
        }
        if (currentRawClient) goOnWith({ wsUrl: info.wsUrl, token: nextToken ?? '' });
        else connectClient(info.wsUrl, info.token, { label: THIS_COMPUTER, forceReset: true });
      } finally {
        polling = false;
      }
    };
    const interval = setInterval(() => {
      void poll();
    }, discoveryPending ? 1000 : 2500);
    return () => {
      cancelled = true;
      clearInterval(interval);
    };
  }, [activeEnvId, activeEnvIdRef, connectClient, connection, discoveryPending, goOnWith, hostEpochRef, rawClientRef, signedOut]);

  // Reconcile Web Push subscription on app startup / reconnect strictly for the push-owning host
  // (either the explicit `gv_push_owner_scope` owner after `forceTakeover`, or legacy `'default'` when unscoped),
  // so switching to a non-owning cluster peer never unsubscribes the owning daemon's browser subscription.
  useEffect(() => {
    const activeClient = activeClientState ?? clientRef.current;
    const activeScope = resolvePushHostScope(activeClient);
    const pushOwnerScope = getPushOwnerScope();
    const canReconcilePush = pushOwnerScope
      ? (activeScope !== null && pushOwnerScope === activeScope)
      : (activeEnvId === 'default' && activeEnvIdRef.current === 'default');
    if (
      connection !== 'connected'
      || !activeClient
      || !canReconcilePush
    ) {
      reconciledPushRef.current = false;
      return;
    }
    if (reconciledPushRef.current) return;
    reconciledPushRef.current = true;
    void loadPart(() => import('../lib/push-client.ts'))
      .then(({ reconcilePushSubscriptionOnOpen }) =>
        reconcilePushSubscriptionOnOpen(activeClient, { envId: activeEnvId }),
      )
      .catch((err: unknown) => {
        // Said once, not again after every lost connection
        if (!isStepUpRequiredError(err) || toldOfPushRef.current === activeClient) return;
        toldOfPushRef.current = activeClient;
        notify(PUSH_NEEDS_PASSKEY, 'error');
      });
  }, [activeClientState, activeEnvId, activeEnvIdRef, clientRef, connection, notify]);

  const handleReconnect = useCallback((wsUrl: string, token: string, shareLink = false) => {
    const validated = validateDaemonWsUrl(wsUrl);
    if (!validated.ok) {
      notify(validated.error, 'error');
      return;
    }
    const pool = poolRef.current;
    const records = pool && !pool.isDisposed ? pool.listEnvironments() : [];
    const targetWsLower = validated.wsUrl.toLowerCase();
    const recordMatchesWs = (rec: EnvironmentPoolRecord): boolean =>
      rec.routes.some((rt) => {
        if (rt.kind === 'relay') return false;
        const parsed = validateDaemonWsUrl(rt.url);
        return parsed.ok && parsed.wsUrl.toLowerCase() === targetWsLower;
      });

    let targetEnvId = 'default';
    let targetLabel: string | undefined;
    const isDefaultLocal = isDefaultLocalDaemonTarget(validated);
    if (isDefaultLocal) {
      targetEnvId = 'default';
      targetLabel = THIS_COMPUTER;
    } else {
      const activeRecord = records.find((r) => r.environmentId === activeEnvIdRef.current);
      if (activeRecord && activeRecord.environmentId !== 'default' && (recordMatchesWs(activeRecord) || activeRecord.routes.length === 0)) {
        targetEnvId = activeRecord.environmentId;
        targetLabel = activeRecord.label;
      } else {
        const matched = records.find(recordMatchesWs);
        if (matched) {
          targetEnvId = matched.environmentId;
          targetLabel = matched.label;
        } else {
          const defaultRecord = records.find((r) => r.environmentId === 'default');
          const defaultIsOtherHost = Boolean(defaultRecord && defaultRecord.routes.length > 0 && !recordMatchesWs(defaultRecord));
          if (activeEnvIdRef.current !== 'default' || defaultIsOtherHost || !validated.isSameOrigin) {
            targetEnvId = `direct:${validated.httpBaseUrl.toLowerCase()}`;
            targetLabel = validated.httpBaseUrl;
          }
        }
      }
    }

    // The service on screen refused the page and lets it in again: the screens stay as they are.
    const current = records.find((r) => r.environmentId === activeEnvIdRef.current);
    const goesOn = current !== undefined
      && current.environmentId === targetEnvId
      && recordMatchesWs(current)
      && !signedOutRef.current
      && !sharePageState()
      && pool?.getClient(targetEnvId)?.getState().connection !== 'connected';
    setSharePageState(shareLink ? 'joined' : undefined);
    setSignedOut(false);
    initialPairPendingRef.current = false;
    setPendingPair(null);
    setBlockedExternalNotice(undefined);
    if (!goesOn) {
      clearPluginUiState(activeEnvIdRef.current);
      onReconnectResetUi();
      setPluginPromptQueue([]);
      setPluginStatuses([]);
      setPluginWidgets([]);
      clientStore.setState(createInitialClientState(), true);
      safeRemoveSessionStorage(TURN_FAILURES_STORAGE_KEY);
    }
    const cleanToken = token.trim();
    // Keep manualRemoteOverrideRef active whenever connecting to any secondary environment
    // or any URL other than the browser's own origin (web) / auto-discovered local daemon (Tauri).
    manualRemoteOverrideRef.current = targetEnvId !== 'default' || !isDefaultLocal;
    // Track explicit manual bearer-token logins per environment ID so loopback 401 auto-reauth
    // never silently overrides an explicit bearer login on 'default' and remote connects never clobber it (M6).
    setManualExplicitTokenForEnv(targetEnvId, Boolean(cleanToken));
    safeSetSessionStorage('gv_ws_url', validated.wsUrl);
    if (targetEnvId !== 'default') {
      safeSetSessionStorage('gv_env_id', targetEnvId);
      if (targetLabel) safeSetSessionStorage('gv_env_label', targetLabel);
      else safeRemoveSessionStorage('gv_env_label');
    } else {
      safeRemoveSessionStorage('gv_env_id');
      safeRemoveSessionStorage('gv_env_label');
    }
    // Never persist raw long-lived daemon bearer tokens into plaintext sessionStorage (H5):
    // same-origin exchanges for an HttpOnly `gv_session` cookie; cross-origin stays in client memory.
    safeRemoveSessionStorage('gv_ws_token');
    rememberConnection(undefined);
    if (goesOn) {
      goOnWith({ wsUrl: validated.wsUrl, token: cleanToken });
      return;
    }
    connectClient(validated.wsUrl, cleanToken || undefined, {
      environmentId: targetEnvId,
      ...(targetLabel ? { label: targetLabel } : {}),
      forceReset: true,
    });
  }, [
    activeEnvIdRef,
    connectClient,
    goOnWith,
    initialPairPendingRef,
    notify,
    onReconnectResetUi,
    setBlockedExternalNotice,
    setPendingPair,
    setPluginPromptQueue,
  ]);

  const handleReconnectRelay = useCallback((
    relay: ParsedRelayPairingPayload,
    token: string,
    opts?: {
      readonly environmentId?: string | undefined;
      readonly routeId?: string | undefined;
      readonly label?: string | undefined;
    },
  ) => {
    const validatedRelay = validateDaemonWsUrl(relay.relayUrl);
    if (!validatedRelay.ok) {
      notify(validatedRelay.error, 'error');
      return;
    }
    const parsedRelayHost = parseSafeDaemonUrl(relay.relayUrl)?.host.toLowerCase() ?? 'relay';
    const fullRelayId = `relay:${parsedRelayHost}:${relay.rendezvousId.trim()}`;
    const targetEnvId = opts?.environmentId?.trim() || fullRelayId;
    const targetRouteId = opts?.routeId?.trim() || fullRelayId;
    const targetLabel = opts?.label?.trim() || relay.label || ANOTHER_COMPUTER;

    setSignedOut(false);
    initialPairPendingRef.current = false;
    setPendingPair(null);
    setBlockedExternalNotice(undefined);
    clearPluginUiState(activeEnvIdRef.current);
    onReconnectResetUi();
    setPluginPromptQueue([]);
    setPluginStatuses([]);
    setPluginWidgets([]);
    clientStore.setState(createInitialClientState(), true);
    safeRemoveSessionStorage(TURN_FAILURES_STORAGE_KEY);
    manualRemoteOverrideRef.current = true;
    // Never leave an orphaned unscoped token in sessionStorage when switching to relay mode
    safeRemoveSessionStorage('gv_ws_url');
    safeRemoveSessionStorage('gv_ws_token');
    safeRemoveSessionStorage('gv_env_id');
    safeRemoveSessionStorage('gv_env_label');
    const cleanToken = token.trim();
    setManualExplicitTokenForEnv(targetEnvId, Boolean(cleanToken));
    const pairing: RelayPairing = {
      environmentId: targetEnvId,
      routeId: targetRouteId,
      label: targetLabel,
      token: cleanToken,
      relay,
    };
    rememberConnection(cleanToken ? targetEnvId : undefined);
    if (cleanToken) {
      void keepRelayPairing(pairing).then((isKept) => {
        if (!isKept) notify('This browser cannot keep the pairing. It ends when the page is closed or loaded again.', 'info');
      });
    }
    connectClient('', cleanToken || undefined, { ...relayEnvironment(pairing), forceReset: true });
    notify(`Connecting to ${targetLabel} over the relay…`, 'info');
  }, [
    connectClient,
    initialPairPendingRef,
    notify,
    onReconnectResetUi,
    setBlockedExternalNotice,
    setPendingPair,
    setPluginPromptQueue,
  ]);

  const handleSwitchPoolEnvironment = useCallback((envId: string) => {
    const pool = poolRef.current;
    if (!pool || pool.isDisposed) return;
    const rawClient = pool.getClient(envId);
    const record = pool.listEnvironments().find((e) => e.environmentId === envId);
    if (!rawClient || !record) {
      notify('This connection is not in the list any more. Connect to the computer again.', 'error');
      return;
    }
    if (record.powerState === 'sleeping' || record.powerState === 'offline') {
      notify(`${record.label ?? 'That computer'} is ${record.powerState === 'sleeping' ? 'asleep' : 'not reachable'} at the moment.`, 'error');
      return;
    }
    const primaryRoute = record.activeRoute ?? record.routes[0] ?? null;
    if (primaryRoute) {
      const validatedPrimary = validateDaemonWsUrl(primaryRoute.url);
      if (!validatedPrimary.ok) {
        notify(validatedPrimary.error, 'error');
        return;
      }
      // Keep manualRemoteOverrideRef active for ANY secondary host (envId !== 'default') or
      // any non-default loopback port/URL, only clearing when returning to the default local daemon.
      manualRemoteOverrideRef.current = envId !== 'default' || primaryRoute.kind === 'relay' || !isDefaultLocalDaemonTarget(validatedPrimary);
      if (activeEnvIdRef.current !== envId) {
        safeRemoveSessionStorage('gv_ws_token');
        if (primaryRoute.kind === 'relay') {
          safeRemoveSessionStorage('gv_ws_url');
          safeRemoveSessionStorage('gv_env_id');
          safeRemoveSessionStorage('gv_env_label');
        } else {
          safeSetSessionStorage('gv_ws_url', validatedPrimary.wsUrl);
          if (envId !== 'default') {
            safeSetSessionStorage('gv_env_id', envId);
            if (record.label) safeSetSessionStorage('gv_env_label', record.label);
            else safeRemoveSessionStorage('gv_env_label');
          } else {
            safeRemoveSessionStorage('gv_env_id');
            safeRemoveSessionStorage('gv_env_label');
          }
        }
      }
    } else {
      manualRemoteOverrideRef.current = envId !== 'default';
      if (activeEnvIdRef.current !== envId) {
        safeRemoveSessionStorage('gv_ws_url');
        safeRemoveSessionStorage('gv_ws_token');
        safeRemoveSessionStorage('gv_env_id');
        safeRemoveSessionStorage('gv_env_label');
      }
    }
    rememberConnection(primaryRoute?.kind === 'relay' && rawClient.getAuthToken() ? envId : undefined);
    initialBootstrapAbortRef.current?.abort();
    signedOutRef.current = false;
    recentlyCreatedSessionRef.current = null;
    reconciledPushRef.current = false;
    clearCachedStepUpWsTickets();
    cancelAllGlobalStepUps();
    phoneDispatchDetachRef.current?.();
    phoneDispatchDetachRef.current = null;
    clientStore.setClient(null);
    const client = createStepUpAwareClientProxy(rawClient, requestGlobalStepUpAssertion);
    const prevEnvId = activeEnvIdRef.current;
    activeEnvIdRef.current = envId;
    setActiveEnvId(envId);
    hostEpochRef.current += 1;
    setHostEpoch(hostEpochRef.current);
    clearPluginUiState(prevEnvId);
    onSwitchEnvironmentResetUi();
    rawClientRef.current = rawClient;
    clientRef.current = client;
    activeConnectionTargetRef.current = {
      envId,
      wsUrl: rawClient.getActiveRoute()?.url?.trim() ?? record.routes[0]?.url?.trim() ?? '',
      token: rawClient.getAuthToken?.()?.trim() || undefined,
    };
    setActiveClientState(client);
    setSignedOut(false);
    initialPairPendingRef.current = false;
    setPendingPair(null);
    setBlockedExternalNotice(undefined);
    setPluginPromptQueue([]);
    setPluginStatuses([]);
    setPluginWidgets([]);
    safeRemoveSessionStorage(TURN_FAILURES_STORAGE_KEY);
    clientStore.setClient(rawClient);
    if (rawClient.getState().connection === 'disconnected') dial(pool, envId, record.routes);
    setPoolEnvironments(pool.listEnvironments());
    notify(`Now on ${record.label ?? 'the other computer'}`, 'info');
  }, [
    activeEnvIdRef,
    cancelAllGlobalStepUps,
    clientRef,
    hostEpochRef,
    initialPairPendingRef,
    notify,
    onSwitchEnvironmentResetUi,
    rawClientRef,
    recentlyCreatedSessionRef,
    requestGlobalStepUpAssertion,
    setActiveClientState,
    setActiveEnvId,
    setBlockedExternalNotice,
    setHostEpoch,
    setPendingPair,
    setPluginPromptQueue,
  ]);

  const handleConnectClusterRoute = useCallback((route: ClusterNodeRouteEntry) => {
    // NEVER forward the currently active daemon's bearer token to a foreign cluster peer or relay.
    const peerEnvId = resolveClusterPeerEnvironmentId(route.nodeId, route.id);
    if (!peerEnvId) {
      notify(
        `Refusing cluster route "${route.label || route.id || 'unknown'}": missing or reserved nodeId`,
        'error',
      );
      return;
    }
    const pool = poolRef.current;
    const existingRecord = pool && !pool.isDisposed
      ? pool.listEnvironments().find((e) => e.environmentId === peerEnvId)
      : undefined;
    if (route.kind === 'relay') {
      if (existingRecord?.connected && existingRecord.activeRoute?.kind === 'relay') {
        handleSwitchPoolEnvironment(peerEnvId);
        return;
      }
      const relayTargetOpts = {
        environmentId: peerEnvId,
        routeId: route.id,
        label: route.label,
      };
      if (route.relayPayload) {
        void parseRelayPairingPayload(route.relayPayload)
          .then((parsed) => handleReconnectRelay(parsed, '', relayTargetOpts))
          .catch((err) => notify(`Invalid relay route payload: ${errMsg(err)}`, 'error'));
        return;
      }
      if (route.rendezvousId && route.daemonStaticPub && route.relayCode) {
        try {
          handleReconnectRelay({
            relayUrl: route.url,
            rendezvousId: route.rendezvousId,
            daemonStaticPub: relayBase64UrlDecode(route.daemonStaticPub),
            daemonStaticPubBase64Url: route.daemonStaticPub,
            relayCode: route.relayCode,
            label: route.label,
          }, '', relayTargetOpts);
        } catch (err) {
          notify(`Invalid relay static public key for "${route.label}": ${errMsg(err)}`, 'error');
        }
        return;
      }
      notify(
        `Relay route "${route.label}" has no E2EE pairing credentials (rendezvousId / daemonStaticPub). Connect using a gvrelay1.* payload in Relay mode.`,
        'error',
      );
      return;
    }
    const validated = validateDaemonWsUrl(route.url);
    if (!validated.ok) {
      notify(validated.error, 'error');
      return;
    }
    // If this peer is already connected in the pool on a matching route, focus the live
    // authenticated standby connection instead of wiping its token and reconnecting.
    if (
      existingRecord?.connected
      && (
        existingRecord.activeRoute?.url.toLowerCase() === validated.wsUrl.toLowerCase()
        || existingRecord.routes.some((rt) => rt.url.toLowerCase() === validated.wsUrl.toLowerCase())
      )
    ) {
      handleSwitchPoolEnvironment(peerEnvId);
      return;
    }
    setSignedOut(false);
    setPendingPair(null);
    setBlockedExternalNotice(undefined);
    clearPluginUiState(activeEnvIdRef.current);
    onSwitchEnvironmentResetUi();
    setPluginPromptQueue([]);
    setPluginStatuses([]);
    setPluginWidgets([]);
    safeRemoveSessionStorage(TURN_FAILURES_STORAGE_KEY);
    // Any secondary host (envId !== 'default'), including loopback peers, must suppress default local auto-reauth/re-discovery.
    manualRemoteOverrideRef.current = peerEnvId !== 'default' || !validated.isLoopback;
    const prevStoredWsUrl = safeGetSessionStorage('gv_ws_url');
    const prevActiveRouteUrl = clientRef.current?.getActiveRoute()?.url;
    const hostChanged = (prevStoredWsUrl !== null && prevStoredWsUrl.toLowerCase() !== validated.wsUrl.toLowerCase())
      || (prevActiveRouteUrl !== undefined && prevActiveRouteUrl.toLowerCase() !== validated.wsUrl.toLowerCase());
    if (hostChanged || prevStoredWsUrl === null) {
      safeRemoveSessionStorage('gv_ws_token');
    }
    safeSetSessionStorage('gv_ws_url', validated.wsUrl);
    safeSetSessionStorage('gv_env_id', peerEnvId);
    if (route.label) safeSetSessionStorage('gv_env_label', route.label);
    else safeRemoveSessionStorage('gv_env_label');
    rememberConnection(undefined);
    connectClient('', undefined, {
      environmentId: peerEnvId,
      label: route.label,
      ...(existingRecord?.activeRoute?.kind === 'relay' ? { clearRelay: true } : {}),
      routes: [{
        id: route.id,
        kind: route.kind,
        url: validated.wsUrl,
        httpBaseUrl: normalizeHttpBaseUrl(route.url),
        primary: true,
      }],
    });
    notify(`Now on ${route.label}`, 'info');
  }, [
    clientRef,
    connectClient,
    handleReconnectRelay,
    handleSwitchPoolEnvironment,
    notify,
    onSwitchEnvironmentResetUi,
    setBlockedExternalNotice,
    setPendingPair,
    setPluginPromptQueue,
  ]);

  const handleSwitchHost = useCallback(async (hostId: string): Promise<boolean> => {
    const goTo = (envId: string): true => {
      if (rawClientRef.current === null || rawClientRef.current !== poolRef.current?.getClient(envId)) handleSwitchPoolEnvironment(envId);
      return true;
    };
    try {
      if (isTauriDesktop()) {
        const { openChosenHost, readHosts } = await loadPart(() => import('../lib/desktop-hosts.ts'));
        const host = (await readHosts()).find(({ id, label }) => id === hostId || label === hostId);
        if (host) {
          const envId = await openChosenHost(ensurePool(), host);
          if (envId === undefined) return false;
          if (poolRef.current?.getClient(envId)) return goTo(envId);
          // The window went to its host before it had looked for the service on this computer
          const info = await discoverLocalDaemon();
          handleReconnect(info?.wsUrl ?? host.url, info?.token ?? '');
          return true;
        }
      }
      const machines = poolRef.current?.listEnvironments() ?? [];
      const machine = machines.find(({ environmentId, label }) => environmentId === hostId || label === hostId)
        ?? (hostId === 'local' ? machines.find(({ environmentId }) => environmentId === 'default') : undefined);
      if (machine) return goTo(machine.environmentId);
      notify(`“${hostId}” isn't in the list of hosts.`, 'error');
    } catch (err) {
      notify(errMsg(err), 'error');
    }
    return false;
  }, [ensurePool, handleReconnect, handleSwitchPoolEnvironment, notify, rawClientRef]);

  const handleDisconnectPoolEnvironment = useCallback((envId: string) => {
    const pool = poolRef.current;
    if (!pool || pool.isDisposed) return;
    if (activeEnvIdRef.current === envId) return;
    const client = pool.getClient(envId);
    if (!client) return;
    client.disconnect();
    const environments = pool.listEnvironments();
    setPoolEnvironments(environments);
    notify(`${environments.find((e) => e.environmentId === envId)?.label ?? 'The other computer'} is disconnected.`, 'info');
  }, [activeEnvIdRef, notify]);

  const signOut = useCallback((isToldByOtherTab: boolean) => {
    let detachedPool: MultiEnvironmentConnectionPool | null = null;
    const isSignedInByLink = isSharePage();
    performSignOutReset({
      isToldByOtherTab,
      detachClient: () => {
        cancelAllGlobalStepUps();
        phoneDispatchDetachRef.current?.();
        phoneDispatchDetachRef.current = null;
        clientStore.setClient(null);
        const prevClient = rawClientRef.current ?? clientRef.current;
        rawClientRef.current = null;
        clientRef.current = null;
        activeConnectionTargetRef.current = null;
        setActiveClientState(null);
        prevApprovalsRef.current = 0;
        reconciledPushRef.current = false;
        return prevClient;
      },
      detachPoolClients: () => {
        const oldPool = poolRef.current;
        poolUnsubRef.current?.();
        poolUnsubRef.current = null;
        poolRef.current = null;
        setPoolEnvironments([]);
        if (!oldPool || oldPool.isDisposed) return [];
        detachedPool = oldPool;
        const clients: GoodVibesClient[] = [];
        for (const env of oldPool.listEnvironments()) {
          const c = oldPool.getClient(env.environmentId);
          if (c) clients.push(c);
        }
        return clients;
      },
      resetUiState: () => {
        initialBootstrapAbortRef.current?.abort();
        signedOutRef.current = true;
        manualExplicitTokenRef.current.clear();
        initialPairPendingRef.current = false;
        recentlyCreatedSessionRef.current = null;
        activeEnvIdRef.current = 'default';
        setActiveEnvId('default');
        hostEpochRef.current += 1;
        setHostEpoch(hostEpochRef.current);
        setSignedOut(true);
        setPendingPair(null);
        setBlockedExternalNotice(undefined);
        onSignOutResetUi();
        setPluginPromptQueue([]);
        setPluginStatuses([]);
        setPluginWidgets([]);
        clientStore.setState(createInitialClientState(), true);
      },
      onNotReached: () => notify('GoodVibes can’t be reached right now. Your sign-in ends there as soon as this browser reaches it again.', 'info'),
      onSignedOut: () => {
        // Only now: signing out takes the link's sign-in as well.
        setSharePageState(undefined);
        // The browser's own sign-out leaves the link's alone: a tab opened later still joins with it.
        if (isSignedInByLink) forgetShareSignIn();
        if (detachedPool && !detachedPool.isDisposed) {
          detachedPool.dispose();
        }
        detachedPool = null;
        notify('You are signed out.', 'info');
      },
    });
  }, [
    activeEnvIdRef,
    cancelAllGlobalStepUps,
    clientRef,
    hostEpochRef,
    initialPairPendingRef,
    notify,
    onSignOutResetUi,
    prevApprovalsRef,
    rawClientRef,
    recentlyCreatedSessionRef,
    setActiveClientState,
    setActiveEnvId,
    setBlockedExternalNotice,
    setHostEpoch,
    setPendingPair,
    setPluginPromptQueue,
  ]);

  const handleSignOut = useCallback(() => signOut(false), [signOut]);

  // Signing out in one tab ends the pairings and the cookie in all of them. A page that a link opened has a cookie of its own.
  useEffect(() => onSignOutInOtherTab(() => {
    if (signedOutRef.current) return;
    const pool = poolRef.current;
    if (!pool || pool.isDisposed) return;
    const environments = pool.listEnvironments();
    const route = environments.find(({ environmentId }) => environmentId === activeEnvIdRef.current)?.routes[0];
    if (route?.kind === 'relay' || (route && !isSharePage() && isWithCookie({ base: normalizeHttpBaseUrl(route.url) }))) {
      signOut(true);
      return;
    }
    for (const { environmentId, routes } of environments) {
      if (environmentId !== activeEnvIdRef.current && routes[0]?.kind === 'relay') pool.removeEnvironment(environmentId);
    }
  }), [activeEnvIdRef, signOut]);

  return {
    clientStore,
    poolEnvironments,
    poolRef,
    clientOfMachine,
    signedOut,
    activePhoneExecutor,
    pluginStatuses,
    pluginWidgets,
    syncClusterRoutesToPool,
    handleReconnect,
    handleReconnectRelay,
    handleSwitchPoolEnvironment,
    ensurePool,
    handleSwitchHost,
    handleConnectClusterRoute,
    handleDisconnectPoolEnvironment,
    handleSignOut,
  };
}
