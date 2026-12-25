import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { AsyncLocalStorage } from 'node:async_hooks';
import {
  METHOD_FIELD,
  unrefTimer,
  type PermissionMode,
} from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import {
  AcpAccounts,
  AcpAgentDriver,
  type AcpRunnerCeilingTask,
  type DynamicAcpLaunchOptions,
  type DynamicAcpRegistry,
} from '@goodvibes/driver-acp';
import { ClaudeCodeAgentDriver } from '@goodvibes/driver-claude-code';
import {
  accountEnv,
  DriverRegistry,
  HarnessProviderService,
  ProgramSignInNeededError,
  SteerNotPossibleError,
  SteerNotSentError,
  withAccounts,
  type AgentDriver,
  type DriverModelList,
  type ProgramAccount,
} from '@goodvibes/driver-core';
import {
  CredentialPoolManager,
  NativeAgentDriver,
  type ContextEditEntry,
  type DecisionRouterTier,
} from '@goodvibes/driver-native';
import {
  detectObservedExternalProcesses,
  FleetCoordinator,
  type FleetRemoteControlHandler,
} from '@goodvibes/fleet';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import { isAcpAgentAllowed, type ExposureTracker, type ManagedPolicy, type PolicyGate } from '@goodvibes/policy';
import { assertSafeServiceBaseUrl } from '@goodvibes/sandbox';
import type { EncryptedSecretsStore } from '@goodvibes/secrets';
import {
  createHttpEmbeddingProvider,
  HASHED_EMBEDDING_PROVIDER,
  type CodeIndexStore,
  type EmbeddingProvider,
  type ToolRegistry,
} from '@goodvibes/tools-core';
import {
  LOCAL_EMBEDDINGS_KEY_BINDING_SETTING,
  LOCAL_EMBEDDINGS_REPLICATED_SETTING,
  withKeyedLock,
} from './auth-principals.ts';
import { antigravity, claudeCode, codex, muse, openCode, type AccountDriversDeps } from './account-drivers.ts';
import type { IdleDriverSessions } from './idle-driver-sessions.ts';
import type { ProgramActivities } from './program-activity.ts';
import { DaemonAutoUpdater } from './auto-updater.ts';
import type { BootRollbackCoordinator, RollbackTargetFile } from './boot-rollback.ts';
import { createDaemonClusterBridges } from './cluster-bridges.ts';
import type {
  ActiveDriverSessionEntry,
  ActiveSubscriptionFlow,
  DaemonContext,
  DaemonLiveServices,
  DaemonOptions,
} from './daemon-context.ts';
import { ensureSessionProvenanceSchema } from './daemon-migrations.ts';
import { createDaemonHandoffV2Service } from './handoff-v2.ts';
import { ExternalProtocolsHandler } from './external-protocols.ts';
import { createDaemonOidcAuthService } from './oidc-routes.ts';
import { createDaemonExecutionRuntime, isExecutionReservedHttpPath } from './execution-runtime.ts';
export { isExecutionReservedHttpPath };
import type { DaemonPluginHost } from './plugin-loader.ts';
import type { ProgramAccounts } from './program-accounts.ts';
import { createDaemonShareAndRoomsService } from './share-and-rooms.ts';
import { programProfileId } from './turn-driver.ts';

const credentialPoolByRegistry = new WeakMap<DriverRegistry, CredentialPoolManager>();
const acpRegistryByDriverRegistry = new WeakMap<DriverRegistry, DynamicAcpRegistry>();

export function registerAcpRegistryForDriverRegistry(
  drivers: DriverRegistry,
  acpRegistry: DynamicAcpRegistry,
): void {
  acpRegistryByDriverRegistry.set(drivers, acpRegistry);
}

/** The ACP agents the user has added. */
export function acpAgentsOf(drivers: DriverRegistry): readonly { readonly id: string; readonly displayName: string }[] {
  return acpRegistryByDriverRegistry.get(drivers)?.listAgents().map(({ acpAgentId, displayName }) => ({ id: acpAgentId, displayName })) ?? [];
}

export {
  createDaemonBootTimer,
  type DaemonBootPhase,
  type DaemonBootTimer,
  type DaemonBootTiming,
} from './daemon-perf.ts';

export const DAEMON_VERSION: string = GOODVIBES_VERSION;

const POSIX_RUNTIME_SIBLINGS = ['goodvibes-daemon', 'goodvibes', 'goodvibes-agent'] as const;
const WIN32_RUNTIME_SIBLINGS = ['goodvibes-daemon.exe', 'goodvibes.exe', 'goodvibes-agent.exe'] as const;

