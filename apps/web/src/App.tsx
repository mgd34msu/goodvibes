import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Archive,
  BookOpen,
  Briefcase,
  ChevronUp,
  FileCode2,
  Filter,
  GitBranch,
  Globe,
  Keyboard,
  LogOut,
  MessageSquare,
  PanelLeft,
  PanelRight,
  Pencil,
  Pin,
  Plus,
  Search,
  Settings,
  Smartphone,
  Sparkles,
  SquarePlus,
  Trash2,
  User,
} from 'lucide-react';
import {
  CLIENT_RELAY_PAIRING_PREFIX,
  GoodVibesClient,
  MultiEnvironmentConnectionPool,
  createInitialClientState,
  inferRouteKindFromUrl,
  parseRelayPairingPayload,
  relayBase64UrlDecode,
  type ClientRelayOptions,
  type ClientRelayRouteConfig,
  type ClientRoute,
  type ClientRuntimeState,
  type EnvironmentMembershipNode,
  type EnvironmentPoolRecord,
  type EnvironmentPowerState,
  type ParsedRelayPairingPayload,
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
import { Spark } from './components/Spark.tsx';
import { evaluateAppGlobalShortcut, isEditableKeyTarget } from './lib/keyboard-shortcut-guards.ts';
import { hasOpenModal } from './lib/modal-portal.ts';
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
  bootstrapLocalLoopbackSessionDetailed,
  clearLocalReauthReloadGuard,
  consumePairingFragment,
  defaultSameOriginWsUrl,
  discoverLocalDaemon,
  getLastDiscoveredLocalDaemonWsUrl,
  isLoopbackBrowserOrigin,
  isTauriDesktop,
  matchesCurrentSwScope,
  openNewDesktopWindow,
  parseSafeDaemonUrl,
  resolveDaemonConnection,
  sendDesktopNotification,
  takePendingDeepLink,
  triggerGuardedLocalReauthReload,
  validateDaemonWsUrl,
  type ResolvedDaemonConnection,
} from './lib/desktop-bridge.ts';
import { dispatchPermissionModeChange } from './lib/permission-mode-guard.ts';
import {
  attachDaemonDispatch,
  getSharedPhoneNodeExecutor,
  loadPhoneNodeIdentity,
  resolvePhoneNodeHostScope,
} from './lib/phone-node.ts';
import { resolvePreviewTunnelUrl } from './lib/preview-tunnel-client.ts';
import {
  getPushOwnerScope,
  isPushOwnedByClient,
  reconcilePushSubscriptionOnOpen,
  resolvePushHostScope,
  syncPushSubscriptionChange,
} from './lib/push-client.ts';
import { errMsg } from './lib/rpc-helpers.ts';
import {
  clearCachedStepUpWsTickets,
  createStepUpAwareClientProxy,
  createStepUpAwareFetch,
  encodeWebAuthnStepUpAssertion,
  isStepUpCancelledError,
  mintStepUpChallenge,
  nextStepUpPromptId,
  submitConnectionStepUpAssertion,
  type StepUpAssertionPayload,
  type StepUpChallengeContext,
  type StepUpChallengePrompt,
  type StepUpRpcClient,
} from './lib/step-up-rpc.ts';
import { useStepUpRpc } from './lib/use-step-up-rpc.ts';
import {
  fetchClusterNodeRoutes,
  type ClusterNodeRouteEntry,
} from './components/InfraView.tsx';
import {
  isMobileViewport,
  safeGetLocalStorage,
  safeGetSessionStorage,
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
  readonly onDismissPair?: (() => void) | undefined;
  readonly onDismissBlockedExternal: () => void;
  readonly onReconnect: (wsUrl: string, token: string) => void;
  readonly onReconnectRelay?: ((relay: ParsedRelayPairingPayload, token: string) => void) | undefined;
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
            <span className="gv-brand-name"><Spark size={18} /><strong>GoodVibes</strong></span>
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
          onDismissPair={props.onDismissPair}
          onDismissBlockedExternal={props.onDismissBlockedExternal}
          onReconnect={props.onReconnect}
          onReconnectRelay={props.onReconnectRelay}
        />
        <div className="gv-empty-hero" style={{ marginTop: 'auto', marginBottom: 'auto', padding: 24 }}>
          <div className="gv-hero-gem"><Spark size={28} /></div>
          <h2 className="gv-greeting-title">Signed out of GoodVibes</h2>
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
  readonly detachPoolClients?: (() => readonly GoodVibesClient[]) | undefined;
  readonly resetUiState: () => void;
  readonly onLogoutDone?: (() => void) | undefined;
}

/**
 * Shared sign-out wipe routine used by `App.tsx`: detaches the active client
 * subscription before `logout()` (preventing `disconnect()` from re-hydrating
 * stale state), revokes ALL active & standby pooled environments best-effort,
 * resets projected UI state, removes auth/failure storage, and ALWAYS invokes
 * `onLogoutDone` (disposing the pool) even if `prevClient` is null or `logout()` rejects.
 */
export function performSignOutReset(hooks: SignOutResetHooks): void {
  const prevClient = hooks.detachClient();
  const extraClients = hooks.detachPoolClients?.() ?? [];
  hooks.resetUiState();
  safeRemoveSessionStorage('gv_ws_url');
  safeRemoveSessionStorage('gv_ws_token');
  safeRemoveSessionStorage('gv_env_id');
  safeRemoveSessionStorage('gv_env_label');
  clearCachedStepUpWsTickets();
  clearPersistedTurnFailures();

  const clientsToLogout: GoodVibesClient[] = [];
  const seen = new Set<GoodVibesClient>();
  if (prevClient) {
    seen.add(prevClient);
    clientsToLogout.push(prevClient);
  }
  for (const c of extraClients) {
    if (c && !seen.has(c)) {
      seen.add(c);
      clientsToLogout.push(c);
    }
  }

  if (clientsToLogout.length === 0) {
    hooks.onLogoutDone?.();
    return;
  }

  const startLogout = (client: GoodVibesClient): Promise<void> => {
    try {
      return client.logout();
    } catch (err) {
      return Promise.reject(err);
    }
  };

  if (clientsToLogout.length === 1) {
    void startLogout(clientsToLogout[0]!)
      .finally(() => {
        hooks.onLogoutDone?.();
      })
      .catch(() => {
        // Best-effort server logout; swallow rejection to avoid unhandled rejections
      });
    return;
  }

  void Promise.allSettled(clientsToLogout.map(startLogout)).finally(() => {
    hooks.onLogoutDone?.();
  });
}

