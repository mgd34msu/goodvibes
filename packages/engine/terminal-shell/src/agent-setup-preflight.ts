/**
 * agent-setup-preflight.ts — unified, fast, non-mutating Agent setup preflight.
 *
 * Consolidates the fragmented discovery checks across Agent startup, `/setup`
 * (System -> Setup), `goodvibes-agent setup status`, `setup preflight`, and
 * `external-runtime` into one deduplicated, bounded report:
 *
 *  1. Connected daemon host status (running / stopped-but-installed / auth-required / unreachable / disabled + shortest fix)
 *  2. Provider & model auth readiness (configured providers, active default model, fallback readiness)
 *  3. Agent Knowledge isolation readiness (`/api/goodvibes-agent/knowledge/*`, fail-closed)
 *  4. Configured channels/surfaces readiness (enabled vs missing credentials, webhook/polling posture)
 *  5. Voice/audio readiness (local Piper/whisper provisioning or cloud STT/TTS)
 *
 * Optional features that are disabled report `status: 'disabled'` and never
 * produce nagging next steps.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  SubscriptionManager,
  listBuiltinSubscriptionProviders,
  resolveConnectedHostDialEnabled,
  sharedSubscriptionsPath,
  type ConfigManager,
} from '@goodvibes/engine/platform/platform/config';
import {
  API_KEY_PROVIDER_IDS,
  BUILTIN_PROVIDER_ENV_KEYS,
} from '@goodvibes/engine/platform/platform/config/provider-credential-catalog';
import type { DiscoveredServer } from '@goodvibes/engine/platform/platform/discovery';
import { loadPersistedProviders } from '@goodvibes/engine/platform/platform/discovery/persisted-providers';
import { readCustomProviderNames } from '@goodvibes/engine/platform/platform/providers/custom-provider-files';
import { builtinProviderNames } from '@goodvibes/engine/platform/platform/providers/provider-names';
import {
  createDaemonServiceControl,
  type DaemonServiceControl,
} from '@goodvibes/engine/platform/platform/runtime/client';
import { configuredDaemonIsThisMachine } from '@goodvibes/engine/platform/platform/runtime/client/daemon-target-resolver';
import { summarizeError } from '@goodvibes/engine/platform/platform/utils/native-error-summary';
import { createShellPathService } from '@goodvibes/engine/platform/platform/runtime/shell-paths';
import {
  localVoiceRuntimeStatus,
  resolveManagedVoiceRoot,
  type VoiceRuntimeStatus,
} from '@goodvibes/engine/platform/platform/voice';
import { readConnectedHostOperatorToken } from './agent-turn/connected-host-auth.js';
import { resolveConnectedHost, type ConnectedHostSource } from './agent-turn/connected-host-client.js';
import { resolveConnectedHostAddress } from './agent-turn/connected-host-dial.js';
import { getProviderIdFromModel } from './agent-turn/provider-model.js';
import {
  readCliProviderSignInFacts,
  readSavedCliModelInUse,
  type CliModelInUse,
  type CliProviderSignInFacts,
} from './cli-status-facts.js';
import type { SetupTopicId } from './setup-command.js';

export type PreflightAreaId =
  | 'daemon-host'
  | 'provider-model'
  | 'agent-knowledge'
  | 'channels'
  | 'voice';

export type PreflightStatus = 'ready' | 'degraded' | 'missing' | 'disabled';

export type PreflightDaemonHostState =
  | 'running'
  | 'stopped-but-installed'
  | 'auth-required'
  | 'unreachable'
  | 'disabled';

export type PreflightDaemonServiceState =
  | 'running'
  | 'installed-not-running'
  | 'not-installed'
  | 'unknown'
  | 'not-applicable';

export type PreflightKnowledgeKind =
  | 'ok'
  | 'auth_required'
  | 'connected_host_unavailable'
  | 'connected_host_incompatible'
  | 'connected_host_route_unavailable'
  | 'connected_host_error'
  | 'disabled';

export interface PreflightNextStep {
  readonly area: PreflightAreaId;
  readonly severity: 'required' | 'recommended';
  readonly summary: string;
  readonly setupTopic?: SetupTopicId | 'pair' | undefined;
  readonly cliCommand?: string | undefined;
}

export interface DaemonHostPreflight {
  readonly status: PreflightStatus;
  readonly state: PreflightDaemonHostState;
  readonly baseUrl: string;
  readonly isLocalHost: boolean;
  readonly reachable: boolean;
  readonly statusCode: number | null;
  readonly serviceState: PreflightDaemonServiceState;
  readonly serviceName: string | null;
  readonly tokenPresent: boolean;
  readonly tokenPath: string;
  readonly tokenSource: ConnectedHostSource | null;
  readonly summary: string;
  readonly shortestFix?: string | undefined;
  readonly error?: string | undefined;
}

export interface ProviderModelPreflight {
  readonly status: PreflightStatus;
  readonly provider: string;
  readonly model: string;
  readonly modelConfigured: boolean;
  readonly activeModelReady: boolean;
  readonly signIns: readonly string[];
  readonly configuredProviders: readonly string[];
  readonly fallbackConfigured: boolean;
  readonly fallbackReady: boolean;
  readonly fallbackModels: readonly string[];
  readonly unreadyFallbackModels: readonly string[];
  readonly problem?: string | undefined;
  readonly summary: string;
}

export interface AgentKnowledgePreflight {
  readonly status: PreflightStatus;
  readonly route: '/api/goodvibes-agent/knowledge/status';
  readonly isolated: boolean;
  readonly ready: boolean;
  readonly probed: boolean;
  readonly kind: PreflightKnowledgeKind;
  readonly statusCode: number | null;
  readonly summary: string;
}

export interface ChannelPreflightItem {
  readonly id: string;
  readonly label: string;
  readonly enabled: boolean;
  readonly ready: boolean;
  readonly setupState: 'disabled' | 'needs-config' | 'needs-webhook' | 'ready' | 'unknown';
  readonly transportMode: 'webhook' | 'polling' | 'bridge' | 'direct';
  readonly missingRequiredKeys: readonly string[];
  readonly issue?: string | undefined;
}

export interface ChannelsPreflight {
  readonly status: PreflightStatus;
  readonly totalCount: number;
  readonly enabledCount: number;
  readonly readyCount: number;
  readonly degradedCount: number;
  readonly webhookListenerEnabled: boolean;
  readonly items: readonly ChannelPreflightItem[];
  readonly summary: string;
}

export interface VoicePreflight {
  readonly status: PreflightStatus;
  readonly enabled: boolean;
  readonly local: {
    readonly state: VoiceRuntimeStatus['state'];
    readonly ttsReady: boolean;
    readonly sttReady: boolean;
    readonly sttSupported: boolean;
    readonly customConfigured: boolean;
  };
  readonly cloud: {
    readonly configuredProviders: readonly string[];
    readonly sttReady: boolean;
    readonly ttsReady: boolean;
    readonly selectedTtsProvider: string | null;
    readonly selectedTtsReady: boolean;
  };
  readonly summary: string;
}

export interface AgentSetupPreflightReport {
  readonly capturedAt: number;
  readonly overall: 'ready' | 'needs-attention' | 'setup-required';
  readonly daemonHost: DaemonHostPreflight;
  readonly providerModel: ProviderModelPreflight;
  readonly agentKnowledge: AgentKnowledgePreflight;
  readonly channels: ChannelsPreflight;
  readonly voice: VoicePreflight;
  readonly nextSteps: readonly PreflightNextStep[];
}

/** Shared raw result of the deduplicated connected-host + Agent Knowledge HTTP probe. */
export interface ConnectedHostKnowledgeProbe {
  readonly baseUrl: string;
  readonly statusCode: number | null;
  readonly reachable: boolean;
  readonly compatible: boolean;
  readonly operatorToken: {
    readonly present: boolean;
    readonly path: string;
    readonly source: ConnectedHostSource | null;
  };
  readonly agentKnowledge: {
    readonly route: '/api/goodvibes-agent/knowledge/status';
    readonly ready: boolean;
    readonly kind: Exclude<PreflightKnowledgeKind, 'disabled'>;
    readonly statusCode: number | null;
    readonly probed: boolean;
  };
  readonly error: string | null;
  readonly checkedAt: number;
}