function isRegularNonSymlinkFile(filePath: string): boolean {
  try {
    const st = lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

function resolveRuntimeBinaryPath(candidatePath: string): string {
  try {
    const st = lstatSync(candidatePath);
    if (st.isSymbolicLink()) {
      const resolved = realpathSync(candidatePath);
      if (isRegularNonSymlinkFile(resolved)) {
        return resolved;
      }
    }
  } catch {
    // Keep candidatePath unchanged if missing or inaccessible
  }
  return candidatePath;
}

function expandSiblingRuntimeTargets(primaryPath: string): readonly RollbackTargetFile[] {
  const effectivePrimary = resolveRuntimeBinaryPath(primaryPath);
  const primaryLabel = basename(effectivePrimary);
  const targets: RollbackTargetFile[] = [{ label: primaryLabel, path: effectivePrimary }];
  const lowerPrimary = primaryLabel.toLowerCase();
  const siblings = lowerPrimary.endsWith('.exe') ? WIN32_RUNTIME_SIBLINGS : POSIX_RUNTIME_SIBLINGS;
  if (!siblings.some((name) => name === lowerPrimary)) {
    return targets;
  }
  const runtimeDir = dirname(effectivePrimary);
  for (const siblingName of siblings) {
    if (siblingName === lowerPrimary) continue;
    const siblingPath = join(runtimeDir, siblingName);
    if (isRegularNonSymlinkFile(siblingPath) || isRegularNonSymlinkFile(`${siblingPath}.previous`)) {
      targets.push({ label: siblingName, path: siblingPath });
    }
  }
  return targets;
}

export function resolveDefaultRollbackTargets(options: DaemonOptions): readonly RollbackTargetFile[] | undefined {
  if (options.rollbackTargets !== undefined) return options.rollbackTargets;
  if (options.autoUpdate?.binaryPath) {
    return expandSiblingRuntimeTargets(options.autoUpdate.binaryPath);
  }
  const execBase = basename(process.execPath).toLowerCase();
  if (execBase && !execBase.startsWith('bun') && !execBase.startsWith('node')) {
    return expandSiblingRuntimeTargets(process.execPath);
  }
  return undefined;
}

/** Resolve the canonical GoodVibes v4 state directory (`GOODVIBES_HOME` or `~/.goodvibes/v4`). */
export function resolveGoodVibesV4Home(): string {
  return process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'v4');
}

/** Backwards-compatible alias for `resolveGoodVibesV4Home`. */
export const resolveGoodVibesNextHome = resolveGoodVibesV4Home;

const MIN_EXPLICIT_DAEMON_TOKEN_LENGTH = 12;

export function validateExplicitDaemonToken(raw: string): string {
  if (raw.trim() !== raw || raw.length === 0) {
    throw new Error('Invalid daemon token: token must be non-empty and must not contain leading or trailing whitespace.');
  }
  if (/[\s\p{Cc}]/u.test(raw)) {
    throw new Error('Invalid daemon token: token must not contain whitespace or control characters.');
  }
  if (raw.length < MIN_EXPLICIT_DAEMON_TOKEN_LENGTH) {
    throw new Error(`Invalid daemon token: token must be at least ${MIN_EXPLICIT_DAEMON_TOKEN_LENGTH} characters long.`);
  }
  if (new Set(raw).size < 2) {
    throw new Error('Invalid daemon token: token is too weak (repeated single character).');
  }
  return raw;
}

export function canonicalizeWorktreePath(raw: string): string {
  const resolved = resolve(raw);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export interface SubscriptionFlowTracker {
  readonly activeSubscriptionFlows: Map<string, ActiveSubscriptionFlow>;
  readonly drainingSubscriptionServers: Map<string, NonNullable<ActiveSubscriptionFlow['callbackServers']>>;
  readonly stopDrainingSubscriptionServers: (flowId: string) => void;
  readonly cleanupSubscriptionFlow: (flowId: string, opts?: { readonly graceful?: boolean | undefined }) => void;
}

export function createSubscriptionFlowTracker(): SubscriptionFlowTracker {
  const activeSubscriptionFlows = new Map<string, ActiveSubscriptionFlow>();
  const drainingSubscriptionServers = new Map<string, NonNullable<ActiveSubscriptionFlow['callbackServers']>>();

  const stopDrainingSubscriptionServers = (flowId: string): void => {
    const draining = drainingSubscriptionServers.get(flowId);
    if (!draining) return;
    drainingSubscriptionServers.delete(flowId);
    for (const srv of draining) {
      try { srv.stop(true); } catch { /* ignore */ }
    }
  };

  const cleanupSubscriptionFlow = (flowId: string, opts?: { readonly graceful?: boolean | undefined }): void => {
    const f = activeSubscriptionFlows.get(flowId);
    if (!f) {
      stopDrainingSubscriptionServers(flowId);
      return;
    }
    if (f.timeoutTimer) {
      clearTimeout(f.timeoutTimer);
      f.timeoutTimer = undefined;
    }
    if (f.callbackStopTimer) {
      clearTimeout(f.callbackStopTimer);
      f.callbackStopTimer = undefined;
    }
    if (!opts?.graceful) {
      // Stop any servers that were still waiting inside a 250ms graceful drain timer so fixed ports (e.g. 1455) never leak
      stopDrainingSubscriptionServers(flowId);
    }
    const servers = f.callbackServers;
    if (servers && servers.length > 0) {
      f.callbackServers = undefined;
      f.localCallbackListening = false;
      if (opts?.graceful) {
        drainingSubscriptionServers.set(flowId, servers);
        // Let Bun.serve finish flushing the HTTP 200/400 HTML response to the browser BEFORE closing sockets
        const drainTimer = setTimeout(() => {
          for (const srv of servers) {
            try { srv.stop(false); } catch { /* ignore */ }
          }
          const forceTimer = setTimeout(() => {
            if (drainingSubscriptionServers.get(flowId) === servers) {
              drainingSubscriptionServers.delete(flowId);
            }
            for (const srv of servers) {
              try { srv.stop(true); } catch { /* ignore */ }
            }
          }, 2_000);
          unrefTimer(forceTimer);
        }, 250);
        unrefTimer(drainTimer);
        f.callbackStopTimer = drainTimer;
      } else {
        for (const srv of servers) {
          try { srv.stop(true); } catch { /* ignore */ }
        }
      }
    }
  };

  return {
    activeSubscriptionFlows,
    drainingSubscriptionServers,
    stopDrainingSubscriptionServers,
    cleanupSubscriptionFlow,
  };
}

export const CANONICAL_EMBEDDING_PROVIDER_ORIGINS: Readonly<Record<string, string>> = {
  openai: 'https://api.openai.com',
  gemini: 'https://generativelanguage.googleapis.com',
  mistral: 'https://api.mistral.ai',
};

export const ALLOWED_REPLICATED_EMBEDDING_ORIGINS: ReadonlySet<string> = new Set<string>([
  'https://api.openai.com',
  'https://generativelanguage.googleapis.com',
  'https://api.mistral.ai',
  'http://127.0.0.1:11434',
  'http://localhost:11434',
]);

export interface DaemonEmbeddingController {
  readonly resolveEmbeddingProvider: () => EmbeddingProvider;
  readonly refreshEmbeddingProviders: () => void;
  readonly refreshEmbeddingProvidersAsync: () => Promise<void>;
}

export function createDaemonEmbeddingController(deps: {
  readonly sink: EventSink;
  readonly secrets: EncryptedSecretsStore;
  readonly live: DaemonLiveServices;
  readonly codeIndexStores: Map<string, CodeIndexStore>;
}): DaemonEmbeddingController {
  const { sink, secrets, live, codeIndexStores } = deps;

  const resolveEffectiveEmbeddingConfig = (): {
    readonly providerId: 'openai' | 'openai-compatible' | 'gemini' | 'mistral' | 'ollama';
    readonly baseUrl: string;
    readonly origin: string;
    readonly model: string;
    readonly dimensions?: number | undefined;
  } | null => {
    const rawProvider = sink.getSetting<unknown>('embeddings.provider', null);
    const rawBaseUrl = sink.getSetting<unknown>('embeddings.baseUrl', null);
    const rawModel = sink.getSetting<unknown>('embeddings.model', null);
    const rawDims = sink.getSetting<unknown>('embeddings.dimensions', null);
    const providerId =
      rawProvider === 'openai'
      || rawProvider === 'openai-compatible'
      || rawProvider === 'gemini'
      || rawProvider === 'mistral'
      || rawProvider === 'ollama'
        ? rawProvider
        : typeof rawBaseUrl === 'string' && rawBaseUrl.trim().length > 0
          ? 'openai-compatible'
          : undefined;
    const model = typeof rawModel === 'string' && rawModel.trim().length > 0 ? rawModel.trim() : undefined;
    const candidateBaseUrl =
      typeof rawBaseUrl === 'string' && rawBaseUrl.trim().length > 0
        ? rawBaseUrl.trim()
        : providerId === 'openai'
          ? 'https://api.openai.com/v1'
          : providerId === 'mistral'
            ? 'https://api.mistral.ai/v1'
            : providerId === 'gemini'
              ? 'https://generativelanguage.googleapis.com'
              : providerId === 'ollama'
                ? 'http://127.0.0.1:11434'
                : undefined;
    if (!providerId || !candidateBaseUrl || !model) {
      return null;
    }
    let safeBaseUrl: string;
    let origin: string;
    try {
      safeBaseUrl = assertSafeServiceBaseUrl(candidateBaseUrl, 'embeddings.baseUrl');
      origin = new URL(safeBaseUrl).origin;
    } catch {
      return null;
    }
    const dimensions = typeof rawDims === 'number' && Number.isInteger(rawDims) && rawDims > 0 ? rawDims : undefined;
    return { providerId, baseUrl: safeBaseUrl, origin, model, ...(dimensions !== undefined ? { dimensions } : {}) };
  };

  const buildEmbeddingProviderWithApiKey = (
    cfg: ReturnType<typeof resolveEffectiveEmbeddingConfig>,
    apiKey: string | undefined,
  ): EmbeddingProvider => {
    if (!cfg) {
      return HASHED_EMBEDDING_PROVIDER;
    }
    return createHttpEmbeddingProvider({
      id: cfg.providerId,
      baseUrl: cfg.baseUrl,
      model: cfg.model,
      ...(apiKey ? { apiKey } : {}),
      ...(cfg.dimensions !== undefined ? { dimensions: cfg.dimensions } : {}),
    });
  };

  const resolveBoundEmbeddingsApiKey = (
    cfg: NonNullable<ReturnType<typeof resolveEffectiveEmbeddingConfig>>,
    explicitKey: string | undefined,
    providerVaultKey: string | undefined,
  ): string | undefined => {
    // Never forward any API key to local Ollama endpoints.
    if (cfg.providerId === 'ollama') {
      return undefined;
    }
    const isHttps = (() => {
      try {
        return new URL(cfg.baseUrl).protocol === 'https:';
      } catch {
        return false;
      }
    })();
    const fromCluster = sink.getSetting<boolean>(LOCAL_EMBEDDINGS_REPLICATED_SETTING, false) === true;
    const allowInsecureHttp = !fromCluster
      && sink.getSetting<boolean>('embeddings.allowInsecureHttpApiKey', false) === true;

    if (explicitKey) {
      const canonicalOrigin = CANONICAL_EMBEDDING_PROVIDER_ORIGINS[cfg.providerId];
      const canonicalMatch = canonicalOrigin === undefined || cfg.origin === canonicalOrigin;
      const explicitOriginBind = sink.getSetting<unknown>('embeddings.apiKeyOrigin', null);
      const explicitProviderBind = sink.getSetting<unknown>('embeddings.apiKeyProvider', null);
      const matchesExplicitOrigin =
        typeof explicitOriginBind !== 'string' || !explicitOriginBind.trim()
          ? true
          : explicitOriginBind.trim() === cfg.origin;
      const matchesExplicitProvider =
        typeof explicitProviderBind !== 'string' || !explicitProviderBind.trim()
          ? true
          : explicitProviderBind.trim() === cfg.providerId;

      if ((isHttps || allowInsecureHttp) && canonicalMatch && matchesExplicitOrigin && matchesExplicitProvider) {
        const keyHash = createHash('sha256').update(explicitKey).digest('hex').slice(0, 16);
        const storedBinding = sink.getSetting<unknown>(LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, null);
        const binding =
          storedBinding && typeof storedBinding === 'object' && !Array.isArray(storedBinding)
            ? (storedBinding as { providerId?: unknown; origin?: unknown; keyHash?: unknown })
            : undefined;
        const bindingMatchesCurrent = Boolean(
          binding
          && binding.keyHash === keyHash
          && binding.providerId === cfg.providerId
          && binding.origin === cfg.origin,
        );
        const hasExplicitPin =
          (typeof explicitOriginBind === 'string' && explicitOriginBind.trim().length > 0)
          || (typeof explicitProviderBind === 'string' && explicitProviderBind.trim().length > 0);
        if (fromCluster) {
          // Cluster config replication may NEVER redirect EMBEDDINGS_API_KEY to a new origin/provider.
          if (bindingMatchesCurrent) {
            return explicitKey;
          }
        } else if (bindingMatchesCurrent || hasExplicitPin) {
          if (!bindingMatchesCurrent && !sink.isClosed()) {
            sink.setSetting(LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, {
              providerId: cfg.providerId,
              origin: cfg.origin,
              keyHash,
            });
          }
          return explicitKey;
        } else if (!binding || binding.keyHash !== keyHash) {
          // First local use (or newly rotated key): bind this key hash to the locally configured provider+origin.
          if (!sink.isClosed()) {
            sink.setSetting(LOCAL_EMBEDDINGS_KEY_BINDING_SETTING, {
              providerId: cfg.providerId,
              origin: cfg.origin,
              keyHash,
            });
          }
          return explicitKey;
        }
        // Existing local key hash is bound to a different provider/origin: do NOT leak it here.
      }
    }
    return providerVaultKey;
  };

  const resolveEmbeddingProvider = (): EmbeddingProvider => {
    const cfg = resolveEffectiveEmbeddingConfig();
    if (!cfg) return HASHED_EMBEDDING_PROVIDER;
    // Bind default provider API keys (OPENAI/GEMINI/MISTRAL) strictly to their canonical origins
    // and bind EMBEDDINGS_API_KEY / embeddings.apiKey strictly to its locally configured provider/origin.
    const canonicalOrigin = CANONICAL_EMBEDDING_PROVIDER_ORIGINS[cfg.providerId];
    const allowProviderVaultKey = canonicalOrigin !== undefined && cfg.origin === canonicalOrigin;
    const explicitKey =
      secrets.resolveRef('EMBEDDINGS_API_KEY')
      ?? secrets.resolveRef('embeddings.apiKey');
    const providerVaultKey =
      (allowProviderVaultKey && cfg.providerId === 'openai' ? secrets.resolveRef('OPENAI_API_KEY') : undefined)
      ?? (allowProviderVaultKey && cfg.providerId === 'gemini' ? secrets.resolveRef('GEMINI_API_KEY') : undefined)
      ?? (allowProviderVaultKey && cfg.providerId === 'mistral' ? secrets.resolveRef('MISTRAL_API_KEY') : undefined);
    const apiKey = resolveBoundEmbeddingsApiKey(cfg, explicitKey, providerVaultKey);
    return buildEmbeddingProviderWithApiKey(cfg, apiKey);
  };

  const resolveEmbeddingProviderAsync = async (): Promise<EmbeddingProvider> => {
    const cfg = resolveEffectiveEmbeddingConfig();
    if (!cfg) return HASHED_EMBEDDING_PROVIDER;
    const canonicalOrigin = CANONICAL_EMBEDDING_PROVIDER_ORIGINS[cfg.providerId];
    const allowProviderVaultKey = canonicalOrigin !== undefined && cfg.origin === canonicalOrigin;
    const explicitKey =
      (await secrets.resolveRefAsync('EMBEDDINGS_API_KEY').catch(() => undefined))
      ?? (await secrets.resolveRefAsync('embeddings.apiKey').catch(() => undefined));
    const providerVaultKey =
      (allowProviderVaultKey && cfg.providerId === 'openai' ? await secrets.resolveRefAsync('OPENAI_API_KEY').catch(() => undefined) : undefined)
      ?? (allowProviderVaultKey && cfg.providerId === 'gemini' ? await secrets.resolveRefAsync('GEMINI_API_KEY').catch(() => undefined) : undefined)
      ?? (allowProviderVaultKey && cfg.providerId === 'mistral' ? await secrets.resolveRefAsync('MISTRAL_API_KEY').catch(() => undefined) : undefined);
    const apiKey = resolveBoundEmbeddingsApiKey(cfg, explicitKey, providerVaultKey);
    return buildEmbeddingProviderWithApiKey(cfg, apiKey);
  };

  const applyEmbeddingProvider = (next: EmbeddingProvider): void => {
    try { live.memoryHandle?.store.setEmbeddingProvider(next); } catch { /* ignore */ }
    try { live.knowledgeStore?.setEmbeddingProvider(next); } catch { /* ignore */ }
    for (const store of codeIndexStores.values()) {
      try { store.embeddings.register(next, true); } catch { /* ignore */ }
    }
  };

  return {
    resolveEmbeddingProvider,
    refreshEmbeddingProviders: () => {
      applyEmbeddingProvider(resolveEmbeddingProvider());
    },
    refreshEmbeddingProvidersAsync: async () => {
      applyEmbeddingProvider(await resolveEmbeddingProviderAsync());
    },
  };
}

export interface SessionProvenanceTracker {
  readonly delegatedChildSessions: Set<string>;
  readonly delegationDepth: Map<string, number>;
  readonly triggerOriginSessions: Set<string>;
  readonly activeTriggerSlotSessions: Set<string>;
  readonly deleteSessionProvenance: (sessionId: string) => void;
  readonly markDelegatedChild: (sessionId: string, depth: number) => void;
  readonly releaseDelegatedChild: (sessionId: string) => void;
  readonly markTriggerOrigin: (sessionId: string, parentSessionId?: string) => void;
  readonly isTriggerOrigin: (sessionId: string) => boolean;
  readonly tryAcquireTriggerSlotForSession: (sessionId: string) => boolean;
  readonly registerTransferredTriggerSlot: (sessionId: string, releaseSlot: () => void) => void;
  readonly releaseTriggerSlotForSession: (sessionId: string) => void;
  readonly clearTriggerSlots: () => void;
}

export function createSessionProvenanceTracker(deps: {
  readonly sink: EventSink;
  readonly live: DaemonLiveServices;
}): SessionProvenanceTracker {
  const { sink, live } = deps;
  const delegatedChildSessions = new Set<string>();
  const delegationDepth = new Map<string, number>();
  const triggerOriginSessions = new Set<string>();
  const activeTriggerSlotSessions = new Set<string>();
  const activeTriggerSlotReleases = new Map<string, () => void>();

  // Durably persist trigger-origin provenance, delegated-child status, and delegation depth
  // across daemon restarts so unattended policy profiles, trigger re-entry guards, and
  // MAX_DELEGATE_DEPTH cannot be downgraded or reset by a restart.
  ensureSessionProvenanceSchema(sink.db);
  for (const row of sink.db.query<{
    session_id: string;
    is_trigger_origin: number;
    is_delegated_child: number;
    delegation_depth: number;
  }, []>(
    'SELECT session_id, is_trigger_origin, is_delegated_child, delegation_depth FROM daemon_session_provenance',
  ).all()) {
    const existingSess = sink.getSession(row.session_id);
    if (!existingSess) continue;
    if (row.is_trigger_origin === 1) {
      triggerOriginSessions.add(row.session_id);
    }
    if (row.delegation_depth > 0) {
      delegationDepth.set(row.session_id, row.delegation_depth);
    }
    if (
      row.is_delegated_child === 1
      && existingSess.status !== 'closed'
      && (Boolean(existingSess.activeTurnId) || sink.listQueued(row.session_id).length > 0)
    ) {
      delegatedChildSessions.add(row.session_id);
    }
  }

  const persistSessionProvenance = (
    sessionId: string,
    patch: {
      readonly isTriggerOrigin?: boolean | undefined;
      readonly isDelegatedChild?: boolean | undefined;
      readonly delegationDepth?: number | undefined;
    },
  ): void => {
    if (live.daemonStopped || sink.isClosed()) return;
    try {
      const existing = sink.db.query<{
        is_trigger_origin: number;
        is_delegated_child: number;
        delegation_depth: number;
      }, [string]>(
        'SELECT is_trigger_origin, is_delegated_child, delegation_depth FROM daemon_session_provenance WHERE session_id = ?',
      ).get(sessionId);
      const nextTrigger = patch.isTriggerOrigin !== undefined
        ? (patch.isTriggerOrigin ? 1 : 0)
        : (existing?.is_trigger_origin ?? (triggerOriginSessions.has(sessionId) ? 1 : 0));
      const nextDelegated = patch.isDelegatedChild !== undefined
        ? (patch.isDelegatedChild ? 1 : 0)
        : (existing?.is_delegated_child ?? (delegatedChildSessions.has(sessionId) ? 1 : 0));
      const nextDepth = patch.delegationDepth !== undefined
        ? Math.max(0, Math.floor(patch.delegationDepth))
        : (existing?.delegation_depth ?? (delegationDepth.get(sessionId) ?? 0));
      sink.db.query(
        `INSERT INTO daemon_session_provenance (session_id, is_trigger_origin, is_delegated_child, delegation_depth, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET
           is_trigger_origin = excluded.is_trigger_origin,
           is_delegated_child = excluded.is_delegated_child,
           delegation_depth = excluded.delegation_depth,
           updated_at = excluded.updated_at`,
      ).run(sessionId, nextTrigger, nextDelegated, nextDepth, Date.now());
    } catch {
      // Non-fatal if DB closed during shutdown
    }
  };

  const deleteSessionProvenance = (sessionId: string): void => {
    if (live.daemonStopped || sink.isClosed()) return;
    try {
      sink.db.query('DELETE FROM daemon_session_provenance WHERE session_id = ?').run(sessionId);
    } catch {
      // Non-fatal if DB closed during shutdown
    }
  };

  const markDelegatedChild = (sessionId: string, depth: number): void => {
    delegatedChildSessions.add(sessionId);
    delegationDepth.set(sessionId, depth);
    persistSessionProvenance(sessionId, { isDelegatedChild: true, delegationDepth: depth });
  };

  const releaseDelegatedChild = (sessionId: string): void => {
    delegatedChildSessions.delete(sessionId);
    persistSessionProvenance(sessionId, { isDelegatedChild: false });
  };

  const markTriggerOrigin = (sessionId: string, parentSessionId?: string): void => {
    triggerOriginSessions.add(sessionId);
    persistSessionProvenance(sessionId, { isTriggerOrigin: true });
    if (live.triggersEngine) {
      try {
        live.triggersEngine.markTriggerOriginSession(sessionId, {
          ...(parentSessionId ? { parentSessionId } : {}),
        });
      } catch {
        // Non-fatal if trigger DB closed during shutdown
      }
    }
  };

  const isTriggerOrigin = (sessionId: string): boolean => {
    if (triggerOriginSessions.has(sessionId)) return true;
    if (live.triggersEngine) {
      try {
        return live.triggersEngine.isTriggerOriginSession(sessionId);
      } catch {
        return false;
      }
    }
    return false;
  };

  const tryAcquireTriggerSlotForSession = (sessionId: string): boolean => {
    const trigEngine = live.triggersEngine;
    if (!trigEngine || trigEngine.isDisposed()) return false;
    if (!trigEngine.tryAcquireTriggerRunSlot()) return false;
    let released = false;
    const release = (): void => {
      if (released) return;
      released = true;
      if (trigEngine.isDisposed()) return;
      try {
        trigEngine.releaseTriggerRunSlot();
      } catch {
        // ignore if triggers engine disposed
      }
    };
    activeTriggerSlotSessions.add(sessionId);
    activeTriggerSlotReleases.set(sessionId, release);
    return true;
  };

  const registerTransferredTriggerSlot = (sessionId: string, releaseSlot: () => void): void => {
    activeTriggerSlotSessions.add(sessionId);
    activeTriggerSlotReleases.set(sessionId, releaseSlot);
  };

  const releaseTriggerSlotForSession = (sessionId: string): void => {
    activeTriggerSlotSessions.delete(sessionId);
    const release = activeTriggerSlotReleases.get(sessionId);
    if (!release) return;
    activeTriggerSlotReleases.delete(sessionId);
    try {
      release();
    } catch {
      // ignore if triggers engine disposed
    }
  };

  const clearTriggerSlots = (): void => {
    activeTriggerSlotSessions.clear();
    activeTriggerSlotReleases.clear();
  };

  return {
    delegatedChildSessions,
    delegationDepth,
    triggerOriginSessions,
    activeTriggerSlotSessions,
    deleteSessionProvenance,
    markDelegatedChild,
    releaseDelegatedChild,
    markTriggerOrigin,
    isTriggerOrigin,
    tryAcquireTriggerSlotForSession,
    registerTransferredTriggerSlot,
    releaseTriggerSlotForSession,
    clearTriggerSlots,
  };
}

export interface DaemonDriversBundle {
  readonly drivers: DriverRegistry;
  readonly harnessProviderService: HarnessProviderService;
  readonly nativeDriver: NativeAgentDriver | undefined;
  readonly claudeDriver: ClaudeCodeAgentDriver | undefined;
  readonly updatePromptCacheWarming: () => void;
  readonly updateTierModels: () => void;
}

export function createDaemonDrivers(deps: {
  readonly programAccounts: Pick<ProgramAccounts, 'start' | 'startNow' | 'noteWarnings'>;
  readonly options: DaemonOptions;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly sink: EventSink;
  readonly secrets: EncryptedSecretsStore;
  readonly policy: PolicyGate;
  readonly exposure: ExposureTracker;
  readonly tools: ToolRegistry;
  readonly pluginHost: DaemonPluginHost;
  readonly managedPolicy: ManagedPolicy | null;
  readonly live: DaemonLiveServices;
  readonly daemonShutdownAbort: AbortController;
  readonly pendingContextEdits: Map<string, ContextEditEntry[]>;
  readonly turnVirtualModelOverridesStorage: AsyncLocalStorage<{
    readonly fallbackModels?: readonly string[] | undefined;
    readonly tierModels?: Partial<Record<DecisionRouterTier, string>> | undefined;
  }>;
  readonly secretValuesProvider: () => readonly string[];
  readonly resolveSessionCwd: (sessionId: string) => string | undefined;
  readonly getActiveTurnSignal: (sessionId: string) => AbortSignal | undefined;
}): DaemonDriversBundle {
  const {
    programAccounts,
    options,
    dataDir,
    dbPath,
    sink,
    secrets,
    policy,
    exposure,
    tools,
    pluginHost,
    managedPolicy,
    live,
    daemonShutdownAbort,
    pendingContextEdits,
    turnVirtualModelOverridesStorage,
    secretValuesProvider,
    resolveSessionCwd,
    getActiveTurnSignal,
  } = deps;

  const readTierModelsFromSettings = (): Partial<Record<DecisionRouterTier, string>> => {
    const raw = sink.getSetting<unknown>('routing.tierModels', null);
    const out: Partial<Record<DecisionRouterTier, string>> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      const rec = raw as Record<string, unknown>;
      for (const tier of ['fast', 'standard', 'deep'] as const) {
        if (typeof rec[tier] === 'string' && rec[tier].trim()) {
          out[tier] = rec[tier].trim();
        }
      }
    }
    return out;
  };
  const liveTierModels: Partial<Record<DecisionRouterTier, string>> = readTierModelsFromSettings();
  const effectiveTierModelsProxy: Partial<Record<DecisionRouterTier, string>> = new Proxy(liveTierModels, {
    get(target, prop, receiver) {
      const override = turnVirtualModelOverridesStorage.getStore()?.tierModels;
      if (override && typeof prop === 'string' && Object.hasOwn(override, prop)) {
        return override[prop as DecisionRouterTier];
      }
      return Reflect.get(target, prop, receiver);
    },
    ownKeys(target) {
      const override = turnVirtualModelOverridesStorage.getStore()?.tierModels;
      return Reflect.ownKeys(override ?? target);
    },
    getOwnPropertyDescriptor(target, prop) {
      const override = turnVirtualModelOverridesStorage.getStore()?.tierModels;
      if (override && typeof prop === 'string' && Object.hasOwn(override, prop)) {
        return Object.getOwnPropertyDescriptor(override, prop);
      }
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
  });
  const readPromptCacheWarmingSettings = (): { enabled: boolean; maxIdleWindowMinutes: number; intervalMinutes: number } => {
    const warmingEnabled = sink.getSetting<boolean>('promptCache.warming.enabled', false) === true;
    const warmingMaxIdle = sink.getSetting<number>('promptCache.warming.maxIdleWindowMinutes', 15);
    const warmingInterval = sink.getSetting<number>('promptCache.warming.intervalMinutes', 4);
    return {
      enabled: warmingEnabled,
      maxIdleWindowMinutes: Number.isFinite(warmingMaxIdle) ? warmingMaxIdle : 15,
      intervalMinutes: Number.isFinite(warmingInterval) ? warmingInterval : 4,
    };
  };
  const livePromptCacheWarming: {
    enabled: boolean;
    maxIdleWindowMinutes: number;
    intervalMinutes: number;
  } = readPromptCacheWarmingSettings();
  const rawBudgetAlertUsd = sink.getSetting<unknown>('promptCache.warming.budgetAlertUsd', null);
  const promptCacheWarmingBudgetAlertUsd =
    typeof rawBudgetAlertUsd === 'number' && Number.isFinite(rawBudgetAlertUsd) && rawBudgetAlertUsd > 0
      ? rawBudgetAlertUsd
      : undefined;

  let nativeDriver: NativeAgentDriver | undefined;
  let claudeDriver: ClaudeCodeAgentDriver | undefined;
  const drivers = new DriverRegistry();
  const harnessProviderService = new HarnessProviderService((id) => drivers.get(id), {
    ...(dbPath !== ':memory:' ? { modelsFile: join(dataDir, 'program-models.json') } : {}),
  });
  const credentialPool = new CredentialPoolManager({
    secretStore: secrets,
    ...(dbPath !== ':memory:' ? { metadataPath: join(dataDir, 'credential-pool.json') } : {}),
  });
  credentialPoolByRegistry.set(drivers, credentialPool);

  if (options.customDrivers && options.customDrivers.length > 0) {
    for (const d of options.customDrivers) drivers.register(d);
  } else {
    // Expose only direct-declarable tools (`exposure !== 'codemode'`) to provider tool schemas while keeping
    // ALL tools (including `exposure === 'codemode'`) invokable inside QuickJS `codemode`.
    const directToolsRegistry = new Proxy(tools, {
      get(target, prop, receiver) {
        if (prop === 'list') {
          return () => target.listDirectTools();
        }
        const value: unknown = Reflect.get(target, prop, receiver);
        return typeof value === 'function'
          ? (...args: unknown[]) => Reflect.apply(value as (...fnArgs: unknown[]) => unknown, target, args)
          : value;
      },
    });
    const cacheEnabled = sink.getSetting<boolean>('promptCache.enabled', true) !== false;
    const extendedTtlRaw = sink.getSetting<unknown>('promptCache.extendedTtl', null);
    const extended1hFlag = sink.getSetting<boolean>('promptCache.extended1hTtl', false) === true;
    const stableTtl: '5m' | '1h' = extendedTtlRaw === '1h' || extended1hFlag ? '1h' : '5m';
    nativeDriver = new NativeAgentDriver({
      tools: directToolsRegistry,
      exposure,
      taintLedger: policy.taintLedger,
      credentialPool,
      judgmentPort: () => live.currentJudgmentPort,
      resolveEndpoint: (model) => pluginHost.resolveProviderEndpoint(model),
      secretResolver: (k) => secrets.resolveRef(k),
      secretResolverAsync: (k) => secrets.resolveRefAsync(k),
      secretWriter: (k, v) => secrets.set(k, v, 'daemon-needed'),
      secretValuesProvider,
      requireOsContainment: () => policy.requiresOsContainment(),
      customProvidersPath: join(dataDir, 'providers.json'),
      compactionSnapshotDir: dbPath !== ':memory:' ? join(dataDir, 'compaction-snapshots') : undefined,
      contextWindowOverridesPath: dbPath !== ':memory:' ? join(dataDir, 'context-window-overrides.json') : undefined,
      modelCatalogCacheDir: dbPath !== ':memory:' ? join(dataDir, 'cache') : undefined,
      cacheConfig: { enabled: cacheEnabled, stableTtl },
      promptCacheWarming: livePromptCacheWarming,
      ...(promptCacheWarmingBudgetAlertUsd !== undefined ? { promptCacheWarmingBudgetAlertUsd } : {}),
      tierModels: effectiveTierModelsProxy,
      preferDistillerCompaction: true,
      autoCompactThresholdPercent: () => {
        const raw = sink.getSetting<unknown>('context.autoCompactThreshold', undefined);
        if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
        if (typeof raw === 'string' && raw.trim().length > 0) {
          const parsed = Number(raw.trim());
          if (Number.isFinite(parsed)) return parsed;
        }
        return undefined;
      },
      maxToolRounds: () => {
        const raw = sink.getSetting<unknown>('agent.maxToolRounds', undefined);
        if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
        if (typeof raw === 'string' && raw.trim().length > 0) {
          const parsed = Number(raw.trim());
          if (Number.isFinite(parsed)) return parsed;
        }
        return undefined;
      },
      fallbackModels: () => {
        const override = turnVirtualModelOverridesStorage.getStore()?.fallbackModels;
        if (override !== undefined) return override;
        const raw = sink.getSetting<unknown>('model.fallbackChain', []);
        return Array.isArray(raw) ? raw.filter((m): m is string => typeof m === 'string' && m.trim().length > 0) : [];
      },
      onPreCompact: async (hctx) => {
        const cwd = resolveSessionCwd(hctx.sessionId);
        const turnSig = getActiveTurnSignal(hctx.sessionId);
        const compactSignal = turnSig ? AbortSignal.any([daemonShutdownAbort.signal, turnSig]) : daemonShutdownAbort.signal;
        if (live.hooksEngine) {
          const res = await live.hooksEngine.dispatchAsync('pre-compact', hctx.strategy, {
            cwd,
            sessionId: hctx.sessionId,
            summary: `Compacting ${hctx.messageCount} messages (${hctx.trigger})`,
            input: { strategy: hctx.strategy, trigger: hctx.trigger, messageCount: hctx.messageCount },
            eventPath: `pre:compact:${hctx.strategy}`,
            signal: compactSignal,
          });
          if (!res.allowed) {
            return { allow: false, ...(res.reason ? { reason: res.reason } : {}) };
          }
        }
        const pluginRes = await pluginHost.runHooks('pre-compact', {
          target: hctx.strategy,
          cwd,
          sessionId: hctx.sessionId,
          strategy: hctx.strategy,
          trigger: hctx.trigger,
          messageCount: hctx.messageCount,
        });
        return { allow: pluginRes.allowed, ...(pluginRes.reason ? { reason: pluginRes.reason } : {}) };
      },
      onPostCompact: async (hctx) => {
        // Clear stale daemon pendingContextEdits after auto-compaction so old edits never replay onto compacted history
        pendingContextEdits.delete(hctx.sessionId);
        const cwd = resolveSessionCwd(hctx.sessionId);
        const turnSig = getActiveTurnSignal(hctx.sessionId);
        const compactSignal = turnSig ? AbortSignal.any([daemonShutdownAbort.signal, turnSig]) : daemonShutdownAbort.signal;
        if (live.hooksEngine) {
          await live.hooksEngine.dispatchAsync('post-compact', hctx.strategy, {
            cwd,
            sessionId: hctx.sessionId,
            summary: `Compacted ${hctx.messagesBefore} -> ${hctx.messagesAfter} messages (${hctx.trigger})`,
            input: {
              strategy: hctx.strategy,
              trigger: hctx.trigger,
              messagesBefore: hctx.messagesBefore,
              messagesAfter: hctx.messagesAfter,
              ...(hctx.snapshotId ? { snapshotId: hctx.snapshotId } : {}),
            },
            eventPath: `post:compact:${hctx.strategy}`,
            signal: compactSignal,
          }).catch(() => {});
        }
        await pluginHost.runHooks('post-compact', {
          target: hctx.strategy,
          cwd,
          sessionId: hctx.sessionId,
          strategy: hctx.strategy,
          trigger: hctx.trigger,
          messagesBefore: hctx.messagesBefore,
          messagesAfter: hctx.messagesAfter,
          ...(hctx.snapshotId ? { snapshotId: hctx.snapshotId } : {}),
        }).catch(() => {});
      },
    });
    const requireOsContainmentFn = () => policy.requiresOsContainment();
    const isBareAcpAllowed = (): boolean => {
      const isRestricted =
        managedPolicy?.allowedAcpAgents !== undefined
        || managedPolicy?.limits?.allowedAcpAgents !== undefined;
      return !isRestricted || isAcpAgentAllowed(managedPolicy, 'default');
    };
    const assertBareAcpAllowed = (acpAgentId: string | undefined): void => {
      if (!acpAgentId && !isBareAcpAllowed()) {
        throw new Error(
          'Managed policy restricts allowedAcpAgents; bare "acp" sessions must specify an allowed acpAgentId.',
        );
      }
    };
    claudeDriver = new ClaudeCodeAgentDriver({
      stateDir: dataDir,
      requireOsContainment: requireOsContainmentFn,
      onAuthChanged: (profileId) => harnessProviderService.accountChanged('claude-code', { profileId }),
    });
    // Built per session, so the permission mode is clamped live and a session started from a channel gets a read-only ceiling.
    const baseAcpDriver = new AcpAgentDriver({ stateDir: dataDir, requireOsContainment: requireOsContainmentFn });
    const asSetUp = (account: ProgramAccount): Pick<DynamicAcpLaunchOptions, 'program' | 'arguments' | 'env'> => {
      const set = programAccounts.startNow(account, 'acp');
      return set ? { program: set.path, arguments: set.arguments, env: accountEnv(process.env, set.variables) } : {};
    };
    const acpAgentDriver = (account: ProgramAccount, extraEnv: Record<string, string> = {}): AcpAgentDriver => {
      const registry = acpRegistryByDriverRegistry.get(drivers);
      if (account.acpAgentId && registry) {
        return registry.createDriver(account.acpAgentId, {
          cwd: dataDir,
          requireOsContainment: requireOsContainmentFn,
          extraEnv,
          ...asSetUp(account),
        });
      }
      return new AcpAgentDriver({ stateDir: dataDir, requireOsContainment: requireOsContainmentFn, extraEnv });
    };
    const acpAccounts = new AcpAccounts({
      ...(dbPath !== ':memory:' ? { file: join(dataDir, 'acp-accounts.json') } : {}),
      driverFor: acpAgentDriver,
      firstMethod: (account) => programAccounts.startNow(account, 'acp')?.fields[METHOD_FIELD],
      secrets: {
        get: (key) => secrets.get(key),
        set: (key, value) => secrets.set(key, value, 'daemon-needed'),
        delete: (key) => secrets.delete(key),
      },
      onChanged: (account) => harnessProviderService.accountChanged('acp', account),
    });
    const allowed = <T extends ProgramAccount>(account: T): T => {
      assertBareAcpAllowed(account.acpAgentId);
      return account;
    };
    const dynamicAcpDriver: AgentDriver = {
      id: baseAcpDriver.id,
      displayName: baseAcpDriver.displayName,
      capabilities: baseAcpDriver.capabilities,
      probeStatus: (probe) => acpAgentDriver(probe ?? {}).probeStatus(),
      probeAllAgents: async () => {
        const listed = acpRegistryByDriverRegistry.get(drivers)?.listAgents() ?? [];
        const agents = [...(isBareAcpAllowed() ? [undefined] : []), ...listed.map(({ acpAgentId }) => acpAgentId)]
          .map((acpAgentId): ProgramAccount => ({ acpAgentId, profileId: programProfileId(sink, 'acp', acpAgentId) }));
        const statuses = await Promise.all(agents.map((account) => acpAgentDriver(account).probeStatus()));
        const seen = agents.flatMap((account, at) => (statuses[at]?.installed ? [acpAccounts.seenSignIn(account)] : []));
        const isSignedIn = seen.includes(true);
        return {
          id: 'acp',
          displayName: baseAcpDriver.displayName,
          installed: seen.length > 0,
          authenticated: isSignedIn,
          ...(!isSignedIn && seen.includes(undefined) ? { signInUnknown: true } : {}),
          models: [],
          capabilities: baseAcpDriver.capabilities,
        };
      },
      probeModels: async (account = {}) => {
        try {
          const list = await acpAccounts.driver(allowed(account)).probeModels();
          acpAccounts.noteSignIn(account, true);
          return list;
        } catch (err) {
          if (err instanceof ProgramSignInNeededError) acpAccounts.noteSignIn(account, false);
          throw err;
        }
      },
      authStatus: async (account = {}) => acpAccounts.authStatus(allowed(account)),
      signInMethods: async (account = {}) => acpAccounts.signInMethods(allowed(account)),
      startAuthLogin: async (options = {}) => acpAccounts.start(allowed(options)),
      getAuthFlow: (flowId) => acpAccounts.getFlow(flowId),
      answerAuthLogin: (flowId, answer) => acpAccounts.answer(flowId, answer),
      cancelAuthLogin: (flowId) => acpAccounts.cancel(flowId),
      logoutAuth: async (options = {}) => acpAccounts.signOut(allowed(options)),
      forgetAccount: (account) => { acpAccounts.remove(account); },
      dispose: () => { acpAccounts.dispose(); },
      startSession: async (sessionOpts) => {
        const account: ProgramAccount = { acpAgentId: sessionOpts.acpAgentId, profileId: sessionOpts.profileId };
        const forAccount = {
          extraEnv: { ...acpAccounts.driver(account).ownVariables() },
          onModels: (list: DriverModelList) => harnessProviderService.noteModels('acp', list, account),
          onSignInSeen: (isSignedIn: boolean) => acpAccounts.noteSignIn(account, isSignedIn),
          onInitialized: (answer: Readonly<Record<string, unknown>>) => acpAccounts.noteOpening(account, answer),
        };
        const effMode = policy.clampPermissionMode(
          sessionOpts.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
        );
        const isUntrustedParty = sessionOpts.turnInputParty?.party === 'other';
        // Only a session started from a channel is held to reading; otherwise the agent decides what to ask.
        const dynamicCeiling: AcpRunnerCeilingTask | undefined = isUntrustedParty
          ? {
              tools: ['read', 'find'],
              workingDirectory: sessionOpts.cwd,
              ...(sessionOpts.additionalWorkspaceRoots && sessionOpts.additionalWorkspaceRoots.length > 0
                ? { workingDirectories: [sessionOpts.cwd, ...sessionOpts.additionalWorkspaceRoots] }
                : {}),
            }
          : undefined;
        const registeredAcpRegistry = acpRegistryByDriverRegistry.get(drivers);
        if (sessionOpts.acpAgentId && registeredAcpRegistry) {
          return registeredAcpRegistry.startSession(
            sessionOpts.acpAgentId,
            {
              ...sessionOpts,
              ...(sessionOpts.readOnlyWorkspaceRoots ? { readOnlyWorkspaceRoots: sessionOpts.readOnlyWorkspaceRoots } : {}),
              permissionMode: effMode,
            },
            {
              ...(dynamicCeiling?.tools ? { tools: dynamicCeiling.tools } : {}),
              ...(sessionOpts.readOnlyWorkspaceRoots ? { readOnlyWorkspaceRoots: sessionOpts.readOnlyWorkspaceRoots } : {}),
              requireOsContainment: requireOsContainmentFn,
              ...asSetUp(account),
              ...forAccount,
            },
          );
        }
        assertBareAcpAllowed(undefined);
        const sessionAcpDriver = new AcpAgentDriver({
          ...(dynamicCeiling ? { runnerCeiling: dynamicCeiling } : {}),
          ...forAccount,
          stateDir: dataDir,
          requireOsContainment: requireOsContainmentFn,
        });
        return sessionAcpDriver.startSession({ ...sessionOpts, permissionMode: effMode });
      },
    };
    drivers.register(nativeDriver);
    const accountDeps: AccountDriversDeps = {
      accounts: programAccounts,
      harnessProviderService,
      dataDir,
      requireOsContainment: requireOsContainmentFn,
      mayHaveFullAccess: () => policy.clampPermissionMode('yolo') === 'yolo',
      readKey: (name) => secrets.resolveRefAsync(name).catch(() => undefined),
    };
    drivers.register(claudeCode(accountDeps, claudeDriver));
    drivers.register(codex(accountDeps));
    drivers.register(openCode(accountDeps));
    drivers.register(muse(accountDeps));
    drivers.register(withAccounts(dynamicAcpDriver, {
      settings: (account) => programAccounts.start(account, 'acp'),
      create: () => dynamicAcpDriver,
    }));
    drivers.register(antigravity(accountDeps));
  }

  const updatePromptCacheWarming = (): void => {
    const next = readPromptCacheWarmingSettings();
    const rawBudget = sink.getSetting<unknown>('promptCache.warming.budgetAlertUsd', null);
    const budgetAlertUsd =
      typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
        ? rawBudget
        : undefined;
    livePromptCacheWarming.enabled = next.enabled;
    livePromptCacheWarming.maxIdleWindowMinutes = next.maxIdleWindowMinutes;
    livePromptCacheWarming.intervalMinutes = next.intervalMinutes;
    nativeDriver?.updatePromptCacheSettings({
      enabled: next.enabled,
      maxIdleWindowMinutes: next.maxIdleWindowMinutes,
      intervalMinutes: next.intervalMinutes,
      budgetAlertUsd,
    });
  };

  const updateTierModels = (): void => {
    const next = readTierModelsFromSettings();
    delete liveTierModels.fast;
    delete liveTierModels.standard;
    delete liveTierModels.deep;
    if (next.fast) liveTierModels.fast = next.fast;
    if (next.standard) liveTierModels.standard = next.standard;
    if (next.deep) liveTierModels.deep = next.deep;
  };

  return {
    drivers,
    harnessProviderService,
    nativeDriver,
    claudeDriver,
    updatePromptCacheWarming,
    updateTierModels,
  };
}

export function createDaemonFleetCoordinator(deps: {
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly policy: PolicyGate;
  readonly live: DaemonLiveServices;
  readonly pausedFleetSessions: Set<string>;
  readonly activeDriverSessions: Map<string, ActiveDriverSessionEntry>;
  readonly idleDriverSessions: IdleDriverSessions;
  readonly programActivities: ProgramActivities;
  readonly delegatedChildSessions: Set<string>;
  readonly sessionMutationLocks: Map<string, Promise<void>>;
  readonly releaseDelegatedChild: (sessionId: string) => void;
  readonly resolveSessionCwd: (sessionId: string) => string | undefined;
  readonly assertSessionTurnDriverAllowed: DaemonContext['assertSessionTurnDriverAllowed'];
  readonly runPreTurnHooksForSteer: (input: {
    readonly sessionId: string;
    readonly cwd?: string | undefined;
    readonly prompt: string;
  }) => Promise<{ readonly allowed: boolean; readonly prompt: string; readonly reason?: string | undefined }>;
  readonly onRemoteControl?: FleetRemoteControlHandler | undefined;
}): {
  readonly fleet: FleetCoordinator;
  readonly syncObservedFleetProcesses: () => Promise<void>;
} {
  const {
    sink,
    engine,
    policy,
    live,
    pausedFleetSessions,
    activeDriverSessions,
    idleDriverSessions,
    programActivities,
    delegatedChildSessions,
    sessionMutationLocks,
    releaseDelegatedChild,
    resolveSessionCwd,
    assertSessionTurnDriverAllowed,
    runPreTurnHooksForSteer,
    onRemoteControl,
  } = deps;

  const fleet = new FleetCoordinator(sink, {
    ...(onRemoteControl ? { onRemoteControl } : {}),
    onStopNode: (node) => {
      if (node.sessionId) {
        pausedFleetSessions.delete(node.sessionId);
        releaseDelegatedChild(node.sessionId);
        programActivities.stop(node.sessionId);
      }
    },
    onInterruptNode: (node) => {
      if (node.sessionId) {
        pausedFleetSessions.delete(node.sessionId);
        releaseDelegatedChild(node.sessionId);
        programActivities.stop(node.sessionId);
      }
    },
    onKillNode: (node) => {
      if (node.sessionId) {
        pausedFleetSessions.delete(node.sessionId);
        releaseDelegatedChild(node.sessionId);
        engine.cancelTurn(node.sessionId);
        void idleDriverSessions.closeOf(node.sessionId);
      }
    },
    onPauseNode: (node) => {
      if (node.sessionId) {
        pausedFleetSessions.add(node.sessionId);
        programActivities.stop(node.sessionId);
      }
    },
    onResumeNode: (node) => {
      if (!node.sessionId) return false;
      const sid = node.sessionId;
      pausedFleetSessions.delete(sid);
      const drained = engine.drainSessionQueue(sid);
      const refreshedSess = sink.getSession(sid);
      const hasQueued = sink.listQueued(sid).length > 0;
      const isStillRunningTurn = Boolean(refreshedSess && refreshedSess.status !== 'idle' && refreshedSess.activeTurnId);
      // Ephemeral `turn_*` nodes belong to a single cancelled turn; even if a queued turn drains
      // (creating a brand-new `turn_<next>` node), this `turn_*` node must settle cleanly to `'done'`.
      if (node.id.startsWith('turn_')) {
        return false;
      }
      if (drained) {
        return true;
      }
      // Rapid pause->resume while Turn 1 is still settling its abort and queued work is waiting to drain:
      if (isStillRunningTurn && hasQueued) {
        return true;
      }
      // No queued work resumed and no pending drain: release any delegated subagent slot and return `false`
      // so `FleetCoordinator.resumeNode` settles the node cleanly to `'idle'` (session) or `'done'` (subagent).
      if (delegatedChildSessions.has(sid) && !isStillRunningTurn) {
        releaseDelegatedChild(sid);
      }
      return false;
    },
    onSteerNode: async (node, message) => {
      if (!node.sessionId) {
        throw new Error(`Fleet node "${node.id}" is not bound to a conversational session`);
      }
      const targetSessionId = node.sessionId;
      // Counted from before any wait: a Stop from here on also holds for this steer.
      const stops = engine.stopCount(targetSessionId);
      const assertNotStopped = (): void => {
        if (engine.stopCount(targetSessionId) !== stops) throw new SteerNotSentError();
      };
      return withKeyedLock(sessionMutationLocks, targetSessionId, async () => {
        if (live.daemonStopped || sink.isClosed()) return false;
        const sess = sink.getSession(targetSessionId);
        if (!sess) {
          throw new Error(`Session not found: ${targetSessionId}`);
        }
        if (sess.status === 'closed') {
          throw new Error(`Session "${targetSessionId}" is closed`);
        }
        await assertSessionTurnDriverAllowed(sess, message);
        assertNotStopped();
        const steerOpts = { explicitOwnerTurn: true };
        if (pausedFleetSessions.has(targetSessionId)) {
          // Priority-enqueue at position 0 (rather than tail) while paused
          engine.steerMessage(targetSessionId, message, undefined, steerOpts);
          return true;
        }
        const ds = activeDriverSessions.get(targetSessionId);
        const sessionOv = engine.getSessionOverrides(targetSessionId);
        const effectivePermMode = policy.clampPermissionMode(
          sessionOv?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
        );
        const nowNonOwner = sessionOv?.turnInputParty?.party === 'other';
        // A changed level restarts only GoodVibes' own agent. The message goes into the running reply of
        // another program, and its next turn applies the level.
        const securityBoundaryDrifted = Boolean(
          ds?.session.driverId === 'native'
          && (
            ds.permissionMode !== effectivePermMode
            || (!ds.isNonOwner && nowNonOwner)
          ),
        );
        if (securityBoundaryDrifted && ds) {
          activeDriverSessions.delete(targetSessionId);
          if (sess.status === 'idle') {
            await ds.session.stop().catch(() => {});
            if (live.daemonStopped || sink.isClosed()) return false;
            const liveAfterStop = sink.getSession(targetSessionId);
            if (!liveAfterStop || liveAfterStop.status === 'closed') return false;
            engine.steerMessage(targetSessionId, message, undefined, steerOpts);
            return true;
          }
          // Mirror rpc-sessions.ts: commit steerMessage (priority enqueue + cancel) BEFORE awaiting slow stop()
          // so lower-priority queued turns cannot drain ahead of this steer while the drifted driver exits.
          try {
            engine.steerMessage(targetSessionId, message, undefined, steerOpts);
          } catch (err) {
            await ds.session.stop().catch(() => {});
            throw err;
          }
          await ds.session.stop().catch(() => {});
          return true;
        }
        if (sess.status === 'running' && ds?.session.steer) {
          const driverId = sess.driverId;
          const hookRes = await runPreTurnHooksForSteer({
            sessionId: targetSessionId,
            cwd: resolveSessionCwd(targetSessionId),
            prompt: message,
          });
          if (!hookRes.allowed) {
            throw new Error(hookRes.reason ?? 'Steer blocked by pre-turn hook');
          }
          const hookedMessage = hookRes.prompt;
          if (live.daemonStopped || sink.isClosed()) return false;
          const liveSess = sink.getSession(targetSessionId);
          if (!liveSess || liveSess.status === 'closed') return false;
          if (pausedFleetSessions.has(targetSessionId)) {
            engine.steerMessage(targetSessionId, message, undefined, steerOpts);
            return true;
          }
          assertNotStopped();
          const postHookOv = engine.getSessionOverrides(targetSessionId);
          const postHookPermMode = policy.clampPermissionMode(
            postHookOv?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
          );
          const postHookNonOwner = postHookOv?.turnInputParty?.party === 'other';
          const liveDs = activeDriverSessions.get(targetSessionId);
          const postHookDrifted = Boolean(
            liveDs?.session.driverId === 'native'
            && (
              liveDs.permissionMode !== postHookPermMode
              || (!liveDs.isNonOwner && postHookNonOwner)
            ),
          );
          if (postHookDrifted && liveDs) {
            if (activeDriverSessions.get(targetSessionId) === liveDs) {
              activeDriverSessions.delete(targetSessionId);
            }
            if (liveSess.status !== 'idle') {
              try {
                engine.steerMessage(targetSessionId, message, undefined, steerOpts);
              } catch (err) {
                await liveDs.session.stop().catch(() => {});
                throw err;
              }
              await liveDs.session.stop().catch(() => {});
              return true;
            }
            await liveDs.session.stop().catch(() => {});
          } else if (liveSess.status === 'running' && liveDs?.session.steer) {
            try {
              await liveDs.session.steer(hookedMessage);
              const freshSess = sink.isClosed() ? undefined : sink.getSession(targetSessionId);
              if (live.daemonStopped || sink.isClosed() || !freshSess) return false;
              const now = Date.now();
              const steerMessageId = randomUUID();
              sink.commit([
                {
                  event: {
                    type: 'message.upserted',
                    message: {
                      id: steerMessageId,
                      sessionId: targetSessionId,
                      ...(freshSess.activeTurnId ? { turnId: freshSess.activeTurnId } : {}),
                      role: 'user',
                      content: hookedMessage,
                      driverId: freshSess.driverId || driverId,
                      deliveryState: 'sent',
                      createdAt: now,
                      updatedAt: now,
                    },
                  },
                  sessionId: targetSessionId,
                },
              ]);
              liveDs.seenThrough = steerMessageId;
              return true;
            } catch (err) {
              // Only a steer that cannot join the running turn becomes a message of its own.
              if (!(err instanceof SteerNotPossibleError)) throw err;
            }
          }
          if (!live.daemonStopped && !sink.isClosed() && sink.getSession(targetSessionId)) {
            assertNotStopped();
            // Pass unhooked `message` on fallback because SessionEngine runs `onPreTurn` hooks
            engine.steerMessage(targetSessionId, message, undefined, steerOpts);
            return true;
          }
          return false;
        }
        // Interrupt running/waiting_approval turns at priority position 0, or start turn if idle
        engine.steerMessage(targetSessionId, message, undefined, steerOpts);
        return true;
      });
    },
  });

  const syncObservedFleetProcesses = async (): Promise<void> => {
    if (live.daemonStopped || sink.isClosed() || process.env['GOODVIBES_TEST_ISOLATED'] === '1') return;
    if (process.platform !== 'linux') return;
    try {
      const lines: string[] = [];
      const parents = new Map<number, number>();
      for (const entry of readdirSync('/proc')) {
        if (!/^\d+$/.test(entry)) continue;
        const pid = Number.parseInt(entry, 10);
        if (!Number.isFinite(pid) || pid <= 0 || pid === process.pid) continue;
        try {
          // The parent is the second field after the process name, which is in parentheses.
          const stat = readFileSync(`/proc/${entry}/stat`, 'utf8');
          const parent = Number.parseInt(stat.slice(stat.lastIndexOf(')') + 1).trim().split(' ')[1] ?? '', 10);
          if (Number.isFinite(parent)) parents.set(pid, parent);
          const raw = readFileSync(`/proc/${entry}/cmdline`, 'utf8');
          const cmd = raw.replace(/\0+/g, ' ').trim();
          if (cmd) lines.push(`${pid} ${cmd}`);
        } catch {
          // Process exited or unreadable
        }
      }
      // Programs GoodVibes started, directly or through others, are not running elsewhere.
      const own = new Set([process.pid]);
      for (const pid of parents.keys()) {
        const chain = new Set<number>();
        let current: number | undefined = pid;
        while (current !== undefined && !own.has(current) && !chain.has(current)) {
          chain.add(current);
          current = parents.get(current);
        }
        if (current !== undefined && own.has(current)) {
          for (const member of chain) own.add(member);
        }
      }
      const observed = detectObservedExternalProcesses(lines.join('\n'), own);
      fleet.syncObservedExternalProcesses(observed);
    } catch {
      // Best-effort process observation
    }
  };

  return { fleet, syncObservedFleetProcesses };
}

export function createDaemonAutoUpdater(deps: {
  readonly options: DaemonOptions;
  readonly sink: EventSink;
  readonly live: DaemonLiveServices;
  readonly bootRollback: BootRollbackCoordinator;
  readonly isDaemonIdle: () => boolean;
  readonly getStopDaemon: () => (() => Promise<void>) | undefined;
}): DaemonAutoUpdater {
  const { options, sink, live, bootRollback, isDaemonIdle, getStopDaemon } = deps;
  const defaultUpdaterBinaryPath = options.autoUpdate?.binaryPath
    ? resolveRuntimeBinaryPath(options.autoUpdate.binaryPath)
    : resolveDefaultRollbackTargets(options)?.[0]?.path;
  return new DaemonAutoUpdater({
    currentVersion: DAEMON_VERSION,
    ...(options.autoUpdate ?? {}),
    ...(defaultUpdaterBinaryPath ? { binaryPath: defaultUpdaterBinaryPath } : {}),
    releasesUrlNow: options.autoUpdate?.releasesUrlNow ?? (() => {
      if (sink.hasSetting('update.releasesUrl')) {
        const saved = sink.getSetting<unknown>('update.releasesUrl', null);
        return typeof saved === 'string' && saved.trim() ? saved.trim() : undefined;
      }
      return options.autoUpdate?.releasesLatestUrl;
    }),
    isIdle: options.autoUpdate?.isIdle ?? isDaemonIdle,
    describeActiveWork: options.autoUpdate?.describeActiveWork ?? (() => {
      if (live.daemonStopped || sink.isClosed()) return ['daemon:stopping'];
      const active: string[] = [];
      for (const s of sink.listSessions()) {
        if (s.status === 'running' || s.status === 'waiting_approval') {
          active.push(`session:${s.id}`);
        }
      }
      if (active.length === 0 && sink.getNextOutboxDelayMs() !== null) {
        active.push('outbox:pending');
      }
      return active;
    }),
    getRejectedVersion: options.autoUpdate?.getRejectedVersion ?? (() => bootRollback.getRejectedVersion()),
    stopGracefully: options.autoUpdate?.stopGracefully ?? (async () => { await getStopDaemon()?.(); }),
    onInstalled: (fromVersion, toVersion) => {
      bootRollback.recordPreviousVersion(fromVersion, toVersion);
      options.autoUpdate?.onInstalled?.(fromVersion, toVersion);
    },
    onReceipt: (receipt) => {
      bootRollback.appendReceipt(receipt);
      options.autoUpdate?.onReceipt?.(receipt);
    },
  });
}

export function attachDistributedAndExecutionServices(
  daemonCtx: DaemonContext,
  cleanupRefs?: { execution: DaemonContext['execution'] } | undefined,
): void {
  daemonCtx.clusterBridges = createDaemonClusterBridges(() => daemonCtx);
  daemonCtx.handoffV2 = createDaemonHandoffV2Service(daemonCtx);
  daemonCtx.shareAndRooms = createDaemonShareAndRoomsService(daemonCtx);
  daemonCtx.oidcAuth = createDaemonOidcAuthService(daemonCtx);
  const pool = credentialPoolByRegistry.get(daemonCtx.drivers);
  daemonCtx.execution = createDaemonExecutionRuntime(daemonCtx, pool);
  if (cleanupRefs) cleanupRefs.execution = daemonCtx.execution;
  acpRegistryByDriverRegistry.set(daemonCtx.drivers, daemonCtx.execution.acpRegistry);
  daemonCtx.externalProtocols = new ExternalProtocolsHandler(daemonCtx);
}