export interface AppSlashCommandContext {
  readonly client: Pick<GoodVibesClient, 'call'> | null;
  readonly callRpc?: (<TResult = unknown>(method: string, params?: Record<string, unknown>) => Promise<TResult>) | undefined;
  readonly activeSessionId?: string | undefined;
  readonly activeCwd?: string | undefined;
  readonly ensureSession: () => Promise<string | undefined>;
  readonly setActiveSessionId: (id: string, opts?: { readonly freshlyCreated?: boolean | undefined }) => void;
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
  const invokeRpc = ctx.callRpc
    ?? (client ? <TResult = unknown>(method: string, params?: Record<string, unknown>) => client.call<TResult>(method, params) : null);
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
  if (cmd === '/plugins') { ctx.openInspector('plugins'); return true; }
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
  if (cmd === '/model' && arg && invokeRpc) {
    const sid = ctx.activeSessionId ?? await ctx.ensureSession();
    if (sid) {
      await invokeRpc('session.update', { sessionId: sid, model: arg });
      ctx.notify(`Session model set to ${arg}`, 'success');
    }
    return true;
  }
  if (cmd === '/fork' && invokeRpc && ctx.activeSessionId) {
    const forked = await invokeRpc<SessionRecord>('session.fork', { sessionId: ctx.activeSessionId });
    ctx.setActiveSessionId(forked.id, { freshlyCreated: true });
    ctx.notify('Forked active session', 'success');
    return true;
  }
  // Dispatch unknown `/<name>` slash commands to registered daemon plugins (parity with CLI/TUI)
  if (cmd?.startsWith('/') && client && invokeRpc) {
    const normalizedTarget = cmd.slice(1).trim().toLowerCase();
    if (normalizedTarget) {
      let registered: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }> = [];
      try {
        const listRes = await client.call<{
          readonly commands?: ReadonlyArray<{ readonly name: string; readonly pluginId?: string; readonly description?: string }>;
        }>('plugins.list', {});
        if (Array.isArray(listRes?.commands)) {
          registered = listRes.commands;
        }
      } catch {
        return false;
      }
      const match = registered.find((c) => c.name.trim().replace(/^\/+/, '').toLowerCase() === normalizedTarget);
      if (match) {
        const invoked = await invokeRpc<{
          readonly output?: readonly string[] | undefined;
          readonly result?: unknown;
        }>('plugins.invokeCommand', {
          name: match.name,
          ...(arg ? { args: arg } : {}),
          ...(ctx.activeSessionId ? { sessionId: ctx.activeSessionId } : {}),
          ...(ctx.activeCwd ? { workspaceRoot: ctx.activeCwd } : {}),
        });
        const lines = Array.isArray(invoked?.output) ? invoked.output.map((l) => String(l)).filter(Boolean) : [];
        if (lines.length > 0) {
          ctx.notify(lines.join(' · ').slice(0, 280), 'success');
        } else if (invoked?.result !== undefined) {
          const text = typeof invoked.result === 'string' ? invoked.result : JSON.stringify(invoked.result);
          ctx.notify(text.slice(0, 280), 'success');
        } else {
          ctx.notify(`Ran plugin command /${match.name}`, 'success');
        }
        return true;
      }
    }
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
    { id: 'open-plugins', label: 'Open Plugin Panels', group: 'Cockpit', run: () => ctx.openInspector('plugins') },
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

export function buildClientRoutes(
  wsUrl: string,
  extraRoutes?: readonly ClientRoute[] | undefined,
): ClientRoute[] {
  const routes: ClientRoute[] = [];
  const seenKindUrl = new Set<string>();
  const seenUrls = new Set<string>();
  for (const r of extraRoutes ?? []) {
    const cleanUrl = r.url.trim();
    if (!cleanUrl) continue;
    const key = `${r.kind}:${cleanUrl}`;
    if (!seenKindUrl.has(key)) {
      seenKindUrl.add(key);
      seenUrls.add(cleanUrl);
      routes.push({ ...r, url: cleanUrl });
    }
  }
  const trimmed = wsUrl.trim();
  if (trimmed && !seenUrls.has(trimmed)) {
    const primary: ClientRoute = {
      id: 'primary',
      kind: inferRouteKindFromUrl(trimmed),
      url: trimmed,
      primary: routes.every((r) => !r.primary),
    };
    seenKindUrl.add(`${primary.kind}:${primary.url}`);
    routes.unshift(primary);
  }
  return routes;
}

export interface WebAuthnStepUpRequest {
  readonly method: string;
  readonly path: string;
  readonly sessionId?: string | undefined;
}

/**
 * Mint a request-bound WebAuthn step-up challenge from the daemon and sign it with
 * a registered passkey via `navigator.credentials.get(...)`, returning the base64url
 * payload for `x-goodvibes-stepup-assertion` / `stepUpAssertion`.
 */
export async function performWebAuthnStepUpAssertion(
  client: StepUpRpcClient,
  request: WebAuthnStepUpRequest,
): Promise<string> {
  if (typeof navigator === 'undefined' || !navigator.credentials?.get) {
    throw new Error('WebAuthn passkey step-up is unavailable in this browser.');
  }
  const challenge = await mintStepUpChallenge(client, request);
  const challengeBytes = relayBase64UrlDecode(challenge.challenge);
  const allowCredentials: PublicKeyCredentialDescriptor[] | undefined = challenge.allowCredentialIds?.map((id) => {
    const rawId = relayBase64UrlDecode(id);
    const idBuf = new ArrayBuffer(rawId.byteLength);
    new Uint8Array(idBuf).set(rawId);
    return { type: 'public-key', id: idBuf };
  });
  const challengeBuf = new ArrayBuffer(challengeBytes.byteLength);
  new Uint8Array(challengeBuf).set(challengeBytes);
  const cred = await navigator.credentials.get({
    publicKey: {
      challenge: challengeBuf,
      ...(challenge.rpId ? { rpId: challenge.rpId } : {}),
      ...(allowCredentials && allowCredentials.length > 0 ? { allowCredentials } : {}),
      userVerification: 'required',
      timeout: challenge.timeoutMs ?? 60_000,
    },
  });
  if (!cred || cred.type !== 'public-key') {
    throw new Error('Passkey step-up assertion was cancelled.');
  }
  const pk = cred as PublicKeyCredential;
  return encodeWebAuthnStepUpAssertion(pk);
}

export { resolvePreviewTunnelUrl };

/**
 * Normalize a daemon or cluster route URL into an HTTP(S) base URL:
 * converts `ws://` -> `http://`, `wss://` -> `https://`, strips trailing `/ws`,
 * and strips query, hash, and trailing slashes.
 */
export function normalizeHttpBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'ws:') parsed.protocol = 'http:';
    else if (parsed.protocol === 'wss:') parsed.protocol = 'https:';
    parsed.pathname = parsed.pathname.replace(/\/+$/, '').replace(/\/ws$/, '');
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return trimmed
      .replace(/^wss:\/\//i, 'https://')
      .replace(/^ws:\/\//i, 'http://')
      .replace(/\/ws\/?$/i, '')
      .replace(/\/+$/, '');
  }
}

function extractRelayClusterRouteConfig(
  route: ClusterNodeRouteEntry,
): { readonly url: string; readonly relay: ClientRelayRouteConfig } | null {
  if (typeof route.relayPayload === 'string' && route.relayPayload.trim().startsWith(CLIENT_RELAY_PAIRING_PREFIX)) {
    try {
      const encoded = route.relayPayload.trim().slice(CLIENT_RELAY_PAIRING_PREFIX.length);
      const jsonBytes = relayBase64UrlDecode(encoded);
      const parsed: unknown = JSON.parse(new TextDecoder().decode(jsonBytes));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const rec = parsed as Record<string, unknown>;
        const u = typeof rec['u'] === 'string' ? rec['u'].trim() : '';
        const r = typeof rec['r'] === 'string' ? rec['r'].trim() : '';
        const k = typeof rec['k'] === 'string' ? rec['k'].trim() : '';
        const c = typeof rec['c'] === 'string' ? rec['c'].trim() : '';
        if (rec['p'] === 1 && u && r && k && c && relayBase64UrlDecode(k).byteLength > 0) {
          return {
            url: u,
            relay: {
              rendezvousId: r,
              daemonStaticPub: k,
              relayCode: c,
            },
          };
        }
      }
    } catch {
      // Fall through to direct credential fields if present
    }
  }
  const rendezvousId = route.rendezvousId?.trim();
  const daemonStaticPub = route.daemonStaticPub?.trim();
  if (rendezvousId && daemonStaticPub) {
    try {
      if (relayBase64UrlDecode(daemonStaticPub).byteLength > 0) {
        const relayCode = route.relayCode?.trim();
        return {
          url: route.url.trim(),
          relay: {
            rendezvousId,
            daemonStaticPub,
            ...(relayCode ? { relayCode } : {}),
          },
        };
      }
    } catch {
      return null;
    }
  }
  return null;
}