export type PreflightFetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type PreflightConfigReader = Pick<ConfigManager, 'get'>
  & Partial<Pick<ConfigManager, 'getControlPlaneConfigDir' | 'isExplicitlySet'>>;

export interface ConnectedHostKnowledgeProbeOptions {
  readonly configManager: PreflightConfigReader;
  readonly homeDirectory: string;
  readonly timeoutMs?: number | undefined;
  readonly fetchImpl?: PreflightFetchLike | undefined;
  /** Reuse a cached probe taken within this window (ms). Defaults to 5000 ms. */
  readonly freshMs?: number | undefined;
  /** Bypass the short-TTL cache and probe live. */
  readonly force?: boolean | undefined;
}

export interface AgentSetupPreflightOptions {
  readonly configManager: PreflightConfigReader;
  readonly workingDirectory: string;
  readonly homeDirectory: string;
  readonly surfaceRoot?: string | undefined;
  readonly timeoutMs?: number | undefined;
  /** Reuse a cached preflight taken within this window (ms). Defaults to 5000 ms. */
  readonly freshMs?: number | undefined;
  /** Bypass the short-TTL cache and probe live. */
  readonly force?: boolean | undefined;
  /** Optional live-resolved model (e.g. from ProviderRegistry inside an interactive session). */
  readonly modelInUse?: CliModelInUse | undefined;
  /** Optional live auth readiness for the active model (includes secret-store keys unavailable to CLI). */
  readonly activeModelReady?: boolean | undefined;
  /** Optional extra provider IDs known to be ready in the live session. */
  readonly readyProviderIds?: readonly string[] | undefined;
  /** Optional local-server trust filter for persisted discovered providers. */
  readonly trustScannedServer?: ((server: DiscoveredServer) => boolean) | undefined;
  /** Injectable environment (tests). */
  readonly env?: Readonly<Record<string, string | undefined>> | undefined;
  /** Injectable fetch (tests). */
  readonly fetchImpl?: PreflightFetchLike | undefined;
  /** Injectable daemon service control (tests). */
  readonly serviceControl?: DaemonServiceControl | undefined;
  /** Injectable local voice status reader (tests). */
  readonly readLocalVoiceStatus?: (() => VoiceRuntimeStatus) | undefined;
  /** Injectable clock (tests). */
  readonly now?: (() => number) | undefined;
}

const AGENT_KNOWLEDGE_STATUS_ROUTE = '/api/goodvibes-agent/knowledge/status' as const;
const DEFAULT_PROBE_TIMEOUT_MS = 1_500;
const DEFAULT_FRESH_MS = 5_000;

interface CachedEntry<T> {
  value?: T | undefined;
  pending?: Promise<T> | undefined;
  capturedAt: number;
}

const hostProbeCache = new Map<string, CachedEntry<ConnectedHostKnowledgeProbe>>();
const preflightCache = new Map<string, CachedEntry<AgentSetupPreflightReport>>();

/** Clear cached preflight & host probes (e.g., after settings change or daemon reconnect). */
export function invalidateAgentSetupPreflightCache(): void {
  hostProbeCache.clear();
  preflightCache.clear();
}

/**
 * Seed the shared connected-host probe cache from an already-completed startup
 * check (such as `checkConnectedHostSetup`) so opening `/setup` right after
 * startup reuses the observation instead of re-probing immediately.
 */
export function seedConnectedHostPreflightProbe(
  options: {
    readonly baseUrl: string;
    readonly tokenPath: string;
    readonly tokenPresent: boolean;
  },
  probe: ConnectedHostKnowledgeProbe,
): void {
  const key = hostProbeKey(options.baseUrl, options.tokenPath, options.tokenPresent);
  hostProbeCache.set(key, { value: probe, capturedAt: probe.checkedAt });
}

interface ResolvedHostProbeIdentity {
  readonly baseUrl: string;
  readonly refusal: string | null;
  readonly tokenPath: string;
  readonly effectiveToken: string | null;
  readonly tokenPresent: boolean;
  readonly tokenSource: ConnectedHostSource | null;
}

function resolveHostProbeIdentity(
  configManager: PreflightConfigReader,
  homeDirectory: string,
): ResolvedHostProbeIdentity {
  const { baseUrl, refusal } = resolveConnectedHostAddress(configManager);
  const resolvedConnection = resolveConnectedHost({
    configManager,
    homeDirectory,
  });
  const token = readConnectedHostOperatorToken(homeDirectory, baseUrl);
  const effectiveToken = resolvedConnection.token ?? token.token;
  const tokenPresent = Boolean(effectiveToken);
  const tokenPath = resolvedConnection.credential || token.path;
  const tokenSource = resolvedConnection.source ?? null;
  return { baseUrl, refusal, tokenPath, effectiveToken, tokenPresent, tokenSource };
}

function hostProbeKey(baseUrl: string, tokenPath: string, tokenPresent: boolean): string {
  return `${baseUrl}\u0000${tokenPath}\u0000${tokenPresent ? '1' : '0'}`;
}

function preflightKey(options: Pick<
  AgentSetupPreflightOptions,
  'configManager' | 'workingDirectory' | 'homeDirectory' | 'modelInUse' | 'activeModelReady'
>): string {
  const identity = resolveHostProbeIdentity(options.configManager, options.homeDirectory);
  const dialEnabled = resolveConnectedHostDialEnabled(options.configManager);
  const configuredModel = options.modelInUse?.registryKey ?? readConfigString(options.configManager, 'provider.model');
  const activeReady = options.activeModelReady === undefined ? 'auto' : options.activeModelReady ? '1' : '0';
  return [
    options.homeDirectory,
    options.workingDirectory,
    identity.baseUrl,
    identity.tokenPath,
    identity.tokenPresent ? '1' : '0',
    dialEnabled ? '1' : '0',
    configuredModel,
    activeReady,
  ].join('\u0000');
}

function readConfigString(config: PreflightConfigReader, key: string): string {
  try {
    const value = config.get(key as Parameters<ConfigManager['get']>[0]);
    return typeof value === 'string' ? value.trim() : '';
  } catch {
    return '';
  }
}

function readConfigBoolean(config: PreflightConfigReader, key: string, fallback = false): boolean {
  try {
    const value = config.get(key as Parameters<ConfigManager['get']>[0]);
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase();
      if (normalized === 'true') return true;
      if (normalized === 'false') return false;
    }
    return fallback;
  } catch {
    return fallback;
  }
}

function readConfigStringList(config: PreflightConfigReader, key: string): readonly string[] {
  try {
    const value = config.get(key as Parameters<ConfigManager['get']>[0]);
    if (!Array.isArray(value)) return [];
    return value
      .filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      .map((entry) => entry.trim());
  } catch {
    return [];
  }
}

async function fetchJsonWithTimeout(
  url: string,
  token: string | null,
  timeoutMs: number,
  fetchImpl: PreflightFetchLike,
): Promise<{ readonly ok: boolean; readonly status: number; readonly body: unknown }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(url, {
      ...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
      redirect: 'error',
      signal: controller.signal,
    });
    const text = await response.text();
    let body: unknown = text;
    if (text.trim().length > 0) {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        body = text;
      }
    }
    return { ok: response.ok, status: response.status, body };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Peek at the last cached connected-host + Agent Knowledge probe, if still fresh.
 */
export function peekConnectedHostKnowledgeProbe(
  options: Pick<ConnectedHostKnowledgeProbeOptions, 'configManager' | 'homeDirectory' | 'freshMs'>,
  now: () => number = Date.now,
): ConnectedHostKnowledgeProbe | null {
  const { baseUrl, tokenPath, tokenPresent } = resolveHostProbeIdentity(options.configManager, options.homeDirectory);
  const entry = hostProbeCache.get(hostProbeKey(baseUrl, tokenPath, tokenPresent));
  if (!entry?.value) return null;
  const freshMs = options.freshMs ?? DEFAULT_FRESH_MS;
  return now() - entry.capturedAt <= freshMs ? entry.value : null;
}

/**
 * Deduplicated, bounded connected-host `/status` + `/api/goodvibes-agent/knowledge/status`
 * probe shared across `inspectCliExternalRuntime`, `runAgentSetupPreflight`, and startup.
 */
export async function probeConnectedHostAndKnowledge(
  options: ConnectedHostKnowledgeProbeOptions,
): Promise<ConnectedHostKnowledgeProbe> {
  const {
    baseUrl,
    refusal,
    tokenPath,
    effectiveToken,
    tokenPresent,
    tokenSource,
  } = resolveHostProbeIdentity(options.configManager, options.homeDirectory);
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const freshMs = options.freshMs ?? DEFAULT_FRESH_MS;
  const key = hostProbeKey(baseUrl, tokenPath, tokenPresent);

  if (options.force !== true) {
    const existing = hostProbeCache.get(key);
    if (existing?.pending) return existing.pending;
    if (existing?.value && Date.now() - existing.capturedAt <= freshMs) {
      return existing.value;
    }
  }

  const runProbe = async (): Promise<ConnectedHostKnowledgeProbe> => {
    const checkedAt = Date.now();
    if (refusal) {
      return {
        baseUrl,
        statusCode: null,
        reachable: false,
        compatible: false,
        operatorToken: { present: tokenPresent, path: tokenPath, source: tokenSource },
        agentKnowledge: {
          route: AGENT_KNOWLEDGE_STATUS_ROUTE,
          ready: false,
          kind: 'connected_host_unavailable',
          statusCode: null,
          probed: false,
        },
        error: refusal,
        checkedAt,
      };
    }

    const fetchImpl: PreflightFetchLike = options.fetchImpl ?? ((input, init) => fetch(input, init));
    try {
      const status = await fetchJsonWithTimeout(`${baseUrl}/status`, effectiveToken, timeoutMs, fetchImpl);
      if (!status.ok) {
        return {
          baseUrl,
          statusCode: status.status,
          reachable: true,
          compatible: false,
          operatorToken: { present: tokenPresent, path: tokenPath, source: tokenSource },
          agentKnowledge: {
            route: AGENT_KNOWLEDGE_STATUS_ROUTE,
            ready: false,
            kind: status.status === 401 || status.status === 403 ? 'auth_required' : 'connected_host_unavailable',
            statusCode: status.status,
            probed: false,
          },
          error: typeof status.body === 'string' && status.body.trim().length > 0 ? status.body.trim() : `HTTP ${status.status}`,
          checkedAt: Date.now(),
        };
      }

      if (!effectiveToken) {
        return {
          baseUrl,
          statusCode: status.status,
          reachable: true,
          compatible: false,
          operatorToken: { present: false, path: tokenPath, source: null },
          agentKnowledge: {
            route: AGENT_KNOWLEDGE_STATUS_ROUTE,
            ready: false,
            kind: 'auth_required',
            statusCode: null,
            probed: false,
          },
          error: null,
          checkedAt: Date.now(),
        };
      }

      const knowledge = await fetchJsonWithTimeout(
        `${baseUrl}${AGENT_KNOWLEDGE_STATUS_ROUTE}`,
        effectiveToken,
        timeoutMs,
        fetchImpl,
      );
      return {
        baseUrl,
        statusCode: status.status,
        reachable: true,
        compatible: knowledge.ok,
        operatorToken: { present: true, path: tokenPath, source: tokenSource },
        agentKnowledge: {
          route: AGENT_KNOWLEDGE_STATUS_ROUTE,
          ready: knowledge.ok,
          kind: knowledge.ok
            ? 'ok'
            : knowledge.status === 401 || knowledge.status === 403
              ? 'auth_required'
              : knowledge.status === 404
                ? 'connected_host_route_unavailable'
                : 'connected_host_error',
          statusCode: knowledge.status,
          probed: true,
        },
        error: knowledge.ok
          ? null
          : typeof knowledge.body === 'string' && knowledge.body.trim().length > 0
            ? knowledge.body.trim()
            : `HTTP ${knowledge.status}`,
        checkedAt: Date.now(),
      };
    } catch (error) {
      return {
        baseUrl,
        statusCode: null,
        reachable: false,
        compatible: false,
        operatorToken: { present: tokenPresent, path: tokenPath, source: tokenSource },
        agentKnowledge: {
          route: AGENT_KNOWLEDGE_STATUS_ROUTE,
          ready: false,
          kind: 'connected_host_unavailable',
          statusCode: null,
          probed: false,
        },
        error: summarizeError(error),
        checkedAt: Date.now(),
      };
    }
  };

  const entry: CachedEntry<ConnectedHostKnowledgeProbe> = { capturedAt: Date.now() };
  const pending = runProbe().then((result) => {
    entry.value = result;
    entry.capturedAt = result.checkedAt;
    entry.pending = undefined;
    return result;
  }, (error) => {
    entry.pending = undefined;
    throw error;
  });
  entry.pending = pending;
  hostProbeCache.set(key, entry);
  return pending;
}

// ---------------------------------------------------------------------------
// 1. Daemon host & 3. Agent Knowledge isolation
// ---------------------------------------------------------------------------

function readLocalDaemonServiceState(
  options: Pick<AgentSetupPreflightOptions, 'configManager' | 'workingDirectory' | 'homeDirectory' | 'serviceControl'>,
): { readonly kind: Exclude<PreflightDaemonServiceState, 'not-applicable'>; readonly serviceName: string | null } {
  try {
    const control = options.serviceControl ?? createDaemonServiceControl({
      configManager: options.configManager as ConfigManager,
      workingDirectory: options.workingDirectory,
      homeDirectory: options.homeDirectory,
    });
    const entries = control.snapshot();
    const installed = entries.filter((entry) => entry.installed);
    if (installed.length === 0) {
      const answered = entries.some((entry) => entry.platform !== 'unknown');
      return { kind: answered ? 'not-installed' : 'unknown', serviceName: null };
    }
    const running = installed.find((entry) => entry.running);
    if (running) return { kind: 'running', serviceName: running.serviceName };
    const target = installed.find((entry) => entry.startSupported) ?? installed[0]!;
    return { kind: 'installed-not-running', serviceName: target.serviceName };
  } catch {
    return { kind: 'unknown', serviceName: null };
  }
}