function isDefaultLocalDaemonTarget(
  validated: Extract<ReturnType<typeof validateDaemonWsUrl>, { readonly ok: true }>,
): boolean {
  if (!validated.isLoopback) return false;
  if (isTauriDesktop()) {
    const discoveredWsUrl = getLastDiscoveredLocalDaemonWsUrl();
    return discoveredWsUrl !== null && validated.wsUrl.toLowerCase() === discoveredWsUrl.toLowerCase();
  }
  return validated.isSameOrigin;
}

const RESERVED_LOCAL_ENV_ID = 'default';

/**
 * Resolve a safe non-colliding pool environment ID for a cluster peer route.
 * Rejects blank IDs and any attempt to collide with the reserved local `'default'` environment
 * (which holds the local daemon's owner bearer token).
 */
export function resolveClusterPeerEnvironmentId(
  nodeId: string,
  fallbackId?: string,
): string | null {
  const candidate = nodeId.trim() || fallbackId?.trim() || '';
  if (!candidate || candidate.toLowerCase() === RESERVED_LOCAL_ENV_ID) {
    return null;
  }
  return candidate;
}

/**
 * Convert `cluster.routes` entries into `EnvironmentMembershipNode` records for
 * `MultiEnvironmentConnectionPool.updateClusterMembership(...)`.
 */
export function buildClusterMembershipNodes(
  routes: readonly ClusterNodeRouteEntry[],
): EnvironmentMembershipNode[] {
  const byEnv = new Map<string, {
    label: string;
    powerState: EnvironmentPowerState;
    routes: ClientRoute[];
  }>();
  for (const r of routes) {
    const envId = resolveClusterPeerEnvironmentId(r.nodeId, r.id);
    if (!envId) {
      continue;
    }
    const powerState: EnvironmentPowerState = !r.online
      ? (r.awake === false || r.powerState === 'asleep' || r.powerState === 'sleeping' ? 'sleeping' : 'offline')
      : r.awake === false || r.powerState === 'asleep' || r.powerState === 'sleeping'
        ? 'sleeping'
        : 'online';

    let routeObj: ClientRoute;
    if (r.kind === 'relay') {
      const relayConfig = extractRelayClusterRouteConfig(r);
      // Skip relay routes that lack E2EE dial credentials so the pool never attempts an invalid dial.
      if (!relayConfig || !relayConfig.url) {
        continue;
      }
      // Enforce TLS / loopback / safe-URL policy before registering any relay route into the pool.
      const validatedRelay = validateDaemonWsUrl(relayConfig.url);
      if (!validatedRelay.ok) {
        continue;
      }
      // Preserve relay URL pathname verbatim (NEVER rewrite `/` to `/ws`).
      const parsedRelay = parseSafeDaemonUrl(relayConfig.url);
      if (!parsedRelay) {
        continue;
      }
      if (parsedRelay.protocol === 'http:') parsedRelay.protocol = 'ws:';
      else if (parsedRelay.protocol === 'https:') parsedRelay.protocol = 'wss:';
      routeObj = {
        id: r.id,
        kind: 'relay',
        url: parsedRelay.toString(),
        httpBaseUrl: normalizeHttpBaseUrl(relayConfig.url),
        relay: relayConfig.relay,
      };
    } else {
      // Reject plaintext non-loopback `http://`/`ws://` and invalid URLs before pool registration.
      const validatedRoute = validateDaemonWsUrl(r.url);
      if (!validatedRoute.ok) {
        continue;
      }
      routeObj = {
        id: r.id,
        kind: r.kind,
        url: validatedRoute.wsUrl,
        httpBaseUrl: normalizeHttpBaseUrl(r.url),
      };
    }
    const existing = byEnv.get(envId);
    if (existing) {
      if (
        !existing.routes.some(
          (x) =>
            x.url === routeObj.url
            && x.kind === routeObj.kind
            && x.relay?.rendezvousId === routeObj.relay?.rendezvousId,
        )
      ) {
        existing.routes.push(routeObj);
      }
      if (powerState === 'online') existing.powerState = 'online';
    } else {
      byEnv.set(envId, {
        label: r.label,
        powerState,
        routes: [routeObj],
      });
    }
  }
  const out: EnvironmentMembershipNode[] = [];
  for (const [environmentId, entry] of byEnv.entries()) {
    out.push({
      environmentId,
      label: entry.label,
      powerState: entry.powerState,
      routes: entry.routes,
    });
  }
  return out;
}

interface PendingGlobalStepUpEntry {
  readonly promptId: string;
  readonly client: GoodVibesClient;
  readonly envId: string;
  readonly hostEpoch: number;
  readonly prompt: StepUpChallengePrompt;
  readonly retryWithAssertion: (assertion: StepUpAssertionPayload) => Promise<unknown>;
  readonly resolve: (value: StepUpAssertionPayload | null | undefined) => void;
}