async function checkDaemonHostAndKnowledge(
  options: AgentSetupPreflightOptions,
): Promise<{ readonly daemonHost: DaemonHostPreflight; readonly agentKnowledge: AgentKnowledgePreflight }> {
  const dialEnabled = resolveConnectedHostDialEnabled(options.configManager);
  const { baseUrl } = resolveConnectedHostAddress(options.configManager);
  const isLocalHost = configuredDaemonIsThisMachine(options.configManager);

  if (!dialEnabled) {
    const token = readConnectedHostOperatorToken(options.homeDirectory, baseUrl);
    return {
      daemonHost: {
        status: 'disabled',
        state: 'disabled',
        baseUrl,
        isLocalHost,
        reachable: false,
        statusCode: null,
        serviceState: 'not-applicable',
        serviceName: null,
        tokenPresent: Boolean(token.token),
        tokenPath: token.path,
        tokenSource: null,
        summary: 'Connected daemon host dialing is off (daemon.connectedHost.enabled=false).',
      },
      agentKnowledge: {
        status: 'disabled',
        route: AGENT_KNOWLEDGE_STATUS_ROUTE,
        isolated: false,
        ready: false,
        probed: false,
        kind: 'disabled',
        statusCode: null,
        summary: 'Agent Knowledge is off while connected-host dialing is disabled.',
      },
    };
  }

  const probe = await probeConnectedHostAndKnowledge({
    configManager: options.configManager,
    homeDirectory: options.homeDirectory,
    timeoutMs: options.timeoutMs,
    fetchImpl: options.fetchImpl,
    freshMs: options.freshMs,
    force: options.force,
  });

  let daemonHost: DaemonHostPreflight;
  if (!probe.reachable) {
    const service = isLocalHost
      ? readLocalDaemonServiceState(options)
      : { kind: 'not-applicable' as const, serviceName: null };

    if (service.kind === 'installed-not-running') {
      const fix = 'goodvibes-daemon start-service';
      daemonHost = {
        status: 'degraded',
        state: 'stopped-but-installed',
        baseUrl: probe.baseUrl,
        isLocalHost,
        reachable: false,
        statusCode: probe.statusCode,
        serviceState: service.kind,
        serviceName: service.serviceName,
        tokenPresent: probe.operatorToken.present,
        tokenPath: probe.operatorToken.path,
        tokenSource: probe.operatorToken.source,
        summary: `Local daemon service${service.serviceName ? ` (${service.serviceName})` : ''} is installed but stopped at ${probe.baseUrl}.`,
        shortestFix: fix,
        ...(probe.error ? { error: probe.error } : {}),
      };
    } else {
      const fix = isLocalHost
        ? 'goodvibes-daemon serve (or goodvibes-daemon install-service)'
        : 'Start goodvibes-daemon on the connected host or update daemon.connectedHost.url';
      daemonHost = {
        status: 'degraded',
        state: 'unreachable',
        baseUrl: probe.baseUrl,
        isLocalHost,
        reachable: false,
        statusCode: probe.statusCode,
        serviceState: service.kind,
        serviceName: service.serviceName,
        tokenPresent: probe.operatorToken.present,
        tokenPath: probe.operatorToken.path,
        tokenSource: probe.operatorToken.source,
        summary: isLocalHost
          ? `Local daemon is not reachable at ${probe.baseUrl}${probe.error ? ` (${probe.error})` : ''}.`
          : `Connected daemon host is unreachable at ${probe.baseUrl}${probe.error ? ` (${probe.error})` : ''}.`,
        shortestFix: fix,
        ...(probe.error ? { error: probe.error } : {}),
      };
    }
  } else if (!probe.operatorToken.present || probe.statusCode === 401 || probe.statusCode === 403) {
    const refused = probe.operatorToken.present && (probe.statusCode === 401 || probe.statusCode === 403);
    daemonHost = {
      status: 'degraded',
      state: 'auth-required',
      baseUrl: probe.baseUrl,
      isLocalHost,
      reachable: true,
      statusCode: probe.statusCode,
      serviceState: isLocalHost ? 'running' : 'not-applicable',
      serviceName: null,
      tokenPresent: probe.operatorToken.present,
      tokenPath: probe.operatorToken.path,
      tokenSource: probe.operatorToken.source,
      summary: refused
        ? `Daemon at ${probe.baseUrl} rejected this Agent's credential (HTTP ${probe.statusCode}).`
        : `Daemon is running at ${probe.baseUrl}, but this Agent has no host credential yet.`,
      shortestFix: 'goodvibes-agent setup pair --with-code',
      ...(probe.error ? { error: probe.error } : {}),
    };
  } else {
    daemonHost = {
      status: 'ready',
      state: 'running',
      baseUrl: probe.baseUrl,
      isLocalHost,
      reachable: true,
      statusCode: probe.statusCode,
      serviceState: isLocalHost ? 'running' : 'not-applicable',
      serviceName: null,
      tokenPresent: probe.operatorToken.present,
      tokenPath: probe.operatorToken.path,
      tokenSource: probe.operatorToken.source,
      summary: `Daemon running at ${probe.baseUrl}${probe.operatorToken.source ? ` (${probe.operatorToken.source} auth)` : ''}.`,
    };
  }

  let agentKnowledge: AgentKnowledgePreflight;
  if (daemonHost.state !== 'running') {
    agentKnowledge = {
      status: 'degraded',
      route: AGENT_KNOWLEDGE_STATUS_ROUTE,
      isolated: false,
      ready: false,
      probed: false,
      kind: probe.agentKnowledge.kind,
      statusCode: probe.agentKnowledge.statusCode,
      summary: daemonHost.state === 'auth-required'
        ? 'Not checked: pair this Agent with the daemon to verify isolated Agent Knowledge (/api/goodvibes-agent/knowledge/*).'
        : 'Not checked: isolated Agent Knowledge (/api/goodvibes-agent/knowledge/*) requires the connected daemon host.',
    };
  } else if (probe.agentKnowledge.ready) {
    agentKnowledge = {
      status: 'ready',
      route: AGENT_KNOWLEDGE_STATUS_ROUTE,
      isolated: true,
      ready: true,
      probed: true,
      kind: 'ok',
      statusCode: probe.agentKnowledge.statusCode,
      summary: 'Isolated Agent Knowledge route (/api/goodvibes-agent/knowledge/*) is ready.',
    };
  } else {
    const detail = probe.agentKnowledge.kind === 'connected_host_route_unavailable'
      ? 'daemon does not serve /api/goodvibes-agent/knowledge/status (older or incompatible host)'
      : probe.agentKnowledge.kind === 'auth_required'
        ? 'daemon rejected credential on /api/goodvibes-agent/knowledge/status'
        : `status HTTP ${probe.agentKnowledge.statusCode ?? 'error'}`;
    agentKnowledge = {
      status: 'degraded',
      route: AGENT_KNOWLEDGE_STATUS_ROUTE,
      isolated: false,
      ready: false,
      probed: probe.agentKnowledge.probed,
      kind: probe.agentKnowledge.kind,
      statusCode: probe.agentKnowledge.statusCode,
      summary: `Isolated Agent Knowledge is not ready: ${detail} (fails closed; never falls back to default knowledge).`,
    };
  }

  return { daemonHost, agentKnowledge };
}

// ---------------------------------------------------------------------------
// 2. Provider & model auth readiness
// ---------------------------------------------------------------------------

function checkProviderAndModel(options: AgentSetupPreflightOptions): ProviderModelPreflight {
  const env = options.env ?? process.env;
  const surfaceRoot = options.surfaceRoot ?? 'goodvibes-agent';
  const controlPlaneDir = options.configManager.getControlPlaneConfigDir?.()
    ?? join(options.homeDirectory, '.goodvibes', 'control-plane');
  const trustScannedServer = options.trustScannedServer ?? (() => true);

  let modelInUse: CliModelInUse | null = options.modelInUse ?? null;
  if (!modelInUse && options.configManager.getControlPlaneConfigDir) {
    try {
      modelInUse = readSavedCliModelInUse(
        options.configManager as Pick<ConfigManager, 'get' | 'getControlPlaneConfigDir'>,
        { homeDirectory: options.homeDirectory, surfaceRoot, trustScannedServer },
      );
    } catch {
      modelInUse = null;
    }
  }

  const rawModel = readConfigString(options.configManager, 'provider.model');
  const model = modelInUse?.registryKey ?? rawModel;
  const provider = modelInUse?.provider ?? (rawModel ? getProviderIdFromModel(rawModel) : '');
  const modelConfigured = model.trim().length > 0 && provider.trim().length > 0 && provider !== 'unknown';

  const configuredSet = new Set<string>(options.readyProviderIds ?? []);

  const hasNonEmptyEnv = (name: string): boolean => {
    if (!Object.hasOwn(env, name)) return false;
    const value = env[name];
    return typeof value === 'string' && value.trim().length > 0;
  };

  // 1) Builtin API-key providers present in environment
  for (const id of API_KEY_PROVIDER_IDS) {
    const vars = BUILTIN_PROVIDER_ENV_KEYS[id] ?? [];
    if (vars.some(hasNonEmptyEnv)) {
      configuredSet.add(id);
    }
  }

  const shellPaths = createShellPathService({
    workingDirectory: options.workingDirectory,
    homeDirectory: options.homeDirectory,
  });

  // 2) Active builtin OAuth/subscription sign-ins
  try {
    const subs = new SubscriptionManager(sharedSubscriptionsPath(shellPaths));
    for (const entry of listBuiltinSubscriptionProviders()) {
      if (subs.hasSignIn(entry.provider)) configuredSet.add(entry.provider);
    }
  } catch {
    // Missing or unreadable subscription store is treated as none signed in.
  }

  // 3) Custom provider files (either keyless or with their declared env key set)
  const builtin = builtinProviderNames();
  const customProviders = readCustomProviderNames(join(controlPlaneDir, 'providers'), builtin);
  for (const custom of customProviders) {
    if (!custom.apiKeyEnv || hasNonEmptyEnv(custom.apiKeyEnv)) {
      configuredSet.add(custom.name);
    }
  }

  // 4) Persisted local model servers with discovered models
  const localServerNames = new Set<string>();
  try {
    const servers = loadPersistedProviders({ homeDirectory: options.homeDirectory, surfaceRoot });
    for (const server of servers) {
      if (server.models.length > 0 && trustScannedServer(server)) {
        localServerNames.add(server.name);
        configuredSet.add(server.name);
      }
    }
  } catch {
    // Best-effort local discovery read.
  }

  let signInFacts: CliProviderSignInFacts | null = null;
  if (modelConfigured && options.configManager.getControlPlaneConfigDir) {
    try {
      signInFacts = readCliProviderSignInFacts(
        options.configManager as Pick<ConfigManager, 'get' | 'getControlPlaneConfigDir'>,
        shellPaths,
        provider,
      );
    } catch {
      signInFacts = null;
    }
  }
  const signIns = signInFacts?.signIns ?? [];
  const activeIsCustomKeyless = customProviders.some((c) => c.name === provider && !c.apiKeyEnv);
  const activeIsLocalServer = localServerNames.has(provider);

  const activeModelReady = !modelConfigured || Boolean(modelInUse?.problem)
    ? false
    : options.activeModelReady !== undefined
      ? options.activeModelReady
      : signIns.length > 0 || activeIsLocalServer || activeIsCustomKeyless || configuredSet.has(provider);

  if (activeModelReady && provider) {
    configuredSet.add(provider);
  }

  const configuredProviders = [...configuredSet].sort((a, b) => a.localeCompare(b));
  const fallbackModels = readConfigStringList(options.configManager, 'provider.fallbackModels');
  const fallbackConfigured = fallbackModels.length > 0;
  const unreadyFallbackModels = fallbackModels.filter((fallbackModel) => {
    const fbProvider = getProviderIdFromModel(fallbackModel);
    return !fbProvider || fbProvider === 'unknown' || !configuredSet.has(fbProvider);
  });
  const fallbackReady = fallbackConfigured
    ? unreadyFallbackModels.length < fallbackModels.length
    : configuredProviders.some((candidate) => candidate !== provider);

  const problem = modelInUse?.problem;
  let status: PreflightStatus;
  let summary: string;

  if (!modelConfigured) {
    status = 'missing';
    summary = 'No default provider/model selected yet.';
  } else if (problem) {
    status = 'missing';
    summary = `Configured model "${model}" cannot be used: ${problem}`;
  } else if (!activeModelReady) {
    status = 'missing';
    summary = `Active model ${model} (${provider}) has no detected API key or subscription sign-in.`;
  } else if (fallbackConfigured && unreadyFallbackModels.length > 0) {
    status = 'degraded';
    summary = `Active model ${model} ready (${configuredProviders.length} provider(s) configured); ${unreadyFallbackModels.length}/${fallbackModels.length} fallback model(s) lack auth (${unreadyFallbackModels.join(', ')}).`;
  } else {
    status = 'ready';
    const fallbackNote = fallbackConfigured
      ? `${fallbackModels.length} fallback model(s) ready`
      : fallbackReady
        ? `${configuredProviders.length - 1} backup provider(s) available`
        : 'no fallback model configured';
    summary = `Active model ${model} ready (${configuredProviders.length} provider(s) configured; ${fallbackNote}).`;
  }

  return {
    status,
    provider: provider || 'unknown',
    model: model || 'unknown',
    modelConfigured,
    activeModelReady,
    signIns,
    configuredProviders,
    fallbackConfigured,
    fallbackReady,
    fallbackModels,
    unreadyFallbackModels,
    ...(problem ? { problem } : {}),
    summary,
  };
}

// ---------------------------------------------------------------------------
// 4. Configured channels / surfaces readiness
// ---------------------------------------------------------------------------

interface ChannelPreflightSpec {
  readonly id: string;
  readonly label: string;
  readonly enabledKey: string;
  readonly requiredKeys: readonly string[];
  readonly requiredKeyGroups?: readonly (readonly string[])[] | undefined;
  readonly defaultTransport: 'webhook' | 'polling' | 'bridge' | 'direct';
}

const CHANNEL_PREFLIGHT_SPECS: readonly ChannelPreflightSpec[] = [
  { id: 'slack', label: 'Slack', enabledKey: 'surfaces.slack.enabled', requiredKeys: ['surfaces.slack.botToken', 'surfaces.slack.signingSecret'], defaultTransport: 'webhook' },
  { id: 'discord', label: 'Discord', enabledKey: 'surfaces.discord.enabled', requiredKeys: ['surfaces.discord.botToken', 'surfaces.discord.publicKey', 'surfaces.discord.applicationId'], defaultTransport: 'webhook' },
  { id: 'telegram', label: 'Telegram', enabledKey: 'surfaces.telegram.enabled', requiredKeys: ['surfaces.telegram.botToken'], defaultTransport: 'webhook' },
  { id: 'ntfy', label: 'ntfy', enabledKey: 'surfaces.ntfy.enabled', requiredKeys: ['surfaces.ntfy.baseUrl', 'surfaces.ntfy.chatTopic', 'surfaces.ntfy.agentTopic'], defaultTransport: 'polling' },
  { id: 'googleChat', label: 'Google Chat', enabledKey: 'surfaces.googleChat.enabled', requiredKeys: ['surfaces.googleChat.webhookUrl', 'surfaces.googleChat.verificationToken'], defaultTransport: 'webhook' },
  { id: 'signal', label: 'Signal', enabledKey: 'surfaces.signal.enabled', requiredKeys: ['surfaces.signal.bridgeUrl', 'surfaces.signal.account'], defaultTransport: 'bridge' },
  { id: 'whatsapp', label: 'WhatsApp', enabledKey: 'surfaces.whatsapp.enabled', requiredKeys: ['surfaces.whatsapp.accessToken', 'surfaces.whatsapp.verifyToken', 'surfaces.whatsapp.phoneNumberId'], defaultTransport: 'webhook' },
  {
    id: 'telephony',
    label: 'Telephony',
    enabledKey: 'surfaces.telephony.enabled',
    requiredKeys: [],
    requiredKeyGroups: [
      ['surfaces.telephony.bridgeUrl'],
      ['surfaces.telephony.accountSid', 'surfaces.telephony.authToken', 'surfaces.telephony.fromNumber'],
    ],
    defaultTransport: 'bridge',
  },
  { id: 'imessage', label: 'iMessage', enabledKey: 'surfaces.imessage.enabled', requiredKeys: ['surfaces.imessage.bridgeUrl', 'surfaces.imessage.account'], defaultTransport: 'bridge' },
  { id: 'bluebubbles', label: 'BlueBubbles', enabledKey: 'surfaces.bluebubbles.enabled', requiredKeys: ['surfaces.bluebubbles.serverUrl', 'surfaces.bluebubbles.password'], defaultTransport: 'bridge' },
  { id: 'msteams', label: 'Microsoft Teams', enabledKey: 'surfaces.msteams.enabled', requiredKeys: ['surfaces.msteams.appId', 'surfaces.msteams.appPassword'], defaultTransport: 'webhook' },
  { id: 'mattermost', label: 'Mattermost', enabledKey: 'surfaces.mattermost.enabled', requiredKeys: ['surfaces.mattermost.baseUrl', 'surfaces.mattermost.botToken'], defaultTransport: 'direct' },
  { id: 'matrix', label: 'Matrix', enabledKey: 'surfaces.matrix.enabled', requiredKeys: ['surfaces.matrix.homeserverUrl', 'surfaces.matrix.accessToken'], defaultTransport: 'polling' },
  { id: 'webhook', label: 'Webhook', enabledKey: 'surfaces.webhook.enabled', requiredKeys: ['surfaces.webhook.defaultTarget'], defaultTransport: 'webhook' },
];