export function App() {
  const rawClientRef = useRef<GoodVibesClient | null>(null);
  const clientRef = useRef<GoodVibesClient | null>(null);
  const activeConnectionTargetRef = useRef<{
    readonly envId: string;
    readonly wsUrl: string;
    readonly token: string | undefined;
  } | null>(null);
  const globalStepUpQueueRef = useRef<PendingGlobalStepUpEntry[]>([]);
  const poolRef = useRef<MultiEnvironmentConnectionPool | null>(null);
  const poolUnsubRef = useRef<(() => void) | null>(null);
  const activeEnvIdRef = useRef<string>('default');
  const hostEpochRef = useRef<number>(1);
  const clientUnsubRef = useRef<(() => void) | null>(null);
  const phoneDispatchDetachRef = useRef<(() => void) | null>(null);
  const prevApprovalsRef = useRef<number>(0);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());
  const manualRemoteOverrideRef = useRef<boolean>(false);
  // Track explicit manual bearer-token logins per environment ID so multi-host reconnects
  // never clobber 'default' loopback auth isolation (M6).
  const manualExplicitTokenRef = useRef<Set<string>>(new Set());
  const setManualExplicitTokenForEnv = (envId: string, hasExplicitToken: boolean): void => {
    if (hasExplicitToken) manualExplicitTokenRef.current.add(envId);
    else manualExplicitTokenRef.current.delete(envId);
  };
  const reconciledPushRef = useRef<boolean>(false);
  const deepLinkSeqRef = useRef<number>(1);
  const initialPairPendingRef = useRef<boolean>(false);
  const lastLocalReauthAttemptRef = useRef<number>(0);
  const signedOutRef = useRef<boolean>(false);
  const initialBootstrapAbortRef = useRef<AbortController | null>(null);
  const recentlyCreatedSessionRef = useRef<{ readonly id: string; readonly hostEpoch: number } | null>(null);

  const [state, setState] = useState<ClientRuntimeState>(createInitialClientState);
  const [poolEnvironments, setPoolEnvironments] = useState<readonly EnvironmentPoolRecord[]>([]);
  const [activeEnvId, setActiveEnvId] = useState<string>('default');
  const [hostEpoch, setHostEpoch] = useState<number>(1);
  const [destination, setDestination] = useState<Destination>(readHashDestination);
  const [placesInitialTab, setPlacesInitialTab] = useState<TabDeepLinkRequest<'mcp' | 'phone'> | undefined>(() => {
    const rawHash = typeof window !== 'undefined' ? window.location.hash : '';
    return normalizeDeepLinkPath(rawHash).split('?')[0] === 'phone' ? { tab: 'phone', seq: 1 } : undefined;
  });
  const [workInitialTab, setWorkInitialTab] = useState<TabDeepLinkRequest<WorkSubTab> | undefined>(undefined);
  const [focusApprovalId, setFocusApprovalId] = useState<string | undefined>(undefined);
  const [pendingApprovalAction, setPendingApprovalAction] = useState<(PendingApprovalDeepLink & {
    readonly targetHostScope?: string | null | undefined;
    readonly targetEnvId?: string | undefined;
    readonly originatingPush?: boolean | undefined;
  }) | null>(null);
  const [confirmDenyApproval, setConfirmDenyApproval] = useState<{
    readonly approvalId: string;
    readonly targetHostScope: string | null;
    readonly targetEnvId?: string | undefined;
    readonly hostEpoch: number;
    readonly preConnect?: boolean | undefined;
  } | null>(null);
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
  const accountFooterRef = useRef<HTMLDivElement | null>(null);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>('fleet');
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<SettingsSection>('harnesses');
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [pendingPair, setPendingPair] = useState<{ readonly code: string; readonly daemonUrl?: string; readonly crossOriginWarning?: boolean } | null>(() => {
    const parsed = consumePairingFragment();
    initialPairPendingRef.current = Boolean(parsed);
    return parsed;
  });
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
  const [pluginPromptQueue, setPluginPromptQueue] = useState<readonly PluginPromptItem[]>([]);
  const [activeClientState, setActiveClientState] = useState<GoodVibesClient | null>(null);
  const activePhoneScope = resolvePhoneNodeHostScope(activeClientState);
  const activePhoneExecutor = useMemo(
    () => getSharedPhoneNodeExecutor(activePhoneScope ?? activeClientState),
    [activeClientState, activePhoneScope],
  );
  const hostMountKey = `${activeEnvId}:${hostEpoch}`;
  const [activeGlobalStepUp, setActiveGlobalStepUp] = useState<PendingGlobalStepUpEntry | null>(null);
  const {
    callWithStepUp,
    pendingPrompt: appPendingStepUpPrompt,
    handleVerified: handleAppStepUpVerified,
    handleCancel: handleAppStepUpCancel,
    cancelAll: cancelAllAppStepUps,
  } = useStepUpRpc(activeClientState);

  const requestGlobalStepUpAssertion = useCallback(
    (ctx: StepUpChallengeContext): Promise<StepUpAssertionPayload | null | undefined> => {
      // Strictly reject step-up challenges arriving from background/previous host connections
      // so a stale Host A 428 can never open a WebAuthn modal while viewing Host B.
      if (!rawClientRef.current || ctx.client !== rawClientRef.current) {
        return Promise.resolve(null);
      }
      const boundEnvId = activeEnvIdRef.current;
      const boundHostEpoch = hostEpochRef.current;
      return new Promise<StepUpAssertionPayload | null | undefined>((resolve) => {
        const promptId = nextStepUpPromptId();
        const entry: PendingGlobalStepUpEntry = {
          promptId,
          client: ctx.client,
          envId: boundEnvId,
          hostEpoch: boundHostEpoch,
          prompt: {
            ...ctx.prompt,
            promptId,
          },
          retryWithAssertion: ctx.retryWithAssertion,
          resolve,
        };
        globalStepUpQueueRef.current.push(entry);
        if (globalStepUpQueueRef.current.length === 1) {
          setActiveGlobalStepUp(entry);
        }
      });
    },
    [],
  );

  const handleGlobalStepUpVerified = useCallback(
    async (entry: PendingGlobalStepUpEntry, assertion: string, verifiedPromptId?: string): Promise<void> => {
      const normalizedVerifiedId = typeof verifiedPromptId === 'string' ? verifiedPromptId : undefined;
      if (normalizedVerifiedId !== undefined && entry.promptId !== normalizedVerifiedId) {
        return;
      }
      // Re-verify active host identity, epoch, and queue head before retrying the privileged RPC
      if (
        entry.client !== rawClientRef.current
        || entry.envId !== activeEnvIdRef.current
        || entry.hostEpoch !== hostEpochRef.current
        || globalStepUpQueueRef.current[0] !== entry
      ) {
        const staleIdx = globalStepUpQueueRef.current.indexOf(entry);
        if (staleIdx !== -1) {
          globalStepUpQueueRef.current.splice(staleIdx, 1);
          setActiveGlobalStepUp(globalStepUpQueueRef.current[0] ?? null);
        }
        entry.resolve(null);
        return;
      }
      try {
        await entry.retryWithAssertion(assertion);
      } catch (err) {
        if (
          globalStepUpQueueRef.current[0] !== entry
          || entry.client !== rawClientRef.current
          || entry.envId !== activeEnvIdRef.current
          || entry.hostEpoch !== hostEpochRef.current
        ) {
          return;
        }
        throw err;
      }
      const idx = globalStepUpQueueRef.current.indexOf(entry);
      if (idx !== -1) {
        globalStepUpQueueRef.current.splice(idx, 1);
        setActiveGlobalStepUp(globalStepUpQueueRef.current[0] ?? null);
        entry.resolve(undefined);
      }
    },
    [],
  );

  const handleGlobalStepUpCancel = useCallback((entry: PendingGlobalStepUpEntry, cancelledPromptId?: string): void => {
    const normalizedCancelledId = typeof cancelledPromptId === 'string' ? cancelledPromptId : undefined;
    if (normalizedCancelledId !== undefined && entry.promptId !== normalizedCancelledId) {
      return;
    }
    const idx = globalStepUpQueueRef.current.indexOf(entry);
    if (idx !== -1) {
      globalStepUpQueueRef.current.splice(idx, 1);
      setActiveGlobalStepUp(globalStepUpQueueRef.current[0] ?? null);
      entry.resolve(null);
    }
  }, []);

  const cancelAllGlobalStepUps = useCallback((): void => {
    const pending = globalStepUpQueueRef.current.splice(0, globalStepUpQueueRef.current.length);
    setActiveGlobalStepUp(null);
    for (const entry of pending) {
      entry.resolve(null);
    }
    cancelAllAppStepUps('Connection changed before passkey step-up completed.');
  }, [cancelAllAppStepUps]);

  const activeGlobalStepUpMatchesHost = Boolean(
    activeGlobalStepUp
    && activeGlobalStepUp.client === rawClientRef.current
    && activeGlobalStepUp.envId === activeEnvId
    && activeGlobalStepUp.hostEpoch === hostEpoch,
  );
  const activeStepUpPrompt = (activeGlobalStepUpMatchesHost ? activeGlobalStepUp?.prompt : null) ?? appPendingStepUpPrompt;

  const handleActiveStepUpVerified = useCallback(async (assertion: string, verifiedPromptId?: string): Promise<void> => {
    if (activeGlobalStepUp && activeGlobalStepUpMatchesHost) {
      await handleGlobalStepUpVerified(activeGlobalStepUp, assertion, verifiedPromptId);
      return;
    }
    await handleAppStepUpVerified(assertion, verifiedPromptId);
  }, [activeGlobalStepUp, activeGlobalStepUpMatchesHost, handleAppStepUpVerified, handleGlobalStepUpVerified]);

  const handleActiveStepUpCancel = useCallback((rawCancelledPromptId?: string): void => {
    const cancelledPromptId = typeof rawCancelledPromptId === 'string' ? rawCancelledPromptId : undefined;
    if (activeGlobalStepUp && activeGlobalStepUpMatchesHost) {
      handleGlobalStepUpCancel(activeGlobalStepUp, cancelledPromptId);
      return;
    }
    handleAppStepUpCancel(cancelledPromptId);
  }, [activeGlobalStepUp, activeGlobalStepUpMatchesHost, handleAppStepUpCancel, handleGlobalStepUpCancel]);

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
            const fromSwPush = opts?.originatingPush === true && opts?.originatingPushAction === 'deny';
            const pushOwnerScope = getPushOwnerScope();
            const rawParamHostScope = params.get('hostScope')?.trim();
            const paramHostScope = rawParamHostScope ? resolvePushHostScope(rawParamHostScope) : null;
            // NEVER let untrusted `?hostScope=` URL parameters override `gv_push_owner_scope`.
            if (pushOwnerScope && paramHostScope && paramHostScope !== pushOwnerScope) {
              notify(
                'Ignored approval deny link whose host scope does not match the registered push owner host.',
                'info',
              );
            } else if (fromSwPush) {
              // Verified Service Worker notificationclick `postMessage` flow: enforce push owner scope strictly.
              if (pushOwnerScope && opts?.targetHostScope && opts.targetHostScope !== pushOwnerScope) {
                notify(
                  'Ignored push notification deny action for a different host — switch back to the originating daemon first.',
                  'info',
                );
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
                notify(
                  'Ignored push notification deny link for a different host — switch back to the originating daemon first.',
                  'info',
                );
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
        if (isHostMismatch) {
          notify(
            'Ignored push notification action for a different host — switch back to the originating daemon first.',
            'info',
          );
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
          void syncPushSubscriptionChange(ownerClient, data.subscription, { envId: ownerEnvId }).catch(() => {});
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
  }, [notify, openInspector, openSettingsTab]);

  // Execute queued verified Service Worker notification approval 'deny' action once daemon connection is established
  useEffect(() => {
    if (!pendingApprovalAction || state.connection !== 'connected' || !clientRef.current) return;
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
      notify(
        'Ignored push notification deny action for a different host — switch back to the originating daemon first.',
        'info',
      );
      return;
    }
    const reqEpoch = hostEpochRef.current;
    if (queued.action === 'deny') {
      void callWithStepUp('approval.resolve', { approvalId: queued.approvalId, approved: false })
        .then(() => {
          if (hostEpochRef.current === reqEpoch) {
            notify('Denied approval from notification action', 'info');
          }
        })
        .catch((err) => {
          if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) notify(errMsg(err), 'error');
        });
    }
  }, [callWithStepUp, pendingApprovalAction, state.connection, notify]);

  const [phoneNodeVersion, setPhoneNodeVersion] = useState(0);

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
          fetchImpl: createStepUpAwareFetch(),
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
    clientUnsubRef.current?.();
    clientUnsubRef.current = null;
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
    setConfirmDeleteId(null);
    setConfirmYoloPending(null);
    setConfirmDenyApproval((prev) => {
      if (isInitialBootstrapConnect && prev?.preConnect) {
        return {
          ...prev,
          hostEpoch: nextEpoch,
          preConnect: false,
        };
      }
      return null;
    });
    setReasoningEffort('medium');
    setRenamingSessionId(null);
    setRenameText('');
    rawClientRef.current = rawClient;
    clientRef.current = client;
    activeConnectionTargetRef.current = {
      envId,
      wsUrl: wsUrl.trim(),
      token: rawClient.getAuthToken?.()?.trim() || (token?.trim() || undefined),
    };
    setActiveClientState(client);
    setState(rawClient.getState());
    clientUnsubRef.current = rawClient.subscribeState((next) => {
      if (rawClientRef.current === rawClient) setState(next);
    });
    setPoolEnvironments(pool.listEnvironments());
    if (rawClient.getState().connection === 'disconnected') {
      void pool.connectEnvironment(envId).catch(() => {});
    }
  }, [cancelAllGlobalStepUps, ensurePool, requestGlobalStepUpAssertion]);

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

    void resolveDaemonConnection({ signal: abortCtrl.signal }).then(async (cfg) => {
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
      if (!isTauriDesktop() && !cfg.token && !cfg.blockedExternalWs && !initialPairPendingRef.current && isLoopbackBrowserOrigin() && isDefaultLocalTarget) {
        const boot = await bootstrapLocalLoopbackSessionDetailed({ signal: abortCtrl.signal });
        if (isStaleBootstrap()) return;
        if (boot.status === 'stale-nonce' && triggerGuardedLocalReauthReload()) {
          return;
        }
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
        ? (isDefaultLocalTarget || isTauriDesktop() ? 'Local Daemon' : 'Primary Daemon')
        : (savedEnvLabel || (initialValidated.ok ? initialValidated.httpBaseUrl : 'Remote Daemon'));
      connectClient(cfg.wsUrl, cfg.token, {
        environmentId: initialEnvId,
        label: initialLabel,
        forceReset: true,
        preserveColdStartConfirmDeny: true,
      });
    });
    return () => {
      active = false;
      abortCtrl.abort();
      if (initialBootstrapAbortRef.current === abortCtrl) {
        initialBootstrapAbortRef.current = null;
      }
      cancelAllGlobalStepUps();
      phoneDispatchDetachRef.current?.();
      phoneDispatchDetachRef.current = null;
      clientUnsubRef.current?.();
      clientUnsubRef.current = null;
      rawClientRef.current = null;
      clientRef.current = null;
      activeConnectionTargetRef.current = null;
      disposePool();
    };
  }, [cancelAllGlobalStepUps, connectClient, disposePool]);

  // Listen for local phone-node bind/unbind changes so daemon command dispatch attaches immediately
  useEffect(() => {
    if (typeof window === 'undefined') return undefined;
    const onPhoneNodeChanged = (): void => setPhoneNodeVersion((v) => v + 1);
    window.addEventListener('goodvibes:phone-node-changed', onPhoneNodeChanged);
    return () => window.removeEventListener('goodvibes:phone-node-changed', onPhoneNodeChanged);
  }, []);

  // Attach PhoneNodeExecutor daemon dispatch strictly for hosts explicitly bound as a Phone Node
  // (never inheriting Host A's identity/grants or Web Push ownership on Host B).
  useEffect(() => {
    phoneDispatchDetachRef.current?.();
    phoneDispatchDetachRef.current = null;
    const activeClient = activeClientState ?? clientRef.current;
    if (state.connection !== 'connected' || signedOut || !activeClient) {
      return undefined;
    }
    const hostScope = resolvePhoneNodeHostScope(activeClient);
    const identity = loadPhoneNodeIdentity(activeClient, {
      allowLegacyDefault: activeEnvId === 'default',
    });
    if (!identity) {
      return undefined;
    }
    const pushOwnerScope = getPushOwnerScope();
    const isPushOwnerHost = pushOwnerScope
      ? (hostScope !== null && pushOwnerScope === hostScope)
      : (activeEnvId === 'default' && isPushOwnedByClient(activeClient));
    const detach = attachDaemonDispatch(activeClient, {
      deviceId: identity.nodeId,
      ...(hostScope ? { hostScope } : {}),
      isPushOwnerHost,
      executor: activePhoneExecutor,
      confirmAsk: async (cap) => {
        if (typeof window !== 'undefined' && typeof window.confirm === 'function') {
          return window.confirm(`Allow GoodVibes daemon to access "${cap}" on this device?`);
        }
        return false;
      },
      onOutcome: (outcome, cmd) => {
        if (outcome.status === 'failed' && outcome.error) {
          notify(`Phone node (${cmd.capability}): ${outcome.error}`, 'error');
        }
      },
    });
    phoneDispatchDetachRef.current = detach;
    return () => {
      detach();
      if (phoneDispatchDetachRef.current === detach) {
        phoneDispatchDetachRef.current = null;
      }
    };
  }, [activeClientState, activeEnvId, activePhoneExecutor, activePhoneScope, notify, phoneNodeVersion, signedOut, state.connection]);

  // Sync multi-host cluster membership into MultiEnvironmentConnectionPool on connect and cluster events
  useEffect(() => {
    const activeClient = activeClientState ?? clientRef.current;
    if (state.connection !== 'connected' || signedOut || !activeClient) return undefined;
    let cancelled = false;
    const refreshClusterMembership = (): void => {
      void fetchClusterNodeRoutes(activeClient)
        .then((res) => {
          if (!cancelled && res.available && res.routes.length > 0) {
            syncClusterRoutesToPool(res.routes);
          }
        })
        .catch(() => {});
    };
    refreshClusterMembership();
    const unsubEvents = activeClient.subscribeEvents((env) => {
      const rawEv = (env as { event?: Record<string, unknown> })?.event;
      const evType = typeof rawEv?.['type'] === 'string' ? rawEv['type'] : '';
      if (evType.startsWith('cluster.')) {
        refreshClusterMembership();
      } else if (evType === 'plugin.notify' && rawEv) {
        const message = typeof rawEv['message'] === 'string' ? rawEv['message'].trim() : '';
        if (message) {
          const pluginId = typeof rawEv['pluginId'] === 'string' && rawEv['pluginId'].trim()
            ? rawEv['pluginId'].trim()
            : 'plugin';
          const level = typeof rawEv['level'] === 'string' ? rawEv['level'].trim().toLowerCase() : 'info';
          const tone: 'info' | 'success' | 'error' = level === 'error'
            ? 'error'
            : level === 'success'
              ? 'success'
              : 'info';
          notify(`[${pluginId}] ${message}`, tone);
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
  }, [activeClientState, activeEnvId, notify, signedOut, state.connection, syncClusterRoutesToPool]);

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
  }, [signedOut]);

  useEffect(() => {
    if (state.connection === 'connected') {
      clearLocalReauthReloadGuard();
    }
  }, [state.connection]);

  // If the local daemon restarts while a loopback browser tab is open, its in-memory session
  // cookie expires with 401; transparently re-establish a local same-origin session and reconnect.
  // Never override an explicit manual bearer-token login on loopback (M1).
  useEffect(() => {
    if (
      isTauriDesktop()
      || !isLoopbackBrowserOrigin()
      || signedOut
      || pendingPair !== null
      || manualRemoteOverrideRef.current
      || manualExplicitTokenRef.current.has('default')
      || activeEnvId !== 'default'
      || activeEnvIdRef.current !== 'default'
      || state.connection !== 'disconnected'
    ) {
      return undefined;
    }
    if (!/\b401\b|unauthorized|authentication failed/i.test(state.lastError ?? '')) {
      return undefined;
    }
    const now = Date.now();
    if (now - lastLocalReauthAttemptRef.current < 5_000) return undefined;
    lastLocalReauthAttemptRef.current = now;
    const reqEpoch = hostEpochRef.current;
    let cancelled = false;
    void bootstrapLocalLoopbackSessionDetailed({ preferFreshNonce: true }).then((res) => {
      if (
        cancelled
        || hostEpochRef.current !== reqEpoch
        || signedOutRef.current
        || manualRemoteOverrideRef.current
        || manualExplicitTokenRef.current.has('default')
        || activeEnvIdRef.current !== 'default'
      ) {
        return;
      }
      if (res.ok) {
        safeRemoveSessionStorage('gv_ws_token');
        connectClient(defaultSameOriginWsUrl(), undefined, { forceReset: true });
      } else if (res.status === 'stale-nonce') {
        triggerGuardedLocalReauthReload();
      }
    });
    return () => {
      cancelled = true;
    };
  }, [activeEnvId, connectClient, pendingPair, signedOut, state.connection, state.lastError]);

  // Cold-boot / reconnect desktop daemon re-discovery: if local daemon boots slowly (>4s)
  // or rotates token on restart, keep polling discover_daemon until connected.
  useEffect(() => {
    if (
      !isTauriDesktop()
      || state.connection === 'connected'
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
        connectClient(info.wsUrl, info.token, { label: 'Local Daemon', forceReset: true });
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
  }, [activeEnvId, connectClient, discoveryPending, signedOut, state.connection]);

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
      state.connection !== 'connected'
      || !activeClient
      || !canReconcilePush
    ) {
      reconciledPushRef.current = false;
      return;
    }
    if (reconciledPushRef.current) return;
    reconciledPushRef.current = true;
    void reconcilePushSubscriptionOnOpen(activeClient, { envId: activeEnvId }).catch(() => {});
  }, [activeClientState, activeEnvId, activePhoneScope, state.connection]);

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
  }), [activeSessionId, handleNewChat, handleSelectTheme, navigate, notify, openInspector, openPhoneNode, openSettingsTab, requestAutonomyChange, requestPermissionModeChange, toggleInspector]);

  const handleReconnect = useCallback((wsUrl: string, token: string) => {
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
      targetLabel = 'Local Daemon';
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

    setSignedOut(false);
    initialPairPendingRef.current = false;
    setPendingPair(null);
    setBlockedExternalNotice(undefined);
    setConfirmDeleteId(null);
    setConfirmYoloPending(null);
    setRenamingSessionId(null);
    setRenameText('');
    setActiveSessionId(undefined);
    setSelectedProjectId('all');
    setFocusApprovalId(undefined);
    setPendingApprovalAction(null);
    setPluginPromptQueue([]);
    setState(createInitialClientState());
    clearPersistedTurnFailures();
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
    connectClient(validated.wsUrl, cleanToken || undefined, {
      environmentId: targetEnvId,
      ...(targetLabel ? { label: targetLabel } : {}),
      forceReset: true,
    });
  }, [connectClient, notify]);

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
    const targetLabel = opts?.label?.trim() || relay.label || 'Relay Daemon';

    setSignedOut(false);
    initialPairPendingRef.current = false;
    setPendingPair(null);
    setBlockedExternalNotice(undefined);
    setConfirmDeleteId(null);
    setConfirmYoloPending(null);
    setRenamingSessionId(null);
    setRenameText('');
    setActiveSessionId(undefined);
    setSelectedProjectId('all');
    setFocusApprovalId(undefined);
    setPendingApprovalAction(null);
    setPluginPromptQueue([]);
    setState(createInitialClientState());
    clearPersistedTurnFailures();
    manualRemoteOverrideRef.current = true;
    // Never leave an orphaned unscoped token in sessionStorage when switching to relay mode
    safeRemoveSessionStorage('gv_ws_url');
    safeRemoveSessionStorage('gv_ws_token');
    safeRemoveSessionStorage('gv_env_id');
    safeRemoveSessionStorage('gv_env_label');
    const cleanToken = token.trim();
    setManualExplicitTokenForEnv(targetEnvId, Boolean(cleanToken));
    const relayOpts: ClientRelayOptions = {
      relayUrl: relay.relayUrl,
      rendezvousId: relay.rendezvousId,
      daemonStaticPub: relay.daemonStaticPub,
      relayCode: relay.relayCode,
    };
    connectClient('', cleanToken || undefined, {
      environmentId: targetEnvId,
      label: targetLabel,
      routes: [{
        id: targetRouteId,
        kind: 'relay',
        url: relay.relayUrl,
        primary: true,
      }],
      relay: relayOpts,
      forceReset: true,
    });
    notify(`Connecting via E2EE relay (${targetLabel})`, 'info');
  }, [connectClient, notify]);

  const handleSwitchPoolEnvironment = useCallback((envId: string) => {
    const pool = poolRef.current;
    if (!pool || pool.isDisposed) return;
    const rawClient = pool.getClient(envId);
    const record = pool.listEnvironments().find((e) => e.environmentId === envId);
    if (!rawClient || !record) {
      notify(`Environment "${envId}" is no longer registered in the connection pool`, 'error');
      return;
    }
    if (record.powerState === 'sleeping' || record.powerState === 'offline') {
      notify(`Host "${record.label ?? envId}" is currently ${record.powerState}`, 'error');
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
    initialBootstrapAbortRef.current?.abort();
    signedOutRef.current = false;
    recentlyCreatedSessionRef.current = null;
    reconciledPushRef.current = false;
    clearCachedStepUpWsTickets();
    cancelAllGlobalStepUps();
    phoneDispatchDetachRef.current?.();
    phoneDispatchDetachRef.current = null;
    clientUnsubRef.current?.();
    clientUnsubRef.current = null;
    const client = createStepUpAwareClientProxy(rawClient, requestGlobalStepUpAssertion);
    activeEnvIdRef.current = envId;
    setActiveEnvId(envId);
    hostEpochRef.current += 1;
    setHostEpoch(hostEpochRef.current);
    setConfirmDeleteId(null);
    setConfirmYoloPending(null);
    setConfirmDenyApproval(null);
    setReasoningEffort('medium');
    setRenamingSessionId(null);
    setRenameText('');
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
    setActiveSessionId(undefined);
    setSelectedProjectId('all');
    setFocusApprovalId(undefined);
    setPendingApprovalAction(null);
    setPluginPromptQueue([]);
    clearPersistedTurnFailures();
    setState(rawClient.getState());
    clientUnsubRef.current = rawClient.subscribeState((next) => {
      if (rawClientRef.current === rawClient) setState(next);
    });
    if (rawClient.getState().connection === 'disconnected') {
      void pool.connectEnvironment(envId).catch(() => {});
    }
    setPoolEnvironments(pool.listEnvironments());
    notify(`Switched active host to ${record.label ?? envId}`, 'info');
  }, [cancelAllGlobalStepUps, notify, requestGlobalStepUpAssertion]);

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
    setPluginPromptQueue([]);
    clearPersistedTurnFailures();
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
    notify(`Switched active host to ${route.label} (${route.kind})`, 'info');
  }, [connectClient, handleReconnectRelay, handleSwitchPoolEnvironment, notify]);

  const handleDisconnectPoolEnvironment = useCallback((envId: string) => {
    const pool = poolRef.current;
    if (!pool || pool.isDisposed) return;
    if (activeEnvIdRef.current === envId) return;
    const client = pool.getClient(envId);
    if (!client) return;
    client.disconnect();
    setPoolEnvironments(pool.listEnvironments());
    notify(`Disconnected standby host "${envId}"`, 'info');
  }, [notify]);

  const handleSignOut = useCallback(() => {
    let detachedPool: MultiEnvironmentConnectionPool | null = null;
    performSignOutReset({
      detachClient: () => {
        cancelAllGlobalStepUps();
        phoneDispatchDetachRef.current?.();
        phoneDispatchDetachRef.current = null;
        clientUnsubRef.current?.();
        clientUnsubRef.current = null;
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
        setPluginPromptQueue([]);
        setState(createInitialClientState());
      },
      onLogoutDone: () => {
        if (detachedPool && !detachedPool.isDisposed) {
          detachedPool.dispose();
        }
        detachedPool = null;
        if (!poolRef.current && !clientRef.current) {
          notify('Signed out and revoked browser session', 'info');
        }
      },
    });
  }, [cancelAllGlobalStepUps, notify]);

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
        onRespond={async (resp) => {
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
        }}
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
        {(sidebarOpen || !isNarrowViewport) && (
          <aside className={`gv-sidebar ${sidebarOpen ? '' : 'rail'}`} aria-label="Primary Navigation">
            {sidebarOpen ? (
              <>
                <div className="gv-brand">
                  <span className="gv-brand-name">
                    <Spark size={18} />
                    <span>GoodVibes</span>
                  </span>
                  <div className="gv-brand-tools">
                    <span className={`gv-pill gv-sr-pill ${state.connection === 'connected' ? 'gv-pill-ok' : ''}`}>
                      {state.connection}
                    </span>
                    <button
                      type="button"
                      className="gv-icon-btn"
                      title="Collapse sidebar (Ctrl+B)"
                      aria-label="Collapse sidebar"
                      onClick={toggleSidebar}
                    >
                      <PanelLeft size={15} />
                    </button>
                  </div>
                </div>

                <div className="gv-dest-nav">
                  <button type="button" className="gv-nav-item" onClick={() => void handleNewChat()}>
                    <span className="gv-row"><Plus size={15} /> New Chat</span>
                  </button>
                  <button
                    type="button"
                    className="gv-nav-item"
                    title="Search / Command Palette (Ctrl+K)"
                    onClick={() => setPaletteOpen(true)}
                  >
                    <span className="gv-row"><Search size={15} /> Search</span>
                    <kbd className="gv-kbd">Ctrl K</kbd>
                  </button>
                </div>

                <nav className="gv-dest-nav" style={{ marginTop: 4 }}>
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
                      aria-current={destination === id ? 'page' : undefined}
                      onClick={() => navigate(id)}
                    >
                      <span className="gv-row"><Icon size={15} /> {label}</span>
                      {id === 'work' && state.approvals.length > 0 && (
                        <span className="gv-work-badge">
                          <span className="gv-work-badge-dot" />
                          {state.approvals.length}
                        </span>
                      )}
                    </button>
                  ))}
                </nav>

                <div className="gv-sidebar-workspace">
                  {state.projects.length > 0 && (
                    <select
                      aria-label="Filter by project"
                      className="gv-sidebar-workspace-select"
                      value={selectedProjectId}
                      onChange={(e) => setSelectedProjectId(e.target.value)}
                    >
                      <option value="all">All Projects ({state.projects.length})</option>
                      {state.projects.map((p) => (
                        <option key={p.id} value={p.id}>{p.name}</option>
                      ))}
                    </select>
                  )}
                  <div className="gv-sidebar-workspace-row">
                    <input
                      className="gv-input"
                      style={{ flex: 1, minWidth: 0, padding: '4px 8px', fontSize: 12 }}
                      placeholder="/path/to/repo"
                      value={newProjectPath}
                      onChange={(e) => setNewProjectPath(e.target.value)}
                    />
                    <button
                      type="button"
                      className="gv-btn"
                      style={{ padding: '4px 9px', fontSize: 12 }}
                      onClick={async () => {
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
                      }}
                    >
                      Add
                    </button>
                  </div>
                </div>

                <div className="gv-recent-header">
                  <span className="gv-recent-label">
                    {showArchived ? `Archived (${filteredSessions.length})` : 'Recent'}
                  </span>
                  <div className="gv-row" style={{ gap: 2 }}>
                    <button
                      type="button"
                      className={`gv-icon-btn ${showFilterInput || filterText ? 'active' : ''}`}
                      style={{ minWidth: 24, minHeight: 24, padding: 3 }}
                      title="Filter chats"
                      aria-label="Filter chats"
                      onClick={() => setShowFilterInput((v) => !v)}
                    >
                      <Filter size={12} />
                    </button>
                    <button
                      type="button"
                      className={`gv-icon-btn ${showArchived ? 'active' : ''}`}
                      style={{ minWidth: 24, minHeight: 24, padding: 3 }}
                      title={showArchived ? 'Show active chats' : `Show archived chats (${archivedIds.length})`}
                      aria-label={showArchived ? 'Show active chats' : 'Show archived chats'}
                      onClick={() => setShowArchived((v) => !v)}
                    >
                      <Archive size={12} />
                    </button>
                  </div>
                </div>

                {(showFilterInput || filterText) && (
                  <div style={{ padding: '0 4px 6px' }}>
                    <input
                      className="gv-input"
                      style={{ width: '100%', padding: '4px 8px', fontSize: 12 }}
                      placeholder="Filter chats..."
                      value={filterText}
                      onChange={(e) => setFilterText(e.target.value)}
                    />
                  </div>
                )}

                <div className="gv-session-list">
                  {filteredSessions.map((s) => (
                    <div key={s.id} className={`gv-session-row ${s.id === activeSessionId && destination === 'chat' ? 'active' : ''}`}>
                      {renamingSessionId === s.id ? (
                        <input
                          autoFocus
                          className="gv-input"
                          style={{ flex: 1, padding: '3px 6px', fontSize: 13 }}
                          value={renameText}
                          onChange={(e) => setRenameText(e.target.value)}
                          onKeyDown={async (e) => {
                            if (e.key === 'Enter' && renameText.trim()) {
                              e.stopPropagation();
                              const reqEpoch = hostEpochRef.current;
                              const nextTitle = renameText.trim();
                              try {
                                await callWithStepUp('session.update', { sessionId: s.id, title: nextTitle });
                              } catch (err) {
                                if (hostEpochRef.current === reqEpoch && !isStepUpCancelledError(err)) {
                                  notify(errMsg(err), 'error');
                                }
                              }
                              if (hostEpochRef.current === reqEpoch) {
                                setRenamingSessionId((prev) => (prev === s.id ? null : prev));
                              }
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
                            {s.status === 'running' && <span className="gv-session-running-dot" title="Running" />}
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
                                const reqEpoch = hostEpochRef.current;
                                try {
                                  const forked = await callWithStepUp<SessionRecord>('session.fork', { sessionId: s.id });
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
              </>
            ) : (
              <>
                <div className="gv-brand">
                  <button
                    type="button"
                    className="gv-icon-btn"
                    title="Expand sidebar (Ctrl+B)"
                    aria-label="Expand sidebar"
                    onClick={toggleSidebar}
                  >
                    <Spark size={18} />
                  </button>
                </div>
                <div className="gv-dest-nav">
                  <button type="button" className="gv-nav-item" title="New Chat (Alt+N)" aria-label="New Chat" onClick={() => void handleNewChat()}>
                    <Plus size={16} />
                  </button>
                  <button type="button" className="gv-nav-item" title="Search (Ctrl+K)" aria-label="Search" onClick={() => setPaletteOpen(true)}>
                    <Search size={16} />
                  </button>
                </div>
                <nav className="gv-dest-nav" style={{ marginTop: 6 }}>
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
                      title={label}
                      aria-label={label}
                      aria-current={destination === id ? 'page' : undefined}
                      onClick={() => navigate(id)}
                    >
                      <Icon size={16} />
                      {id === 'work' && state.approvals.length > 0 && <span className="gv-rail-badge" />}
                    </button>
                  ))}
                </nav>
                <div style={{ flex: 1 }} />
              </>
            )}

            <div className="gv-sidebar-footer" ref={accountFooterRef}>
              {accountMenuOpen && (
                <div className="gv-account-menu gv-glass" role="menu" aria-label="Account and appearance">
                  <div className="gv-account-menu-head">
                    GoodVibes v4 · {activeProject?.name ?? 'Local Workspace'}
                  </div>
                  <button
                    type="button"
                    className="gv-nav-item"
                    role="menuitem"
                    onClick={() => {
                      setAccountMenuOpen(false);
                      openSettingsTab();
                    }}
                  >
                    <span className="gv-row"><Settings size={14} /> Settings</span>
                    <kbd className="gv-kbd">Ctrl ,</kbd>
                  </button>
                  <button
                    type="button"
                    className="gv-nav-item"
                    role="menuitem"
                    onClick={() => {
                      setAccountMenuOpen(false);
                      openSettingsTab('remote');
                    }}
                  >
                    <span className="gv-row"><Smartphone size={14} /> Devices and pairing</span>
                  </button>
                  <button
                    type="button"
                    className="gv-nav-item"
                    role="menuitem"
                    onClick={() => {
                      setAccountMenuOpen(false);
                      setShortcutsOpen(true);
                    }}
                  >
                    <span className="gv-row"><Keyboard size={14} /> Keyboard shortcuts</span>
                    <kbd className="gv-kbd">?</kbd>
                  </button>

                  <div className="gv-account-menu-divider" />

                  <div className="gv-account-menu-row">
                    <span>Theme</span>
                    <div className="gv-segmented" role="group" aria-label="Theme">
                      {(['light', 'dark', 'auto'] as const).map((t) => (
                        <button
                          key={t}
                          type="button"
                          className={`gv-segmented-btn ${theme === t ? 'active' : ''}`}
                          onClick={() => handleSelectTheme(t)}
                        >
                          {t[0]!.toUpperCase() + t.slice(1)}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div className="gv-account-menu-row">
                    <span className="gv-row" style={{ gap: 6 }}>
                      <Sparkles size={13} style={{ color: theme === 'neon' ? 'var(--accent)' : 'var(--text-3)' }} />
                      GoodVibes Neon
                    </span>
                    <button
                      type="button"
                      role="switch"
                      aria-checked={theme === 'neon'}
                      aria-label="Toggle GoodVibes Neon theme"
                      className="gv-switch"
                      onClick={toggleNeonTheme}
                    >
                      <span className="gv-switch-thumb" />
                    </button>
                  </div>

                  <div className="gv-account-menu-divider" />

                  <div className="gv-account-status-row">
                    <span className={`gv-dot ${state.connection === 'connected' ? 'done' : 'running'}`} />
                    <span>
                      Daemon {state.connection}
                      {state.approvals.length > 0 ? ` · ${state.approvals.length} waiting` : ''}
                    </span>
                  </div>
                  {poolEnvironments.length > 1 && (
                    <>
                      <div className="gv-account-menu-divider" />
                      <div className="gv-account-menu-head" style={{ fontSize: 11 }}>
                        Hosts ({poolEnvironments.filter((e) => e.connected).length}/{poolEnvironments.length} live)
                      </div>
                      {poolEnvironments.map((env) => {
                        const isCurrent = env.environmentId === activeEnvId;
                        const blocked = env.powerState === 'sleeping' || env.powerState === 'offline';
                        return (
                          <button
                            key={env.environmentId}
                            type="button"
                            className={`gv-nav-item ${isCurrent ? 'active' : ''}`}
                            role="menuitem"
                            disabled={blocked || isCurrent}
                            onClick={() => {
                              setAccountMenuOpen(false);
                              handleSwitchPoolEnvironment(env.environmentId);
                            }}
                          >
                            <span className="gv-row" style={{ gap: 6, minWidth: 0 }}>
                              <span className={`gv-dot ${env.connected ? 'done' : env.connection === 'disconnected' ? '' : 'running'}`} />
                              <span className="gv-truncate">{env.label ?? env.environmentId}</span>
                            </span>
                            <span className="gv-muted" style={{ fontSize: 11 }}>
                              {isCurrent ? 'active' : env.connection}
                            </span>
                          </button>
                        );
                      })}
                    </>
                  )}
                  <button
                    type="button"
                    className="gv-nav-item"
                    role="menuitem"
                    style={{ color: 'var(--bad)' }}
                    onClick={() => {
                      setAccountMenuOpen(false);
                      handleSignOut();
                    }}
                  >
                    <span className="gv-row"><LogOut size={14} /> Sign out</span>
                  </button>
                </div>
              )}

              <div className="gv-row" style={{ gap: 4 }}>
                <button
                  type="button"
                  className="gv-account-btn"
                  style={{ flex: 1, minWidth: 0 }}
                  aria-expanded={accountMenuOpen}
                  aria-haspopup="menu"
                  title="Account & Theme"
                  onClick={() => setAccountMenuOpen((v) => !v)}
                >
                  <span className="gv-avatar">
                    G
                    <span className={`gv-avatar-dot ${state.connection === 'connected' ? 'connected' : 'connecting'}`} />
                  </span>
                  {sidebarOpen && (
                    <>
                      <span className="gv-truncate" style={{ flex: 1 }}>GoodVibes</span>
                      <ChevronUp size={14} style={{ color: 'var(--text-3)' }} />
                    </>
                  )}
                </button>
                {sidebarOpen && (
                  <button
                    type="button"
                    className="gv-icon-btn"
                    title="Settings (Ctrl+,)"
                    aria-label="Settings"
                    onClick={() => openSettingsTab()}
                  >
                    <Settings size={15} />
                  </button>
                )}
              </div>
            </div>
          </aside>
        )}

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
        onRespond={async (resp) => {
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
        }}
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