function hasConfigValue(config: PreflightConfigReader, key: string): boolean {
  const value = config.get(key as Parameters<ConfigManager['get']>[0]);
  if (typeof value === 'string') return value.trim().length > 0;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'boolean') return value;
  return value !== null && value !== undefined;
}

function missingBestGroupKeys(config: PreflightConfigReader, groups: readonly (readonly string[])[]): readonly string[] {
  if (groups.length === 0) return [];
  const missingByGroup = groups.map((group) => group.filter((key) => !hasConfigValue(config, key)));
  if (missingByGroup.some((missing) => missing.length === 0)) return [];
  return missingByGroup.reduce((best, curr) => (curr.length < best.length ? curr : best), missingByGroup[0] ?? []);
}

function checkChannels(config: PreflightConfigReader): ChannelsPreflight {
  const webhookListenerEnabled = readConfigBoolean(config, 'danger.httpListener', false);
  const items: ChannelPreflightItem[] = [];

  for (const spec of CHANNEL_PREFLIGHT_SPECS) {
    try {
      const enabled = readConfigBoolean(config, spec.enabledKey, false);
      const transportMode: ChannelPreflightItem['transportMode'] = spec.id === 'telegram'
        ? (readConfigString(config, 'surfaces.telegram.mode').toLowerCase() === 'polling' ? 'polling' : 'webhook')
        : spec.defaultTransport;

      if (!enabled) {
        items.push({
          id: spec.id,
          label: spec.label,
          enabled: false,
          ready: false,
          setupState: 'disabled',
          transportMode,
          missingRequiredKeys: [],
        });
        continue;
      }

      const missingRequiredKeys = [
        ...spec.requiredKeys.filter((key) => !hasConfigValue(config, key)),
        ...missingBestGroupKeys(config, spec.requiredKeyGroups ?? []),
      ];

      if (missingRequiredKeys.length > 0) {
        items.push({
          id: spec.id,
          label: spec.label,
          enabled: true,
          ready: false,
          setupState: 'needs-config',
          transportMode,
          missingRequiredKeys,
          issue: `missing ${missingRequiredKeys.join(', ')}`,
        });
        continue;
      }

      // Check webhook ingress posture for enabled inbound-webhook channels
      if (transportMode === 'webhook') {
        const missingTelegramWebhook = spec.id === 'telegram' && !hasConfigValue(config, 'surfaces.telegram.webhookUrl');
        if (missingTelegramWebhook) {
          items.push({
            id: spec.id,
            label: spec.label,
            enabled: true,
            ready: false,
            setupState: 'needs-webhook',
            transportMode,
            missingRequiredKeys: ['surfaces.telegram.webhookUrl'],
            issue: 'webhook mode selected without surfaces.telegram.webhookUrl (set it or switch surfaces.telegram.mode to polling)',
          });
          continue;
        }
        if (!webhookListenerEnabled && spec.id !== 'webhook') {
          items.push({
            id: spec.id,
            label: spec.label,
            enabled: true,
            ready: false,
            setupState: 'needs-webhook',
            transportMode,
            missingRequiredKeys: [],
            issue: 'HTTP webhook listener (danger.httpListener) is off for inbound webhook delivery',
          });
          continue;
        }
      }

      items.push({
        id: spec.id,
        label: spec.label,
        enabled: true,
        ready: true,
        setupState: 'ready',
        transportMode,
        missingRequiredKeys: [],
      });
    } catch (error) {
      items.push({
        id: spec.id,
        label: spec.label,
        enabled: false,
        ready: false,
        setupState: 'unknown',
        transportMode: spec.defaultTransport,
        missingRequiredKeys: [],
        issue: `config unreadable (${summarizeError(error)})`,
      });
    }
  }

  const enabledItems = items.filter((item) => item.enabled);
  const readyItems = enabledItems.filter((item) => item.ready);
  const degradedItems = items.filter((item) => item.setupState === 'unknown' || (item.enabled && !item.ready));

  let status: PreflightStatus;
  let summary: string;
  if (enabledItems.length === 0 && degradedItems.length === 0) {
    status = 'disabled';
    summary = 'No messaging channels enabled (optional).';
  } else if (degradedItems.length > 0) {
    status = 'degraded';
    const names = degradedItems.map((item) => `${item.label} (${item.issue ?? item.setupState})`).join('; ');
    summary = `${readyItems.length}/${enabledItems.length} enabled channel(s) ready; needs attention: ${names}.`;
  } else {
    status = 'ready';
    summary = `${readyItems.length} enabled channel(s) ready (${readyItems.map((item) => item.label).join(', ')}).`;
  }

  return {
    status,
    totalCount: items.length,
    enabledCount: enabledItems.length,
    readyCount: readyItems.length,
    degradedCount: degradedItems.length,
    webhookListenerEnabled,
    items,
    summary,
  };
}

// ---------------------------------------------------------------------------
// 5. Voice / audio readiness
// ---------------------------------------------------------------------------

interface CloudVoiceSpec {
  readonly id: string;
  readonly catalogKey: string;
  readonly stt: boolean;
  readonly tts: boolean;
}

const CLOUD_VOICE_SPECS: readonly CloudVoiceSpec[] = [
  { id: 'openai', catalogKey: 'openai', stt: true, tts: true },
  { id: 'deepgram', catalogKey: 'deepgram', stt: true, tts: false },
  { id: 'elevenlabs', catalogKey: 'elevenlabs', stt: true, tts: true },
  { id: 'google', catalogKey: 'gemini', stt: true, tts: true },
  { id: 'vydra', catalogKey: 'vydra', stt: false, tts: true },
];

function readLocalVoiceSafe(options: AgentSetupPreflightOptions): VoiceRuntimeStatus {
  if (options.readLocalVoiceStatus) return options.readLocalVoiceStatus();
  try {
    const managedRoot = resolveManagedVoiceRoot(options.homeDirectory);
    return localVoiceRuntimeStatus({ managedRoot });
  } catch {
    return {
      platform: null,
      state: 'not-provisioned',
      tts: { engine: 'piper', binaryPresent: false, voicePresent: false, binaryPath: '', modelPath: '' },
      stt: { engine: 'whisper-cpp', supported: false, state: 'not-provisioned', binaryPresent: false, modelPresent: false, binaryPath: '', modelPath: '' },
      offerBytes: null,
    };
  }
}

function checkVoice(options: AgentSetupPreflightOptions): VoicePreflight {
  const env = options.env ?? process.env;
  const config = options.configManager;
  const voiceEnabledFlag = readConfigBoolean(config, 'ui.voiceEnabled', false);
  const wakeEnabledFlag = readConfigBoolean(config, 'voice.wake.enabled', false);
  const rawTtsProvider = readConfigString(config, 'tts.provider');
  // `tts.provider` has a schema default (`elevenlabs`) even when voice has never been enabled;
  // treat it as an active selection only when explicitly set or when voice output is turned on.
  const ttsProviderExplicit = config.isExplicitlySet?.('tts.provider') === true;
  const selectedTtsProvider = rawTtsProvider && (ttsProviderExplicit || voiceEnabledFlag) ? rawTtsProvider : null;

  const customTtsBinary = readConfigString(config, 'voice.local.ttsBinary');
  const customTtsModel = readConfigString(config, 'voice.local.ttsModelPath');
  const customSttBinary = readConfigString(config, 'voice.local.sttBinary');
  const customSttModel = readConfigString(config, 'voice.local.sttModelPath');
  const customTtsEngine = readConfigString(config, 'voice.local.ttsEngine');
  const customSttEngine = readConfigString(config, 'voice.local.sttEngine');

  const customTtsConfigured = Boolean(customTtsEngine || customTtsBinary || customTtsModel);
  const customSttConfigured = Boolean(customSttEngine || customSttBinary || customSttModel);
  const customConfigured = customTtsConfigured || customSttConfigured;
  const customTtsReady = Boolean(customTtsBinary && customTtsModel && existsSync(customTtsBinary) && existsSync(customTtsModel));
  const customSttReady = Boolean(customSttBinary && customSttModel && existsSync(customSttBinary) && existsSync(customSttModel));

  const managed = readLocalVoiceSafe(options);
  const localTtsReady = (managed.tts.binaryPresent && managed.tts.voicePresent) || customTtsReady;
  const localSttReady = (managed.stt.binaryPresent && managed.stt.modelPresent) || customSttReady;

  const configuredCloud = CLOUD_VOICE_SPECS.filter((spec) =>
    (BUILTIN_PROVIDER_ENV_KEYS[spec.catalogKey] ?? []).some((name) => {
      if (!Object.hasOwn(env, name)) return false;
      const value = env[name];
      return typeof value === 'string' && value.trim().length > 0;
    }),
  );
  const cloudProviders = configuredCloud.map((spec) => spec.id);
  const cloudSttReady = configuredCloud.some((spec) => spec.stt);
  const cloudTtsReady = configuredCloud.some((spec) => spec.tts) || selectedTtsProvider === 'microsoft';

  const selectedTtsReady = selectedTtsProvider === null
    ? localTtsReady || cloudTtsReady
    : selectedTtsProvider === 'local'
      ? localTtsReady
      : selectedTtsProvider === 'microsoft'
        ? true
        : cloudProviders.includes(selectedTtsProvider);

  const enabled = voiceEnabledFlag || wakeEnabledFlag || selectedTtsProvider !== null || customConfigured;
  const localPartial = managed.state === 'partial' || managed.stt.state === 'partial';
  const anySttReady = localSttReady || cloudSttReady;
  const anyTtsReady = localTtsReady || cloudTtsReady;

  let status: PreflightStatus;
  let summary: string;

  if (localPartial) {
    status = 'degraded';
    summary = `Local voice runtime is partially installed (Piper TTS ${localTtsReady ? 'ready' : 'incomplete'}, Whisper STT ${localSttReady ? 'ready' : managed.stt.state}).`;
  } else if (enabled && (!selectedTtsReady || (wakeEnabledFlag && !anySttReady) || (customTtsConfigured && !customTtsReady) || (customSttConfigured && !customSttReady))) {
    status = 'degraded';
    const reasons: string[] = [];
    if (selectedTtsProvider && !selectedTtsReady) reasons.push(`selected TTS provider "${selectedTtsProvider}" is not configured`);
    else if (voiceEnabledFlag && !anyTtsReady) reasons.push('no local Piper or cloud TTS provider is ready');
    if (wakeEnabledFlag && !anySttReady) reasons.push('wake word is on but no local Whisper or cloud STT provider is ready');
    if (customTtsConfigured && !customTtsReady) reasons.push('custom voice.local.tts* paths are missing on disk');
    if (customSttConfigured && !customSttReady) reasons.push('custom voice.local.stt* paths are missing on disk');
    summary = `Voice is enabled but incomplete: ${reasons.join('; ')}.`;
  } else if (localTtsReady || localSttReady || cloudProviders.length > 0 || selectedTtsProvider === 'microsoft') {
    status = 'ready';
    const parts: string[] = [];
    if (localTtsReady || localSttReady) {
      parts.push(`local (${[localTtsReady ? 'Piper TTS' : '', localSttReady ? 'Whisper STT' : ''].filter(Boolean).join(' + ')})`);
    }
    if (cloudProviders.length > 0 || selectedTtsProvider === 'microsoft') {
      const names = [...cloudProviders, ...(selectedTtsProvider === 'microsoft' ? ['microsoft'] : [])];
      parts.push(`cloud (${names.join(', ')})`);
    }
    summary = `Voice ready: ${parts.join('; ')}.`;
  } else {
    status = 'disabled';
    summary = 'Voice is off (optional; local Piper/Whisper not installed, no cloud voice keys set).';
  }

  return {
    status,
    enabled,
    local: {
      state: managed.state,
      ttsReady: localTtsReady,
      sttReady: localSttReady,
      sttSupported: managed.stt.supported,
      customConfigured,
    },
    cloud: {
      configuredProviders: cloudProviders,
      sttReady: cloudSttReady,
      ttsReady: cloudTtsReady,
      selectedTtsProvider,
      selectedTtsReady,
    },
    summary,
  };
}

// ---------------------------------------------------------------------------
// Actionable next steps (never nagging on disabled optional features)
// ---------------------------------------------------------------------------

function buildNextSteps(report: {
  readonly daemonHost: DaemonHostPreflight;
  readonly providerModel: ProviderModelPreflight;
  readonly agentKnowledge: AgentKnowledgePreflight;
  readonly channels: ChannelsPreflight;
  readonly voice: VoicePreflight;
}): readonly PreflightNextStep[] {
  const steps: PreflightNextStep[] = [];

  // Provider & model
  if (report.providerModel.status === 'missing') {
    if (!report.providerModel.modelConfigured || report.providerModel.problem) {
      steps.push({
        area: 'provider-model',
        severity: 'required',
        summary: 'Choose a default provider and model.',
        setupTopic: 'model',
        cliCommand: 'goodvibes-agent models',
      });
    } else {
      steps.push({
        area: 'provider-model',
        severity: 'required',
        summary: `Sign in or store an API key for ${report.providerModel.provider}.`,
        setupTopic: 'sign-in',
        cliCommand: 'goodvibes-agent providers',
      });
    }
  } else if (report.providerModel.status === 'degraded') {
    steps.push({
      area: 'provider-model',
      severity: 'recommended',
      summary: `Add credentials for fallback model(s): ${report.providerModel.unreadyFallbackModels.join(', ')}.`,
      setupTopic: 'sign-in',
      cliCommand: 'goodvibes-agent providers',
    });
  }

  // Connected daemon host
  if (report.daemonHost.status === 'degraded') {
    if (report.daemonHost.state === 'stopped-but-installed') {
      steps.push({
        area: 'daemon-host',
        severity: 'recommended',
        summary: 'Start the installed local GoodVibes daemon service.',
        setupTopic: 'connect-daemon',
        cliCommand: report.daemonHost.shortestFix ?? 'goodvibes-daemon start-service',
      });
    } else if (report.daemonHost.state === 'auth-required') {
      steps.push({
        area: 'daemon-host',
        severity: 'recommended',
        summary: 'Pair this Agent with the connected GoodVibes daemon.',
        setupTopic: 'pair',
        cliCommand: 'goodvibes-agent setup pair --with-code',
      });
    } else {
      steps.push({
        area: 'daemon-host',
        severity: 'recommended',
        summary: report.daemonHost.isLocalHost
          ? 'Start the local GoodVibes daemon to enable host features (schedules, channels, Agent Knowledge).'
          : 'Verify daemon.connectedHost.url and ensure goodvibes-daemon is running on the host.',
        setupTopic: 'connect-daemon',
        ...(report.daemonHost.isLocalHost ? { cliCommand: 'goodvibes-daemon serve' } : {}),
      });
    }
  }

  // Agent Knowledge isolation (only emit its own next step when daemon host is running;
  // when daemon host is down or unauthenticated, the daemon-host step above already covers it)
  if (report.daemonHost.state === 'running' && report.agentKnowledge.status === 'degraded') {
    steps.push({
      area: 'agent-knowledge',
      severity: 'recommended',
      summary: 'Update or verify the connected host so /api/goodvibes-agent/knowledge/* is compatible.',
      cliCommand: 'goodvibes-agent compat',
    });
  }

  // Channels (only when enabled channels have issues; disabled channels never nag)
  if (report.channels.status === 'degraded') {
    const needsWebhookListener = report.channels.items.some(
      (item) => item.enabled && item.setupState === 'needs-webhook' && !report.channels.webhookListenerEnabled,
    );
    const needsChannelConfig = report.channels.items.some(
      (item) => item.setupState === 'needs-config' || item.setupState === 'unknown'
        || (item.id === 'telegram' && item.setupState === 'needs-webhook'),
    );
    if (needsChannelConfig) {
      steps.push({
        area: 'channels',
        severity: 'recommended',
        summary: 'Complete missing credentials/settings for enabled messaging channels.',
        setupTopic: 'chat-apps',
      });
    }
    if (needsWebhookListener) {
      steps.push({
        area: 'channels',
        severity: 'recommended',
        summary: 'Enable the HTTP webhook listener (danger.httpListener) for enabled webhook channels.',
        setupTopic: 'webhooks',
      });
    }
  }

  // Voice (only when enabled or partially installed; disabled voice never nags)
  if (report.voice.status === 'degraded') {
    steps.push({
      area: 'voice',
      severity: 'recommended',
      summary: report.voice.local.state === 'partial'
        ? 'Finish installing the local Piper/Whisper voice runtime.'
        : 'Install local voice (Piper/Whisper) or configure a cloud STT/TTS provider.',
      setupTopic: 'devices-voice',
      cliCommand: 'goodvibes-agent do voice.setup',
    });
  }

  return steps;
}

/**
 * Peek at the last cached unified preflight report without triggering any probe.
 */
export function peekAgentSetupPreflight(
  options: Pick<
    AgentSetupPreflightOptions,
    'configManager' | 'workingDirectory' | 'homeDirectory' | 'freshMs' | 'now' | 'modelInUse' | 'activeModelReady'
  >,
): AgentSetupPreflightReport | null {
  const entry = preflightCache.get(preflightKey(options));
  if (!entry?.value) return null;
  const freshMs = options.freshMs ?? DEFAULT_FRESH_MS;
  const now = options.now ?? Date.now;
  return now() - entry.capturedAt <= freshMs ? entry.value : null;
}

/**
 * Run the unified, fast, non-mutating Agent setup preflight check.
 * Coalesces concurrent calls and reuses fresh cached results unless `force: true`.
 */
export async function runAgentSetupPreflight(
  options: AgentSetupPreflightOptions,
): Promise<AgentSetupPreflightReport> {
  const now = options.now ?? Date.now;
  const freshMs = options.freshMs ?? DEFAULT_FRESH_MS;
  const key = preflightKey(options);

  if (options.force !== true) {
    const existing = preflightCache.get(key);
    if (existing?.pending) return existing.pending;
    if (existing?.value && now() - existing.capturedAt <= freshMs) {
      return existing.value;
    }
  }

  const compute = async (): Promise<AgentSetupPreflightReport> => {
    const [{ daemonHost, agentKnowledge }, providerModel, channels, voice] = await Promise.all([
      checkDaemonHostAndKnowledge(options),
      Promise.resolve(checkProviderAndModel(options)),
      Promise.resolve(checkChannels(options.configManager)),
      Promise.resolve(checkVoice(options)),
    ]);

    const nextSteps = buildNextSteps({ daemonHost, providerModel, agentKnowledge, channels, voice });
    const statuses: readonly PreflightStatus[] = [
      daemonHost.status,
      providerModel.status,
      agentKnowledge.status,
      channels.status,
      voice.status,
    ];
    const overall: AgentSetupPreflightReport['overall'] = statuses.includes('missing')
      ? 'setup-required'
      : statuses.includes('degraded')
        ? 'needs-attention'
        : 'ready';

    return {
      capturedAt: now(),
      overall,
      daemonHost,
      providerModel,
      agentKnowledge,
      channels,
      voice,
      nextSteps,
    };
  };

  const entry: CachedEntry<AgentSetupPreflightReport> = { capturedAt: now() };
  const pending = compute().then((report) => {
    entry.value = report;
    entry.capturedAt = report.capturedAt;
    entry.pending = undefined;
    return report;
  }, (error) => {
    entry.pending = undefined;
    throw error;
  });
  entry.pending = pending;
  preflightCache.set(key, entry);
  return pending;
}

// ---------------------------------------------------------------------------
// Presentation helpers (CLI & System -> Setup readiness overview)
// ---------------------------------------------------------------------------

const STATUS_BADGE: Readonly<Record<PreflightStatus, string>> = {
  ready: 'ready',
  degraded: 'degraded',
  missing: 'missing',
  disabled: 'disabled',
};

/** Short headline + right badge for the Setup list's top readiness overview row. */
export function summarizePreflightHeadline(report: AgentSetupPreflightReport): {
  readonly right: string;
  readonly mark: 'ok' | 'paused' | 'attention';
  readonly note: string;
} {
  const issues: string[] = [];
  if (report.providerModel.status === 'missing' || report.providerModel.status === 'degraded') issues.push('model/auth');
  if (report.daemonHost.status === 'degraded') issues.push('daemon host');
  if (report.daemonHost.state === 'running' && report.agentKnowledge.status === 'degraded') issues.push('Agent Knowledge');
  if (report.channels.status === 'degraded') issues.push('channels');
  if (report.voice.status === 'degraded') issues.push('voice');

  if (report.overall === 'ready') {
    return {
      right: 'ready',
      mark: 'ok',
      note: `${report.providerModel.model} ready; daemon ${report.daemonHost.state}`,
    };
  }
  if (report.overall === 'setup-required') {
    return {
      right: 'setup needed',
      mark: 'attention',
      note: `Needs setup: ${issues.join(', ') || 'provider and model'}`,
    };
  }
  return {
    right: `${issues.length || 1} degraded`,
    mark: 'attention',
    note: `Needs attention: ${issues.join(', ')}`,
  };
}

/** Format one actionable next step with its exact setup topic and/or CLI command. */
function formatNextStepLine(step: PreflightNextStep): string {
  const actions: string[] = [];
  if (step.setupTopic) actions.push(`setup topic: ${step.setupTopic}`);
  if (step.cliCommand) actions.push(`run: ${step.cliCommand}`);
  return `  - [${step.severity}] ${step.summary}${actions.length > 0 ? ` (${actions.join(' · ')})` : ''}`;
}

/** Concise multi-line detail string for the Setup tab's top readiness overview row. */
export function formatPreflightOverviewForSetupPlace(report: AgentSetupPreflightReport): string {
  const lines = [
    `Daemon host [${STATUS_BADGE[report.daemonHost.status]}]: ${report.daemonHost.summary}`,
    `Provider & model [${STATUS_BADGE[report.providerModel.status]}]: ${report.providerModel.summary}`,
    `Agent Knowledge [${STATUS_BADGE[report.agentKnowledge.status]}]: ${report.agentKnowledge.summary}`,
    `Channels [${STATUS_BADGE[report.channels.status]}]: ${report.channels.summary}`,
    `Voice [${STATUS_BADGE[report.voice.status]}]: ${report.voice.summary}`,
  ];
  if (report.nextSteps.length > 0) {
    lines.push('Next steps:');
    for (const step of report.nextSteps) {
      lines.push(formatNextStepLine(step));
    }
  } else {
    lines.push('Press Enter to run a fresh preflight check.');
  }
  return lines.join('\n');
}

/** Plain-text CLI formatter for `goodvibes-agent setup preflight` and `setup status`. */
export function formatAgentSetupPreflight(report: AgentSetupPreflightReport): string {
  const overallLabel = report.overall === 'ready'
    ? 'ready'
    : report.overall === 'setup-required'
      ? 'setup required'
      : 'needs attention';
  const lines = [
    `GoodVibes Agent setup preflight (${overallLabel})`,
    `  daemon host       [${STATUS_BADGE[report.daemonHost.status]}] ${report.daemonHost.summary}`,
    ...(report.daemonHost.shortestFix ? [`                    fix: ${report.daemonHost.shortestFix}`] : []),
    `  provider & model  [${STATUS_BADGE[report.providerModel.status]}] ${report.providerModel.summary}`,
    `  agent knowledge   [${STATUS_BADGE[report.agentKnowledge.status]}] ${report.agentKnowledge.summary}`,
    `  channels          [${STATUS_BADGE[report.channels.status]}] ${report.channels.summary}`,
    `  voice             [${STATUS_BADGE[report.voice.status]}] ${report.voice.summary}`,
  ];
  if (report.nextSteps.length > 0) {
    lines.push('', 'Next steps:');
    for (const step of report.nextSteps) {
      lines.push(formatNextStepLine(step));
    }
  }
  return lines.join('\n');
}
